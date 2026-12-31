import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The real tmux plugin runs against a fake tmux binary in an isolated cwd and state dir.
const root = mkdtempSync(join(tmpdir(), 'cadre-hybrid-sessions-'));
const bin = join(root, 'bin');
const workDir = join(root, 'work');
mkdirSync(bin);
mkdirSync(workDir);
writeFileSync(join(bin, 'tmux'), [
  '#!/bin/sh',
  'case "$1" in',
  `  list-sessions) printf 'claude-tmux1\\t1700000000\\t0\\t\\t${workDir}\\n'; cat '${join(root, 'live-tmux')}' 2>/dev/null ;;`,
  // A test may give every pane a live pid; while it does, new sessions are listed as they start.
  `  list-panes) case "$2" in`,
  `    -s) cat '${join(root, 'live-pane')}' 2>/dev/null ;;`,
  `    -t) [ -f '${join(root, 'live-pane')}' ] && echo 0 ;;`,
  `    -a) [ -f '${join(root, 'live-pane')}' ] && cut -f1 '${join(root, 'live-tmux')}' | while read -r name; do printf '%s\\t%s\\n' "$name" ${process.pid}; done ;;`,
  '  esac ;;',
  `  new-session) rm -f '${join(root, 'ended-')}'"$4"; printf '%s' "$9" > '${join(root, 'launch-command')}'; [ -f '${join(root, 'live-pane')}' ] && printf '%s\\t1700000000\\t0\\t\\t%s\\n' "$4" '${workDir}' >> '${join(root, 'live-tmux')}' ;;`,
  // A test may set the pane; each typed prompt is logged after the pane it was typed into, and Enter starts a turn.
  `  capture-pane) cat '${join(root, 'pane')}' 2>/dev/null || printf "> " ;;`,
  `  load-buffer) [ -f '${join(root, 'pane')}' ] && { cat '${join(root, 'pane')}'; cat; } >> '${join(root, 'typed')}' ;;`,
  `  send-keys) [ -f '${join(root, 'pane')}' ] && printf '✶ Cascading… (3s · esc to interrupt)\\n' > '${join(root, 'pane')}' ;;`,
  // A test may mark a session ended until it is started again, so it can be resumed.
  `  has-session) [ -f '${join(root, 'ended-')}'"$3" ] && { echo "can't find session: $3" >&2; exit 1; } ;;`,
  'esac',
  'exit 0',
  '',
].join('\n'));
writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit 1\n');
writeFileSync(join(root, '.claude_sessions.json'), JSON.stringify([{
  id: 'tmux1', tmuxSession: 'claude-tmux1', source: 'dashboard', workDir, created: Date.now(), provider: 'anthropic', runtime: 'claude',
}]));
chmodSync(join(bin, 'tmux'), 0o755);
chmodSync(join(bin, 'pgrep'), 0o755);
const originalCwd = process.cwd();
Object.assign(process.env, {
  HOME: root, PATH: `${bin}:${process.env.PATH}`, DM_STATE_DIR: join(root, 'state'), APP_STATE_STORAGE: 'file',
  CLAUDE_SESSIONS_STORAGE: 'file', DATABASE_URL: '', LOG_LEVEL: 'error',
  AGENT_BUS_STORAGE: 'file', AGENT_BUS_STATE_DIR: join(root, 'agent-bus'), AGENT_BUS_POLL_MS: '20',
});
for (const name of ['DUENO_DEFAULT_AGENT_WORKDIR', 'CADRE_DEFAULT_AGENT_WORKDIR']) delete process.env[name];
process.chdir(root);
after(() => { process.chdir(originalCwd); rmSync(root, { recursive: true, force: true }); });

const { default: Fastify } = await import('fastify');
const { AsyncEventQueue, createBaseCapabilities, createTransportEvent } = await import('../modules/agent/agent-transport.mjs');
const { AgentBusCredentialStore } = await import('../modules/agent-bus/mcp-auth.mjs');
const { claudeSessionsPlugin } = await import('../modules/sessions/claude-sessions.mjs');
const { isStructuredAutomatedSpawnsEnabled } = await import('../modules/sessions/claude-stream-json-sessions.mjs');
const { getProtocolSessionProvider } = await import('../modules/sessions/protocol-session-registry.mjs');
const { buildClaudeStreamJsonArgs } = await import('../modules/agent/claude-stream-json-transport.mjs');
const { agentInterfacePlugin } = await import('../modules/agent/interface.mjs');
const { spawnerMetadata } = await import('../modules/agent-bus/coordinator-policy.mjs');
const { buildAgentBusMcpServer } = await import('../modules/agent-bus/mcp.mjs');
const { buildMonitorMcpServer } = await import('../modules/platform/monitor-mcp.mjs');
const { buildInProcessFastifyRequest } = await import('../modules/agent-bus/in-process-mcp.mjs');
const { createAgentAdapters } = await import('../modules/agent-bus/adapters.mjs');
const { agentBusPlugin } = await import('../modules/agent-bus/index.mjs');
const { codexSessionsPlugin } = await import('../modules/sessions/codex-sessions.mjs');
const { buildSessionDeliveryAuditStore } = await import('../modules/sessions/delivery-audit.mjs');
const { knownSessions, recordHookPayload, recordRuntimeHookEvent, buildHookSessionPaths } = await import('../modules/agent/hook-events.mjs');
const { progressOf } = await import('../modules/agent-bus/stall-watch.mjs');
const { pushPlugin } = await import('../modules/platform/push.mjs');
const { addHumanQueueItem, commandCenterAIPlugin, serializeWorkQueue } = await import('../modules/integrations/command-center-ai.mjs');
const { updateAgentProviderPreferences } = await import('../modules/agent/provider-preferences.mjs');
const { sessionRollup } = await import('../modules/sessions/session-rollup.mjs');

let failStart = () => false;
class FakeTransport {
  constructor() { this.queue = new AsyncEventQueue(); this.prompts = []; }
  emit(type, payload = {}) { this.queue.push(createTransportEvent(type, payload, { attemptId: this.attemptId, provider: 'claude', transport: 'structured' })); }
  async start(spec) {
    if (failStart()) throw new Error('fixture launch failed');
    this.spec = spec;
    this.attemptId = spec.attemptId;
    this.emit('attempt.started', { protocolSessionId: spec.sessionId });
    return { attemptId: spec.attemptId, protocolSessionId: spec.sessionId, negotiated: this.capabilities() };
  }
  async prompt({ turnId, blocks }) {
    this.prompts.push(blocks);
    this.turnId = turnId;
    this.emit('turn.started', { turnId, evidence: { accepted: true, settled: false, quiescent: false } });
    this.emit('usage', { turnId, inputTokens: 1 });
    // Like Claude, a tool call asks the permission prompt tool unless permissions are skipped.
    if (blocks[0]?.text === 'run tests' && !buildClaudeStreamJsonArgs(this.spec).includes('--dangerously-skip-permissions')) {
      this.emit('interaction.requested', {
        interactionId: 'i1', turnId, kind: 'permission',
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        toolCall: { toolCallId: 't1', name: 'Bash', title: 'Bash requires permission', input: { command: 'npm test' } },
      });
      return new Promise(() => {});
    }
    if (blocks[0]?.text.startsWith('long task')) await new Promise((resolve) => { this.finishTurn = resolve; });
    this.emit('message.committed', { turnId, blocks: [{ type: 'text', text: 'Structured reply' }] });
    this.emit('turn.settled', { turnId, stopReason: 'end_turn', evidence: { accepted: true, settled: true, quiescent: true } });
    return { stopReason: 'end_turn' };
  }
  async attach(spec) { this.attached = spec.protocolSessionId; return this.start({ ...spec, sessionId: spec.protocolSessionId }); }
  async cancel() { return { mode: 'best_effort' }; }
  async answerInteraction({ interactionId, optionId }) {
    // Like Claude, an answered permission lets the blocked turn finish.
    const { turnId } = this;
    this.emit('interaction.answered', { interactionId, optionId });
    this.emit('message.committed', { turnId, blocks: [{ type: 'text', text: `Answered ${optionId}` }] });
    this.emit('turn.settled', { turnId, stopReason: 'end_turn', evidence: { accepted: true, settled: true, quiescent: true } });
    return { ok: true };
  }
  events() { return this.queue; }
  snapshot() { return { attemptId: this.attemptId, lifecycle: 'ready' }; }
  capabilities() { return createBaseCapabilities({ protocol: { name: 'claude-stream-json', version: '1' }, sessionOps: { resume: 'supported' } }); }
  async terminate() { this.emit('attempt.exited', { code: 0 }); this.queue.close(); return { ok: true, status: 'terminated', residual: [] }; }
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition timeout');
}

const PRINCIPALS = {
  agent: { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: 'parent-1' } },
  otherAgent: { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: 'parent-2' } },
  ui: { authenticated: true, principal: { type: 'ui', kind: 'dashboard', sessionId: 'browser' } },
  coordinator: {
    authenticated: true, principal: { type: 'service', kind: 'scheduled-agent-pump', sessionId: 'sched-1' },
    coordinatorPolicy: { version: 'coordinator-v1', scheduleId: 'sched-1' },
  },
};

