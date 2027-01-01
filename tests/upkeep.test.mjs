import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { config as appConfig } from '../config.mjs';
import { providerLimitReset, recordHookPayload } from '../modules/agent/hook-events.mjs';
import { registerProtocolSessionProvider } from '../modules/sessions/protocol-session-registry.mjs';
import { buildInProcessFastifyRequest } from '../modules/agent-bus/in-process-mcp.mjs';
import { commandCenterAIPlugin, dismissHumanQueueItem, serializeWorkQueue } from '../modules/integrations/command-center-ai.mjs';
import { buildScheduledAgentStore } from '../modules/integrations/scheduled-agents.mjs';
import { scheduledAgentsPlugin } from '../modules/integrations/scheduled-agents-plugin.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const idle = { status: 'ready', lifecycle: 'running', execution: 'idle', capabilities: { canSendNow: true } };
const working = { status: 'working', lifecycle: 'running', execution: 'working', capabilities: { canSendNow: false } };
const ended = { status: 'ended', lifecycle: 'missing', execution: 'unknown', capabilities: { canSendNow: false } };

// The Command Queue is one per process.
afterEach(async () => { for (const { id } of (await serializeWorkQueue()).items) await dismissHumanQueueItem(id); });

function stateStore() {
  let saved = null;
  return { load: async () => saved, save: async (data) => { saved = structuredClone(data); } };
}

const hookEvent = (provider, id, workDir, event, logOnly = false) => recordHookPayload({ session_id: id, cwd: workDir, ...event }, { provider, duenoSessionId: id, workDir, logOnly });

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-upkeep-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The real pump, store and Command Queue; only the provider session routes are stand-ins.
async function start(t, { upkeep = {}, sessions = [], state = stateStore(), at = Date.now(), pump = true, repoPaths = {}, deployments = [], stale = '', ...opts } = {}) {
  const clock = { at };
  const posts = [];
  const failing = new Set();
  const store = buildScheduledAgentStore({ stateStore: state, now: () => clock.at });
  const app = Fastify();
  // agy is switched off in Settings, which does not stop its sessions.
  app.get('/api/agents/providers', async () => ({ providers: ['claude', 'codex', 'pi', 'agy', 'deepseek'].map((backendType) => ({ backendType, enabled: backendType !== 'agy' })) }));
  app.get('/api/fleet/deployments', async () => ({ deployments }));
  app.get('/api/:kind/sessions', async (req) => ({ stale: req.params.kind === stale, sessions: sessions.filter((session) => session.kind === req.params.kind) }));
  app.get('/api/:kind/sessions/:id', async (req, reply) => sessions.find((session) => session.id === req.params.id && !session.unreadable) || reply.code(500).send({ error: 'pane is gone' }));
  app.post('/api/:kind/sessions/:id/:action', async (req, reply) => {
    const { id, action } = req.params;
    if (failing.has(id)) return reply.code(503).send({ error: 'MCP listener is not up' });
    posts.push([id, action, req.body?.text || '', clock.at]);
    return { ok: true };
  });
  app.addHook('onRequest', async (req, reply) => { if (failing.has('queue') && req.method === 'POST' && req.url.endsWith('/work-queue')) return reply.code(503).send({ error: 'queue is down' }); });
  await app.register(commandCenterAIPlugin, {});
  await app.register(scheduledAgentsPlugin, {
    store,
    config: { enabled: pump, tickIntervalSec: 60 },
    rootConfig: { ...appConfig, upkeep: { ...appConfig.upkeep, diskEnabled: false, ...upkeep }, fleet: { repoPaths }, githubAgents: { repoPaths: {} }, fleetHygiene: { repoPaths: {} } },
    now: () => clock.at,
    request: buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) }),
    ...opts,
  });
  await app.ready();
  t.after(() => app.close());
  const queue = async (source) => (await app.inject('/api/command-center/work-queue?status=open')).json().items.filter((item) => item.source === source);
  return { app, posts, failing, queue,
    step: async (when) => { clock.at = when; return (await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json(); },
    task: (id) => store.get(id) };
}

