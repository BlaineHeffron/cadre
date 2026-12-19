import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, describe, it } from 'node:test';
import Fastify from 'fastify';
import { AsyncEventQueue, createBaseCapabilities, createTransportEvent } from '../modules/agent/agent-transport.mjs';
import { buildInProcessFastifyRequest } from '../modules/agent-bus/in-process-mcp.mjs';
import { AgentBusCredentialStore } from '../modules/agent-bus/mcp-auth.mjs';
import { relayBinding } from '../modules/machines/index.mjs';
import { claudeSessionsPlugin } from '../modules/sessions/claude-sessions.mjs';
import { codexSessionsPlugin } from '../modules/sessions/codex-sessions.mjs';
import { deepseekSessionsPlugin } from '../modules/sessions/deepseek-sessions.mjs';
import { getProtocolSessionProvider } from '../modules/sessions/protocol-session-registry.mjs';
import { buildBindingStore } from '../modules/telegram/binding.mjs';
import { TelegramBridgeLoop } from '../modules/telegram/bridge-loop.mjs';
import { buildSentStore, TelegramRelayLoop } from '../modules/telegram/relay.mjs';
import { TelegramSender } from '../modules/telegram/sender.mjs';

// Paneless (structured) sessions: each answers a prompt with "reply to: <prompt>".
class FakeTransport {
  constructor() { this.queue = new AsyncEventQueue(); this.prompts = []; }
  emit(type, payload = {}) { this.queue.push(createTransportEvent(type, payload, { attemptId: this.attemptId, provider: 'fake', transport: 'structured' })); }
  async start(spec) {
    this.startSpec = spec;
    this.attemptId = spec.attemptId;
    this.emit('attempt.started', { protocolSessionId: spec.sessionId });
    return { attemptId: spec.attemptId, protocolSessionId: spec.sessionId, negotiated: this.capabilities() };
  }
  async prompt({ turnId, blocks }) {
    const prompt = blocks.map((block) => block.text).join('');
    this.prompts.push(prompt);
    this.emit('turn.started', { turnId, evidence: { accepted: true, settled: false, quiescent: false } });
    this.emit('message.committed', { turnId, blocks: [{ type: 'text', text: `reply to: ${prompt}` }] });
    this.emit('turn.settled', { turnId, stopReason: 'end_turn', evidence: { accepted: true, settled: true, quiescent: true } });
    return { stopReason: 'end_turn' };
  }
  async attach(spec) { return this.start({ ...spec, sessionId: spec.protocolSessionId }); }
  async cancel() { return { mode: 'best_effort' }; }
  async answerInteraction() { return { ok: true }; }
  events() { return this.queue; }
  snapshot() { return { attemptId: this.attemptId, lifecycle: 'ready' }; }
  capabilities() {
    return createBaseCapabilities({ protocol: { name: 'fake', version: '1' }, ...(this.startSpec?.capabilityEvidence || {}) });
  }
  async terminate() { this.emit('attempt.exited', { code: 0 }); this.queue.close(); return { ok: true, status: 'terminated', residual: [] }; }
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition timeout');
}

const root = await mkdtemp(join(tmpdir(), 'cadre-telegram-structured-'));
const workDir = join(root, 'work');
const stateDir = join(root, 'telegram');
await mkdir(workDir);
await mkdir(stateDir);
await writeFile(join(stateDir, 'config.env'), 'TELEGRAM_BOT_TOKEN="test-token"\nTELEGRAM_CHAT_ID=-100123\n');
const transports = [];
let credentialState = null;
const credentialStore = new AgentBusCredentialStore({
  mode: 'issue_only',
  store: { mode: 'memory', async load() { return credentialState; }, async save(next) { credentialState = structuredClone(next); }, async close() {} },
});
const app = Fastify({ logger: false });
app.addHook('onRequest', async (request) => {
  request.duenoAuth = { authenticated: true, principal: { type: 'ui', kind: 'dashboard', sessionId: 'test-operator' }, automationPolicy: '' };
});
const shared = {
  credentialStore,
  sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
  mcpDiscovery: async () => ({ authenticated: true }),
  transportFactory() { const transport = new FakeTransport(); transports.push(transport); return transport; },
};
await app.register(deepseekSessionsPlugin, {
  ...shared, sessionRoot: join(root, 'deepseek'), homeDir: join(root, 'deepseek-home'), healthFn: () => ({ ok: true }),
  attemptConfigWriter: async () => join(root, 'deepseek.cordis.yml'), attemptConfigRemover: async () => {},
});
await app.register(codexSessionsPlugin, { ...shared, appServerEnabled: true, sessionRoot: join(root, 'codex') });
await app.register(claudeSessionsPlugin, {
  ...shared, streamJsonEnabled: true, sessionRoot: join(root, 'claude'), e2eEvidence: { proven: true, expectedVersion: 'test' },
});
after(async () => {
  await app.close();
  await rm(root, { recursive: true, force: true });
});

