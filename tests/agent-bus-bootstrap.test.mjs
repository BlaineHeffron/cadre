import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentBusHarness } from './helpers/agent-bus-test-harness.mjs';
import { renderCollabOnboarding } from '../modules/agent-bus/protocol.mjs';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../lib/exec.mjs';
import { defaultModelForProvider } from '../modules/sessions/models.mjs';
import { waitForStartupPane } from '../modules/agent/startup-input.mjs';
import { createRkbFixture } from './helpers/rkb-fixture.mjs';
import { sendTmuxText } from '../modules/platform/tmux-input.mjs';

async function tmuxFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-startup-pane-'));
  const socket = join(dir, 'tmux');
  const run = (cmd, args, opts) => exec(cmd, ['-S', socket, ...args], opts);
  // Unlink the socket without stat-ing it: Node 22's cached realpathSync reuses the last sync stat, so rm's lstat of a
  // socket makes later ESM imports through a symlinked node_modules load a second, broken fastify instance.
  t.after(async () => { await run('tmux', ['kill-server']); await unlink(socket).catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  return { dir, run };
}

test('startup waits for a real delayed pane before sending text', async (t) => {
  const { run } = await tmuxFixture(t);
  let probes = 0;
  const observe = (cmd, args, opts) => { probes++; return run(cmd, args, opts); };
  const pending = waitForStartupPane(observe, 'delayed', '', { attempts: 30, intervalMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const started = await run('tmux', ['new-session', '-d', '-s', 'delayed', 'cat']);
  assert.equal(started.code, 0, started.stderr);
  await pending;
  assert.ok(probes > 1);
  await sendTmuxText(run, { target: 'delayed', text: 'bootstrap received', delayMs: 0 });
  const pane = await run('tmux', ['capture-pane', '-p', '-t', 'delayed']);
  assert.match(pane.stdout, /bootstrap received/);
});

test('failed real launch closes the room, terminates created peers, and preserves attached sessions', async (t) => {
  const { dir, run } = await tmuxFixture(t);
  const log = join(dir, 'launch.log');
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  await run('tmux', ['new-session', '-d', '-s', 'attached', 'cat']);
  h.createResponders.codex = async () => {
    assert.equal((await run('tmux', ['new-session', '-d', '-s', 'created', 'cat'])).code, 0);
  };
  h.createResponders.claude = async () => {
    assert.equal((await run('tmux', ['new-session', '-d', '-s', 'failed', 'sh', '-c', `echo fixture-launch-error > '${log}'; exit 1`])).code, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    try { await waitForStartupPane(run, 'failed', log, { attempts: 5, intervalMs: 20 }); }
    catch (err) { return { statusCode: 400, body: { error: err.message } }; }
  };
  h.inputResponders.codex = async ({ sessionId, text }) => {
    const target = sessionId === 'codex-1' ? 'attached' : 'created';
    await waitForStartupPane(run, target);
    await sendTmuxText(run, { target, text, delayMs: 0 });
  };
  h.deleteResponders.codex = async () => { await run('tmux', ['kill-session', '-t', 'created']); };
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    participants: [{ kind: 'codex', create: true }, { kind: 'codex', sessionId: 'codex-1', create: false }, { kind: 'claude', create: true }],
  } });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json().error, /Participant claude:/);
  assert.match(response.json().error, /fixture-launch-error/);
  assert.equal(h.store.listThreads().length, 1);
  assert.equal(h.store.listThreads()[0].status, 'closed');
  assert.equal(h.store.getThread(h.store.listThreads()[0].id).deliveries.some((d) => d.status === 'queued'), false);
  assert.deepEqual(h.deletedSessions.codex, [h.createdSessions.codex[0].sessionId]);
  assert.deepEqual(h.deletedSessions.claude, []);
  assert.notEqual((await run('tmux', ['has-session', '-t', 'created'])).code, 0);
  assert.equal((await run('tmux', ['has-session', '-t', 'attached'])).code, 0);
});