test('reset times are read from durations and from clock times with a date and zone', () => {
  const at = Date.parse('2026-12-21T18:30:00Z'); // 1:30pm in New York
  const iso = (text) => { const reset = providerLimitReset(text, at); return reset && new Date(reset).toISOString(); };
  assert.equal(iso('Individual quota reached. Resets in 1h30m.'), '2026-12-21T20:00:00.000Z');
  assert.equal(iso("You've hit your limit · resets 3pm (America/New_York)"), '2026-12-21T20:00:00.000Z');
  assert.equal(iso("You've hit your session limit · resets 4:10pm (UTC)"), '2026-12-22T16:10:00.000Z');
  assert.equal(iso('resets 12am (UTC)'), '2026-12-22T00:00:00.000Z');
  assert.equal(iso('resets Dec 24 at 3pm (America/New_York)'), '2026-12-24T20:00:00.000Z');
  assert.equal(iso('resets Jan 2, 9am (UTC)'), '2027-01-02T09:00:00.000Z');
  assert.equal(new Date(providerLimitReset('or try again at Dec 24th, 2026 9:01 PM.', at)).toLocaleString('en-US'), '12/24/2026, 9:01:00 PM');
  assert.equal(iso('You have run out of credits.'), 0);
  assert.equal(iso('resets 3pm (Not/A_Zone)'), 0);
});

test('each provider resumes once after its own reset, never before, and the queue gets one line per session', async (t) => {
  const workDir = await tempDir(t);
  await mkdir(join(workDir, '.git'));
  const at = Date.now();
  const hookStop = (provider, id, error, message) => recordHookPayload({ session_id: id, cwd: workDir, hook_event_name: 'StopFailure', error, last_assistant_message: message }, { provider, duenoSessionId: id, workDir });
  await hookStop('claude', 'c1', 'rate_limit', "You've hit your limit · resets 3pm (America/New_York)");
  await hookStop('agy', 'a1', 'RESOURCE_EXHAUSTED (code 429)', 'Individual quota reached. Resets in 37m47s.');
  await hookStop('claude', 'c-unread', 'billing_error', 'Your credit balance is too low');
  // Pi and Codex write only the hook log.
  const piTurn = (id, event) => hookEvent('pi', id, workDir, event, true);
  const prompted = { hook_event_name: 'UserPromptSubmit', prompt: 'go' };
  const stopped = { hook_event_name: 'Stop', last_assistant_message: 'All done.' };
  const piLimit = { hook_event_name: 'StopFailure', error: '429 usage limit reached, resets in 5h' };
  for (const [id, ...events] of [['p1', prompted, piLimit], ['p-ok', prompted, piLimit, prompted, stopped]]) for (const event of events) await piTurn(id, event);
  const pane = await readFile('tests/fixtures/session-state/panes/codex-selection-model-switch.pane', 'utf8');
  const turn = (message) => [{ turnId: 't1', status: 'settled', settledAt: at, error: { message } }];
  const session = (kind, id, extra = {}) => ({ kind, id, displayName: id, workDir, state: idle, ...extra });
  const sessions = [
    session('codex', 'x-gone', { unreadable: true }), session('claude', 'c1'), session('claude', 'c-unread'), session('agy', 'a1'),
    session('codex', 'x-tmux', { content: pane }),
    session('codex', 'x-talk', { content: `${pane}\n• The usage limit error above is old; done.\n` }),
    session('codex', 'x-server', { turns: turn("You've hit your usage limit. Try again in a while; resets in 3h.") }),
    session('pi', 'p1'),
    session('pi', 'p-ok'),
    session('claude', 'c-server', { turns: turn("You've hit your session limit · resets 4:10pm (UTC)") }),
    session('deepseek', 'd1', { turns: turn('HTTP 429 rate limit, resets in 7h') }),
    session('deepseek', 'd-remote', { machine: 'worker', turns: turn('HTTP 429 rate limit, resets in 7h') }),
  ];
  const { step, posts, queue } = await start(t, { upkeep: { resumeEnabled: true }, sessions, at });
  const first = at + MINUTE;
  await step(first);
  assert.deepEqual(posts, []);
  const resets = { c1: providerLimitReset('resets 3pm (America/New_York)', at), a1: at + 37 * MINUTE + 47_000,
    'c-server': providerLimitReset('resets 4:10pm (UTC)', at), 'x-tmux': providerLimitReset('try again at 11:31 PM.', first), 'x-server': at + 3 * HOUR, p1: at + 5 * HOUR, d1: at + 7 * HOUR };
  const steps = Object.values(resets).flatMap((reset) => [reset - 30_000, reset + 4 * MINUTE]).filter((when) => when > first);
  for (const when of steps.sort((a, b) => a - b)) await step(when);
  for (const [id, action, text, sentAt] of posts) {
    assert.equal(action, 'input');
    assert.match(text, /limit has reset/);
    assert.ok(sentAt > resets[id] && sentAt <= resets[id] + 4 * MINUTE, `${id} was resumed ${(sentAt - resets[id]) / MINUTE} minutes after its reset`);
  }
  // The prompted turns run and finish with the old error still on screen: that is not a new stop.
  const again = sessions.filter(({ id }) => ['p1', 'x-tmux'].includes(id));
  for (const entry of again) entry.state = working;
  await piTurn('p1', prompted);
  await step(at + 25 * HOUR);
  await piTurn('p1', stopped);
  for (const entry of again) Object.assign(entry, { state: idle, content: `${pane}\n• All done.\n` });
  await step(at + 26 * HOUR);
  await step(at + 33 * HOUR);
  await step(at + 52 * HOUR);
  assert.deepEqual(posts.map(([id]) => id).sort(), Object.keys(resets).sort());
  const [item, ...others] = await queue('upkeep:resume');
  assert.equal(others.length, 0);
  assert.equal(item.priority, 'low');
  const lines = item.details.split('\n');
  assert.equal(lines.length, 8);
  assert.equal(lines.filter((line) => /c-unread.*no readable reset time; not resumed/.test(line)).length, 1);
  for (const id of Object.keys(resets)) assert.equal(lines.filter((line) => line.startsWith(`${id} (`)).length, 1, id);
});

