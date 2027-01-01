import { realpath, statfs } from 'node:fs/promises';
import { exec } from '../../lib/exec.mjs';
import { isProviderLimit, providerLimitReset, readHookEventsSince } from '../agent/hook-events.mjs';
import { listWorktrees, removeAgentSessionWorktree, resolveOriginBaseRef } from '../fleet/git-worktree.mjs';
import { readHookDerivedState } from '../session-state/providers/hook.mjs';
import { getProtocolSessionProvider } from '../sessions/protocol-session-registry.mjs';
import { isTerminalSessionState } from './scheduled-agents.mjs';
import { isLiveFleetCheckout } from './skills-upstream.mjs';

const DAY_MS = 86_400_000;
// Every kind with a session route: a provider switched off in Settings can still have sessions running.
const SESSION_KINDS = ['claude', 'codex', 'pi', 'agy', 'deepseek'];
// Claude Code continues by itself at the reset, so give it time to.
const LIMIT_GRACE_MS = 2 * 60_000;
const MAX_RESUME_TRIES = 5;
const LIMIT_NOTE = 'Your provider usage limit has reset. Check what your last turn already did, then continue the task.';
const RESTART_NOTE = 'Cadre or its host restarted during your last turn and cut it off. Check what it already did, then continue the task.';

// Codex in tmux has no failed-turn hook; its last error cell is the stop when no later agent cell follows it.
function paneLimit(content) {
  const lines = String(content || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').map((line) => line.trim());
  const start = lines.findLastIndex((line) => line.startsWith('■ '));
  if (start < 0 || lines.slice(start).some((line) => line.startsWith('• '))) return '';
  const end = lines.indexOf('', start);
  const text = lines.slice(start, end < 0 ? undefined : end).join(' ');
  return isProviderLimit(text) ? text : '';
}

async function lastTurnEvent({ kind, id, workDir }) {
  const { events } = await readHookEventsSince({ workDir, provider: kind, sessionId: id });
  return events.findLast(({ eventName }) => ['UserPromptSubmit', 'Stop'].includes(eventName));
}

// The log records a failed turn as a Stop; its payload says it failed.
const limitError = (event) => event?.payload.hook_event_name === 'StopFailure' && isProviderLimit(event.payload.error) && event.payload.error;

// Whether the turn a session was running at checkedAt reached its end. Codex logs a turn's prompt and Stop together at
// its end, so a Stop from before checkedAt belongs to an earlier turn.
async function turnFinished(session, checkedAt) {
  const last = await lastTurnEvent(session);
  return last?.eventName === 'Stop' && !limitError(last) && (session.kind !== 'codex' || Date.parse(last.loggedAt) > checkedAt);
}

// The provider limit that stopped the session's last turn: its text, when, and an id that differs per stop.
async function limitStop(request, session, now) {
  const { kind, id, workDir, turns } = session;
  const turn = turns?.at(-1);
  if (isProviderLimit(turn?.error?.message)) return { text: turn.error.message, at: turn.settledAt || now, id: turn.turnId };
  if (!turns && kind === 'codex') {
    const text = paneLimit((await request(`/api/${kind}/sessions/${encodeURIComponent(id)}`)).content);
    return text && { text, at: now, id: text };
  }
  // Pi writes its hook log but no hook state.
  if (kind === 'pi') {
    const last = await lastTurnEvent(session);
    return limitError(last) && { text: limitError(last), at: Date.parse(last.loggedAt), id: last.loggedAt };
  }
  const hook = await readHookDerivedState({ workDir, provider: kind, sessionId: id });
  return hook.activity === 'provider_limit' && { text: hook.detail, at: hook.last_hook_event_at, id: String(hook.last_hook_event_at) };
}

export function nextLocalHour(at, hour, minute = 0) {
  const next = new Date(at);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= at) next.setDate(next.getDate() + 1);
  return next.getTime();
}

async function git(repo, ...args) {
  const result = await exec('git', ['-C', repo, ...args]);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout.trim();
}

/**
 * Scheduled jobs that spend no agent tokens. Each run(metadata) gets the task's saved metadata and returns
 * { action, metadata, nextRunAtEpochMs? } for the pump to record. See docs/upkeep.md.
 */