test('a stale-room sweep during bootstrap keeps participants still being created', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  h.createResponders.claude = async () => { await h.app.agentBusLifecycle.sweepStaleRooms(); };
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    participants: [{ kind: 'codex', create: true }, { kind: 'claude', create: true }],
  } });
  assert.equal(response.statusCode, 200, response.body);
  const { id } = response.json().thread;
  const claude = { kind: 'claude', sessionId: h.createdSessions.claude[0].sessionId };
  assert.deepEqual(h.store.getThread(id).thread.participants.map((p) => p.kind), ['codex', 'claude']);
  assert.equal(h.store.getThread(id).messages.some((m) => m.from.sessionId === 'agent-bus'), false);

  // A real deletion still leaves every room and tells an owner.
  const owner = { kind: 'codex', sessionId: 'codex-1' };
  const owned = await h.store.createThread({ title: 'owned', createdBy: owner, participants: [owner, claude] });
  h.sessionCatalog.claude.delete(claude.sessionId);
  await h.app.agentBusLifecycle.sweepStaleRooms();
  assert.deepEqual(h.store.getThread(id).thread.participants.map((p) => p.kind), ['codex']);
  assert.deepEqual(h.store.getThread(owned.id).messages.map((m) => m.body),
    [`claude:${claude.sessionId} was deleted before posting a result.`]);
});

test('onboarding without a room channel omits collab workflow and tools', () => {
  const prompt = renderCollabOnboarding({ self: { kind: 'codex', sessionId: 'solo' }, busAvailable: false });
  assert.match(prompt, /This session has no shared room channel/);
  assert.doesNotMatch(prompt, /Workflow:|Coordinator findings|Unless your task says otherwise|room_send|DIRECTOR REPORT/);
});

test('collab onboarding includes the safe-wait rule on one line', () => {
  const prompt = renderCollabOnboarding({ self: { kind: 'codex', sessionId: 'implementer' } });
  assert.ok(prompt.split('\n').includes('Unless your task says otherwise: do not merge or delete the remote branch; the coordinator or operator merges.'));
  assert.ok(prompt.split('\n').includes('Other agents share this machine: wait on or stop your own jobs by exact PID (`wait <pid>`, `kill -0 <pid>`) or your harness\'s background-task tool, never by matching command lines with `pgrep`/`pkill`; wait on a long command with one call and a long timeout, not repeated sleeps.'));
  assert.doesNotMatch(prompt, /p(grep|kill) -f/);
  assert.ok(prompt.includes('To wait on a teammate, end your turn; Cadre delivers room messages when you are idle.'));
  assert.ok(prompt.includes('Use the `dueno` MCP server'));
});

test('a participant with no provider and no ladder still starts Codex', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    participants: [{ kind: '', provider: '', create: true, role: 'reviewer' }, { kind: 'claude', create: true }],
  } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().participants.map((entry) => entry.kind), ['codex', 'claude']);
});

test('a participant prompt profile sets its default model, behind a participant or room model', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const claude = { kind: 'claude', create: true };
  const spawn = async (payload) => {
    const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload });
    assert.equal(response.statusCode, 200, response.body);
  };
  await spawn({ promptProfile: 'coordinator', participants: [claude, { ...claude, model: 'claude-opus-5-5' }, { ...claude, promptProfile: 'research' }, { kind: 'codex', create: true }] });
  await spawn({ promptProfile: 'coordinator', model: 'claude-haiku-5-5', participants: [claude, { kind: 'codex', create: true }] });
  assert.deepEqual(h.createdSessions.claude.map((session) => session.model),
    ['claude-sonnet-5-6', 'claude-opus-5-5', defaultModelForProvider('claude'), 'claude-haiku-5-5']);
  assert.deepEqual(h.createdSessions.codex.map((session) => session.model), [defaultModelForProvider('codex'), defaultModelForProvider('codex')]);
});

test('a DeepSeek participant drops only the default MCP selection and thinking level', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  await h.setProviderPreferences({ claudeEnabled: true, codexEnabled: true, deepseekEnabled: true });
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    thinkingLevel: 'high', participants: [{ kind: 'deepseek', create: true }, { kind: 'deepseek', create: true, mcpProfile: 'dueno', thinkingLevel: 'low' }],
  } });
  assert.equal(response.statusCode, 200, response.body);
  const [plain, chosen] = h.createdSessions.deepseek;
  assert.deepEqual([plain.mcpProfile, plain.mcpServers, plain.thinkingLevel], [undefined, undefined, '']);
  // The launch refuses these, as it did before ladders.
  assert.deepEqual([chosen.mcpProfile, chosen.thinkingLevel], ['dueno', 'low']);
});