test('sessions that were working before a restart are resumed; finished, live and unresumable ones are not', async (t) => {
  const workDir = await tempDir(t);
  await mkdir(join(workDir, '.git'));
  const state = stateStore();
  const at = Date.now() - HOUR; // Hook events are stamped with the real time, after the first run.
  const stop = { hook_event_name: 'Stop', last_assistant_message: 'Done.' };
  const session = (kind, id, extra = {}) => ({ kind, id, workDir, state: working, canResume: true, ...extra });
  const upkeep = { resumeEnabled: true };
  await hookEvent('codex', 'x-tmux', workDir, stop, true); // An earlier turn's: Codex logs nothing when the next one starts.
  const before = await start(t, { upkeep, state, at, sessions: [
    session('claude', 'c-cut'), session('claude', 'c-done'), session('claude', 'c-self'), session('claude', 'c-idle', { state: idle }),
    session('codex', 'x-tmux'), session('codex', 'x-server'), session('pi', 'p-live'), session('agy', 'a-cut'), session('deepseek', 'd-cut'),
    session('claude', 'c-ended'), session('codex', 'x-done'), session('pi', 'p-limit'), session('codex', 'x-limit', { state: idle, turns: [{ turnId: 't1', status: 'settled', settledAt: at, error: { message: 'usage limit, resets in 90m' } }] }),
  ] });
  await before.step(Date.now() + 1);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  await hookEvent('claude', 'c-done', workDir, stop);
  await hookEvent('claude', 'c-ended', workDir, stop);
  await hookEvent('claude', 'c-ended', workDir, { hook_event_name: 'SessionEnd' });
  await hookEvent('codex', 'x-done', workDir, stop, true);
  await hookEvent('pi', 'p-limit', workDir, { hook_event_name: 'StopFailure', error: 'usage limit reached' }, true); // Stopped, but not finished.
  await before.app.close();

  const boot = Date.now() + MINUTE;
  const down = { state: ended };
  const after = await start(t, { upkeep, state, at: boot, sessions: [
    session('claude', 'c-cut', down), session('claude', 'c-done', down), session('claude', 'c-idle', down), session('claude', 'c-ended', down), session('codex', 'x-done', down),
    session('codex', 'x-limit', { ...down, turns: [{ status: 'settled' }] }),
    session('claude', 'c-self', { attempts: [{ startedAt: at }, { startedAt: boot + 1000 }], turns: [{ status: 'inflight' }] }),
    session('codex', 'x-tmux', down), session('codex', 'x-server', { ...down, turns: [{ status: 'unknown' }] }),
    session('pi', 'p-live'), session('pi', 'p-limit', down), session('agy', 'a-cut', down), session('deepseek', 'd-cut', { ...down, canResume: false, turns: [{ status: 'unknown' }] }),
  ] });
  after.failing.add('a-cut').add('queue');
  await after.step(boot + MINUTE);
  assert.equal((await after.queue('upkeep:resume')).length, 0);
  assert.deepEqual(after.posts.map(([id, action]) => `${id} ${action}`), ['c-cut', 'x-tmux', 'x-server', 'p-limit'].flatMap((id) => [`${id} resume`, `${id} startup-input`]));
  assert.match(after.posts[1][2], /restarted during your last turn/);
  // A resume that fails is tried again and lines the queue refused go out later; nothing is resumed twice.
  after.failing.clear();
  await after.step(boot + 2 * MINUTE);
  await after.step(boot + 3 * MINUTE);
  assert.deepEqual(after.posts.slice(8).map(([id, action]) => `${id} ${action}`), ['a-cut resume', 'a-cut startup-input']);
  // The one waiting on a limit when Cadre went down is resumed after its reset.
  await after.step(at + 91 * MINUTE);
  assert.equal(after.posts.length, 10);
  await after.step(at + 93 * MINUTE);
  assert.deepEqual(after.posts.slice(10).map(([id, action]) => `${id} ${action}`), ['x-limit resume', 'x-limit startup-input']);
  const [item] = await after.queue('upkeep:resume');
  assert.deepEqual(item.details.split('\n').sort(), [
    'agy:a-cut (agy:a-cut): resumed after a restart', 'claude:c-cut (claude:c-cut): resumed after a restart', 'claude:c-self (claude:c-self): resumed after a restart',
    'codex:x-limit (codex:x-limit): resumed after a restart', 'codex:x-server (codex:x-server): resumed after a restart', 'codex:x-tmux (codex:x-tmux): resumed after a restart',
    'deepseek:d-cut (deepseek:d-cut): cut off by a restart; its provider cannot resume it', 'pi:p-limit (pi:p-limit): resumed after a restart',
  ]);
});