// Each app gets its own session root unless a test restarts onto the same one; earlier apps' sessions would resume.
let apps = 0;
async function buildApp({ agentBus = false, queue = false, sessionRoot = join(root, `structured-${apps += 1}`), mcpDiscovery = async () => ({ authenticated: true }), preferences = {}, sessionDeliveryAuditStore = null, codex = false } = {}) {
  let credentialState = null;
  const credentialStore = new AgentBusCredentialStore({
    mode: 'issue_only',
    store: { mode: 'memory', async load() { return credentialState; }, async save(next) { credentialState = structuredClone(next); }, async close() {} },
  });
  const ws = {
    broadcasts: [], handlers: new Map(), channels: new Map(),
    broadcast(channel, type, data) { this.broadcasts.push({ channel, type, data }); },
    onChannel(prefix, handler) { this.handlers.set(prefix, handler); },
  };
  const transports = [];
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => { req.duenoAuth = PRINCIPALS[req.headers['x-test-principal'] || (req.headers.cookie ? 'ui' : 'agent')]; });
  // As in server.mjs, the session plugins see the bus before it registers.
  if (agentBus) app.decorate('agentBusLifecycle', {});
  const options = {
    wsManager: ws, credentialStore, sessionDeliveryAuditStore,
    sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
    mcpDiscovery,
    e2eEvidence: { proven: true, expectedVersion: 'test' },
    transportFactory() { const transport = new FakeTransport(); transports.push(transport); return transport; },
  };
  await app.register(claudeSessionsPlugin, { ...options, sessionRoot });
  if (codex) await app.register(codexSessionsPlugin, { ...options, sessionRoot: `${sessionRoot}-codex` });
  await app.register(agentInterfacePlugin, {
    idempotencyStore: { async get() { return null; }, async set() {}, async close() {} },
    getPreferences: async () => ({ claudeEnabled: true, codexEnabled: true, piEnabled: true, preferredSingleProvider: 'claude', availableProviders: ['claude', 'codex'], ...preferences }),
  });
  if (agentBus) await app.register(agentBusPlugin, { wsManager: ws, credentialStore, sessionDeliveryAuditStore });
  if (queue) {
    await app.register(pushPlugin, { storeFile: join(root, 'push.json'), subject: 'mailto:test@example.com', send: async () => {} });
    await app.register(commandCenterAIPlugin, { wsManager: ws });
  }
  await app.ready();
  const request = (method, url, { principal, payload } = {}) => app.inject({
    method, url, payload, headers: principal ? { 'x-test-principal': principal } : {},
  });
  // The real MCP tools, calling routes in process as an agent principal.
  const mcp = buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) }) });
  return { app, ws, transports, request, mcp, credentialStore };
}

