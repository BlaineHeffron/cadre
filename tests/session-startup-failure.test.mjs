// Harnesses that die at launch, through the real launch path: real tmux on a private socket and fake CLI binaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const ERROR = 'Error: account/read failed: workspace routing discovery timed out (code -32603)';

test('a session that dies before or during startup is listed as failed, reported to its room and spawner, and no longer relayed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-startup-failure-'));
  const socket = `cadre_startup_${process.pid}_${Date.now()}`;
  const binDir = join(dir, 'bin');
  await mkdir(binDir);
  t.after(async () => {
    await execFileAsync('/usr/bin/tmux', ['-L', socket, 'kill-server']).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(binDir, 'tmux'), `#!/bin/sh\nexec /usr/bin/tmux -L '${socket}' "$@"\n`, { mode: 0o755 });
  // FAKE_EXIT in the workdir picks how the CLI ends: "<delay> <status>".
  await writeFile(join(binDir, 'codex'), `#!/bin/sh
[ -f FAKE_EXIT ] || exit 0
read delay status < FAKE_EXIT
sleep "$delay"
[ "$status" = 0 ] || echo '${ERROR}' >&2
exit "$status"
`, { mode: 0o755 });

  const url = (path) => JSON.stringify(pathToFileURL(resolve(path)).href);
  const script = `
    import { mkdir, open, rm, writeFile } from 'node:fs/promises';
    import { execFileSync } from 'node:child_process';
    import Fastify from ${url('node_modules/fastify/fastify.js')};
    const { createAgentSessionsProvider } = await import(${url('modules/sessions/index.mjs')});
    const { agentBusPlugin } = await import(${url('modules/agent-bus/index.mjs')});
    const { AgentBusStore } = await import(${url('modules/agent-bus/store.mjs')});
    const { TelegramRelayLoop } = await import(${url('modules/telegram/relay.mjs')});
    // Parks the periodic sweep, so the listing below is what runs it.
    const realSetInterval = setInterval;
    globalThis.setInterval = (fn, ms, ...args) => realSetInterval(fn, ms === 15000 ? 3_600_000 : ms, ...args);
    const store = new AgentBusStore();
    const wsManager = { channels: new Map(), broadcast() {}, onChannel() {} };
    const app = Fastify({ logger: false });
    app.decorate('agentBusLifecycle', {});
    // Stands in for the agent credential that makes a session the spawner of another.
    app.addHook('onRequest', async (req) => {
      const sessionId = req.headers['x-test-spawner'];
      if (sessionId) req.duenoAuth = { principal: { type: 'agent', kind: 'codex', sessionId } };
    });
    await app.register(agentBusPlugin, { wsManager, store, managedWorktreeBaseDir: ${JSON.stringify(join(dir, 'worktrees'))} });
    await app.register(createAgentSessionsProvider('codex').plugin, { wsManager });
    // Worktree cleanup asks every provider for its live sessions.
    for (const kind of ['claude', 'pi', 'agy', 'deepseek', 'codex-app-server']) app.get('/api/' + kind + '/sessions', async () => ({ sessions: [] }));
    await app.ready();
    let spawner;
    const create = async (name, exit) => {
      const workDir = ${JSON.stringify(dir)} + '/' + name;
      await mkdir(workDir + '/.git', { recursive: true });
      await writeFile(workDir + '/FAKE_EXIT', exit);
      const response = await app.inject({ method: 'POST', url: '/api/codex/sessions', headers: spawner ? { 'x-test-spawner': spawner } : {},
        payload: { workDir, displayName: name } });
      return { statusCode: response.statusCode, ...response.json() };
    };
    const list = async () => (await app.inject('/api/codex/sessions')).json().sessions;
    spawner = (await create('spawner', '120 0')).id;
    const owner = (await create('owner', '120 0')).id;
    const late = await create('late', '2 1');
    const clean = await create('clean', '2 0');
    const thread = await store.createThread({ title: 'Review', participants: [{ kind: 'codex', sessionId: late.id }, { kind: 'codex', sessionId: 'bbbbbbbb' }],
      createdBy: { kind: 'codex', sessionId: owner } });
    const immediate = await create('immediate', '0 1');
    let sessions = [];
    for (let tries = 0; tries < 100; tries += 1) {
      sessions = await list();
      if (sessions.find((s) => s.id === late.id)?.launchError && sessions.find((s) => s.id === clean.id)?.sessionEnded) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // A room closing right behind the report, as a structured rollback does, still leaves the owner told.
    const closing = await store.createThread({ title: 'Closing', participants: [{ kind: 'codex', sessionId: 'dddddddd' }],
      createdBy: { kind: 'codex', sessionId: owner } });
    const report = app.agentBusLifecycle.sessionFailed({ kind: 'codex', sessionId: 'dddddddd', error: 'boom', attempt: '1' });
    await store.closeThread(closing.id, 'rolled back');
    await report;
    // A session deleted while the sweep is still reading its log is neither listed nor reported.
    const gone = await create('gone', '2 1');
    const goneThread = await store.createThread({ title: 'Gone', participants: [{ kind: 'codex', sessionId: gone.id }],
      createdBy: { kind: 'codex', sessionId: owner } });
    const goneLog = ${JSON.stringify(join(dir, 'state', 'agent_launch_logs'))} + '/codex-' + gone.id + '.log';
    await rm(goneLog);
    execFileSync('mkfifo', [goneLog]);
    // Past the listing cache, so the next listing sweeps.
    await new Promise((resolve) => setTimeout(resolve, 10_500));
    const sweep = list();
    const writer = await open(goneLog, 'w');    const deletion = await app.inject({ method: 'DELETE', url: '/api/codex/sessions/' + gone.id });
    await writer.close();
    const swept = await sweep;
    const after = await list();
    // A collab whose launch fails is rolled back with its worktree; the failure still has to reach its owner.
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd });
    const collabDir = ${JSON.stringify(dir)} + '/collab';
    git(${JSON.stringify(dir)}, 'init', '-q', '--bare', '--initial-branch=main', 'origin.git');
    git(${JSON.stringify(dir)}, 'clone', '-q', 'origin.git', 'collab');
    await mkdir(collabDir + '/.cadre');
    await writeFile(collabDir + '/.cadre/worktree.json', JSON.stringify({ cleanup: 'on-merge' }));
    await writeFile(collabDir + '/FAKE_EXIT', '0 1');
    git(collabDir, 'add', '.');
    git(collabDir, 'commit', '-qm', 'base');
    git(collabDir, 'push', '-q', 'origin', 'HEAD:main');
    const bootstrap = await app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: { 'x-test-spawner': spawner },
      payload: { title: 'Collab', initialTask: 'go', worktree: { repo: collabDir, branch: 'topic', base: 'origin/main' }, participants: [{ kind: 'codex', create: true }, { kind: 'codex', create: true }] } });
    await list();
    const detail = (await app.inject('/api/codex/sessions/' + late.id)).json();
    const warnings = [];
    const stateStore = { load: async () => ({}), get: () => null, set: async () => {}, entries: () => [] };
    const relay = new TelegramRelayLoop({ sender: {}, sentStore: stateStore, bindingStore: stateStore,
      listSessions: async () => sessions, logger: { warn: (line) => warnings.push(line) } });
    await relay.step();
    const snapshot = store.getThread(thread.id);
    console.log('RESULT ' + JSON.stringify({ spawner, owner, gone, goneThread: store.getThread(goneThread.id), deletion: deletion.statusCode, swept, after, closing: closing.id, bootstrap: { statusCode: bootstrap.statusCode, ...bootstrap.json() },
      rooms: store.listThreads().map((t) => store.getThread(t.id)), late, clean, immediate, sessions, detail, warnings,
      messages: snapshot.messages, deliveries: snapshot.deliveries,
    }));
    await app.close();
    process.exit(0);
  `;
  const env = {
    ...process.env,
    HOME: dir, DM_STATE_DIR: join(dir, 'state'), PATH: `${binDir}:/usr/bin:/bin`, CODEX_HOME: join(dir, 'codex-home'),
    CODEX_BIN: join(binDir, 'codex'), CADRE_AGENT_CGROUP_ISOLATION: '0', CADRE_DISABLE_SIDE_EFFECTS: '1',
    AGENT_BUS_MCP_HTTP_HOST: '127.0.0.1', AGENT_BUS_MCP_HTTP_PORT: '1',
    APP_STATE_STORAGE: 'file', CODEX_SESSIONS_STORAGE: 'file', DATABASE_URL: '', LOG_LEVEL: 'error',
  };
  delete env.DUENO_SESSION_WORK_DIR;
  delete env.CADRE_SESSION_WORK_DIR;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script], { cwd: dir, env, timeout: 60_000 });
  const result = JSON.parse(stdout.split('\n').find((line) => line.startsWith('RESULT ')).slice(7));
  const { late, clean, immediate, sessions, detail } = result;
  const listed = (id) => sessions.find((session) => session.id === id);

  assert.equal(late.statusCode, 200, JSON.stringify(late));
  assert.equal(listed(late.id).state.status, 'ended');
  assert.match(listed(late.id).launchError, /status 1:\n[\s\S]*workspace routing discovery timed out/);
  assert.equal(detail.launchError, listed(late.id).launchError);

  assert.equal(immediate.statusCode, 500, JSON.stringify(immediate));
  const failedAtLaunch = sessions.find((session) => session.displayName === 'immediate');
  assert.match(failedAtLaunch.launchError, /workspace routing discovery timed out/);

  assert.equal(listed(clean.id).launchError, '');

  const rooms = (match) => result.rooms.filter(match);
  const spawnerDms = rooms((room) => room.thread.metadata?.dm).flatMap((room) => room.deliveries.map((delivery) => ({
    ...delivery, body: room.messages.find((message) => message.id === delivery.messageId).body })))
    .filter((delivery) => delivery.target.sessionId === result.spawner);
  assert.equal(result.bootstrap.statusCode, 400, JSON.stringify(result.bootstrap));
  const [collab] = rooms((room) => room.thread.title === 'Collab');
  assert.equal(collab.thread.status, 'closed');
  assert.match(collab.messages.find((message) => message.from.sessionId === 'agent-bus').body, /workspace routing discovery timed out/);
  assert.equal(result.bootstrap.worktree.removed, true, JSON.stringify(result.bootstrap.worktree));
  const toOwner = rooms((room) => room.thread.metadata?.dm).flatMap((room) => room.deliveries.map((delivery) => ({
    ...delivery, body: room.messages.find((message) => message.id === delivery.messageId).body })))
    .filter((delivery) => delivery.target.sessionId === result.owner && delivery.status !== 'failed');
  assert.ok(toOwner.some((delivery) => delivery.body.includes('dddddddd')), JSON.stringify(toOwner));
  assert.ok(toOwner.some((delivery) => delivery.body.includes(late.id)));

  assert.equal(result.deletion, 200);
  assert.ok(Array.isArray(result.swept));
  assert.equal(result.after.some((session) => session.id === result.gone.id), false);
  assert.deepEqual(result.goneThread.messages.filter((message) => /failed\./.test(message.body)), []);

  const failedInCollab = collab.thread.participants[0].sessionId;
  // The late death, the plain spawn and the collab each reach the spawner, and survive the room closing.
  for (const id of [failedAtLaunch.id, failedInCollab]) {
    assert.ok(spawnerDms.some((delivery) => delivery.body.includes(id) && delivery.status !== 'failed'), id);
  }

  const notices = result.messages.filter((message) => message.from.kind === 'system');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].type, 'result');
  assert.match(notices[0].body, /workspace routing discovery timed out/);
  assert.deepEqual(result.deliveries.map((delivery) => delivery.target.sessionId).sort(), ['bbbbbbbb']);
  // The spawner is not in the room, so it hears by DM.
  assert.ok(spawnerDms.some((delivery) => delivery.body.includes(late.id)));

  assert.deepEqual(result.warnings.filter((line) => line.includes(late.id) || line.includes(failedAtLaunch.id)), []);
});