test('the digest lists merged PRs and deploys, and replaces the previous one', async (t) => {
  const dir = await tempDir(t);
  const at = Date.now();
  const pr = (number, mergedAt) => ({ number, title: `Change ${number}`, url: `https://github.com/acme/app/pull/${number}`, mergedAt: new Date(mergedAt).toISOString() });
  await writeFile(join(dir, 'gh'), `#!/bin/sh\nif [ "$4" = acme/broken ]; then exec cat "${dir}/broken.json"; fi\ncat "${dir}/prs.json"\n`);
  await chmod(join(dir, 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => { process.env.PATH = path; });
  let sha = 'a'.repeat(40);
  const { step, queue, task } = await start(t, { at, upkeep: { digestEnabled: true, dailyHour: 8 }, repoPaths: { app: dir },
    listGithubRepos: async () => [{ id: 'acme/app' }, { id: 'acme/broken' }], deployedSha: async () => sha });
  const firstRun = (await task('sched_upkeep_digest')).nextRunAtEpochMs;
  assert.equal(new Date(firstRun).getHours(), 8);
  await writeFile(join(dir, 'prs.json'), JSON.stringify([pr(1, firstRun - HOUR), pr(2, firstRun - 2 * DAY)]));
  await step(firstRun);
  const [first] = await queue('upkeep:digest');
  assert.equal(first.title, 'Landed: 1 merged, 0 deployed');
  assert.deepEqual([first.priority, first.details], ['low', 'Merged acme/app#1: Change 1\nacme/broken: merged PRs could not be read']);

  const secondRun = (await task('sched_upkeep_digest')).nextRunAtEpochMs;
  assert.equal(new Date(secondRun).getHours(), 8);
  sha = 'b'.repeat(40);
  await writeFile(join(dir, 'prs.json'), JSON.stringify([pr(3, secondRun - HOUR), pr(1, firstRun - HOUR)]));
  // Readable again: what it merged before the first digest is still news.
  await writeFile(join(dir, 'broken.json'), JSON.stringify([{ ...pr(9, firstRun - HOUR), url: 'https://github.com/acme/broken/pull/9' }]));
  await step(secondRun);
  const open = await queue('upkeep:digest');
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].details.split('\n'), ['Deployed cadre: aaaaaaaaa → bbbbbbbbb', 'Merged acme/app#3: Change 3', 'Merged acme/broken#9: Change 9']);
});