const request = buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) });
// The Telegram Bot API stub: every forum topic gets its own thread, every message its own id.
const telegram = [];
const sender = new TelegramSender({
  stateDir,
  fetchImpl: async (url, options) => {
    const method = url.split('/').pop();
    const body = JSON.parse(options.body);
    telegram.push({ method, body });
    const result = method === 'createForumTopic' ? { message_thread_id: 100 + telegram.length } : { message_id: 1000 + telegram.length };
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  },
});
// What the server's session discovery hands the bridge and relay: each backendType's own session list.
const listSessions = async () => (await Promise.all(['deepseek', 'codex', 'claude'].map(async (kind) =>
  (await request(`/api/${kind}/sessions`)).sessions.map((session) => ({
    id: session.id, tmuxSession: session.tmuxSession || '', workDir: session.workDir, runtime: kind,
    state: session.state, name: session.displayName || session.name, created: session.created,
  }))))).flat();
const relay = new TelegramRelayLoop({
  sender, sentStore: buildSentStore({ stateDir }), bindingStore: buildBindingStore({ stateDir }),
  listSessions, resolveBinding: relayBinding(request), agentBusStatePaths: [], logger: { warn() {} },
});
const bridge = new TelegramBridgeLoop({ sender, stateDir, listSessions, requestImpl: request, logger: { warn() {} } });
const sentTexts = (threadId) => telegram.filter(({ method, body }) => method === 'sendMessage' && body.message_thread_id === threadId)
  .map(({ body }) => body.text);
let updateId = 0;

describe('Telegram relay for structured sessions', () => {
  for (const kind of ['deepseek', 'codex', 'claude']) {
    it(`relays ${kind} replies to Telegram and forwards Telegram text to the session input route`, async () => {
      const created = await app.inject({ method: 'POST', url: `/api/${kind}/sessions`, payload: { workDir, initialPrompt: `hello ${kind}` } });
      assert.equal(created.statusCode, 200, created.body);
      const { id } = created.json();
      const transport = transports.at(-1);
      const ready = async () => (await request(`/api/${kind}/sessions/${id}`)).state.status === 'ready';
      await waitFor(ready);

      await relay.step();
      assert.equal(relay.lastError, null);
      const topic = telegram.findLast(({ method, body }) => method === 'createForumTopic' && body.name.includes(id.slice(0, 8)));
      assert.ok(topic, 'the session gets its own topic');
      const threadId = 100 + telegram.indexOf(topic) + 1;
      assert.ok(sentTexts(threadId).some((text) => text.includes(`reply to: hello ${kind}`)), JSON.stringify(sentTexts(threadId)));
      const sentBefore = sentTexts(threadId).length;
      await relay.step();
      assert.equal(sentTexts(threadId).length, sentBefore, 'a relayed reply is sent once');

      updateId += 1;
      const handled = await bridge.handleUpdate({
        update_id: updateId,
        message: { message_id: 5000 + updateId, chat: { id: -100123 }, message_thread_id: threadId, text: `next step for ${kind}` },
      });
      assert.equal(handled, true);
      assert.deepEqual(transport.prompts, [`hello ${kind}`, `next step for ${kind}`]);
      await waitFor(ready);
      await relay.step();
      assert.ok(sentTexts(threadId).at(-1).includes(`reply to: next step for ${kind}`), JSON.stringify(sentTexts(threadId)));
      assert.equal(sentTexts(threadId).filter((text) => text.includes(`reply to: hello ${kind}`)).length, 1);
    });
  }

  it('does not replay the history of a session that ended before the relay saw it', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/deepseek/sessions', payload: { workDir, initialPrompt: 'old history' } });
    const { id } = created.json();
    await waitFor(async () => (await request(`/api/deepseek/sessions/${id}`)).state.status === 'ready');
    await getProtocolSessionProvider('deepseek').service.terminate(id, { reason: 'test' });
    await waitFor(async () => (await request(`/api/deepseek/sessions/${id}`)).state.status === 'ended');
    await relay.step();
    await relay.step();
    assert.equal(relay.lastError, null);
    assert.equal(telegram.some(({ body }) => String(body.text || '').includes('reply to: old history')), false);
  });
});