test('bootstrap injects simplified room prompts without loop startup metadata', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Collab', initialTask: 'Build it', participants: [
      { kind: 'codex', sessionId: 'codex-1', role: 'implementer' },
      { kind: 'claude', sessionId: 'claude-1', role: 'reviewer' },
    ],
  } });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.equal(body.bootstrapOk, true);
  assert.equal(body.messages.length, 2);
  assert.equal(body.deliveries.every((item) => item.status === 'injected'), true);
  assert.equal('startupMode' in body.thread.metadata, false);
  assert.deepEqual(body.thread.createdBy, { kind: 'operator', sessionId: 'bearer' });
  assert.equal(body.thread.participants.some((item) => item.kind === 'operator'), false);
  const listed = await h.app.inject({
    method: 'GET',
    url: '/api/agent-bus/threads/by-participant?kind=operator&sessionId=bearer&status=all',
    headers: h.authHeaders,
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().threads.some((thread) => thread.id === body.thread.id), true);
  const sent = await h.app.inject({
    method: 'POST', url: '/api/agent-bus/messages', headers: h.authHeaders,
    payload: { threadId: body.thread.id, from: { kind: 'operator', sessionId: 'bearer' }, body: 'coord note' },
  });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.match(h.injected.codex[0], /room_send/);
  assert.match(h.injected.codex[0], /Begin working now/);
  assert.doesNotMatch(h.injected.codex[0], /\back\b|manager.loop|wait for/i);
  for (const prompt of [h.injected.codex[0], h.injected.claude[0]]) {
    assert.match(prompt, /Use your own subagents when they help, at your judgement\./);
    assert.match(prompt, /if you are assigned implementer or reviewer, the implementer writes code and tests; the reviewer blocks on correctness, unnecessary code, and spec gaps: missing Acceptance items, changes outside Scope, or unverified evidence\. Iterate until the reviewer approves/);
    assert.match(prompt, /Coordinator findings go through the reviewer/);
    assert.match(prompt, /implementer acts only on forwarded findings/);
    assert.match(prompt, /Unless your task says otherwise: do not merge or delete the remote branch; the coordinator or operator merges/);
    assert.match(prompt, /in implement\/review collabs, the implementer sends PR, head SHA, and checks to the reviewer with type="message"/);
    assert.match(prompt, /Only the reviewer posts type="result", starting with "DIRECTOR REPORT": PR number, Head: <sha>, changes, spec conformance, test results, and open items/);
    assert.match(prompt, /Without a reviewer or in a single-role room, participants post the same report as type="result" and stop/);
    assert.doesNotMatch(prompt, /Other participants post type=result and stop/);
    assert.match(prompt, /<merged\|ready\|blocked\|needs-decision> · PR #n · <one line>/);
    assert.match(prompt, /The room owner already receives it; do not also DM it to the owner or coordinator\. agent_dm is for things not posted in the room\./);
    assert.match(prompt, /its tool descriptions cover rooms, DMs, paging and ownership/);
    assert.match(prompt, /Reply only if this is new work\. Do not reply to delayed copies or courtesy acks\./);
  }
  assert.match(h.injected.codex[0], /your assigned role is implementer/);
  assert.match(h.injected.claude[0], /your assigned role is reviewer/);
});

test('bootstrap plans all participants before creating any session', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Invalid', participants: [
      { kind: 'codex', create: true },
      { kind: 'missing-provider', create: true },
    ],
  } });
  assert.equal(response.statusCode, 400);
  assert.equal(h.createdSessions.codex.length, 0);
});

