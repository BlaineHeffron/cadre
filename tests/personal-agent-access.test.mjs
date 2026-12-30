// The Personal agent's operator authority over the real auth plugin, launch route, MCP server, Command Queue and a
// structured Claude session on a fake transport.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';

const root = await mkdtemp(join(tmpdir(), 'cadre-personal-access-'));
Object.assign(process.env, { AUTH_TOKEN: 'test-bearer', INTERNAL_BYPASS_TOKEN: 'test-bypass', BROWSER_SESSION_SECRET: 'test-session-secret', CADRE_PERSONAL_AGENT_DIR: join(root, 'notes'), CADRE_STATE_DIR: join(root, 'state') });
const { AsyncEventQueue, createBaseCapabilities, createTransportEvent } = await import('../modules/agent/agent-transport.mjs');
const { agentInterfacePlugin } = await import('../modules/agent/interface.mjs');
const { buildInProcessAgentBusMcpServer, buildInProcessFastifyRequest } = await import('../modules/agent-bus/in-process-mcp.mjs');
const { AgentBusCredentialStore, getAgentBusCredentialStore } = await import('../modules/agent-bus/mcp-auth.mjs');
const { commandCenterAIPlugin } = await import('../modules/integrations/command-center-ai.mjs');
const { buildMonitorMcpServer } = await import('../modules/platform/monitor-mcp.mjs');
const { authPlugin, buildInternalBypassHeaders, createBrowserSessionCookieValue, isPersonalAgent, BROWSER_SESSION_COOKIE } = await import('../modules/platform/auth.mjs');
const { pushPlugin } = await import('../modules/platform/push.mjs');
const { claudeSessionsPlugin } = await import('../modules/sessions/claude-sessions.mjs');
const { prepareAgentBusCredentialLaunch } = await import('../modules/integrations/mcp-launch-preflight.mjs');

class FakeTransport {
  constructor(provider = 'claude') { this.provider = provider; this.queue = new AsyncEventQueue(); this.prompts = []; this.cancelCalls = 0; this.answers = []; }
  emit(type, payload = {}) {
    this.queue.push(createTransportEvent(type, payload, { attemptId: this.attemptId, provider: this.provider, transport: 'structured' }));
  }
  async start(spec) {
    this.startSpec = structuredClone(spec);
    this.attemptId = spec.attemptId;
    this.emit('attempt.started', { protocolSessionId: spec.sessionId });
    return { attemptId: spec.attemptId, protocolSessionId: spec.sessionId, negotiated: this.capabilities() };
  }
  async prompt({ turnId, blocks }) {
    this.prompts.push(blocks);
    this.activeTurnId = turnId;
    this.emit('turn.started', { turnId, evidence: { accepted: true, settled: false, quiescent: false } });
    if (blocks.some((block) => block.type === 'text' && block.text === 'wait')) return new Promise(() => {});
    this.emit('message.committed', { turnId, blocks: [{ type: 'text', text: 'Structured reply' }] });
    this.emit('turn.settled', { turnId, stopReason: 'end_turn', evidence: { accepted: true, settled: true, quiescent: true } });
    this.activeTurnId = null;
    return { stopReason: 'end_turn' };
  }
  async attach(spec) {
    this.attachSpec = structuredClone(spec);
    return this.start({ ...spec, sessionId: spec.protocolSessionId });
  }
  async cancel() {
    this.cancelCalls += 1;
    this.emit('turn.settled', {
      turnId: this.activeTurnId, stopReason: 'interrupted',
      evidence: { accepted: true, settled: true, quiescent: true },
    });
    this.activeTurnId = null;
    return { mode: 'best_effort' };
  }
  emitPermission() {
    this.emit('interaction.requested', {
      interactionId: `${this.attemptId}:permission-1`, turnId: this.activeTurnId, kind: 'permission',
      toolCall: { name: 'Bash', title: 'Run command' },
      options: [{ optionId: 'allow_once', name: 'Allow once' }, { optionId: 'deny', name: 'Deny' }],
    });
  }
  async answerInteraction({ interactionId, optionId }) {
    this.answers.push({ interactionId, optionId });
    this.emit('interaction.answered', { interactionId, optionId });
    return { ok: true };
  }
  events() { return this.queue; }
  snapshot() { return { attemptId: this.attemptId, lifecycle: 'ready' }; }
  capabilities() {
    return createBaseCapabilities({
      protocol: { name: 'claude-stream-json', version: '1' },
      interaction: { permissions: 'structured_options', elicitation: false, answerOnce: true },
      sessionOps: { list: 'unsupported', load: 'unsupported', resume: 'supported', fork: 'unsupported', close: 'unsupported', delete: 'supported' },
      ...(this.startSpec?.capabilityEvidence || {}),
    });
  }
  async terminate() { this.emit('attempt.exited', { code: 0 }); this.queue.close(); return { ok: true, status: 'terminated', residual: [] }; }
}