export function buildUpkeepJobs({ config = {}, request, repoPaths = [], listGithubRepos = async () => [], deployedSha = async () => '', now = () => Date.now() }) {
  const startedAt = now();
  let restartHandled = false;

  // A failed or stale list throws: no job may act on a partial view of what is running.
  async function listSessions() {
    const lists = await Promise.all(SESSION_KINDS.map(async (kind) => {
      const payload = await request(`/api/${kind}/sessions`);
      if (payload.stale) throw new Error(`${kind} session list is stale`);
      return payload.sessions.map((session) => ({ ...session, kind, key: `${kind}:${session.id}` }));
    }));
    return lists.flat();
  }

  const openItems = async (source) => (await request('/api/command-center/work-queue?status=open')).items.filter((item) => item.source === source);

  // One open item per job: the new one replaces it. append carries its unread lines over.
  async function report(source, title, lines, { priority = 'low', append = false } = {}) {
    const open = await openItems(source);
    if (append && !lines.length) return;
    const details = append ? [...open.flatMap((item) => item.details.split('\n')), ...lines].slice(-50) : lines;
    if (details.length) {
      await request('/api/command-center/work-queue', { method: 'POST',
        body: { source, title, priority, details: details.join('\n'), options: ['Got it'], allowFreeform: false } });
    }
    for (const item of open) await request(`/api/command-center/work-queue/${item.id}/dismiss`, { method: 'POST', body: {} });
  }

  const post = ({ kind, id }, action, body = {}) => request(`/api/${kind}/sessions/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });

  async function resume(metadata) {
    const at = now();
    // Another machine's sessions keep their hook state there, and read-only ones take no input.
    const sessions = (await listSessions()).filter((session) => !session.machine && !session.readOnly);
    const lines = metadata.unsent || [];
    const say = (session, text) => lines.push(`${session.displayName || session.key} (${session.key}): ${text}`);
    const waiting = Object.entries(metadata.limits || {}).filter(([, limit]) => !limit.done);
    // The first run after a start compares with the last run before it: what was working or waiting then was cut off if it is down now.
    const cutOff = { ...metadata.cutOff, ...(restartHandled ? {} : Object.fromEntries([...(metadata.working || []), ...waiting.map(([key]) => key)].map((key) => [key, 0]))) };
    const retry = {};
    const limits = {};
    for (const session of sessions) {
      const { key } = session;
      const down = isTerminalSessionState(session.state);
      // Structured Claude sessions resume themselves when Cadre starts; tmux sessions outlive it.
      if (key in cutOff && !down && session.attempts?.at(-1)?.startedAt >= startedAt) say(session, 'resumed after a restart');
      if (key in cutOff && down) {
        const limit = metadata.limits?.[key];
        const waited = limit && !limit.done;
        const cut = waited || ((!session.turns || session.turns.at(-1)?.status === 'unknown') && !await turnFinished(session, metadata.checkedAt));
        if (waited && limit.until + LIMIT_GRACE_MS > at) {
          retry[key] = cutOff[key];
          limits[key] = limit;
        } else if (cut && !session.canResume) {
          say(session, 'cut off by a restart; its provider cannot resume it');
        } else if (cut) {
          try {
            await post(session, 'resume');
          } catch (error) {
            if (cutOff[key] + 1 < MAX_RESUME_TRIES) retry[key] = cutOff[key] + 1;
            else say(session, `cut off by a restart; resume failed: ${error.message}`);
            continue;
          }
          await post(session, 'startup-input', { text: RESTART_NOTE, enter: true })
            .then(() => say(session, 'resumed after a restart'), (error) => say(session, `resumed after a restart, but it did not take its prompt: ${error.message}`));
        }
        continue;
      }
      if (down || ['working', 'thinking'].includes(session.state?.execution)) continue;
      const prior = metadata.limits?.[key];
      // One unreadable session must not hold up the others.
      const stop = await limitStop(request, session, at).catch(() => prior && { ...prior, text: '', at });
      if (!stop) continue;
      const limit = prior?.id === stop.id ? { ...prior } : { id: stop.id, until: providerLimitReset(stop.text, stop.at) };
      limits[key] = limit;
      if (limit.done) continue;
      if (at - (limit.until || stop.at) > DAY_MS) limit.done = true; // Long abandoned, not stuck.
      else if (!limit.until) {
        limit.done = true;
        say(session, 'stopped on a usage limit with no readable reset time; not resumed');
      } else if (at >= limit.until + LIMIT_GRACE_MS && session.state?.capabilities?.canSendNow) {
        limit.done = true;
        await post(session, 'input', { text: LIMIT_NOTE, enter: true, source: 'upkeep' })
          .then(() => say(session, 'resumed after its usage limit reset'), (error) => say(session, `usage limit reset, but resuming failed: ${error.message}`));
      }
    }
    restartHandled = true;
    // The prompts are sent, so a queue error must not lose this run's state: its lines go out with the next run.
    const unsent = await report('upkeep:resume', 'Resumed sessions', lines, { append: true }).then(() => [], () => lines);
    return { action: lines.length ? 'resumed' : 'checked', metadata: { checkedAt: at, unsent, limits, cutOff: retry,
      working: sessions.filter(({ state }) => !isTerminalSessionState(state) && ['working', 'thinking'].includes(state?.execution)).map(({ key }) => key) } };
  }

  async function digest(metadata) {
    const at = now();
    const unreadSince = {};
    const prs = new Map();
    const unread = [];
    const repos = [...(await listGithubRepos()).map(({ id }) => ({ name: id, args: ['-R', id] })), ...repoPaths.map((cwd) => ({ name: cwd, args: [], cwd }))];
    for (const { name, args, cwd } of repos) {
      // A repo that could not be read last time is read from where that digest started.
      const since = metadata.unreadSince?.[name] || metadata.digestAt || at - DAY_MS;
      const result = await exec('gh', ['pr', 'list', ...args, '--state', 'merged', '--search', `merged:>=${new Date(since).toISOString().slice(0, 19)}Z`, '--limit', '100',
        '--json', 'number,title,url,mergedAt'], { cwd, timeout: 60_000 }).catch(() => ({ code: 1 }));
      if (result.code !== 0) {
        unread.push(`${name}: merged PRs could not be read`);
        unreadSince[name] = since;
      } else for (const pr of JSON.parse(result.stdout)) {
        if (Date.parse(pr.mergedAt) >= since) prs.set(pr.url, `Merged ${new URL(pr.url).pathname.slice(1).replace('/pull/', '#')}: ${pr.title}`);
      }
    }
    const { deployments = [] } = await request('/api/fleet/deployments');
    const builds = Object.fromEntries([['cadre', await deployedSha()], ...deployments.map((entry) => [entry.deploymentId, entry.latestSnapshot?.buildSha])].filter(([, sha]) => sha));
    const deploys = Object.entries(builds).filter(([name, sha]) => metadata.builds?.[name] && metadata.builds[name] !== sha)
      .map(([name, sha]) => `Deployed ${name}: ${metadata.builds[name].slice(0, 9)} → ${sha.slice(0, 9)}`);
    await report('upkeep:digest', `Landed: ${prs.size} merged, ${deploys.length} deployed`, [...deploys, ...prs.values(), ...unread]);
    return { action: 'digested', metadata: { digestAt: at, unreadSince, builds: { ...metadata.builds, ...builds } }, nextRunAtEpochMs: nextLocalHour(at, config.dailyHour) };
  }

  async function cleanupRepo(repo, sessions, lines) {
    const { baseRef } = await resolveOriginBaseRef(repo);
    const merged = async (ref) => (await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', ref, baseRef])).code === 0;
    // A branch with no commits yet is an ancestor of the base too, so a day-old reflog entry must show it is not new.
    const recent = async (branch) => Number((await git(repo, 'log', '-g', '-1', '--date=unix', '--format=%gd', `refs/heads/${branch}`).catch(() => '')).match(/@\{(\d+)\}$/)?.[1] || 0) * 1000 > now() - DAY_MS;
    const holds = (path, list) => list.some(({ dir }) => `${dir}/`.startsWith(`${path}/`));
    const unmerged = [];
    const inUse = new Set([baseRef.replace(/^origin\//, '')]);
    for (const [index, tree] of (await listWorktrees(repo)).entries()) {
      const path = await realpath(tree.path).catch(() => tree.path);
      if (index === 0 || tree.locked || isLiveFleetCheckout(path) || path.endsWith('-live') || holds(path, sessions.filter(({ down }) => !down))) inUse.add(tree.branch);
      if (!tree.branch && tree.head && !await merged(tree.head)) unmerged.push(`${tree.path} (detached)`);
      if (!tree.branch || inUse.has(tree.branch) || !await merged(`refs/heads/${tree.branch}`) || await recent(tree.branch)) continue;
      const result = holds(path, sessions) ? { reason: 'a stopped session can still resume in it' }
        : await removeAgentSessionWorktree({ repoPath: repo, worktreePath: tree.path, branch: tree.branch, keepUnpushed: true, force: false })
          .catch((error) => ({ reason: `${error.message} ${error.stderr || ''}`.trim() }));
      lines.push(result.removed ? `removed worktree ${tree.path}` : `kept merged worktree ${tree.path}: ${result.reason}`);
    }
    const checkedOut = new Set((await listWorktrees(repo)).map((tree) => tree.branch));
    for (const line of (await git(repo, 'for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads')).split('\n').filter(Boolean)) {
      const [sha, branch] = line.split(' ');
      if (inUse.has(branch)) continue;
      if (!await merged(sha)) unmerged.push(branch);
      else if (!checkedOut.has(branch) && !await recent(branch)) {
        await git(repo, 'update-ref', '-d', `refs/heads/${branch}`, sha);
        lines.push(`removed branch ${branch}`);
      }
    }
    if (unmerged.length) lines.push(`${unmerged.length} unmerged, kept: ${unmerged.join(', ')}`);
  }

  async function cleanup(metadata) {
    // App Server task sessions have no list route.
    const provider = getProtocolSessionProvider('codex-app-server');
    const tasks = provider ? provider.service.list().map(provider.project) : [];
    const sessions = await Promise.all([...await listSessions(), ...tasks].map((session) => ({ ...session, down: isTerminalSessionState(session.state) }))
      .filter(({ workDir, machine, down, canResume }) => workDir && !machine && (!down || canResume))
      .map(async ({ workDir, down }) => ({ dir: await realpath(workDir).catch(() => workDir), down })));
    const lines = [];
    for (const repo of repoPaths) {
      const found = [];
      await cleanupRepo(repo, sessions, found).catch((error) => found.push(`cleanup failed: ${error.message}`));
      lines.push(...found.map((line) => `${repo}: ${line}`));
    }
    const text = lines.join('\n');
    // The same unmerged branches are not news every day.
    if (text !== metadata.report) await report('upkeep:cleanup', 'Merged worktrees and branches', lines);
    return { action: 'cleaned', metadata: { report: text }, nextRunAtEpochMs: nextLocalHour(now(), config.dailyHour) };
  }

  async function disk(metadata) {
    const { bavail, blocks } = await statfs('/');
    const free = (100 * bavail) / blocks;
    if (free >= config.diskMinFreePercent) {
      await report('upkeep:disk', '', []);
      return { action: 'checked', metadata: { warnedAt: 0 } };
    }
    // A dismissed warning comes back a day later if the disk is still low.
    if ((await openItems('upkeep:disk')).length || now() - (metadata.warnedAt || 0) < DAY_MS) return { action: 'low' };
    await report('upkeep:disk', `Root filesystem is ${free.toFixed(1)}% free`, [`Below the ${config.diskMinFreePercent}% limit.`], { priority: 'high' });
    return { action: 'warned', metadata: { warnedAt: now() } };
  }

  const soon = startedAt + 60_000;
  const daily = nextLocalHour(startedAt, config.dailyHour);
  return {
    sched_upkeep_resume: { enabled: config.resumeEnabled, intervalSeconds: config.resumeIntervalSeconds, firstRunAt: soon, prompt: 'Resume sessions cut off by a usage limit or a restart (no agent).', run: resume },
    sched_upkeep_digest: { enabled: config.digestEnabled, intervalSeconds: 86400, daily: true, firstRunAt: daily, prompt: 'Queue a digest of merged PRs and deploys (no agent).', run: digest },
    sched_upkeep_cleanup: { enabled: config.cleanupEnabled, intervalSeconds: 86400, daily: true, firstRunAt: daily, prompt: 'Remove merged worktrees and branches (no agent).', run: cleanup },
    sched_upkeep_disk: { enabled: config.diskEnabled, intervalSeconds: config.diskIntervalSeconds, firstRunAt: soon, prompt: 'Warn when the root filesystem is low (no agent).', run: disk },
  };
}
