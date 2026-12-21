import { realpath, statfs } from 'node:fs/promises';
import { exec } from '../../lib/exec.mjs';
import { isProviderLimit, providerLimitReset } from '../agent/hook-events.mjs';
import { listWorktrees, removeAgentSessionWorktree, resolveOriginBaseRef } from '../fleet/git-worktree.mjs';
import { readHookDerivedState } from '../session-state/providers/hook.mjs';
import { isTerminalSessionState, listEnabledAgentBackendKinds } from './scheduled-agents.mjs';
import { isLiveFleetCheckout } from './skills-upstream.mjs';

const DAY_MS = 86_400_000;
// Claude Code continues by itself at the reset, so give it time to.
const LIMIT_GRACE_MS = 2 * 60_000;
const MAX_RESUME_TRIES = 5;
const LIMIT_NOTE = 'Your provider usage limit has reset. Check what your last turn already did, then continue the task.';
const RESTART_NOTE = 'Cadre or its host restarted during your last turn and cut it off. Check what it already did, then continue the task.';

// Codex and Pi panes have no failed-turn hook; their last error cell is the stop when no later agent cell follows it.
const PANE_ERROR = { codex: /^■ /, pi: /^(?:Error|Retry failed)\b/ };
function paneLimit(kind, content) {
  const lines = String(content || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').map((line) => line.trim());
  const start = lines.findLastIndex((line) => PANE_ERROR[kind].test(line));
  if (start < 0 || lines.slice(start).some((line) => line.startsWith('• '))) return '';
  const end = lines.indexOf('', start);
  const text = lines.slice(start, end < 0 ? undefined : end).join(' ');
  return isProviderLimit(text) ? text : '';
}

// The provider limit that stopped the session's last turn: its text, when, and an id that differs per stop.
async function limitStop(request, { kind, id, workDir, turns }, now) {
  const turn = turns?.at(-1);
  if (isProviderLimit(turn?.error?.message)) return { text: turn.error.message, at: turn.settledAt || now, id: turn.turnId };
  if (!turns && PANE_ERROR[kind]) {
    const text = paneLimit(kind, (await request(`/api/${kind}/sessions/${encodeURIComponent(id)}`)).content);
    return text && { text, at: now, id: text };
  }
  const hook = await readHookDerivedState({ workDir, provider: kind, sessionId: id });
  return hook.activity === 'provider_limit' && { text: hook.detail, at: hook.last_hook_event_at, id: String(hook.last_hook_event_at) };
}

function nextLocalHour(at, hour) {
  const next = new Date(at);
  next.setHours(hour, 0, 0, 0);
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
    const lists = await Promise.all((await listEnabledAgentBackendKinds(request)).map(async (kind) => {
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
    for (const item of open) await request(`/api/command-center/work-queue/${item.id}/dismiss`, { method: 'POST', body: {} });
    if (details.length) {
      await request('/api/command-center/work-queue', { method: 'POST',
        body: { source, title, priority, details: details.join('\n'), options: ['Got it'], allowFreeform: false } });
    }
  }

  const post = ({ kind, id }, action, body = {}) => request(`/api/${kind}/sessions/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });

  async function resume(metadata) {
    const at = now();
    // Another machine's sessions keep their hook state there, and read-only ones take no input.
    const sessions = (await listSessions()).filter((session) => !session.machine && !session.readOnly);
    const lines = [];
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
        const cut = session.turns ? session.turns.at(-1)?.status === 'unknown'
          : (await readHookDerivedState({ workDir: session.workDir, provider: session.kind, sessionId: session.id })).activity !== 'prompt_ready';
        if (limit && !limit.done && limit.until + LIMIT_GRACE_MS > at) {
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
    await report('upkeep:resume', 'Resumed sessions', lines, { append: true });
    return { action: lines.length ? 'resumed' : 'checked', metadata: { limits, cutOff: retry,
      working: sessions.filter(({ state }) => !isTerminalSessionState(state) && ['working', 'thinking'].includes(state?.execution)).map(({ key }) => key) } };
  }

  async function digest(metadata) {
    const at = now();
    const since = metadata.digestAt || at - DAY_MS;
    const prs = new Map();
    const unread = [];
    const repos = [...(await listGithubRepos()).map(({ id }) => ({ name: id, args: ['-R', id] })), ...repoPaths.map((cwd) => ({ name: cwd, args: [], cwd }))];
    for (const { name, args, cwd } of repos) {
      const result = await exec('gh', ['pr', 'list', ...args, '--state', 'merged', '--search', `merged:>=${new Date(since).toISOString().slice(0, 19)}Z`, '--limit', '100',
        '--json', 'number,title,url,mergedAt'], { cwd, timeout: 60_000 }).catch(() => ({ code: 1 }));
      if (result.code !== 0) unread.push(`${name}: merged PRs could not be read`);
      else for (const pr of JSON.parse(result.stdout)) {
        if (Date.parse(pr.mergedAt) >= since) prs.set(pr.url, `Merged ${new URL(pr.url).pathname.slice(1).replace('/pull/', '#')}: ${pr.title}`);
      }
    }
    const { deployments = [] } = await request('/api/fleet/deployments');
    const builds = Object.fromEntries([['cadre', await deployedSha()], ...deployments.map((entry) => [entry.deploymentId, entry.latestSnapshot?.buildSha])].filter(([, sha]) => sha));
    const deploys = Object.entries(builds).filter(([name, sha]) => metadata.builds?.[name] && metadata.builds[name] !== sha)
      .map(([name, sha]) => `Deployed ${name}: ${metadata.builds[name].slice(0, 9)} → ${sha.slice(0, 9)}`);
    await report('upkeep:digest', `Landed: ${prs.size} merged, ${deploys.length} deployed`, [...deploys, ...prs.values(), ...unread]);
    return { action: 'digested', metadata: { digestAt: at, builds: { ...metadata.builds, ...builds } }, nextRunAtEpochMs: nextLocalHour(at, config.dailyHour) };
  }

  async function cleanupRepo(repo, sessionDirs) {
    const { baseRef } = await resolveOriginBaseRef(repo);
    const merged = async (ref) => (await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', ref, baseRef])).code === 0;
    // A branch with no commits yet is an ancestor of the base too, so a day-old reflog entry must show it is not new.
    const recent = async (branch) => Number((await git(repo, 'log', '-g', '-1', '--date=unix', '--format=%gd', `refs/heads/${branch}`).catch(() => '')).match(/@\{(\d+)\}$/)?.[1] || 0) * 1000 > now() - DAY_MS;
    const lines = [];
    const inUse = new Set([baseRef.replace(/^origin\//, '')]);
    for (const [index, tree] of (await listWorktrees(repo)).entries()) {
      const path = await realpath(tree.path).catch(() => tree.path);
      if (index === 0 || tree.locked || isLiveFleetCheckout(path) || path.endsWith('-live') || sessionDirs.some((dir) => `${dir}/`.startsWith(`${path}/`))) inUse.add(tree.branch);
      if (!tree.branch || inUse.has(tree.branch) || !await merged(`refs/heads/${tree.branch}`) || await recent(tree.branch)) continue;
      const result = await removeAgentSessionWorktree({ repoPath: repo, worktreePath: tree.path, branch: tree.branch, keepUnpushed: true });
      lines.push(result.removed ? `removed worktree ${tree.path}` : `kept merged worktree ${tree.path}: ${result.reason}`);
    }
    const checkedOut = new Set((await listWorktrees(repo)).map((tree) => tree.branch));
    const unmerged = [];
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
    return lines;
  }

  async function cleanup(metadata) {
    const running = (await listSessions()).filter((session) => session.workDir && !session.machine && !isTerminalSessionState(session.state));
    const sessionDirs = await Promise.all(running.map(({ workDir }) => realpath(workDir).catch(() => workDir)));
    const lines = [];
    for (const repo of repoPaths) {
      const found = await cleanupRepo(repo, sessionDirs).catch((error) => [`cleanup failed: ${error.message}`]);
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