async function waitFor(check) {
  for (let tries = 0; tries < 300; tries += 1) {
    const found = await check();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition timeout');
}

test('a Personal agent started from the browser has every tool and answers operator actions and session prompts; other agents do not', async (t) => {
  await mkdir(process.env.CADRE_PERSONAL_AGENT_DIR);
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const credentialStore = getAgentBusCredentialStore();
  const clients = [];
  const ended = [];
  await app.register(authPlugin);
  await app.register(pushPlugin, { storeFile: join(root, 'push.json') });
  await app.register(commandCenterAIPlugin);
  await app.register(agentInterfacePlugin);
  await app.register(claudeSessionsPlugin, {
    streamJsonEnabled: true,
    sessionRoot: join(root, 'sessions'),
    credentialStore,
    sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
    mcpDiscovery: async () => ({ authenticated: true, discoveredToolCount: 8 }),
    e2eEvidence: { proven: true, expectedVersion: 'test' },
    transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
  });
  app.post('/api/agent-bus/threads/:threadId/end', async (req) => { ended.push(req.params.threadId); return { status: 'closed' }; });

  const requestImpl = buildInProcessFastifyRequest({ app, buildHeaders: buildInternalBypassHeaders });
  const monitorMcp = buildMonitorMcpServer({ requestImpl });
  const mcp = buildInProcessAgentBusMcpServer({ requestImpl, monitorMcp, credentialStore });
  const browser = { cookie: `${BROWSER_SESSION_COOKIE}=${createBrowserSessionCookieValue()}` };
  const bearer = { authorization: 'Bearer test-bearer' };

  async function launch(payload, headers = browser) {
    const response = await app.inject({ method: 'POST', url: '/api/agents/sessions', headers, payload: { provider: 'claude', structured: true, mcpProfile: 'dueno', ...payload } });
    assert.equal(response.statusCode, 200, response.body);
    const client = clients.at(-1);
    const auth = await credentialStore.authenticate(client.startSpec.env.DUENO_AGENT_BUS_TOKEN);
    const call = async (name, args = {}) => {
      const reply = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { authContext: auth });
      const text = reply.error?.message || reply.result.content[0].text;
      if (reply.error || reply.result.isError) throw new Error(text);
      return JSON.parse(text);
    };
    const tools = async () => (await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { authContext: auth })).result.tools.map((tool) => tool.name);
    return { id: response.json().id, principal: auth.principal, client, call, tools };
  }

  const personal = await launch({ promptProfile: 'personal-agent' });
  const other = await launch({ workDir: root, mcpProfile: 'dueno-full' });
  // The bearer token every agent inherits cannot make a second Personal agent.
  const claimed = await launch({ promptProfile: 'personal-agent' }, bearer);
  const waiting = await launch({ workDir: root });
  const listed = await personal.tools();
  // The others hold the same tool scope, so only the grant separates them below.
  assert.deepEqual(mcp.tools.map((tool) => tool.name).filter((name) => !listed.includes(name)), []);
  assert.equal(isPersonalAgent(personal.principal), true);
  assert.equal(isPersonalAgent(claimed.principal), false);

  const granted = async () => (await app.inject({ url: '/api/agents/personal', headers: browser })).json().sessions.map((entry) => entry.sessionId);
  assert.deepEqual(await granted(), [personal.id]);
  // Sessions run as the server's user and can write its files; none of them grants anything.
  await writeFile(join(root, 'state', 'personal_agent_grants.json'), JSON.stringify([`claude:${other.id}`]));
  assert.equal(isPersonalAgent(other.principal), false);

  // A browser handoff keeps the Personal profile and grant only from a granted source.
  const handoff = async (source) => {
    const response = await app.inject({ method: 'POST', url: `/api/agents/sessions/${source.id}/handoff`, headers: browser, payload: { provider: 'claude', structured: true } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().id;
  };
  const fromClaimed = await handoff(claimed);
  assert.equal((await app.inject({ url: `/api/claude/sessions/${fromClaimed}`, headers: browser })).json().promptProfile || '', '');
  const fromPersonal = await handoff(personal);
  assert.deepEqual((await granted()).sort(), [personal.id, fromPersonal].sort());

  const openItem = async (match) => (await app.inject({ url: '/api/command-center/work-queue?status=open', headers: browser })).json().items.find(match);
  const action = await other.call('monitor_add_human_queue_item', { title: 'End room?', question: 'End room?', operatorAction: { method: 'POST', path: '/api/agent-bus/threads/thr_1/end' } });
  for (const agent of [other, claimed]) {
    await assert.rejects(agent.call('monitor_answer_human_queue_item', { id: action.id, optionId: 'approve' }), /authenticated operator/);
  }
  assert.deepEqual(ended, []);
  await personal.call('monitor_answer_human_queue_item', { id: action.id, optionId: 'approve' });
  assert.deepEqual(ended, ['thr_1']);

  const session = `/api/claude/sessions/${waiting.id}`;
  await app.inject({ method: 'POST', url: `${session}/input`, headers: browser, payload: { text: 'wait' } });
  await waitFor(() => waiting.client.activeTurnId);
  waiting.client.emitPermission();
  const prompt = await waitFor(() => openItem((item) => item.sessionId === waiting.id && item.sessionInteraction));
  const answer = { id: prompt.id, optionId: prompt.options[0].id };
  for (const agent of [other, claimed]) await assert.rejects(agent.call('monitor_answer_human_queue_item', answer), /authenticated operator/);
  assert.deepEqual(waiting.client.answers, []);
  await personal.call('monitor_answer_human_queue_item', answer);
  assert.deepEqual(waiting.client.answers.map((entry) => entry.optionId), ['allow_once']);

  // Answering on the session itself passes the same permission check.
  waiting.client.emit('interaction.requested', { interactionId: 'direct-1', turnId: waiting.client.activeTurnId, kind: 'permission',
    toolCall: { name: 'Bash' }, options: [{ optionId: 'allow_once', name: 'Allow once' }] });
  await waitFor(async () => (await app.inject({ url: session, headers: browser })).json().state.status === 'blocked');
  const direct = (agent) => requestImpl(`${session}/interaction`, { method: 'POST', body: { interactionId: 'direct-1', optionId: 'allow_once' },
    authContext: { authenticated: true, principal: agent.principal, toolScopes: ['*'] } });
  await assert.rejects(direct(other), /authenticated operator/);
  await direct(personal);
  assert.equal(waiting.client.answers.length, 2);

  // A restarted server knows the credential and not the grant.
  const restarted = new AgentBusCredentialStore({ mode: 'issue_only' });
  await restarted.init();
  assert.equal(restarted.credentialFor(personal.principal)?.status, 'active');
  assert.equal(restarted.isPersonalAgent(personal.principal), false);

  // Revoking ends the authority, a resume restores it, and a new launch that reuses the id gets none.
  const issue = (rotation) => prepareAgentBusCredentialLaunch({ backendType: 'claude', sessionId: personal.id, rotation });
  await credentialStore.revoke({ principal: personal.principal });
  assert.equal(isPersonalAgent(personal.principal), false);
  await issue(true);
  assert.equal(isPersonalAgent(personal.principal), true);
  await issue(false);
  assert.equal(isPersonalAgent(personal.principal), false);
  assert.deepEqual(await granted(), [fromPersonal]);
});