test('cleanup removes only merged, clean, unused, day-old worktrees and branches, and reports the rest once', async (t) => {
  const dir = await tempDir(t);
  const repo = mergedRepo(dir, []);
  const old = new Date(Date.now() - 3 * DAY).toISOString();
  const git = (cwd, args, date = old) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  const tree = (name, date) => { git(repo, ['worktree', 'add', '-q', '-b', name, join(dir, name), 'main'], date); return join(dir, name); };
  tree('merged');
  tree('new', new Date().toISOString());
  tree('app-live');
  const used = tree('used');
  const task = tree('task');
  const resumable = tree('resumable');
  const dirty = tree('dirty');
  const detached = join(dir, 'detached');
  git(repo, ['worktree', 'add', '-q', '--detach', detached, 'main']);
  git(detached, ['commit', '-q', '--allow-empty', '-m', 'unmerged detached work']);
  git(repo, ['worktree', 'add', '-q', '--detach', join(dir, 'detached-merged'), 'main']);
  await writeFile(join(dirty, 'notes.txt'), 'unsaved');
  git(tree('ahead'), ['commit', '-q', '--allow-empty', '-m', 'unmerged work']);
  git(repo, ['branch', 'merged-branch']);
  git(repo, ['branch', 'ahead-branch', 'ahead']);
  await mkdir(join(used, 'src'));
  // App Server tasks are listed by their service, not by a session route.
  t.after(registerProtocolSessionProvider('codex-app-server', { service: { list: () => [{ id: 't1', workDir: task }] }, project: (session) => ({ ...session, state: working }) }));
  const { step, queue, task: storedTask } = await start(t, { upkeep: { cleanupEnabled: true }, repoPaths: { repo },
    sessions: [{ kind: 'agy', id: 'a1', workDir: join(used, 'src'), state: working }, { kind: 'claude', id: 'c1', workDir: resumable, state: ended, canResume: true }, { kind: 'codex', id: 'x2', workDir: join(dir, 'merged'), state: ended }] });
  const next = async () => (await storedTask('sched_upkeep_cleanup')).nextRunAtEpochMs;
  await step(await next());
  const branches = git(repo, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']).trim().split('\n');
  assert.equal(existsSync(join(dir, 'merged')), false);
  for (const name of ['app-live', 'new', 'used', 'task', 'resumable', 'dirty', 'ahead', 'detached', 'detached-merged']) assert.equal(existsSync(join(dir, name)), true, name);
  assert.equal(existsSync(join(dirty, 'notes.txt')), true);
  for (const name of ['merged', 'merged-branch']) assert.equal(branches.includes(name), false, name);
  for (const name of ['main', 'app-live', 'used', 'dirty', 'ahead', 'ahead-branch']) assert.equal(branches.includes(name), true, name);
  const [item] = await queue('upkeep:cleanup');
  assert.match(item.details, /removed worktree .*\/merged\n/);
  assert.match(item.details, /kept merged worktree .*\/dirty: uncommitted changes/);
  assert.match(item.details, /kept merged worktree .*\/resumable: a stopped session can still resume in it/);
  assert.match(item.details, /3 unmerged, kept: .*\/detached \(detached\), ahead, ahead-branch/);

  // A day later 'new' has aged; after that nothing changes, so the item is not filed again.
  await step(await next());
  assert.equal(existsSync(join(dir, 'new')), false);
  await step(await next());
  const settled = await queue('upkeep:cleanup');
  await step(await next());
  assert.deepEqual((await queue('upkeep:cleanup')).map(({ id }) => id), settled.map(({ id }) => id));
});

// A repo with an origin and day-old merged worktrees.
function mergedRepo(dir, names) {
  const repo = join(dir, 'repo');
  const date = new Date(Date.now() - 3 * DAY).toISOString();
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  for (const name of names) git('worktree', 'add', '-q', '-b', name, join(dir, name), 'main');
  return repo;
}

for (const ignored of ['local/', 'local/\n.agent_bus/']) test(`cleanup keeps ignored files and never forces a removal, ignoring ${ignored.split('\n').join(' and ')}`, async (t) => {
  const dir = await tempDir(t);
  const repo = mergedRepo(dir, ['plain', 'hooks', 'records', 'bus-notes']);
  await writeFile(join(repo, '.git', 'info', 'exclude'), `${ignored}\n`);
  const put = async (path) => { await mkdir(join(dir, path, '..'), { recursive: true }); await writeFile(join(dir, path), 'data'); };
  const kept = ['records/local/runs/run.json', 'bus-notes/.agent_bus/notes'];
  for (const path of ['hooks/.agent_bus/hooks/events.jsonl', 'hooks/.agent_bus/state/c1.json', 'records/.agent_bus/hooks/events.jsonl', ...kept]) await put(path);
  const trace = join(dir, 'git-trace');
  process.env.GIT_TRACE = trace;
  t.after(() => { delete process.env.GIT_TRACE; });
  const { step, task, queue } = await start(t, { upkeep: { cleanupEnabled: true }, repoPaths: { repo } });
  await step((await task('sched_upkeep_cleanup')).nextRunAtEpochMs);
  for (const name of ['plain', 'hooks']) assert.equal(existsSync(join(dir, name)), false, name);
  for (const path of [...kept, 'records/.agent_bus/hooks/events.jsonl']) assert.equal(await readFile(join(dir, path), 'utf8'), 'data', path);
  const [item] = await queue('upkeep:cleanup');
  assert.match(item.details, /removed worktree .*\/plain\n/);
  assert.match(item.details, /removed worktree .*\/hooks\n/);
  assert.match(item.details, /kept merged worktree .*\/records: ignored files/);
  assert.match(item.details, ignored.includes('.agent_bus') ? /\/bus-notes: ignored files/ : /\/bus-notes: uncommitted changes/);
  const removals = (await readFile(trace, 'utf8')).split('\n').filter((line) => /built-in: git worktree remove/.test(line));
  assert.equal(removals.length, 2);
  for (const line of removals) assert.doesNotMatch(line, /--force|-f\b/);
});

test('a worktree that cannot be removed does not hide or stop the others', async (t) => {
  const dir = await tempDir(t);
  await mkdir(join(dir, 'stuck-parent'));
  const repo = mergedRepo(dir, ['first', 'stuck-parent/stuck', 'last']);
  await chmod(join(dir, 'stuck-parent'), 0o555);
  const { step, task, queue } = await start(t, { upkeep: { cleanupEnabled: true }, repoPaths: { repo } });
  await step((await task('sched_upkeep_cleanup')).nextRunAtEpochMs);
  await chmod(join(dir, 'stuck-parent'), 0o755);
  const [item] = await queue('upkeep:cleanup');
  assert.match(item.details, /removed worktree .*\/first\n/);
  assert.match(item.details, /kept merged worktree .*\/stuck: worktree_remove_failed/);
  assert.match(item.details, /removed worktree .*\/last\n/);
});

test('cleanup deletes nothing when a session list cannot be read', async (t) => {
  const dir = await tempDir(t);
  const repo = mergedRepo(dir, ['merged']);
  const warnings = [];
  const { step, task, queue } = await start(t, { upkeep: { cleanupEnabled: true }, repoPaths: { repo }, log: { warn: (entry) => warnings.push(entry) }, stale: 'deepseek' });
  const summary = await step((await task('sched_upkeep_cleanup')).nextRunAtEpochMs);
  assert.equal(summary.tasks[0].action, 'failed');
  assert.equal(warnings[0].taskId, 'sched_upkeep_cleanup');
  assert.equal((await queue('upkeep:cleanup')).length, 0);
  assert.equal(existsSync(join(dir, 'merged')), true);
});

test('a low disk queues one warning while it is open, again a day after a dismissal, and clears on recovery', async (t) => {
  const at = Date.now();
  const upkeep = { diskEnabled: true, diskIntervalSeconds: 3600, diskMinFreePercent: 100 };
  const { app, step, queue } = await start(t, { at, upkeep });
  const run = (hours) => step(at + MINUTE + hours * HOUR);
  await run(0);
  const [warning] = await queue('upkeep:disk');
  assert.match(warning.title, /^Root filesystem is \d+\.\d% free$/);
  assert.equal(warning.priority, 'high');
  await run(1);
  await run(30);
  assert.deepEqual((await queue('upkeep:disk')).map(({ id }) => id), [warning.id]);
  await app.inject({ method: 'POST', url: `/api/command-center/work-queue/${warning.id}/dismiss` });
  await run(31);
  const again = await queue('upkeep:disk');
  assert.equal(again.length, 1);
  assert.notEqual(again[0].id, warning.id);
  await app.inject({ method: 'POST', url: `/api/command-center/work-queue/${again[0].id}/dismiss` });
  await run(32);
  assert.equal((await queue('upkeep:disk')).length, 0);

  const recovered = await start(t, { at, upkeep: { ...upkeep, diskMinFreePercent: 0 } });
  await app.inject({ method: 'POST', url: '/api/command-center/work-queue', payload: { source: 'upkeep:disk', title: 'Low' } });
  await recovered.step(at + MINUTE);
  assert.equal((await recovered.queue('upkeep:disk')).length, 0);
});

test('only the disk check is on by default; the pump gate, the off switch and a cancel all hold', async (t) => {
  const ids = async (h) => (await h.app.inject('/api/agents/scheduled')).json().tasks.map((task) => task.id).filter((id) => id.startsWith('sched_upkeep_'));
  const state = stateStore();
  const off = await start(t, { upkeep: { diskEnabled: true, diskMinFreePercent: 100 }, pump: false });
  assert.deepEqual(await ids(off), []);
  await off.app.inject({ method: 'POST', url: '/api/agents/scheduled', payload: { id: 'sched_upkeep_disk', workDir: '/tmp', prompt: 'x' } });
  assert.equal((await off.step(Date.now() + HOUR)).tasks[0].action, 'pumpOff');
  assert.deepEqual(await off.queue('upkeep:disk'), []);
  await off.app.close();
  const first = await start(t, { upkeep: appConfig.upkeep, state });
  assert.deepEqual(await ids(first), ['sched_upkeep_disk']);
  await first.app.inject({ method: 'POST', url: '/api/agents/scheduled/sched_upkeep_disk/cancel' });
  await first.app.close();
  const second = await start(t, { upkeep: { ...appConfig.upkeep, digestEnabled: true }, state });
  assert.equal((await second.task('sched_upkeep_disk')).status, 'canceled');
  assert.deepEqual(await ids(second), ['sched_upkeep_digest', 'sched_upkeep_disk']);
  await second.app.close();
  assert.deepEqual(await ids(await start(t, { upkeep: { diskEnabled: false }, state })), []);
});