test('bootstrap applies Codex plugin selection only to created Codex participants', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const codexPlugins = { add: ['browser@openai-bundled'] };
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Browser collab', codexPlugins, participants: [
      { kind: 'codex', create: true }, { kind: 'claude', create: true },
    ],
  } });

  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(h.createdSessions.codex[0].codexPlugins, codexPlugins);
  assert.equal(Object.hasOwn(h.createdSessions.claude[0], 'codexPlugins'), false);
});

test('bootstrap forwards an explicit sandbox only to Claude and Codex participants and omits it by default', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  await h.setProviderPreferences({ claudeEnabled: true, codexEnabled: true, xaiEnabled: true });
  const bootstrap = (payload) => h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload });
  const pair = [{ kind: 'codex', create: true }, { kind: 'claude', create: true }];

  assert.equal((await bootstrap({ title: 'Default', participants: pair })).statusCode, 200);
  assert.equal(Object.hasOwn(h.createdSessions.codex[0], 'sandbox'), false);
  assert.equal((await bootstrap({ title: 'Sandboxed', sandbox: 'nono', participants: pair })).statusCode, 200);
  assert.deepEqual([h.createdSessions.codex[1].sandbox, h.createdSessions.claude[1].sandbox], ['nono', 'nono']);

  const pi = await bootstrap({ title: 'Pi', sandbox: 'nono', participants: [...pair, { kind: 'xai', model: 'grok-4.3', create: true }] });
  assert.deepEqual([pi.statusCode, pi.json().code], [400, 'sandbox_unsupported']);
  assert.equal(h.createdSessions.codex.length, 2);
});

test('bootstrap forwards each participant codeMode and warns for each that did not start in Code Mode', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const bootstrap = (payload) => h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload });

  const plain = await bootstrap({ title: 'Plain', participants: [{ kind: 'codex', create: true }, { kind: 'claude', create: true }] });
  assert.deepEqual([plain.statusCode, plain.json().warnings], [200, []]);
  assert.equal(Object.hasOwn(h.createdSessions.claude[0], 'codeMode'), false);

  // This fixture Claude backend reports no Code Mode, as a structured Claude session does; Codex never has it.
  const coded = await bootstrap({ title: 'Code Mode', participants: [{ kind: 'codex', create: true, codeMode: true }, { kind: 'claude', create: true, codeMode: true }] });
  assert.equal(coded.statusCode, 200, coded.body);
  assert.equal(h.createdSessions.claude[1].codeMode, true);
  assert.deepEqual(coded.json().warnings.map((warning) => warning.code), ['code_mode_unsupported', 'code_mode_unsupported']);
});

test('bootstrap failure cleans sessions created by the request', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  h.createResponders.claude = () => { throw new Error('create failed'); };
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Cleanup', participants: [
      { kind: 'codex', create: true }, { kind: 'claude', create: true },
    ],
  } });
  assert.equal(response.statusCode, 400);
  assert.deepEqual(h.deletedSessions.codex, [h.createdSessions.codex[0].sessionId]);
  assert.equal(h.store.listThreads().length, 1);
  assert.equal(h.store.listThreads()[0].status, 'closed');
});

test('bootstrap forwards the automated structured-runtime request to created sessions only', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Structured collab', structured: true, participants: [{ kind: 'codex', create: true }, { kind: 'claude', create: true }],
  } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual([h.createdSessions.codex[0].structured, h.createdSessions.claude[0].structured], [true, true]);
  const plain = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload: {
    title: 'Plain collab', participants: [{ kind: 'codex', create: true }, { kind: 'claude', create: true }],
  } });
  assert.equal(plain.statusCode, 200, plain.body);
  assert.equal(Object.hasOwn(h.createdSessions.codex[1], 'structured'), false);
});


test('bootstrap rolls back a backend that ignores its reserved session identity', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  h.createResponders.claude = (body) => { body.sessionId = 'deadbeef'; };
  const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders,
    payload: { participants: [{ kind: 'codex', create: true }, { kind: 'claude', create: true }] } });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json().error, /Participant claude: create ignored reserved sessionId/);
  assert.deepEqual(h.deletedSessions.codex, [h.createdSessions.codex[0].sessionId]);
  assert.deepEqual(h.deletedSessions.claude, ['deadbeef']);
  assert.equal(h.store.listThreads()[0].status, 'closed');
  assert.equal(h.store.getThread(h.store.listThreads()[0].id).deliveries.some((delivery) => delivery.status === 'queued'), false);
});