describe('structured automated spawns', () => {
  it('parses the flag as all kinds or a comma list and defaults off', () => {
    assert.equal(isStructuredAutomatedSpawnsEnabled('claude', ''), false);
    assert.equal(isStructuredAutomatedSpawnsEnabled('claude', '0'), false);
    assert.equal(isStructuredAutomatedSpawnsEnabled('codex', 'true'), true);
    assert.equal(isStructuredAutomatedSpawnsEnabled('codex', 'claude, codex'), true);
    assert.equal(isStructuredAutomatedSpawnsEnabled('codex', 'claude'), false);
  });

  it('refuses a personal agent outside its notes repository on the session, task and interface routes', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, request, transports } = await buildApp();
    try {
      for (const [url, extra] of [['/api/claude/sessions', { structured: true }], ['/api/agents/tasks', { prompt: 'Hi' }], ['/api/agents/sessions', { structured: true }]]) {
        const res = await request('POST', url, { principal: 'ui', payload: { promptProfile: ' personal-agent ', workDir: root, ...extra } });
        assert.equal(res.statusCode, 400, `${url} ${res.body}`);
        assert.match(res.json().error, /personal agent runs only in/);
      }
      assert.equal(transports.length, 0);
    } finally {
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
      await app.close();
    }
  });

  it('keeps every create on tmux while the flag is off', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request } = await buildApp();
    try {
      const res = await request('POST', '/api/claude/sessions', { payload: { structured: true } });
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /^Session create requires/);
      assert.equal(getProtocolSessionProvider('claude'), null);
    } finally { await app.close(); }
  });

  it('serves automated creates on the structured runtime beside tmux sessions when the flag is on', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, ws, transports, request, mcp } = await buildApp();
    try {
      // Human and coordinator-authority creates stay on tmux; only an automated create reaches structured.
      for (const [principal, error] of [['ui', /^Session create requires/], ['coordinator', /^Session create requires/], ['agent', /^workDir is required for Claude sessions/]]) {
        const res = await request('POST', '/api/claude/sessions', { principal, payload: { structured: true } });
        assert.equal(res.statusCode, 400, `${principal} ${res.body}`);
        assert.match(res.json().error, error, principal);
      }
      const unknownSkill = await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, skills: ['missing-skill'] } });
      assert.equal(unknownSkill.json().code, 'launch_skill_unknown');
      const sandboxed = await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, sandbox: 'nono' } });
      assert.deepEqual([sandboxed.statusCode, sandboxed.json().code], [400, 'sandbox_unsupported']);
      assert.equal(transports.length, 0);

      const created = await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'hello' } });
      assert.equal(created.statusCode, 200, created.body);
      const session = created.json();
      assert.deepEqual([session.transport, session.initialPromptInjected, session.attachCommand], ['stream-json', true, '']);
      await waitFor(() => transports[0].prompts.length === 1);
      assert.equal(getProtocolSessionProvider('claude').service.get(session.id).id, session.id);

      const listed = (await request('GET', '/api/claude/sessions')).json().sessions;
      assert.deepEqual(listed.map((entry) => entry.id).sort(), [session.id, 'tmux1'].sort());
      const structuredDetail = (await request('GET', `/api/claude/sessions/${session.id}`)).json();
      const tmuxDetail = (await request('GET', '/api/claude/sessions/tmux1')).json();
      assert.deepEqual([structuredDetail.transport, tmuxDetail.transport], ['stream-json', undefined]);
      assert.equal(tmuxDetail.tmuxSession, 'claude-tmux1');
      const events = await request('GET', `/api/claude/sessions/${session.id}/events`);
      assert.equal(events.statusCode, 200);

      // A structured session is sendable through the shared input route used by rooms and loops.
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${session.id}`)).json().state.capabilities.canSendNow === true);
      const sent = await request('POST', `/api/claude/sessions/${session.id}/input`, { payload: { text: 'next', source: 'agent_bus' } });
      assert.equal(sent.statusCode, 200, sent.body);
      await waitFor(() => transports[0].prompts.length === 2);

      // The tmux pane stream ignores structured ids; tmux list broadcasts keep structured sessions.
      const client = { readyState: 1, send() {} };
      for (const id of [session.id, 'tmux1']) {
        ws.channels.set(`claude:session:${id}`, new Set([client]));
        ws.handlers.get('claude')(client, `claude:session:${id}`, { action: 'subscribe' });
      }
      await waitFor(() => ws.broadcasts.some((entry) => entry.channel === 'claude:session:tmux1' && entry.type === 'content'));
      assert.equal(ws.broadcasts.some((entry) => entry.channel === `claude:session:${session.id}` && 'attention' in entry.data), false);
      const listIds = () => ws.broadcasts.filter((entry) => entry.channel === 'claude:sessions').at(-1)?.data.sessions.map((item) => item.id).sort();
      const renamed = await request('PUT', '/api/claude/sessions/tmux1', { payload: { displayName: 'Human pane' } });
      assert.equal(renamed.statusCode, 200, renamed.body);
      await waitFor(() => listIds()?.length === 2);
      assert.deepEqual(listIds(), [session.id, 'tmux1'].sort());

      // monitor_terminate_session and the agent-bus adapter accept only terminated/already_gone.
      const terminated = await mcp.handleToolCall('monitor_terminate_session', { session_id: session.id });
      assert.deepEqual(terminated, { session_id: session.id, status: 'terminated' });
      assert.equal(getProtocolSessionProvider('claude').service.get(session.id), null);
      await waitFor(() => listIds()?.length === 1);
      assert.deepEqual(listIds(), ['tmux1']);
      // A deleted structured id stays structured: 404 rather than a tmux fallthrough.
      const gone = await request('GET', `/api/claude/sessions/${session.id}`);
      assert.deepEqual([gone.statusCode, gone.json().code], [404, 'session_not_found']);

      const roomWorker = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir } })).json();
      const adapterResult = await createAgentAdapters().claude.deleteSession(app, roomWorker.id);
      assert.deepEqual([adapterResult.ok, adapterResult.status], [true, 'terminated']);
      // No merged list ever dropped the tmux session, even before tmux first broadcast.
      assert.equal(ws.broadcasts.filter((entry) => entry.channel === 'claude:sessions')
        .every((entry) => entry.data.sessions.some((item) => item.id === 'tmux1')), true);
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('holds a room message to a busy structured participant and delivers it when the turn ends', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request } = await buildApp({ agentBus: true });
    try {
      const { id } = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir } })).json();
      await request('POST', `/api/claude/sessions/${id}/input`, { payload: { text: 'long task', source: 'agent_bus' } });
      await waitFor(() => transports[0].finishTurn);
      const created = await request('POST', '/api/agent-bus/threads', { principal: 'ui', payload: {
        title: 'busy', participants: [{ kind: 'claude', sessionId: 'tmux1' }, { kind: 'claude', sessionId: id }] } });
      assert.equal(created.statusCode, 200, created.body);
      const threadId = created.json().thread.id;
      const sent = await request('POST', '/api/agent-bus/messages', { principal: 'ui', payload: {
        threadId, from: { kind: 'claude', sessionId: 'tmux1' }, targets: [{ kind: 'claude', sessionId: id }], body: 'mid-turn note' } });
      assert.equal(sent.statusCode, 200, sent.body);
      const delivery = async () => (await request('GET', `/api/agent-bus/threads/${threadId}`, { principal: 'ui' })).json().deliveries[0];
      assert.deepEqual([(await delivery()).status, (await delivery()).holdReason], ['queued', 'target_busy']);

      transports[0].finishTurn();
      await waitFor(async () => (await delivery()).status === 'injected');
      assert.match(transports[0].prompts[1][0].text, /mid-turn note/);
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('ends the room and terminates the launched participant when a collab participant fails to launch', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp({ agentBus: true });
    failStart = () => transports.length === 2;
    const before = new Set(getProtocolSessionProvider('claude').service.list().map((session) => session.id));
    try {
      await assert.rejects(mcp.handleToolCall('spawn_collab_session', { title: 'doomed', workDir,
        participants: [{ provider: 'claude' }, { provider: 'claude' }] }), /fixture launch failed/);
      const rooms = (await request('GET', '/api/agent-bus/threads?status=all', { principal: 'ui' })).json().threads;
      assert.deepEqual(rooms.filter((room) => room.title === 'doomed').map((room) => room.status), ['closed']);
      // The first participant launched and was deleted; only the failed launch's ended record remains.
      assert.equal(transports.length, 2);
      assert.deepEqual(getProtocolSessionProvider('claude').service.list().filter((session) => !before.has(session.id))
        .map((session) => [session.lifecycle, session.detail]),
        [['ended', 'fixture launch failed']]);
    } finally {
      failStart = () => false;
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('resumes a structured returnResults worker after a Cadre restart and returns each turn once', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const sessionRoot = join(root, 'restart');
    const first = await buildApp({ agentBus: true, sessionRoot });
    let second = null;
    try {
      // The spawner is a structured session too, so it is live to receive results after the restart.
      const parent = (await first.request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'hi' } })).json();
      PRINCIPALS.parent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
      const worker = (await first.request('POST', '/api/claude/sessions', { principal: 'parent', payload: {
        structured: true, workDir, initialPrompt: 'long task', metadata: { returnToSpawner: true } } })).json();
      const ended = (await first.request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'hi' } })).json();
      await waitFor(() => first.transports[1].finishTurn && first.transports[2].prompts.length === 1);
      await getProtocolSessionProvider('claude').service.terminate(ended.id);
      const hook = (payload) => recordHookPayload({ session_id: worker.id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: worker.id, workDir });
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'long task' });
      // A room message sent while the worker is mid-turn is held through the restart.
      const room = await first.request('POST', '/api/agent-bus/threads', { principal: 'ui', payload: {
        title: 'restart', participants: [{ kind: 'claude', sessionId: 'tmux1' }, { kind: 'claude', sessionId: worker.id }] } });
      const threadId = room.json().thread.id;
      await first.request('POST', '/api/agent-bus/messages', { principal: 'ui', payload: {
        threadId, from: { kind: 'claude', sessionId: 'tmux1' }, targets: [{ kind: 'claude', sessionId: worker.id }], body: 'held note' } });
      await first.app.close();

      // The Cadre MCP listener comes up after the app; resumes wait for it, holding the worker's deliveries.
      let listening = false;
      second = await buildApp({ agentBus: true, sessionRoot, mcpDiscovery: async () => {
        if (!listening) throw new Error('connect ECONNREFUSED');
        return { authenticated: true };
      } });
      // Longer than the observer's 2 s recovery grace, so it retries the held delivery while the bus is down.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.deepEqual([second.transports.length, (await second.request('GET', `/api/agent-bus/threads/${threadId}`, { principal: 'ui' })).json().deliveries[0].status],
        [0, 'queued']);
      listening = true;
      const { service } = getProtocolSessionProvider('claude');
      // The cut-off turn is reported to the resumed conversation, then the held message follows.
      const resumedWorker = () => second.transports.find((transport) => transport.attached === worker.id);
      await waitFor(() => resumedWorker()?.prompts.length === 2, 10000);
      // The idle parent resumes without a note; the ended session stays down.
      assert.deepEqual(second.transports.map((transport) => [transport.attached, transport.prompts.length]).sort(),
        [[parent.id, 0], [worker.id, 2]].sort());
      assert.match(resumedWorker().prompts[0][0].text, /^Cadre restarted during your last turn/);
      assert.match(resumedWorker().prompts[1][0].text, /held note/);
      const resumed = service.get(worker.id);
      const before = (await second.request('GET', `/api/claude/sessions/${worker.id}`)).json();
      assert.deepEqual([resumed.workDir, resumed.permissionMode, resumed.metadata.spawnedBy, before.model, resumedWorker().spec.permissionMode],
        [worker.workDir, 'danger-full-access', { kind: 'claude', sessionId: parent.id }, worker.model, 'danger-full-access']);
      assert.deepEqual(resumed.turns.slice(0, 1).map((turn) => turn.status), ['unknown']);
      const endedDetail = (await second.request('GET', `/api/claude/sessions/${ended.id}`)).json();
      assert.deepEqual([endedDetail.sessionEnded, endedDetail.canResume, service.get(ended.id).lifecycle], [true, false, 'ended']);

      // Each resumed turn's Stop returns to the spawner exactly once.
      const results = async () => {
        const threads = (await second.request('GET', '/api/agent-bus/threads', { principal: 'ui' })).json().threads;
        const messages = await Promise.all(threads.map(async (thread) => (await second.request('GET', `/api/agent-bus/threads/${thread.id}`, { principal: 'ui' })).json().messages));
        return messages.flat().filter((message) => message.type === 'result' && message.from.sessionId === worker.id).map((message) => message.body);
      };
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'restart note' });
      await hook({ hook_event_name: 'Stop', last_assistant_message: 'Continued answer' });
      await waitFor(async () => (await results()).length === 1);
      await waitFor(async () => (await second.request('GET', `/api/claude/sessions/${worker.id}`)).json().state.capabilities.canSendNow === true);
      const sent = await second.request('POST', `/api/claude/sessions/${worker.id}/input`, { payload: { text: 'follow-up', source: 'agent_bus' } });
      assert.equal(sent.statusCode, 200, sent.body);
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'follow-up' });
      await hook({ hook_event_name: 'Stop', last_assistant_message: 'Follow-up answer' });
      await waitFor(async () => (await results()).length === 2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(await results(), ['Continued answer', 'Follow-up answer']);
    } finally {
      await (second || first).app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('sends no restart note when the cut-off turn already wrote its Stop, so its result returns once', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const sessionRoot = join(root, 'restart-stopped');
    const first = await buildApp({ agentBus: true, sessionRoot });
    let second = null;
    try {
      const parent = (await first.request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'hi' } })).json();
      PRINCIPALS.parent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
      const worker = (await first.request('POST', '/api/claude/sessions', { principal: 'parent', payload: {
        structured: true, workDir, initialPrompt: 'long task', metadata: { returnToSpawner: true } } })).json();
      await waitFor(() => first.transports[1].finishTurn);
      // Claude ran its Stop hook, but Cadre stopped before the turn's result frame arrived.
      for (const payload of [{ hook_event_name: 'UserPromptSubmit', prompt: 'long task' }, { hook_event_name: 'Stop', last_assistant_message: 'Finished before restart' }]) {
        await recordHookPayload({ session_id: worker.id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: worker.id, workDir });
      }
      await first.app.close();

      second = await buildApp({ agentBus: true, sessionRoot });
      const results = async () => {
        const threads = (await second.request('GET', '/api/agent-bus/threads', { principal: 'ui' })).json().threads;
        const messages = await Promise.all(threads.map(async (thread) => (await second.request('GET', `/api/agent-bus/threads/${thread.id}`, { principal: 'ui' })).json().messages));
        return messages.flat().filter((message) => message.type === 'result' && message.from.sessionId === worker.id).map((message) => message.body);
      };
      await waitFor(async () => (await results()).length === 1);
      await waitFor(async () => (await second.request('GET', `/api/claude/sessions/${worker.id}`)).json().state.capabilities.canSendNow === true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(await results(), ['Finished before restart']);
      assert.deepEqual(second.transports.find((transport) => transport.attached === worker.id).prompts, []);
    } finally {
      await (second || first).app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('lets a spawn_session worker run tools unattended, as tmux does, unless a mode is given', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp();
    try {
      const spawned = await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, displayName: 'worker' });
      const id = spawned.participants[0].session_id;
      assert.equal(transports[0].spec.permissionMode, 'danger-full-access');
      const sent = await request('POST', `/api/claude/sessions/${id}/input`, { payload: { text: 'run tests', source: 'agent_bus' } });
      assert.equal(sent.statusCode, 200, sent.body);
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${id}`)).json().state.capabilities.canSendNow === true);
      assert.deepEqual(getProtocolSessionProvider('claude').service.get(id).interactions, []);

      // An explicit mode wins, so that session asks for tool permission.
      const explicit = await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, permissionMode: 'workspace-write' } });
      assert.equal(transports[1].spec.permissionMode, 'workspace-write');
      await request('POST', `/api/claude/sessions/${explicit.json().id}/input`, { payload: { text: 'run tests', source: 'agent_bus' } });
      await waitFor(() => getProtocolSessionProvider('claude').service.get(explicit.json().id).interactions.length === 1);
      assert.equal(getProtocolSessionProvider('claude').service.get(explicit.json().id).interactions[0].status, 'open');
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('hands a structured worker off through handoff_session, linking both and leaving the source idle', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp();
    try {
      const busy = (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, initialPrompt: 'long task: port the parser' })).participants[0].session_id;
      // Mid-turn: refused, and nothing new starts.
      await waitFor(() => typeof transports[0].finishTurn === 'function');
      await assert.rejects(mcp.handleToolCall('handoff_session', { session_id: busy, provider: 'claude' }), /mid-turn/);
      assert.equal(transports.length, 1);
      transports[0].finishTurn();
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${busy}`)).json().state.status === 'ready');

      const result = await mcp.handleToolCall('handoff_session', { session_id: busy, provider: 'claude', model: 'claude-sonnet-5-5' });
      assert.equal(transports.length, 2);
      const brief = transports[1].prompts[0][0].text;
      assert.match(brief, new RegExp(`^Handoff from Cadre session ${busy} \\(provider claude`));
      assert.match(brief, /## Original task\n\nlong task: port the parser/);
      assert.match(brief, /### Assistant\n\nStructured reply/);
      assert.equal(brief.includes('## Working tree'), false);
      assert.match(brief, /Continue this work from here\. The previous session is paused; verify the working tree before acting\./);
      assert.equal(transports[1].spec.workDir, workDir);
      const source = (await request('GET', `/api/claude/sessions/${busy}`)).json();
      const target = (await request('GET', `/api/claude/sessions/${result.session_id}`)).json();
      assert.equal(target.model, 'claude-sonnet-5-5');
      assert.deepEqual(source.handoffTo, { sessionId: result.session_id, kind: 'claude', provider: 'claude', model: 'claude-sonnet-5-5' });
      assert.equal(target.handoffFrom.sessionId, busy);
      assert.equal(source.state.status, 'ready');
      assert.equal(source.sessionEnded, false);
      assert.deepEqual(source.spawner, { kind: 'claude', sessionId: 'parent-1' });
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('lets an agent hand off only sessions it spawned, and the operator any', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp();
    try {
      // Another agent's worker: parent-1 (the MCP caller here) did not spawn it.
      const foreign = (await request('POST', '/api/claude/sessions', { principal: 'otherAgent', payload: { structured: true, workDir, initialPrompt: 'other work' } })).json().id;
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${foreign}`)).json().state.status === 'ready');
      assert.deepEqual((await request('GET', `/api/claude/sessions/${foreign}`)).json().spawner, { kind: 'claude', sessionId: 'parent-2' });
      await assert.rejects(mcp.handleToolCall('handoff_session', { session_id: foreign, provider: 'claude' }),
        (error) => error.payload?.code === 'handoff_not_owner' && error.statusCode === 403);
      // Nor can it get around the tool through the HTTP route with its own credential.
      const direct = await request('POST', `/api/agents/sessions/${foreign}/handoff`, { payload: { provider: 'claude' } });
      assert.deepEqual([direct.statusCode, direct.json().code], [403, 'handoff_not_owner']);
      assert.equal(transports.length, 1);
      assert.equal((await request('GET', `/api/claude/sessions/${foreign}`)).json().handoffTo, null);

      // The operator's route is not restricted.
      const operator = await request('POST', `/api/agents/sessions/${foreign}/handoff`, { principal: 'ui', payload: { provider: 'claude' } });
      assert.equal(operator.statusCode, 200, operator.body);
      assert.equal((await request('GET', `/api/claude/sessions/${foreign}`)).json().handoffTo.sessionId, operator.json().id);
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('gives spawned agents only the agent-bus tools unless the operator, a coordinator profile or dueno-full launches them', async () => {
    const scopes = (store, id) => Object.values(store.state.credentials)
      .find((record) => record.status === 'active' && record.principal.sessionId === id)?.toolScopes || [];
    const full = (store, id) => scopes(store, id).includes('*');
    for (const structured of [true, false]) {
      if (structured) process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
      else delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
      const { app, request, mcp, credentialStore } = await buildApp();
      try {
        // The tmux path needs a live dueno handshake, so its spawns attach no MCP server; scopes are issued regardless.
        const spawn = async (args) => (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, ...(structured ? {} : { mcpProfile: 'default' }), ...args })).participants[0].session_id;
        const worker = await spawn({});
        assert.equal(full(credentialStore, worker), false);
        assert.ok(scopes(credentialStore, worker).includes('room_send') && !scopes(credentialStore, worker).includes('monitor_terminate_session'));
        if (structured) assert.equal(full(credentialStore, await spawn({ mcpProfile: 'dueno-full' })), true);
        assert.equal(full(credentialStore, await spawn({ promptProfile: 'coordinator' })), true);
        const operator = (await request('POST', '/api/claude/sessions', { principal: 'ui', payload: { workDir } })).json().id;
        assert.equal(full(credentialStore, operator), true);
        if (!structured) {
          // A resume re-issues the credential with the scope stored at launch.
          const stored = JSON.parse(readFileSync(join(root, 'state', 'claude_sessions.json'), 'utf8'));
          assert.equal(stored.find((entry) => entry.id === worker).mcpToolScope, 'bus');
          assert.equal(stored.find((entry) => entry.id === operator).mcpToolScope, undefined);
        }
      } finally {
        await app.close();
        delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
      }
    }
  });

  for (const [runtime, flag] of [['tmux', ''], ['structured', 'claude']]) {
    it(`switches result forwarding on an existing ${runtime} child without restarting it, never returning turns from while it was off`, async () => {
      process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = flag;
      // The spawner is a session the bus can deliver to.
      const defaultAgent = PRINCIPALS.agent;
      // Also the default, for the create the spawn route makes on the caller's behalf.
      PRINCIPALS.agent = PRINCIPALS.parent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: 'tmux1' } };
      const { app, request, transports } = await buildApp({ agentBus: true });
      const as = (principal) => buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({ 'x-test-principal': principal }) }) });
      try {
        // Panes with a live pid, so the bus reads the tmux sessions as running.
        writeFileSync(join(root, 'live-pane'), `${process.pid}\n`);
        const { session_id: id } = (await as('parent').handleToolCall('spawn_session', { provider: 'claude', workDir, mcpProfile: 'default', initialPrompt: 'go' })).participants[0];
        const turn = async (answer) => {
          for (const payload of [{ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, { hook_event_name: 'Stop', last_assistant_message: answer }]) {
            await recordHookPayload({ session_id: id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: id, workDir });
          }
        };
        const returned = async () => {
          const { threads } = (await request('GET', '/api/agent-bus/threads?status=all', { principal: 'ui' })).json();
          const details = await Promise.all(threads.map(async (thread) => (await request('GET', `/api/agent-bus/threads/${thread.id}`, { principal: 'ui' })).json()));
          return details.flatMap((detail) => detail.messages).filter((message) => message.type === 'result' && message.from.sessionId === id).map((message) => message.body);
        };
        const set = (principal, enabled) => as(principal).handleToolCall('set_return_results', { session_id: id, enabled });
        const detail = async () => (await request('GET', `/api/claude/sessions/${id}`, { principal: 'ui' })).json();

        await turn('before');
        // Reading a structured session appends nothing to its journal.
        const written = () => flag && getProtocolSessionProvider('claude').service.get(id).updatedAt;
        await new Promise((resolve) => setTimeout(resolve, 100));
        const unread = written();
        assert.deepEqual(await as('parent').handleToolCall('set_return_results', { session_id: id }), { session_id: id, returnResults: false });
        assert.equal(written(), unread);
        await assert.rejects(as('otherAgent').handleToolCall('set_return_results', { session_id: id }), (error) => error.payload?.code === 'return_results_not_owner');
        await assert.rejects(set('otherAgent', true), (error) => error.payload?.code === 'return_results_not_owner');
        assert.deepEqual(await set('parent', true), { session_id: id, returnResults: true });
        await turn('first on');
        await waitFor(async () => (await returned()).length === 1);

        await assert.rejects(set('otherAgent', false), (error) => error.payload?.code === 'return_results_not_owner');
        await set('parent', false);
        await turn('while off');
        // Back on before the observer need have looked: the off turn still stays put.
        assert.equal((await request('PUT', `/api/claude/sessions/${id}`, { principal: 'ui', payload: { returnResults: true } })).statusCode, 200);
        await turn('on again');
        await waitFor(async () => (await returned()).length === 2);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual((await returned()).sort(), ['first on', 'on again']);
        assert.deepEqual([(await detail()).returnResults, (await detail()).spawner], [true, { kind: 'claude', sessionId: 'tmux1' }]);
        assert.equal(transports.length, flag ? 1 : 0, 'no relaunch');

        // Nobody spawned an operator's session, so there is nobody to forward to.
        const own = await request('PUT', '/api/claude/sessions/tmux1', { principal: 'ui', payload: { returnResults: true } });
        assert.deepEqual([own.statusCode, own.json().code], [409, 'return_results_no_spawner']);
      } finally {
        await app.close();
        PRINCIPALS.agent = defaultAgent;
        delete PRINCIPALS.parent;
        for (const name of ['live-tmux', 'live-pane']) rmSync(join(root, name), { force: true });
        delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
      }
    });
  }

  it('records spawnedBy and the result note on a tmux spawn_session worker only when returnResults is true', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, mcp } = await buildApp();
    try {
      const outcomes = [];
      for (const args of [{}, { returnResults: false }, { returnResults: true }]) {
        const { session_id: id } = (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, initialPrompt: 'go', mcpProfile: 'default', ...args })).participants[0];
        const stored = JSON.parse(readFileSync(join(root, 'state', 'claude_sessions.json'), 'utf8')).find((entry) => entry.id === id);
        const prompt = readFileSync(join(root, 'state', 'initial_prompts', `claude-${id}.txt`), 'utf8');
        if (args.returnResults) {
          assert.match(prompt, /Use your own subagents when they help, at your judgement\./);
          assert.match(prompt, /Reply only if this is new work\. Do not reply to delayed copies or courtesy acks\./);
        }
        outcomes.push([stored.metadata.spawnedBy, prompt.includes('final message of each turn')]);
      }
      assert.deepEqual(outcomes, [[undefined, false], [undefined, false], [{ kind: 'claude', sessionId: 'parent-1' }, true]]);
    } finally { await app.close(); }
  });

  it('records the credential spawner and result note on a structured returnResults worker', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp();
    try {
      const { session_id: id } = (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, initialPrompt: 'go', returnResults: true })).participants[0];
      await waitFor(() => transports[0].prompts.length === 1);
      assert.match(transports[0].prompts[0][0].text, /^go\n\nCadre returns your final message of each turn/);
      // The observer finds spawned children, and their hook logs, through the hook session registry; structured
      // Claude writes those logs with the same fleet hook plugin as tmux.
      const spawned = [...knownSessions()].filter((session) => session.id === id);
      assert.deepEqual(spawned.map((session) => [session.provider, session.metadata.spawnedBy]),
        [['claude', { kind: 'claude', sessionId: 'parent-1' }]]);
      assert.equal(spawned[0].workDir, (await request('GET', `/api/claude/sessions/${id}`)).json().workDir);

      // A caller cannot name its own spawner, and an unopted spawn gets no note.
      const forged = await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'go',
        metadata: { spawnedBy: { kind: 'claude', sessionId: 'victim' } } } });
      await waitFor(() => transports[1]?.prompts.length === 1);
      assert.equal(getProtocolSessionProvider('claude').service.get(forged.json().id).metadata.spawnedBy, undefined);
      assert.equal(transports[1].prompts[0][0].text, 'go');
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('puts a structured permission on the Command Queue once, and answering it resumes the session', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, request } = await buildApp({ queue: true });
    try {
      const block = async () => {
        const { id } = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, permissionMode: 'workspace-write' } })).json();
        await request('POST', `/api/claude/sessions/${id}/input`, { payload: { text: 'run tests', source: 'agent_bus' } });
        return id;
      };
      const items = async (id) => (await request('GET', '/api/command-center/work-queue?status=all', { principal: 'ui' })).json()
        .items.filter((item) => item.sessionId === id);
      const id = await block();
      await waitFor(async () => (await items(id)).length === 1);
      const [item] = await items(id);
      assert.deepEqual([item.status, item.sessionKind, item.sessionInteraction, item.options.map((option) => option.id)],
        ['open', 'claude', { kind: 'permission', fingerprint: 'i1', structured: true }, ['allow_once', 'deny']]);

      const answered = await request('POST', `/api/command-center/work-queue/${item.id}/answer`, { principal: 'ui', payload: { optionId: 'allow_once' } });
      assert.equal(answered.statusCode, 200, answered.body);
      assert.equal(answered.json().status, 'routed');
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${id}`)).json().state.capabilities.canSendNow === true);
      assert.match((await request('GET', `/api/claude/sessions/${id}`)).json().content, /Answered allow_once/);
      assert.deepEqual((await items(id)).map((entry) => entry.status), ['routed']);

      // An interaction answered elsewhere closes its queue item.
      const other = await block();
      await waitFor(async () => (await items(other)).length === 1);
      const direct = await request('POST', `/api/claude/sessions/${other}/interaction`, { principal: 'ui', payload: { optionId: 'deny' } });
      assert.equal(direct.statusCode, 200, direct.body);
      await waitFor(async () => (await items(other))[0].status === 'dismissed');
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('dismisses session-interaction queue items when the session ends, and at startup when it ended while down', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const sessionRoot = join(root, 'queue-restart');
    let { app, request } = await buildApp({ queue: true, sessionRoot });
    const items = async (id) => (await request('GET', '/api/command-center/work-queue?status=all', { principal: 'ui' })).json()
      .items.filter((item) => item.sessionId === id);
    const block = async () => {
      const { id } = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, permissionMode: 'workspace-write' } })).json();
      await request('POST', `/api/claude/sessions/${id}/input`, { payload: { text: 'run tests', source: 'agent_bus' } });
      await waitFor(async () => (await items(id)).length === 1);
      return id;
    };
    try {
      const deleted = await block();
      assert.equal((await request('DELETE', `/api/claude/sessions/${deleted}`, { principal: 'ui' })).statusCode, 200);
      await waitFor(async () => (await items(deleted))[0].status === 'dismissed');

      // A shutdown interrupts a blocked session without closing its item; the next start does (here the session's resume
      // cancels the dead attempt's prompt), and keeps a live session's.
      const interrupted = await block();
      await addHumanQueueItem({ sessionKind: 'claude', sessionId: 'tmux1', question: 'Allow?' }, { sessionInteraction: { kind: 'permission', fingerprint: 'f1' } });
      await app.close();
      assert.equal((await serializeWorkQueue()).items.find((item) => item.sessionId === interrupted).status, 'open');
      ({ app, request } = await buildApp({ queue: true, sessionRoot }));
      await waitFor(async () => (await items(interrupted))[0].status === 'dismissed');
      assert.equal((await items('tmux1'))[0].status, 'open');
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('starts tmux Claude spawns in Code Mode by explicit value over the Settings default, records it, and carries it through handoff', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request, mcp } = await buildApp();
    const stored = (id) => JSON.parse(readFileSync(join(root, 'state', 'claude_sessions.json'), 'utf8')).find((entry) => entry.id === id);
    const spawn = (args = {}) => mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, mcpProfile: 'default', ...args });
    try {
      // Claude's own Code Mode opt-in dialog is pre-answered only by a Code Mode launch.
      const caveatsAccepted = () => {
        const claudeJson = JSON.parse(readFileSync(join(root, '.claude.json'), 'utf8'));
        return claudeJson.codeModeCaveatsAcceptedV1 === true && claudeJson.codeModeAutoModeCaveatAcceptedV1 === true;
      };
      const results = [await spawn()];
      assert.equal(caveatsAccepted(), false);
      results.push(await spawn({ codeMode: true }));
      assert.equal(caveatsAccepted(), true);
      await updateAgentProviderPreferences({ claudeCodeMode: true });
      results.push(await spawn(), await spawn({ codeMode: false }));
      await updateAgentProviderPreferences({ claudeCodeMode: false });
      const ids = results.map((result) => result.participants[0].session_id);
      assert.deepEqual(ids.map((id) => stored(id).codeMode === true), [false, true, true, false]);
      assert.deepEqual(results.map((result) => result.warnings), [undefined, undefined, undefined, undefined]);

      const coded = ids[1];
      // Resuming an existing Code Mode session pre-answers the dialog too; resuming any other session does not.
      writeFileSync(join(root, '.claude.json'), '{}');
      const resume = (id) => {
        writeFileSync(join(root, `ended-claude-${id}`), '');
        return request('POST', `/api/claude/sessions/${id}/resume`, { principal: 'ui' });
      };
      const plain = await resume(ids[0]);
      assert.equal(plain.statusCode, 200, plain.body);
      assert.equal(caveatsAccepted(), false);
      const resumed = await resume(coded);
      assert.equal(resumed.statusCode, 200, resumed.body);
      assert.equal(caveatsAccepted(), true);
      assert.equal((await request('GET', `/api/claude/sessions/${coded}`)).json().codeMode, true);
      assert.equal((await request('GET', `/api/claude/sessions/${ids[0]}`)).json().codeMode, false);
      assert.equal((await sessionRollup({ kind: 'claude', sessionId: coded })).codeMode, true);
      assert.equal(Object.hasOwn(await sessionRollup({ kind: 'claude', sessionId: ids[0] }), 'codeMode'), false);

      // The default is off again, so only the carried value can put the handoff target in Code Mode.
      const handoff = await mcp.handleToolCall('handoff_session', { session_id: coded, provider: 'claude' });
      assert.equal(stored(handoff.session_id).codeMode, true);
    } finally { await app.close(); }
  });

  it('delivers a Code Mode initial prompt once, after any relaunch, and pipes it to every other tmux Claude launch', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request } = await buildApp();
    const file = (name) => join(root, name);
    const read = (name) => { try { return readFileSync(file(name), 'utf8'); } catch { return ''; } };
    const relaunching = 'Restarting Claude Code in Code Mode…\n';
    const composer = `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;
    const create = async (payload) => {
      rmSync(file('typed'), { force: true });
      const res = await request('POST', '/api/claude/sessions', { principal: 'ui', payload: { workDir, mcpProfile: 'default', initialPrompt: 'Ship it', ...payload } });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };
    try {
      writeFileSync(file('live-pane'), `${process.pid}\n`);
      for (const relaunch of [true, false]) {
        writeFileSync(file('pane'), relaunch ? relaunching : composer);
        let timer;
        // The relaunched Claude draws its composer later.
        if (relaunch) timer = setTimeout(() => writeFileSync(file('pane'), composer), 1000);
        const created = await create({ codeMode: true }).finally(() => clearTimeout(timer));
        assert.deepEqual([created.initialPromptInjected, created.initialPromptError], [true, null], `relaunch=${relaunch}`);
        assert.equal(read('typed'), `${composer}Ship it`, `typed once, into the composer (relaunch=${relaunch})`);
        assert.doesNotMatch(read('launch-command'), /Ship it|initial_prompts/);
      }

      rmSync(file('pane'));
      const plain = await create({ codeMode: false });
      assert.deepEqual([plain.initialPromptInjected, plain.initialPromptError], [true, null]);
      assert.equal(read('typed'), '');
      const piped = read('launch-command').match(/ < '([^']+)'/)[1];
      assert.equal(readFileSync(piped, 'utf8'), 'Ship it');

      // A pane that never opens is reported, not silent.
      writeFileSync(file('pane'), relaunching);
      rmSync(file('live-pane'));
      const lost = await create({ codeMode: true });
      assert.equal(lost.initialPromptInjected, false);
      assert.match(lost.initialPromptError, /startup pane unavailable/);
      assert.equal(read('typed'), '');
    } finally {
      await app.close();
      for (const name of ['live-tmux', 'live-pane', 'pane', 'typed']) rmSync(file(name), { force: true });
    }
  });

  it('launches a direct tmux create on its prompt profile default unless it names a model', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request } = await buildApp();
    try {
      for (const [payload, model] of [
        [{ promptProfile: 'coordinator' }, 'claude-sonnet-5-6'],
        [{ promptProfile: 'coordinator', model: 'claude-opus-5-5' }, 'claude-opus-5-5'],
        [{}, undefined],
      ]) {
        const created = await request('POST', '/api/claude/sessions', { principal: 'ui', payload: { workDir, mcpProfile: 'default', ...payload } });
        assert.equal(created.statusCode, 200, created.body);
        assert.equal(readFileSync(join(root, 'launch-command'), 'utf8').match(/'--model' '([^']*)'/)?.[1], model);
      }
    } finally { await app.close(); }
  });

  it('restarts a tmux Claude session on the model in the body, and refuses an unknown model before stopping it', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request } = await buildApp();
    try {
      const created = await request('POST', '/api/claude/sessions', { principal: 'ui', payload: { workDir, mcpProfile: 'default', model: 'claude-fable-5-2' } });
      assert.equal(created.statusCode, 200, created.body);
      const { id } = created.json();
      const launch = () => readFileSync(join(root, 'launch-command'), 'utf8');
      assert.match(launch(), /'--model' 'claude-fable-5-2'/);
      const bad = await request('POST', `/api/claude/sessions/${id}/restart`, { principal: 'ui', payload: { model: 'no-such-model' } });
      assert.ok(bad.statusCode >= 400);
      assert.equal(bad.json().stopped, false);
      assert.match(bad.json().error, /^Unsupported Claude model "no-such-model"/);
      assert.match(launch(), /'--model' 'claude-fable-5-2'/);
      writeFileSync(join(root, `ended-claude-${id}`), '');
      const restarted = await request('POST', `/api/claude/sessions/${id}/restart`, { principal: 'ui', payload: { model: 'claude-opus-5-5' } });
      assert.equal(restarted.statusCode, 200, restarted.body);
      assert.match(launch(), /'--resume'/);
      assert.match(launch(), /'--model' 'claude-opus-5-5'/);
      assert.equal((await request('GET', `/api/claude/sessions/${id}`)).json().model, 'claude-opus-5-5');
    } finally { await app.close(); }
  });

  it('warns instead of failing when a structured Claude spawn asks for Code Mode, and spawn_session keeps such a spawn on tmux', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp();
    try {
      const structured = await request('POST', '/api/agents/sessions', { payload: { provider: 'claude', workDir, structured: true, codeMode: true } });
      assert.equal(structured.statusCode, 200, structured.body);
      assert.equal(transports.length, 1);
      assert.deepEqual(structured.json().warnings.map((warning) => warning.code), ['code_mode_unsupported']);

      const spawned = await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, mcpProfile: 'default', codeMode: true });
      assert.equal(transports.length, 1, 'Code Mode needs the terminal, so this spawn is not structured');
      assert.equal(spawned.warnings, undefined);
      const id = spawned.participants[0].session_id;
      assert.equal(JSON.parse(readFileSync(join(root, 'state', 'claude_sessions.json'), 'utf8')).find((entry) => entry.id === id).codeMode, true);
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('returns each turn of a tmux Code Mode returnResults worker to its spawner, as structured spawns do', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request, mcp } = await buildApp({ agentBus: true });
    const defaultAgent = PRINCIPALS.agent;
    try {
      // The spawner is a live structured session, so a result has somewhere to go.
      const parent = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir, initialPrompt: 'hi' } })).json();
      // Nested in-process requests carry no test header, so the default agent principal is the parent here.
      PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
      // Every pane's pid is this live, non-shell test process, which /proc liveness reads as a running agent,
      // and the worker is listed from launch, so it is never seen as exited.
      writeFileSync(join(root, 'live-pane'), `${process.pid}\n`);
      const spawned = await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, mcpProfile: 'default', returnResults: true, codeMode: true });
      const id = spawned.participants[0].session_id;
      assert.equal(transports.length, 1, 'the worker is on tmux');
      const stored = JSON.parse(readFileSync(join(root, 'state', 'claude_sessions.json'), 'utf8')).find((entry) => entry.id === id);
      assert.deepEqual([stored.codeMode, stored.metadata.spawnedBy], [true, { kind: 'claude', sessionId: parent.id }]);

      const hook = (payload) => recordHookPayload({ session_id: id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: id, workDir });
      const results = async () => {
        const threads = (await request('GET', '/api/agent-bus/threads', { principal: 'ui' })).json().threads;
        const messages = await Promise.all(threads.map(async (thread) => (await request('GET', `/api/agent-bus/threads/${thread.id}`, { principal: 'ui' })).json().messages
          .map((message) => ({ ...message, to: thread.participants.map((participant) => participant.sessionId).filter((sessionId) => sessionId !== id) }))));
        return messages.flat().filter((message) => message.type === 'result' && message.from.sessionId === id);
      };
      for (const answer of ['First answer', 'Second answer']) {
        await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
        await hook({ hook_event_name: 'Stop', last_assistant_message: answer });
        await waitFor(async () => (await results()).some((message) => message.body === answer), 10000);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual((await results()).map((message) => [message.body, message.to]),
        [['First answer', [parent.id]], ['Second answer', [parent.id]]]);
    } finally {
      await app.close();
      PRINCIPALS.agent = defaultAgent;
      for (const name of ['live-tmux', 'live-pane']) rmSync(join(root, name), { force: true });
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  // A spawner the bus can deliver to, and a clock the test moves past the stall window.
  async function stallHarness(t) {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude,codex';
    const sessionDeliveryAuditStore = buildSessionDeliveryAuditStore({ storeFile: join(root, `audit-${apps}.json`) });
    const harness = await buildApp({ agentBus: true, codex: true, sessionDeliveryAuditStore });
    const { app, request, transports } = harness;
    const defaultAgent = PRINCIPALS.agent;
    const parent = (await request('POST', '/api/claude/sessions', { principal: 'agent', payload: { structured: true, workDir, initialPrompt: 'hi' } })).json();
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
    const realNow = Date.now.bind(Date);
    let minutes = 0;
    t.mock.method(Date, 'now', () => realNow() + minutes * 60_000);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Transcript times do not follow the mocked clock, so a write still landing at a jump would read as that old.
    const progress = async () => JSON.stringify(await Promise.all([...knownSessions()].map(async (session) => [session.id, await progressOf(session)])));
    const pass = async (advance = 0) => {
      if (advance > 0) await waitFor(async () => { const before = await progress(); await sleep(250); return before === await progress(); });
      minutes += advance;
      await sleep(200);
    };
    // Waits for n reports; on timeout says which session was judged by what time.
    const reported = (n) => waitFor(async () => (await reports()).length === n).catch(async () => {
      const { threads } = (await request('GET', '/api/agent-bus/threads?status=all', { principal: 'ui' })).json();
      const sent = await Promise.all(threads.map(async ({ id }) => (await request('GET', `/api/agent-bus/threads/${id}`, { principal: 'ui' })).json().messages));
      const marks = sent.flat().filter((message) => message.idempotencyKey?.startsWith('stall-watch:') && message.body.includes('Cadre:'));
      assert.fail(`wanted ${n} reports; now ${Date.now()}, progress ${await progress()}, sent ${JSON.stringify(marks.map((message) => [message.idempotencyKey, message.body]))}`);
    });
    // Messages in the parent's own DMs and rooms; earlier tests' sessions report to other parents.
    const heard = async (pattern) => {
      const { threads } = (await request('GET', '/api/agent-bus/threads?status=all', { principal: 'ui' })).json();
      const details = await Promise.all(threads.map(async (thread) => (await request('GET', `/api/agent-bus/threads/${thread.id}`, { principal: 'ui' })).json()));
      return details.filter(({ thread }) => thread.createdBy?.sessionId === parent.id || thread.participants.some((item) => item.sessionId === parent.id))
        .flatMap((detail) => detail.messages).filter((message) => pattern.test(message.body)).map((message) => message.body);
    };
    const reports = () => heard(/^Cadre: .*(stalled|exited|failed)/);
    const spawn = async (args) => (await harness.mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, returnResults: true, ...args })).participants[0].session_id;
    // Claude's CLI reports its own turns through hooks.
    const hook = async (id, answer, prompt = 'work') => {
      for (const payload of [{ hook_event_name: 'UserPromptSubmit', prompt },
        ...(answer ? [{ hook_event_name: 'Stop', last_assistant_message: answer }] : [])]) {
        await recordHookPayload({ session_id: id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: id, workDir });
      }
    };
    // A progress event, waited for until the session's journal has it.
    const recorded = async (transport) => {
      const updated = () => getProtocolSessionProvider('claude').service.get(transport.spec.sessionId)?.updatedAt;
      const before = updated();
      transport.emit('usage', { turnId: transport.turnId, inputTokens: 2 });
      await waitFor(() => updated() !== before);
    };
    const typed = (text) => transports[0].prompts.filter((blocks) => blocks[0].text.includes(text)).length;
    t.after(async () => {
      await app.close();
      PRINCIPALS.agent = defaultAgent;
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    });
    return { ...harness, parent, pass, heard, reports, reported, recorded, spawn, typed, hook };
  }

  it('sends a parent nothing for a finished child and one report for each stall of a stuck one', async (t) => {
    const { request, transports, parent, pass, heard, reports, spawn, typed, hook , recorded } = await stallHarness(t);
    const done = await spawn({ initialPrompt: 'quick task' });
    const stuck = await spawn({ initialPrompt: 'long task' });
    await waitFor(() => transports[2]?.finishTurn);
    await hook(done, 'Child answer');
    await hook(stuck);
    await waitFor(async () => (await heard(/^Child answer$/)).length === 1);

    await pass(20);
    await recorded(transports[2]);
    await pass();
    await pass(20);
    assert.deepEqual(await reports(), []);
    // A state Cadre observed for itself is not the child's progress.
    await recordRuntimeHookEvent({ workDir, provider: 'claude', sessionId: stuck, eventName: 'SessionStateChanged', data: { sessionState: 'working' } });
    // File times do not follow the mocked clock.
    utimesSync((await buildHookSessionPaths({ workDir, provider: 'claude', sessionId: stuck })).eventsPath, new Date(Date.now()), new Date(Date.now()));
    await pass(11);
    const report = `Cadre: claude:${stuck} stalled: no progress for 30 minutes.`;
    await waitFor(async () => (await reports()).length === 1);
    await pass(60);
    assert.deepEqual(await reports(), [report]);
    await waitFor(() => typed(report) === 1);
    assert.equal(typed(`Cadre: claude:${done}`), 0);

    // Follow-up work sent to the finished child is watched again.
    const sent = await request('POST', '/api/agent-bus/dm', { principal: 'ui', payload: {
      from: { kind: 'claude', sessionId: parent.id }, target: { kind: 'claude', sessionId: done }, body: 'one more thing' } });
    assert.equal(sent.statusCode, 200, sent.body);
    await waitFor(() => transports[1].prompts.length === 2);
    // The prompt as the CLI's hook reports it, naming the message.
    await hook(done, 'Second answer', transports[1].prompts[1][0].text);
    await waitFor(async () => (await heard(/^Second answer$/)).length === 1);
    await pass(31);
    assert.deepEqual(await reports(), [report]);
  });

  it('reports a stuck follow-up even when the earlier turn is returned after it was sent', async (t) => {
    const { request, transports, parent, pass, heard, reports, spawn, hook } = await stallHarness(t);
    const child = await spawn({ initialPrompt: 'quick task' });
    const record = (name, extra) => recordHookPayload({ session_id: child, cwd: workDir, hook_event_name: name, ...extra },
      { provider: 'claude', duenoSessionId: child, workDir });
    await waitFor(() => transports[1]?.prompts.length === 1);
    await record('UserPromptSubmit', { prompt: 'first task' });
    const sent = await request('POST', '/api/agent-bus/dm', { principal: 'ui', payload: {
      from: { kind: 'claude', sessionId: parent.id }, target: { kind: 'claude', sessionId: child }, body: 'follow-up' } });
    assert.equal(sent.statusCode, 200, sent.body);
    await waitFor(() => transports[1].prompts.length === 2);
    await record('Stop', { last_assistant_message: 'Old answer' });
    await hook(child, '', transports[1].prompts[1][0].text);
    await waitFor(async () => (await heard(/^Old answer$/)).length === 1);
    await pass(31);
    await waitFor(async () => (await reports()).length === 1);
    assert.deepEqual(await reports(), [`Cadre: claude:${child} stalled: no progress for 30 minutes.`]);
  });

  it('gives a child the full window after its own child answers', async (t) => {
    const { transports, parent, pass, reports, spawn, hook , recorded } = await stallHarness(t);
    const middle = await spawn({ initialPrompt: 'long task' });
    await waitFor(() => transports[1]?.finishTurn);
    await hook(middle);
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: middle } };
    const leaf = await spawn({ initialPrompt: 'long task' });
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
    await waitFor(() => transports[2]?.finishTurn);
    await hook(leaf);
    await pass(20);
    await recorded(transports[2]);
    await pass();
    await pass(11);
    assert.deepEqual(await reports(), []);
    await hook(leaf, 'Leaf answer');
    await waitFor(() => transports[1].prompts.length === 1);
    await pass();
    await pass();
    assert.deepEqual(await reports(), []);
  });

  it('does not give a child extra time for its own child that exited', async (t) => {
    const { transports, parent, pass, reports, spawn, hook } = await stallHarness(t);
    const middle = await spawn({ initialPrompt: 'long task' });
    await waitFor(() => transports[1]?.finishTurn);
    await hook(middle);
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: middle } };
    await spawn({ initialPrompt: 'long task' });
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
    await waitFor(() => transports[2]?.finishTurn);
    transports[2].emit('attempt.exited', { code: 1 });
    await pass();
    await pass();
    await pass(31);
    await waitFor(async () => (await reports()).includes(`Cadre: claude:${middle} stalled: no progress for 30 minutes.`));
  });

  it('sends nothing for a finished structured Codex child, after its first turn or a direct follow-up', async (t) => {
    const { request, transports, pass, heard, reports, spawn } = await stallHarness(t);
    const child = await spawn({ provider: 'codex', initialPrompt: 'quick task' });
    await waitFor(async () => (await heard(/^Structured reply$/)).length === 1);
    await pass(31);
    assert.deepEqual(await reports(), []);
    await pass(-31); // hook times do not follow the mocked clock
    const sent = await request('POST', `/api/codex/sessions/${child}/input`, { principal: 'ui', payload: { text: 'one more thing' } });
    assert.equal(sent.statusCode, 200, sent.body);
    // Its result is returned before the clock jumps: production has the whole window between them.
    await waitFor(async () => (await heard(/^Structured reply$/)).length === 2);
    await pass(31);
    assert.deepEqual(await reports(), []);
  });

  it('reports a stuck follow-up that repeats an earlier prompt', async (t) => {
    const { request, transports, pass, heard, reports, spawn } = await stallHarness(t);
    const child = await spawn({ provider: 'codex', initialPrompt: 'long task' });
    await waitFor(() => transports[1]?.finishTurn);
    transports[1].finishTurn();
    await waitFor(async () => (await heard(/^Structured reply$/)).length === 1);
    const sent = await request('POST', `/api/codex/sessions/${child}/input`, { principal: 'ui', payload: { text: 'long task' } });
    assert.equal(sent.statusCode, 200, sent.body);
    await waitFor(() => transports[1].prompts.length === 2);
    await pass();
    await pass(31);
    await waitFor(async () => (await reports()).length === 1);
    assert.deepEqual(await reports(), [`Cadre: codex:${child} stalled: no progress for 30 minutes.`]);
  });

  it('reports a child that fails to start once', async (t) => {
    const { pass, reports, spawn } = await stallHarness(t);
    failStart = () => true;
    try { await assert.rejects(spawn({ initialPrompt: 'go' }), /fixture launch failed/); } finally { failStart = () => false; }
    await waitFor(async () => (await reports()).length === 1);
    await pass(31);
    await pass(31);
    const found = await reports();
    assert.equal(found.length, 1, found.join('\n'));
    assert.match(found[0], /failed\. .*fixture launch failed/);
  });

  it('reports a quiet room the parent owns once, not one with a result or ended', async (t) => {
    const { app, request, parent, pass, reports } = await stallHarness(t);
    PRINCIPALS.owner = PRINCIPALS.agent;
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'service', kind: 'service', sessionId: 'internal' } };
    t.after(() => { delete PRINCIPALS.owner; });
    const owner = buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({ 'x-test-principal': 'owner' }) }) });
    const open = async (title) => {
      const room = await owner.handleToolCall('spawn_collab_session', { title, workDir, participants: [{ provider: 'claude' }, { provider: 'claude' }] });
      return { threadId: room.thread_id, ids: room.participants.map((participant) => participant.session_id) };
    };
    const quiet = await open('quiet');
    const answered = await open('answered');
    const ended = await open('ended');
    const posted = await request('POST', '/api/agent-bus/messages', { principal: 'ui', payload: {
      threadId: answered.threadId, from: { kind: 'claude', sessionId: answered.ids[0] }, type: 'result', body: 'Room answer' } });
    assert.equal(posted.statusCode, 200, posted.body);
    assert.equal((await request('POST', `/api/agent-bus/threads/${ended.threadId}/end`, { principal: 'ui', payload: {} })).statusCode, 200);
    await pass();
    await pass(31);
    await pass(31);
    assert.deepEqual(await reports(), [`Cadre: ${quiet.ids.map((id) => `claude:${id}`).join(', ')} stalled: no progress for 30 minutes.`]);
    const { deliveries, messages } = (await request('GET', `/api/agent-bus/threads/${quiet.threadId}`, { principal: 'ui' })).json();
    assert.deepEqual(deliveries.filter((delivery) => delivery.messageId === messages.at(-1).id).map((delivery) => delivery.target),
      [{ kind: 'claude', sessionId: parent.id }]);
  });

  it('watches only its own children in a room, so sessions in each other\'s rooms cannot wedge the observer', async (t) => {
    const { request, pass, heard, reports, spawn, hook, reported } = await stallHarness(t);
    const peers = [await spawn({ initialPrompt: 'long task' }), await spawn({ initialPrompt: 'long task' })];
    for (const [owner, member] of [peers, [...peers].reverse()]) {
      PRINCIPALS.peer = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: owner } };
      const room = await request('POST', '/api/agent-bus/threads', { principal: 'peer', payload: {
        title: 'attached', participants: [{ kind: 'claude', sessionId: member }, { kind: 'claude', sessionId: 'tmux1' }] } });
      assert.equal(room.statusCode, 200, room.body);
      assert.equal(room.json().thread.createdBy.sessionId, owner);
    }
    delete PRINCIPALS.peer;
    await pass(31);
    await reported(2);
    await pass(-31); // the next child's work is new by the clock
    const child = await spawn({ initialPrompt: 'long task' });
    await hook(child, 'Still returning');
    await waitFor(async () => (await heard(/^Still returning$/)).length === 1);
  });

  it('keeps watching a room after a member exits, and reports each exit once', async (t) => {
    const { app, request, transports, parent, pass, reports, mcp, hook } = await stallHarness(t);
    const room = (await request('POST', '/api/agent-bus/threads', { principal: 'agent', payload: {
      title: 'trio', participants: [{ kind: 'claude', sessionId: 'tmux1' }, { kind: 'claude', sessionId: parent.id }] } })).json().thread.id;
    const join = async () => (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, initialPrompt: 'long task', parentThreadId: room })).participants[0].session_id;
    const [first, second] = [await join(), await join()];
    await waitFor(() => transports[2]?.finishTurn);
    await hook(first);
    await hook(second);
    // The provider-limit notice a member's stopped turn posts is not the room's answer.
    const limited = await app.agentBusLifecycle.send({ threadId: room, from: { kind: 'claude', sessionId: second }, type: 'result',
      deliveryMode: 'enqueue', metadata: { providerLimit: { stoppedAt: 1, blockedUntil: 2 } }, body: 'Cadre: stopped' });
    assert.equal(limited.statusCode, 200);
    const exit = async (transport) => { transport.finishTurn(); await pass(); transport.emit('attempt.exited', { code: 1 }); };
    await exit(transports[1]);
    const exited = (id) => `Cadre: claude:${id} exited without a result.`;
    await waitFor(async () => (await reports()).includes(exited(first)));
    await pass(31);
    const stalled = `Cadre: claude:${second} stalled: no progress for 30 minutes.`;
    await waitFor(async () => (await reports()).includes(stalled));
    // New work in the room does not bring the old exit back.
    await request('POST', '/api/agent-bus/messages', { principal: 'ui', payload: { threadId: room, from: { kind: 'claude', sessionId: parent.id }, body: 'go on' } });
    await pass(31);
    await pass();
    assert.equal((await reports()).filter((body) => body === exited(first)).length, 1);
    await exit(transports[2]);
    await waitFor(async () => (await reports()).includes(exited(second)));
  });

  it('covers only work sent after forwarding was switched on', async (t) => {
    const { request, pass, reports, mcp } = await stallHarness(t);
    const child = (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, initialPrompt: 'quick task' })).participants[0].session_id;
    await request('POST', `/api/claude/sessions/${child}/input`, { principal: 'ui', payload: { text: 'sent before' } });
    await pass();
    await pass(1);
    assert.equal((await request('PUT', `/api/claude/sessions/${child}`, { principal: 'ui', payload: { returnResults: true } })).statusCode, 200);
    await pass(31);
    await pass();
    assert.deepEqual(await reports(), []);
  });

  it('reports a tmux child that exits without a result once, and not one the parent terminated', async (t) => {
    const { request, pass, reports, spawn, hook } = await stallHarness(t);
    writeFileSync(join(root, 'live-pane'), `${process.pid}\n`);
    t.after(() => { for (const name of ['live-tmux', 'live-pane']) rmSync(join(root, name), { force: true }); });
    const tmux = { codeMode: true, mcpProfile: 'default' };
    const exits = await spawn(tmux);
    const killed = await spawn(tmux);
    await hook(exits);
    // Both panes go: one is terminated, the other's next session listing records its exit.
    for (const name of ['live-pane', 'live-tmux']) rmSync(join(root, name), { force: true });
    for (const id of [exits, killed]) writeFileSync(join(root, `ended-claude-${id}`), '');
    assert.equal((await request('DELETE', `/api/claude/sessions/${killed}`, { principal: 'ui' })).statusCode, 200);
    // Listing is what records an exit; production lists periodically.
    await waitFor(async () => (await request('GET', '/api/claude/sessions')) && (await reports()).length === 1, 15000);
    await pass(31);
    assert.deepEqual(await reports(), [`Cadre: claude:${exits} exited without a result.`]);
  });

  it('hands off a worker stopped on a provider limit, but not one on a permission prompt or mid-turn', async () => {
    delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    const { app, request, mcp } = await buildApp();
    try {
      writeFileSync(join(root, 'live-pane'), `${process.pid}\n`);
      const id = (await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir, mcpProfile: 'default' })).participants[0].session_id;
      const hook = (payload) => recordHookPayload({ session_id: id, cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: id, workDir });
      const state = async () => (await request('GET', `/api/claude/sessions/${id}`)).json().state;
      const refused = async (status, kind) => {
        await waitFor(async () => (await state()).status === status && (!kind || (await state()).interaction.kind === kind));
        await assert.rejects(mcp.handleToolCall('handoff_session', { session_id: id, provider: 'claude' }), /mid-turn/);
      };
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
      await refused('working');
      writeFileSync(join(root, 'pane'), readFileSync(new URL('fixtures/session-state/panes/claude-2-1-333-permission-dialog.pane', import.meta.url), 'utf8'));
      await hook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' });
      await refused('blocked', 'selection');
      rmSync(join(root, 'pane'));
      await hook({ hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your limit · resets 3pm (America/New_York)" });
      await waitFor(async () => (await state()).interaction.kind === 'provider_limit');
      assert.equal((await state()).status, 'blocked');
      const result = await mcp.handleToolCall('handoff_session', { session_id: id, provider: 'claude' });
      assert.equal((await request('GET', `/api/claude/sessions/${id}`)).json().handoffTo.sessionId, result.session_id);
    } finally {
      await app.close();
      for (const name of ['live-tmux', 'live-pane', 'pane']) rmSync(join(root, name), { force: true });
    }
  });

  it('records the room owner as spawner of its collab participants, so only it may hand them off', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, request } = await buildApp({ agentBus: true });
    const defaultAgent = PRINCIPALS.agent;
    // As in production, the hub creates each participant on its internal credential, not the caller's.
    PRINCIPALS.owner = defaultAgent;
    PRINCIPALS.agent = { authenticated: true, principal: { type: 'service', kind: 'service', sessionId: 'internal' } };
    const as = (principal) => buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({ 'x-test-principal': principal }) }) });
    try {
      const room = await as('owner').handleToolCall('spawn_collab_session', { title: 'pair', workDir,
        participants: [{ provider: 'claude' }, { provider: 'claude' }] });
      const id = room.participants[0].session_id;
      await waitFor(async () => (await request('GET', `/api/claude/sessions/${id}`, { principal: 'ui' })).json().state.status === 'ready');
      assert.deepEqual((await request('GET', `/api/claude/sessions/${id}`, { principal: 'ui' })).json().spawner, { kind: 'claude', sessionId: 'parent-1' });
      // Not spawnedBy: the room, not the owner, receives the participant's turns.
      assert.equal(getProtocolSessionProvider('claude').service.get(id).metadata.spawnedBy, undefined);
      await assert.rejects(as('otherAgent').handleToolCall('handoff_session', { session_id: id, provider: 'claude' }),
        (error) => error.payload?.code === 'handoff_not_owner');
      const result = await as('owner').handleToolCall('handoff_session', { session_id: id, provider: 'claude' });
      assert.equal((await request('GET', `/api/claude/sessions/${id}`, { principal: 'ui' })).json().handoffTo.sessionId, result.session_id);
      // Only the hub's internal create may name a spawner; an agent keeps its own, an operator names none.
      const forged = { spawner: { kind: 'claude', sessionId: 'parent-2' } };
      assert.deepEqual(spawnerMetadata(PRINCIPALS.owner.principal, forged).spawner, { kind: 'claude', sessionId: 'parent-1' });
      assert.equal(spawnerMetadata(PRINCIPALS.ui.principal, forged).spawner, undefined);
    } finally {
      await app.close();
      PRINCIPALS.agent = defaultAgent;
      delete PRINCIPALS.owner;
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('spawns on a ladder rung, and its children inherit the ladder unless they override it', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const rung = { provider: 'claude', model: 'claude-sonnet-5-5' };
    const reviewer = { provider: 'claude', model: 'claude-haiku-5-5' };
    const modelLadders = { big: { default: [rung], reviewer: [reviewer] }, other: { default: [reviewer] } };
    await updateAgentProviderPreferences({ modelLadders });
    const { app, request, mcp } = await buildApp({ agentBus: true, preferences: { modelLadders } });
    const detail = async (id) => (await request('GET', `/api/claude/sessions/${id}`)).json();
    const spawn = async (args, tools = mcp) => {
      const result = await tools.handleToolCall('spawn_session', { workDir, ...args });
      return { id: result.participants[0].session_id, rung: result.participants[0].rung };
    };
    try {
      const parent = await spawn({ ladder: 'big' });
      assert.deepEqual(parent.rung, { ladder: 'big', role: 'default', ...rung, reason: 'first usable rung; its quota is not metered' });
      assert.deepEqual([(await detail(parent.id)).ladder, (await detail(parent.id)).model], ['big', rung.model]);

      PRINCIPALS.child = { authenticated: true, principal: { type: 'agent', kind: 'claude', sessionId: parent.id } };
      const asParent = buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({ 'x-test-principal': 'child' }) }) });
      const inherited = await spawn({ role: 'reviewer' }, asParent);
      assert.deepEqual([inherited.rung.ladder, inherited.rung.role, (await detail(inherited.id)).model], ['big', 'reviewer', reviewer.model]);
      const fixed = await spawn({ provider: 'claude', model: 'claude-opus-5-5' }, asParent);
      assert.deepEqual([fixed.rung, (await detail(fixed.id)).model, (await detail(fixed.id)).ladder], [undefined, 'claude-opus-5-5', 'big']);
      assert.equal((await detail((await spawn({ ladder: 'other' }, asParent)).id)).ladder, 'other');

      // A room: one participant on the inherited ladder's role, one fixed.
      const room = await asParent.handleToolCall('spawn_collab_session', { title: 'ladder room', workDir,
        participants: [{ role: 'reviewer' }, { provider: 'claude', model: 'claude-opus-5-5', role: 'implementer' }] });
      assert.deepEqual(room.participants.map((entry) => entry.rung?.role), ['reviewer', undefined]);
      const sessions = await Promise.all(room.participants.map((entry) => detail(entry.session_id)));
      assert.deepEqual(sessions.map((entry) => [entry.model, entry.ladder]), [[reviewer.model, 'big'], ['claude-opus-5-5', 'big']]);

      const listed = await mcp.handleToolCall('monitor_list_agent_providers', {});
      assert.deepEqual(listed.ladders.big.default, [{ ...rung, enabled: true, remainingPercent: null, resetsAt: null, exhaustedUntil: null }]);
    } finally {
      delete PRINCIPALS.child;
      await updateAgentProviderPreferences({ modelLadders: { big: null, other: null } });
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });

  it('refuses tmux-only routes for structured ids instead of falling through to tmux', async () => {
    process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS = 'claude';
    const { app, transports, request } = await buildApp();
    try {
      const { id } = (await request('POST', '/api/claude/sessions', { payload: { structured: true, workDir } })).json();
      for (const [method, suffix, payload] of [
        ['PUT', '', { displayName: 'x' }], ['POST', '/scheduled-send', { text: 'later', delayMs: 50 }], ['GET', '/scheduled-sends'],
        ['POST', '/clear', {}], ['POST', '/shift-tab', {}], ['POST', '/image', {}],
      ]) {
        const res = await request(method, `/api/claude/sessions/${id}${suffix}`, { payload });
        assert.deepEqual([res.statusCode, res.json().code], [409, 'unsupported_for_structured_session'], `${method} ${suffix}`);
      }
      assert.equal(transports[0].prompts.length, 0);
      // The same routes still serve tmux sessions.
      const renamed = await request('PUT', '/api/claude/sessions/tmux1', { payload: { displayName: 'Human pane' } });
      assert.equal(renamed.statusCode, 200, renamed.body);
      const requestImpl = buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) });
      const monitor = buildMonitorMcpServer({ requestImpl });
      const bus = buildAgentBusMcpServer({ requestImpl, extraTools: monitor.tools.map((tool) => ({ ...tool, handler: (args, context) => monitor.handleToolCall(tool.name, args, context) })) });
      const scheduled = await bus.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'monitor_scheduled_send', arguments: { type: 'claude', sessionId: 'tmux1', text: 'PRIVATE_SCHEDULE_TEXT', delayMs: 600000 } } });
      assert.equal(scheduled.error, undefined, JSON.stringify(scheduled.error));
      assert.deepEqual(Object.keys(scheduled.result.structuredContent).sort(), ['id', 'status']);
      assert.ok(scheduled.result.structuredContent.id.startsWith('ss_'));
      assert.deepEqual(JSON.parse(scheduled.result.content[0].text), scheduled.result.structuredContent);
      assert.doesNotMatch(JSON.stringify(scheduled.result), /PRIVATE_SCHEDULE_TEXT/);
      await request('DELETE', `/api/claude/sessions/tmux1/scheduled-send/${scheduled.result.structuredContent.id}`);
    } finally {
      await app.close();
      delete process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS;
    }
  });
});