test('room MCP defaults never give a seat RKB write access, and otherwise combine as before over REST and the spawn tools', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const { config } = await import('../config.mjs');
  const fixture = await createRkbFixture(); t.after(() => fixture.cleanup());
  await fixture.map({});
  const { resolveMcpCapabilities } = await import('../modules/integrations/mcp-capability-resolver.mjs');
  const { buildMonitorMcpServer } = await import('../modules/platform/monitor-mcp.mjs');
  const { rkb, researchWorkbench, mcpCapabilities } = config;
  Object.assign(config, { rkb: fixture.rkb, researchWorkbench: { ...researchWorkbench, paperSearchPath: process.execPath },
    mcpCapabilities: { profiles: { 'custom-write': ['rkb-write'] } } });
  t.after(() => Object.assign(config, { rkb, researchWorkbench, mcpCapabilities }));
  const post = (payload) => h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload });
  const ok = (response) => {
    if (response.statusCode !== 200) throw Object.assign(new Error(response.json().error), { statusCode: response.statusCode, code: response.json().code });
    return response.json();
  };
  let wire;
  const server = buildMonitorMcpServer({ async requestImpl(path, { body } = {}) {
    if (path !== '/api/agent-bus/bootstrap') return {};
    wire = body;
    return ok(await post(body));
  } });
  const viaTool = (name) => async (room, seats) => server.handleToolCall(name, { title: 'Writes', workDir: fixture.root, ...room,
    participants: seats.map((seat, index) => ({ provider: ['claude', 'codex'][index], ...seat })) });
  const viaRest = async (room, seats) => ok(await post({ ...room,
    participants: seats.map((seat, index) => ({ kind: ['claude', 'codex'][index], create: true, ...seat })) }));
  const created = () => [h.createdSessions.claude, h.createdSessions.codex].map((list) => list.length);
  const write = { mcpServers: { add: ['rkb-write'] } };
  const drop = { mcpServers: { remove: ['rkb-write'] } };
  const both = { mcpServers: { add: ['rkb-write'], remove: ['rkb-write'] } }; // The add wins.
  const consent = { code: 'mcp_write_selection_required', statusCode: 400 };
  const last = () => [h.createdSessions.claude.at(-1), h.createdSessions.codex.at(-1)].map((seat) => {
    const { serverIds } = resolveMcpCapabilities({ request: { mcpProfile: seat.mcpProfile, mcpServers: seat.mcpServers }, provider: 'codex', runtime: 'codex' });
    return serverIds.filter((id) => id !== 'dueno');
  });
  for (const spawn of [viaRest, viaTool('spawn_collab_session'), viaTool('spawn_conference_session')]) {
    const tool = spawn !== viaRest;
    const before = created();
    for (const room of [write, both, { mcpProfile: 'papers-rkb-write' }, { mcpProfile: 'custom-write' }]) {
      // Neither silence, another server, an unrelated profile nor the room's own profile is a choice, in either seat.
      for (const seat of [{}, { mcpServers: { add: ['dueno'] } }, { mcpServers: { add: ['paper-search'] } }, { mcpProfile: 'dueno' },
        ...(room.mcpProfile ? [{ mcpProfile: room.mcpProfile }] : [])]) {
        await assert.rejects(spawn(room, [seat, drop]), consent);
        await assert.rejects(spawn(room, [drop, seat]), consent);
      }
    }
    await assert.rejects(spawn({ mcpProfile: 'papers-rkb' }, [write, {}]), /not both/);
    assert.deepEqual(created(), before);

    await spawn({ mcpProfile: 'papers-rkb-write' }, [write, drop]);
    assert.deepEqual(last(), [['paper-search', 'rkb-write'], ['paper-search']]);
    // The room's own removal survives a seat that only adds something else.
    await spawn({ mcpProfile: 'papers-rkb-write', ...drop }, [{ mcpServers: { add: ['dueno'] } }, {}]);
    assert.deepEqual(last(), [['paper-search'], ['paper-search']]);
    await spawn({}, [{ mcpProfile: 'papers-rkb-write' }, {}]);
    assert.deepEqual(last(), [['paper-search', 'rkb-write'], []]);
    await spawn(both, [write, drop]);
    assert.deepEqual(last(), [['rkb-write'], []]);
    // A seat's own, different write profile is a choice, whether the room selects rkb-write by adding it or by profile.
    for (const [room, mcpProfile, servers] of [[write, 'papers-rkb-write', ['paper-search', 'rkb-write']], [write, 'custom-write', ['rkb-write']],
      [both, 'custom-write', ['rkb-write']],
      [{ mcpProfile: 'papers-rkb-write' }, 'custom-write', ['rkb-write']]]) {
      await spawn(room, [drop, { mcpProfile }]);
      assert.deepEqual(last()[1], servers);
      assert.equal(last()[0].includes('rkb-write'), false);
    }
    if (tool) {
      for (const seat of [{}, drop, { mcpServers: { add: ['paper-search'] } }]) {
        await spawn(drop, [seat, {}]);
        assert.deepEqual(wire.participants.map(({ mcpServers }) => mcpServers.remove), [['rkb-write'], ['rkb-write']]);
      }
    }

    // Everything else combines as before, with or without rkb-write in the room's removals: a seat's mcpServers
    // replaces the room's in the tools and adjusts it over REST; a seat's profile keeps the room's mcpServers in the tools only.
    for (const extra of [[], ['rkb-write']]) {
      await spawn({ mcpProfile: 'dueno', mcpServers: { add: ['paper-search'], remove: extra } }, [{ mcpServers: { add: ['dueno'] } }, {}]);
      assert.deepEqual(last(), [tool ? [] : ['paper-search'], ['paper-search']]);
      const research = spawn({ mcpServers: { remove: ['nodus', 'zotero', ...extra] } }, [{ mcpProfile: 'research' }, {}]);
      if (tool) { await research; assert.deepEqual(last(), [['paper-search'], []]); }
      else await assert.rejects(research, /not configured/);
    }
  }
});

test('RKB is selected and removed per collab seat', async (t) => {
  const h = await createAgentBusHarness(); t.after(() => h.cleanup());
  const { config } = await import('../config.mjs');
  const fixture = await createRkbFixture(); t.after(() => fixture.cleanup());
  await fixture.map({});
  const { rkb: previous, researchWorkbench } = config;
  Object.assign(config, { rkb: fixture.rkb, researchWorkbench: { ...researchWorkbench, paperSearchPath: process.execPath } });
  t.after(() => Object.assign(config, { rkb: previous, researchWorkbench }));
  const spawn = (payload) => h.app.inject({ method: 'POST', url: '/api/agent-bus/bootstrap', headers: h.authHeaders, payload });
  const response = await spawn({ mcpServers: { add: ['rkb'] }, participants: [
    { kind: 'claude', create: true }, { kind: 'codex', create: true, mcpServers: { remove: ['rkb'] } },
  ] });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(h.createdSessions.claude[0].mcpServers.add.includes('rkb'), true);
  assert.equal(h.createdSessions.codex[0].mcpServers.add.includes('rkb'), false);

  const combined = await spawn({ mcpProfile: 'papers-rkb', participants: [
    { kind: 'claude', create: true }, { kind: 'codex', create: true, mcpServers: { remove: ['rkb'] } },
  ] });
  assert.equal(combined.statusCode, 200, combined.body);
  const seats = [h.createdSessions.claude[1], h.createdSessions.codex[1]];
  assert.deepEqual(seats.map((seat) => [seat.mcpProfile, seat.mcpServers.remove]), [['papers-rkb', []], ['papers-rkb', ['rkb']]]);

  config.rkb = previous;
  const unconfigured = await spawn({ participants: [{ kind: 'claude', create: true, mcpServers: { add: ['rkb'] } }, { kind: 'codex', create: true }] });
  assert.equal(unconfigured.statusCode, 400);
  assert.match(unconfigured.json().error, /MCP server is not configured: rkb/);
});
