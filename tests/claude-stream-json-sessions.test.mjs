import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, it } from 'node:test';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { startCompletionWebhook } from '../modules/platform/completion-webhook.mjs';
import { prepareBrowser } from '../modules/sessions/agent-browser.mjs';
import Fastify from 'fastify';
import { AsyncEventQueue, createBaseCapabilities, createTransportEvent, questionInteraction } from '../modules/agent/agent-transport.mjs';
import { buildSupervisedEnv } from '../modules/agent/process-supervisor.mjs';
import { AgentBusCredentialStore } from '../modules/agent-bus/mcp-auth.mjs';
import { buildMcpCapabilityCatalog } from '../modules/integrations/mcp-server-catalog.mjs';
import { claudeSessionsPlugin, isClaudeStreamJsonEnabled } from '../modules/sessions/claude-sessions.mjs';
import { codexSessionsPlugin, isCodexAppServerEnabled } from '../modules/sessions/codex-sessions.mjs';
import { getProtocolSessionProvider } from '../modules/sessions/protocol-session-registry.mjs';
import { TASK_ADMISSION } from '../modules/sessions/session-service.mjs';
import { defaultSendSessionInput } from '../modules/telegram/bridge-loop.mjs';
import { createRkbFixture } from './helpers/rkb-fixture.mjs';
import { RESEARCH_PROFILE_ID } from '../modules/integrations/research-profile.mjs';
import { CLAUDE_STREAM_JSON_E2E_VERSION, claudeStreamJsonBusE2eEvidence } from '../modules/sessions/claude-stream-json-mcp.mjs';

const roots = [];
const apps = [];
// Exercise real MCP initialization without launching the host's uvx/fetch server.
const fetchOverride = { command: process.execPath, args: [new URL('./fixtures/mcp/stdio-tools-server.mjs', import.meta.url).pathname] };
afterEach(async () => {
  await Promise.allSettled(apps.splice(0).map((app) => app.close()));
  while (roots.length) await rm(roots.pop(), { recursive: true, force: true });
});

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
    if (FakeTransport.failNextAttach) { FakeTransport.failNextAttach = false; throw new Error('provider unavailable'); }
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

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition timeout');
}

describe('Claude stream-json E2E version gate', () => {
  it('documents the tested reference version', () => {
    assert.equal(CLAUDE_STREAM_JSON_E2E_VERSION, '2.1.251');
  });

  it('accepts the tested version and every newer version', () => {
    for (const cliVersion of [
      '2.1.251 (Claude Code)', '2.1.252 (Claude Code)', '2.2.0 (Claude Code)',
      '2.10.0 (Claude Code)', '3.0.0 (Claude Code)',
    ]) {
      const evidence = claudeStreamJsonBusE2eEvidence({ cliVersion });
      assert.equal(evidence.proven, true, cliVersion);
      assert.equal(evidence.expectedVersion, CLAUDE_STREAM_JSON_E2E_VERSION);
    }
  });

  it('rejects older, missing, and unparseable versions', () => {
    for (const cliVersion of [
      '2.1.250 (Claude Code)', '2.0.999 (Claude Code)', '1.9.9 (Claude Code)', '', 'not a version',
    ]) {
      assert.equal(claudeStreamJsonBusE2eEvidence({ cliVersion }).proven, false, cliVersion || '(empty)');
    }
  });

  it('compares version segments numerically, not lexically', () => {
    assert.equal(claudeStreamJsonBusE2eEvidence({ cliVersion: '2.1.1000' }).proven, true);
    assert.equal(claudeStreamJsonBusE2eEvidence({ cliVersion: '2.1.99' }).proven, false);
  });
});

describe('Claude stream-json sessions', () => {
  it('keeps the provider opt-in disabled by default', () => {
    assert.equal(isClaudeStreamJsonEnabled(''), false);
    assert.equal(isClaudeStreamJsonEnabled('0'), false);
    assert.equal(isClaudeStreamJsonEnabled('true'), true);
  });

  it('serves Claude sessions through SessionService when opted in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-claude-stream-route-'));
    roots.push(root);
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const clients = [];
    const issuedTokens = [];
    let credentialState = null;
    const credentialStore = new AgentBusCredentialStore({
      mode: 'issue_only',
      store: {
        mode: 'memory', async load() { return credentialState; },
        async save(next) { credentialState = structuredClone(next); }, async close() {},
      },
    });
    let issueCalls = 0;
    const issueCredential = credentialStore.issue.bind(credentialStore);
    credentialStore.issue = (options) => { issueCalls += 1; return issueCredential(options); };
    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      request.duenoAuth = {
        authenticated: true,
        principal: { type: 'ui', kind: 'dashboard', sessionId: 'test-operator' },
        automationPolicy: '',
      };
    });
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true,
      sessionRoot: join(root, 'sessions'),
      credentialStore,
      sourceConfig: {
        agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' },
        mcpCredentials: { overrides: { fetch: fetchOverride } },
      },
      mcpDiscovery: async ({ token }) => {
        issuedTokens.push(token);
        return { authenticated: true, discoveredToolCount: 8 };
      },
      e2eEvidence: { proven: true, expectedVersion: 'test' },
      transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
    });
    const created = await app.inject({
      method: 'POST', url: '/api/claude/sessions',
      payload: { workDir, sessionId: 'abc12345', initialPrompt: 'hello' },
    });
    assert.equal(created.statusCode, 200);
    const session = created.json();
    assert.equal(session.id, 'abc12345');
    assert.equal(session.transport, 'stream-json');
    assert.equal(session.negotiated.mcpAttachment, 'launch_time_mcp_client');
    assert.equal(session.negotiated.busParticipation, 'authenticated_scoped');
    assert.equal(session.negotiated.interaction.permissions, 'structured_options');
    assert.match(clients[0].startSpec.mcpConfigPath, /attempt-1\/dueno-mcp\.json$/);
    assert.equal((await stat(clients[0].startSpec.mcpConfigPath)).mode & 0o777, 0o600);
    const mcpConfig = await readFile(clients[0].startSpec.mcpConfigPath, 'utf8');
    assert.match(mcpConfig, /Bearer \$\{DUENO_AGENT_BUS_TOKEN\}/);
    assert.equal(mcpConfig.includes(issuedTokens[0]), false);
    assert.equal(clients[0].startSpec.env.DUENO_SESSION_ID, session.id);
    assert.equal(clients[0].startSpec.env.DUENO_PROVIDER, 'claude');
    assert.equal(clients[0].startSpec.env.DUENO_SESSION_WORK_DIR, workDir);
    assert.equal(clients[0].startSpec.env.CADRE_SESSION_WORK_DIR, workDir);
    assert.equal(clients[0].startSpec.env.DUENO_AGENT_BUS_TOKEN, issuedTokens[0]);
    assert.equal(issueCalls, 1);
    assert.deepEqual(session.mcpCapabilities.serverIds, ['dueno']);
    assert.equal(JSON.stringify(session).includes(issuedTokens[0]), false);
    assert.equal(session.initialPromptInjected, true);
    await waitFor(() => clients[0].prompts.length === 1);
    await waitFor(async () => (await app.inject({
      method: 'GET', url: `/api/claude/sessions/${session.id}`,
    })).json().state.status === 'ready');
    const transcript = (await app.inject({ method: 'GET', url: `/api/claude/sessions/${session.id}/transcript` })).json();
    assert.deepEqual(transcript.messages.map((message) => [message.role, message.text]), [['user', 'hello'], ['assistant', 'Structured reply']]);
    for (const message of transcript.messages) {
      const entry = transcript.entries.find((entry) => entry.type === (message.role === 'user' ? 'user.message' : 'message.committed'));
      assert.equal(message.timestamp, entry.observedAt);
      assert.ok(message.timestamp > 0);
    }
    const duplicate = await app.inject({ method: 'POST', url: '/api/claude/sessions',
      payload: { workDir, sessionId: session.id, initialPrompt: 'duplicate' } });
    assert.equal(duplicate.statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/claude/sessions/${session.id}` })).json().state.status, 'ready');
    assert.equal(issueCalls, 1);
    const listed = await app.inject({ method: 'GET', url: '/api/claude/sessions' });
    assert.equal(listed.json().sessions[0].id, session.id);
    const waiting = await app.inject({ method: 'POST', url: `/api/claude/sessions/${session.id}/input`, payload: { text: 'wait' } });
    assert.equal(waiting.statusCode, 200);
    await waitFor(() => clients[0].activeTurnId);
    clients[0].emitPermission();
    await waitFor(async () => (await app.inject({
      method: 'GET', url: `/api/claude/sessions/${session.id}`,
    })).json().state.status === 'blocked');
    const { state: blocked } = (await app.inject({ method: 'GET', url: `/api/claude/sessions/${session.id}` })).json();
    const guards = { expectedRevision: blocked.revision, expectedFingerprint: blocked.interaction.fingerprint, expectedInteractionKind: 'permission' };
    const answer = (payload) => app.inject({ method: 'POST', url: `/api/claude/sessions/${session.id}/input`, payload: { text: 'allow_once', source: 'ui_dialog_answer', ...payload } });
    for (const stale of [{ expectedRevision: blocked.revision - 1 }, { expectedFingerprint: 'other-interaction' }, { expectedInteractionKind: 'selection' }]) {
      const rejected = await answer({ ...guards, ...stale });
      assert.deepEqual([rejected.statusCode, rejected.json().code], [409, 'interaction_changed'], JSON.stringify(stale));
    }
    assert.deepEqual(clients[0].answers, []);
    const allowed = await answer(guards);
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(clients[0].answers[0].optionId, 'allow_once');
    // A delayed duplicate click finds no open interaction; it must not become a prompt.
    const replay = await answer(guards);
    assert.deepEqual([replay.statusCode, replay.json().code, clients[0].prompts.length, clients[0].answers.length], [409, 'interaction_changed', 2, 1]);
    clients[0].emit('interaction.requested', { interactionId: `${clients[0].attemptId}:ask-1`, turnId: clients[0].activeTurnId, kind: 'selection',
      toolCall: { title: 'Retries?' }, options: ['1', '3', '5'].map((label) => ({ optionId: label, name: label })) });
    await waitFor(async () => (await app.inject({ method: 'GET', url: `/api/claude/sessions/${session.id}` })).json().state.interaction.kind === 'selection');
    // Toolbar keys, captured keystrokes and non-key digits must not become answers.
    const strayKey = await app.inject({ method: 'POST', url: `/api/claude/sessions/${session.id}/keys`, payload: { keys: 'Up' } });
    const digit = await app.inject({ method: 'POST', url: `/api/claude/sessions/${session.id}/keys`, payload: { keys: '2' } });
    const keystroke = await app.inject({ method: 'POST', url: `/api/claude/sessions/${session.id}/input`, payload: { text: 'j', enter: false } });
    assert.deepEqual([strayKey.statusCode, strayKey.json().code, digit.statusCode, keystroke.statusCode, clients[0].answers.length], [400, 'unsupported_capability', 400, 400, 1]);
    // Telegram's hook buttons send answer:N; the bridge resolves N to the Nth option's key, so button 3 is "5", not the label "3".
    const { state: selection } = (await app.inject({ method: 'GET', url: `/api/claude/sessions/${session.id}` })).json();
    await defaultSendSessionInput({ session: { id: session.id, runtime: 'claude', state: selection }, text: '3', interactionAnswer: true,
      requestImpl: async (url, { method, body }) => { const res = await app.inject({ method, url, payload: body }); return { statusCode: res.statusCode, payload: res.json() }; } });
    assert.equal(clients[0].answers[1]?.optionId, '5');
    const unsupported = await app.inject({
      method: 'POST', url: `/api/claude/sessions/${session.id}/keys`, payload: { keys: 'Up Enter' },
    });
    assert.equal(unsupported.statusCode, 400);
    assert.equal(unsupported.json().code, 'unsupported_capability');
    const interrupted = await app.inject({
      method: 'POST', url: `/api/claude/sessions/${session.id}/keys`, payload: { keys: 'Escape' },
    });
    assert.equal(interrupted.json().mode, 'best_effort');
    assert.equal(clients[0].cancelCalls, 1);
    const removed = await app.inject({ method: 'DELETE', url: `/api/claude/sessions/${session.id}` });
    assert.equal(removed.json().ok, true);
    assert.equal((await credentialStore.authenticate(issuedTokens[0])).reason, 'revoked');
    await assert.rejects(stat(clients[0].startSpec.mcpConfigPath), /ENOENT/);
    const selected = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['fetch'] } },
    });
    assert.equal(selected.statusCode, 200, selected.body);
    assert.deepEqual(selected.json().mcpCapabilities.serverIds, ['dueno', 'fetch']);
    const selectedConfigPath = clients[1].startSpec.mcpConfigPath;
    const selectedConfig = JSON.parse(await readFile(selectedConfigPath, 'utf8'));
    assert.deepEqual(Object.keys(selectedConfig.mcpServers).sort(), ['dueno', 'fetch']);
    assert.match(selectedConfig.mcpServers.dueno.headers.Authorization, /\$\{DUENO_AGENT_BUS_TOKEN\}/);
    assert.equal(JSON.stringify(selectedConfig).includes(issuedTokens[1]), false);
    assert.deepEqual((await credentialStore.authenticate(issuedTokens[1])).serverAllowlist, ['dueno', 'fetch']);

    const forced = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { remove: ['dueno'] } },
    });
    assert.equal(forced.statusCode, 200, forced.body);
    assert.deepEqual(forced.json().mcpCapabilities.serverIds, ['dueno']);
    assert.equal(forced.json().mcpWarnings.some((warning) => warning.code === 'mcp_required_server_forced'), true);
    const forcedConfigPath = clients[2].startSpec.mcpConfigPath;
    const forcedConfig = JSON.parse(await readFile(forcedConfigPath, 'utf8'));
    assert.deepEqual(Object.keys(forcedConfig.mcpServers), ['dueno']);
    assert.equal(issueCalls, 3);
    if (process.env.CHROMIUM_BIN) { // the browser stops with its own attempt, not on a replaced one's late exit
      process.env.CADRE_BROWSER_HEADLESS = '1';
      const browser = await prepareBrowser('chromium', 'claude');
      const socket = browser.notice.match(/--unix-socket (\S+)/)[1];
      await browser.bind('claude', forced.json().id);
      const live = clients[2].attemptId;
      clients[2].attemptId = 'replaced';
      clients[2].emit('attempt.exited', { code: 0 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(existsSync(socket));
      clients[2].attemptId = live;
      clients[2].emit('attempt.exited', { code: 0 });
      await waitFor(() => !existsSync(socket), 10000);
    }
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    assert.equal((await credentialStore.authenticate(issuedTokens[1])).reason, 'revoked');
    assert.equal((await credentialStore.authenticate(issuedTokens[2])).reason, 'revoked');
    await assert.rejects(stat(selectedConfigPath), /ENOENT/);
    await assert.rejects(stat(forcedConfigPath), /ENOENT/);
  });

  it('posts completion events for a watched structured session', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-claude-webhook-'));
    roots.push(root);
    const workDir = join(root, 'work');
    const watchDir = join(root, 'watches');
    await Promise.all([mkdir(workDir), mkdir(watchDir)]);
    await writeFile(join(watchDir, 'w1.json'), JSON.stringify({ session: 'claude:abc12345', createdMs: Date.now() - 1000 }));
    await writeFile(join(root, 'secret'), 'test-webhook-secret');
    const events = [];
    const receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { events.push(JSON.parse(body).event); res.end(); });
    });
    await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const env = {
      CADRE_COMPLETION_WEBHOOK_URL: `http://127.0.0.1:${receiver.address().port}`,
      CADRE_COMPLETION_WEBHOOK_SECRET_FILE: join(root, 'secret'),
      CADRE_COMPLETION_WEBHOOK_WATCH_DIR: watchDir,
    };
    Object.assign(process.env, env);
    const stop = startCompletionWebhook();
    t.after(() => {
      stop();
      receiver.close();
      for (const name of Object.keys(env)) delete process.env[name];
    });
    const app = Fastify({ logger: false });
    apps.push(app);
    const clients = [];
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true,
      sessionRoot: join(root, 'sessions'),
      credentialStore: new AgentBusCredentialStore({ mode: 'issue_only', store: { mode: 'memory', async load() { return null; }, async save() {}, async close() {} } }),
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' }, mcpCredentials: { overrides: { fetch: fetchOverride } } },
      mcpDiscovery: async () => ({ authenticated: true, discoveredToolCount: 8 }),
      e2eEvidence: { proven: true, expectedVersion: 'test' },
      transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
    });
    const created = await app.inject({ method: 'POST', url: '/api/claude/sessions', payload: { workDir, sessionId: 'abc12345', initialPrompt: 'hello' } });
    assert.equal(created.statusCode, 200);
    await waitFor(async () => events.length === 1 && (await readdir(join(watchDir, 'done')).catch(() => [])).length === 1);
    assert.deepEqual(events, ['ready']);

    await writeFile(join(watchDir, 'w2.json'), JSON.stringify({ session: 'claude:abc12345' }));
    await app.inject({ method: 'DELETE', url: '/api/claude/sessions/abc12345' });
    await waitFor(() => events.length === 2);
    assert.deepEqual(events, ['ready', 'session_ended']);
  });

  it('rejects unknown, unconfigured, and incompatible selections before minting a credential', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-claude-stream-selection-'));
    roots.push(root);
    const workDir = join(root, 'work');
    await mkdir(workDir);
    let credentialState = null;
    const credentialStore = new AgentBusCredentialStore({
      mode: 'issue_only', store: {
        mode: 'memory', async load() { return credentialState; },
        async save(next) { credentialState = structuredClone(next); }, async close() {},
      },
    });
    let issueCalls = 0;
    const issueCredential = credentialStore.issue.bind(credentialStore);
    credentialStore.issue = (options) => { issueCalls += 1; return issueCredential(options); };
    const mcpCatalog = structuredClone(buildMcpCapabilityCatalog({
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
    }));
    mcpCatalog.servers.find((server) => server.id === 'fetch').providers = ['codex'];
    mcpCatalog.servers.find((server) => server.id === 'time').runtimes = ['pi'];
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true, sessionRoot: join(root, 'sessions'),
      credentialStore, sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
      mcpCatalog,
    });
    const unknownProfile = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpProfile: 'unknown' },
    });
    assert.equal(unknownProfile.json().code, 'mcp_profile_unknown');
    const unknown = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['unknown'] } },
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().code, 'mcp_server_unknown');
    const providerUnsupported = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['fetch'] } },
    });
    assert.equal(providerUnsupported.json().code, 'mcp_provider_unsupported');
    const runtimeUnsupported = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['time'] } },
    });
    assert.equal(runtimeUnsupported.json().code, 'mcp_runtime_unsupported');
    const unconfigured = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['businessos'] } },
    });
    assert.equal(unconfigured.statusCode, 400);
    assert.equal(unconfigured.json().code, 'mcp_server_unconfigured');
    assert.equal(issueCalls, 0);
    assert.equal(credentialState, null);
  });

  it('revokes the scoped bearer when launch preparation fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-claude-stream-failure-'));
    roots.push(root);
    const sessionRoot = join(root, 'sessions');
    const workDir = join(root, 'work');
    await mkdir(workDir);
    let state = null;
    let issuedToken = '';
    const credentialStore = new AgentBusCredentialStore({
      mode: 'issue_only', store: {
        mode: 'memory', async load() { return state; },
        async save(next) { state = structuredClone(next); }, async close() {},
      },
    });
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true, sessionRoot,
      credentialStore, sourceConfig: {
        agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' },
        mcpCredentials: { overrides: { fetch: fetchOverride } },
      },
      mcpDiscovery: async ({ token }) => { issuedToken = token; throw new Error('discovery failed'); },
    });
    const response = await app.inject({
      method: 'POST', url: '/api/claude/sessions', payload: { workDir, mcpServers: { add: ['fetch'] } },
    });
    assert.equal(response.statusCode, 500);
    assert.ok(issuedToken);
    assert.equal((await credentialStore.authenticate(issuedToken)).reason, 'revoked');
    assert.equal((await readdir(sessionRoot, { recursive: true }))
      .some((entry) => entry.endsWith('dueno-mcp.json')), false);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/claude/sessions' })).json().sessions, []);
  });

  for (const kind of ['claude', 'codex']) {
    it(`resumes an interrupted ${kind} structured session through its route after a Fleet restart`, async () => {
      const root = await mkdtemp(join(tmpdir(), `dueno-${kind}-structured-resume-`));
      roots.push(root);
      const workDir = join(root, 'work');
      await mkdir(workDir);
      let credentialState = null;
      const credentialStore = new AgentBusCredentialStore({
        mode: 'issue_only', store: {
          mode: 'memory', async load() { return credentialState; },
          async save(next) { credentialState = structuredClone(next); }, async close() {},
        },
      });
      const clients = [];
      const register = async () => {
        const app = Fastify({ logger: false });
        apps.push(app);
        app.addHook('onRequest', async (request) => { request.duenoAuth = { authenticated: true, principal: { type: 'ui', kind: 'dashboard', sessionId: 'operator' } }; });
        await app.register(kind === 'claude' ? claudeSessionsPlugin : codexSessionsPlugin, {
          streamJsonEnabled: true, appServerEnabled: true, sessionRoot: join(root, 'sessions'), credentialStore,
          sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
          mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
          transportFactory() { const client = new FakeTransport(kind); clients.push(client); return client; },
        });
        return app;
      };
      const base = `/api/${kind}/sessions`;
      const first = await register();
      assert.equal(Boolean(getProtocolSessionProvider(kind)), kind === 'claude');
      if (kind === 'codex') {
        const invalid = await first.inject({ method: 'POST', url: base, payload: { workDir, codexPlugins: 'x' } });
        assert.deepEqual([invalid.statusCode, invalid.json().code, clients.length], [400, 'codex_plugin_selection_invalid', 0]);
      }
      const created = await first.inject({ method: 'POST', url: base, payload: {
        workDir, initialPrompt: 'remember PELICAN', thinkingLevel: 'high',
        ...(kind === 'codex' ? { codexPlugins: { add: ['fixture@local'] } } : {}),
      } });
      assert.equal(created.statusCode, 200, created.body);
      const { id } = created.json();
      assert.deepEqual([created.json().provider, created.json().sessionName, created.json().canResume],
        [kind, `${kind}-${id}`, false]);
      assert.equal(clients[0].startSpec.thinkingLevel, 'high');
      const pluginArgs = /plugins\."browser@openai-bundled"\.enabled=false[\s\S]*plugins\."fixture@local"\.enabled=true/;
      const firstToken = clients[0].startSpec.env.DUENO_AGENT_BUS_TOKEN;
      assert.equal(clients[0].startSpec.env.DUENO_PROVIDER, kind);
      assert.equal(clients[0].startSpec.permissionMode, 'workspace-write');
      if (kind === 'codex') {
        assert.equal(created.json().transport, 'app-server');
        const args = clients[0].startSpec.args.join(' ');
        assert.match(args, /mcp_servers=\{\}/);
        assert.match(args, /bearer_token_env_var="DUENO_AGENT_BUS_TOKEN"/);
        assert.equal(args.includes(firstToken), false);
        assert.match(args, pluginArgs);
      }
      await waitFor(async () => (await first.inject({ method: 'GET', url: `${base}/${id}` })).json().content.includes('Structured reply'));
      const early = await first.inject({ method: 'POST', url: `${base}/${id}/resume` });
      assert.deepEqual([early.statusCode, early.json().code], [409, 'session_not_resumable']);
      await first.close(); // Fleet restart: the provider process is gone, the provider conversation is not.
      apps.splice(apps.indexOf(first), 1);
      assert.equal((await credentialStore.authenticate(firstToken)).reason, 'revoked');

      // Claude resumes at boot; here that attempt fails like the Codex route resume below.
      FakeTransport.failNextAttach = kind === 'claude';
      const second = await register();
      if (kind === 'claude') await waitFor(() => clients[1]?.attachSpec);
      await waitFor(async () => (await second.inject({ method: 'GET', url: `${base}/${id}` })).json().canResume);
      const interrupted = (await second.inject({ method: 'GET', url: `${base}/${id}` })).json();
      assert.deepEqual([interrupted.state.status, interrupted.sessionEnded, interrupted.canResume, interrupted.nonResumable], ['ended', true, true, false]);
      if (kind === 'codex') {
        FakeTransport.failNextAttach = true;
        const failed = await second.inject({ method: 'POST', url: `${base}/${id}/resume` });
        assert.equal(failed.statusCode, 500);
      }
      assert.equal((await credentialStore.authenticate(clients[1].attachSpec.env.DUENO_AGENT_BUS_TOKEN)).reason, 'revoked');
      assert.equal((await second.inject({ method: 'GET', url: `${base}/${id}` })).json().canResume, true);
      // Concurrent resumes serialize: the loser must not revoke or delete what the winner issued.
      const racing = await Promise.all([1, 2].map(() => second.inject({ method: 'POST', url: `${base}/${id}/resume` })));
      assert.deepEqual(racing.map((response) => response.statusCode).sort(), [200, 409]);
      const resumed = racing.find((response) => response.statusCode === 200);
      // The loser must not offer Start Fresh beside the session the winner just resumed.
      assert.equal(racing.find((response) => response.statusCode === 409).json().freshSession, undefined);
      assert.equal(resumed.json().canResume, false);
      const attach = clients[2].attachSpec;
      assert.ok(created.json().attempts[0].protocolSessionId);
      assert.equal(attach.protocolSessionId, created.json().attempts[0].protocolSessionId);
      assert.deepEqual(attach.promptArgs || [], []);
      assert.equal(attach.permissionMode, 'workspace-write');
      assert.equal(attach.thinkingLevel, 'high');
      if (kind === 'codex') assert.match(attach.args.join(' '), pluginArgs);
      if (kind === 'claude') {
        assert.match(attach.mcpConfigPath, /attempt-3\/dueno-mcp\.json$/);
        await stat(attach.mcpConfigPath);
      }
      const resumedToken = attach.env.DUENO_AGENT_BUS_TOKEN;
      assert.notEqual(resumedToken, firstToken);
      assert.equal((await credentialStore.authenticate(resumedToken)).ok, true);
      const sent = await second.inject({ method: 'POST', url: `${base}/${id}/input`, payload: { text: 'what word?' } });
      assert.equal(sent.statusCode, 200, sent.body);
      await waitFor(async () => (await second.inject({ method: 'GET', url: `${base}/${id}` })).json().state.status === 'ready');
      assert.equal(clients[2].prompts.length, 1);
      const detail = (await second.inject({ method: 'GET', url: `${base}/${id}` })).json();
      assert.match(detail.content, /remember PELICAN[\s\S]*what word\?/);
      // Messages for a busy session wait for its turn to end, then go in order, once each.
      const queued = (text) => second.inject({ method: 'POST', url: `${base}/${id}/input`, payload: { text, source: 'ui', queue: true } });
      const states = [];
      for (const text of ['wait', 'one', 'two']) states.push((await queued(text)).json().state);
      assert.deepEqual(states, ['sent', 'queued', 'queued']);
      assert.equal(clients[2].prompts.length, 2);
      await second.inject({ method: 'POST', url: `${base}/${id}/escape` });
      await waitFor(async () => clients[2].prompts.length === 4 && (await second.inject({ method: 'GET', url: `${base}/${id}` })).json().state.status === 'ready');
      assert.deepEqual(clients[2].prompts.map(([block]) => block.text), ['what word?', 'wait', 'one', 'two']);
      // A question without options takes the composer's typed answer, guarded; it does not become a later prompt.
      await queued('wait');
      clients[2].emit('interaction.requested', { interactionId: `${clients[2].attemptId}:ask`, turnId: clients[2].activeTurnId, options: [], kind: questionInteraction({ question: 'Which word?' }).kind, toolCall: { title: 'Which word?' } });
      const current = async () => (await second.inject({ method: 'GET', url: `${base}/${id}` })).json().state;
      await waitFor(async () => (await current()).status === 'blocked');
      const { revision, interaction, capabilities } = await current();
      assert.equal(capabilities.canAnswerInteraction, true);
      const typed = await second.inject({ method: 'POST', url: `${base}/${id}/input`, payload: { text: 'PELICAN', enter: true, source: 'ui',
        expectedRevision: revision, expectedFingerprint: interaction.fingerprint, expectedInteractionKind: interaction.kind } });
      assert.equal(typed.statusCode, 200, typed.body);
      assert.deepEqual([typed.json().state, clients[2].answers.map((answer) => answer.optionId)], ['sent', ['PELICAN']]);
      assert.equal((await current()).status, 'working');
      await second.inject({ method: 'POST', url: `${base}/${id}/escape` });
      await waitFor(async () => (await current()).status === 'ready');
      assert.equal(clients[2].prompts.length, 5);
      const again = await second.inject({ method: 'POST', url: `${base}/${id}/resume` });
      assert.equal(again.statusCode, 409);
      assert.equal((await second.inject({ method: 'POST', url: `${base}/missing/resume` })).statusCode, 404);
      assert.equal((await second.inject({ method: 'DELETE', url: `${base}/${id}` })).json().ok, true);
      assert.equal((await credentialStore.authenticate(resumedToken)).reason, 'revoked');
      await waitFor(() => stat(join(root, 'sessions', id)).then(() => false, (error) => error.code === 'ENOENT'));
      await assert.rejects(stat(join(root, 'sessions', id)), { code: 'ENOENT' });
    });

    it(`offers ${kind} Start Fresh instead of resuming a conversation that was never proven`, async () => {
      const root = await mkdtemp(join(tmpdir(), `dueno-${kind}-structured-unproven-`));
      roots.push(root);
      const workDir = join(root, 'work');
      await mkdir(workDir);
      const clients = [];
      const register = async () => {
        const app = Fastify({ logger: false });
        apps.push(app);
        await app.register(kind === 'claude' ? claudeSessionsPlugin : codexSessionsPlugin, {
          streamJsonEnabled: true, appServerEnabled: true, sessionRoot: join(root, 'sessions'),
          sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
          mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
          transportFactory() { const client = new FakeTransport(kind); clients.push(client); return client; },
        });
        return app;
      };
      const base = `/api/${kind}/sessions`;
      const first = await register();
      const created = await first.inject({ method: 'POST', url: base, payload: { workDir, displayName: 'Idle', model: kind === 'claude' ? 'claude-sonnet-5-5' : '' } });
      assert.equal(created.statusCode, 200, created.body);
      const { id } = created.json();
      let taskId = null;
      if (kind === 'claude') {
        // A task-owned session is resumable only through task_resume.
        const { service } = getProtocolSessionProvider('claude');
        taskId = (await service.start({ workDir, permissionMode: 'workspace-write', metadata: { taskId: 'task-1' } })).id;
        await service.prompt(taskId, { blocks: [{ type: 'text', text: 'task work' }], idempotencyKey: 'task', taskAdmission: TASK_ADMISSION });
        await waitFor(() => service.get(taskId).turns[0]?.status === 'settled');
      }
      await first.close();
      apps.splice(apps.indexOf(first), 1);

      const second = await register();
      const launched = clients.length;
      const idle = (await second.inject({ method: 'GET', url: `${base}/${id}` })).json();
      assert.deepEqual([idle.canResume, idle.nonResumable, idle.model], [false, true, created.json().model]);
      const refused = await second.inject({ method: 'POST', url: `${base}/${id}/resume` });
      assert.deepEqual([refused.statusCode, refused.json().code], [409, 'session_not_resumable']);
      assert.deepEqual(refused.json().freshSession, { workDir, model: created.json().model, displayName: 'Idle' });
      if (taskId) {
        assert.equal((await second.inject({ method: 'GET', url: `${base}/${taskId}` })).json().canResume, false);
        const task = await second.inject({ method: 'POST', url: `${base}/${taskId}/resume` });
        assert.deepEqual([task.statusCode, task.json().code, task.json().freshSession], [409, 'task_managed', undefined]);
      }
      assert.equal(clients.length, launched);
    });
  }

  it('gives Research Workbench Codex sessions the read-only untrusted sandbox and validates permission modes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-codex-structured-research-'));
    roots.push(root);
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const clients = [];
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(codexSessionsPlugin, {
      appServerEnabled: true, sessionRoot: join(root, 'sessions'),
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
      transportFactory() { const client = new FakeTransport('codex'); clients.push(client); return client; },
    });
    const research = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: {
      workDir, permissionMode: 'danger-full-access', metadata: { researchWorkbench: { profileId: RESEARCH_PROFILE_ID } },
    } });
    assert.equal(research.statusCode, 200, research.body);
    assert.deepEqual([clients[0].startSpec.permissionMode, clients[0].startSpec.approvalPolicy], ['read-only', 'untrusted']);
    const plain = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: { workDir } });
    assert.equal(plain.statusCode, 200, plain.body);
    assert.deepEqual([clients[1].startSpec.permissionMode, clients[1].startSpec.approvalPolicy], ['workspace-write', 'on-request']);
    const invalid = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: { workDir, permissionMode: 'yolo' } });
    assert.deepEqual([invalid.statusCode, invalid.json().code], [400, 'unsupported_permission_mode']);
    assert.equal(clients.length, 2);
    // Automated spawns default to tmux's unattended full access; Research Workbench still forces read-only.
    for (const metadata of [undefined, { researchWorkbench: { profileId: RESEARCH_PROFILE_ID } }]) {
      const res = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: { workDir, structured: true, metadata } });
      assert.equal(res.statusCode, 200, res.body);
    }
    assert.deepEqual(clients.slice(2).map((client) => [client.startSpec.permissionMode, client.startSpec.approvalPolicy]),
      [['danger-full-access', 'never'], ['read-only', 'untrusted']]);
    const profiled = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: { workDir, structured: true, promptProfile: 'research' } });
    assert.equal(profiled.statusCode, 200, profiled.body);
    const { args, developerInstructions } = clients.at(-1).startSpec;
    assert.match(developerInstructions, /research agent/);
    assert.equal(args.join(' ').includes('research agent'), false);
  });

  it('gives an operator-created Claude coordinator the unattended mode spawn_session grants, unless a mode is given', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-claude-structured-coordinator-'));
    roots.push(root);
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const clients = [];
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true, sessionRoot: join(root, 'sessions'),
      credentialStore: new AgentBusCredentialStore({ mode: 'issue_only', store: {
        mode: 'memory', async load() { return null; }, async save() {}, async close() {},
      } }),
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
      mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
      transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
    });
    for (const payload of [{ promptProfile: 'coordinator' }, { promptProfile: 'coordinator', permissionMode: 'workspace-write' }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/claude/sessions', payload: { workDir, ...payload } });
      assert.equal(res.statusCode, 200, res.body);
      const listed = (await app.inject({ method: 'GET', url: '/api/claude/sessions' })).json().sessions;
      assert.equal(listed.find((session) => session.id === res.json().id).promptProfile, payload.promptProfile || '');
    }
    assert.deepEqual(clients.map((client) => client.startSpec.permissionMode), ['danger-full-access', 'workspace-write', 'workspace-write']);
    assert.deepEqual(clients.map((client) => client.startSpec.model), ['claude-sonnet-5-6', 'claude-sonnet-5-6', '']);
  });

  it('forwards paper-search keys to app-server Codex by name, never on its argv', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-codex-structured-paper-search-'));
    roots.push(root);
    const workDir = join(root, 'work');
    await mkdir(workDir);
    const paperSearchPath = join(root, 'paper-search');
    await writeFile(paperSearchPath, '');
    const dummy = 'dummy-semantic-scholar-key';
    const previous = process.env.SEMANTIC_SCHOLAR_API_KEY;
    process.env.SEMANTIC_SCHOLAR_API_KEY = dummy;
    try {
      const clients = [];
      const app = Fastify({ logger: false });
      apps.push(app);
      await app.register(codexSessionsPlugin, {
        appServerEnabled: true, sessionRoot: join(root, 'sessions'),
        sourceConfig: {
          agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' },
          researchWorkbench: { paperSearchPath },
        },
        transportFactory() { const client = new FakeTransport('codex'); clients.push(client); return client; },
      });
      const res = await app.inject({ method: 'POST', url: '/api/codex/sessions', payload: {
        workDir, mcpServers: { add: ['paper-search'] },
      } });
      assert.equal(res.statusCode, 200, res.body);
      const { args, env, allowedEnvKeys } = clients[0].startSpec;
      assert.equal(args.includes('mcp_servers.paper-search.env_vars=["SEMANTIC_SCHOLAR_API_KEY"]'), true);
      assert.equal(args.join(' ').includes(dummy), false);
      assert.equal(buildSupervisedEnv(env, allowedEnvKeys).SEMANTIC_SCHOLAR_API_KEY, dummy);
    } finally {
      if (previous === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
      else process.env.SEMANTIC_SCHOLAR_API_KEY = previous;
    }
  });

  it('gives structured Claude the mapped RKB project, and refuses an unmapped repository', async () => {
    const fixture = await createRkbFixture();
    roots.push(fixture.root);
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir] });
    const clients = [];
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(claudeSessionsPlugin, {
      streamJsonEnabled: true, sessionRoot: join(fixture.root, 'sessions'),
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' }, rkb: fixture.rkb },
      mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
      transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
    });
    const create = (dir) => app.inject({ method: 'POST', url: '/api/claude/sessions', payload: { workDir: dir, mcpServers: { add: ['rkb'] } } });
    const created = await create(workDir);
    assert.equal(created.statusCode, 200, created.body);
    const { rkb } = JSON.parse(await readFile(clients[0].startSpec.mcpConfigPath, 'utf8')).mcpServers;
    assert.equal(rkb.args.at(-1), 'alpha');
    const refused = await create(await fixture.repo('two'));
    assert.deepEqual([refused.statusCode, refused.json().code, clients.length], [503, 'rkb_project_unmapped', 1]);
  });

  it('resolves and verifies the RKB project again when a structured session resumes', async () => {
    const fixture = await createRkbFixture();
    roots.push(fixture.root);
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir] });
    const clients = [];
    const register = async () => {
      const app = Fastify({ logger: false });
      apps.push(app);
      await app.register(codexSessionsPlugin, {
        appServerEnabled: true, sessionRoot: join(fixture.root, 'sessions'),
        sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' }, rkb: fixture.rkb, researchWorkbench: { paperSearchPath: process.execPath } },
        transportFactory() { const client = new FakeTransport('codex'); clients.push(client); return client; },
      });
      return app;
    };
    const base = '/api/codex/sessions';
    const first = await register();
    const created = await first.inject({ method: 'POST', url: base, payload: { workDir, initialPrompt: 'hello', mcpServers: { add: ['rkb'] } } });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(clients[0].startSpec.args.join(' ').includes(fixture.rkb.home), false);
    const trimmed = await first.inject({ method: 'POST', url: base, payload: {
      workDir, initialPrompt: 'hello', mcpProfile: 'papers-rkb', mcpServers: { remove: ['rkb'] },
    } });
    assert.equal(trimmed.statusCode, 200, trimmed.body);
    const [url, trimmedUrl] = [created, trimmed].map((response) => `${base}/${response.json().id}`);
    for (const each of [url, trimmedUrl]) {
      await waitFor(async () => (await first.inject({ method: 'GET', url: each })).json().content.includes('Structured reply'));
    }
    await first.close();
    apps.splice(apps.indexOf(first), 1);

    const second = await register();
    await waitFor(async () => (await second.inject({ method: 'GET', url })).json().canResume);
    const refusedResume = async (code) => {
      const response = await second.inject({ method: 'POST', url: `${url}/resume` });
      assert.deepEqual([response.statusCode, response.json().code], [503, code], response.body);
      assert.doesNotMatch(response.body, /PRIVATE|private-store|projects\.json|alpha/);
      assert.equal(clients.some((client) => client.attachSpec), false);
    };
    await fixture.map({});
    await refusedResume('rkb_project_unmapped');
    await fixture.map({ alpha: [workDir] });
    await fixture.mode('legacy');
    await refusedResume('rkb_scope_unverified');
    await fixture.mode('');
    const resumed = await second.inject({ method: 'POST', url: `${url}/resume` });
    assert.equal(resumed.statusCode, 200, resumed.body);
    // Removing RKB from its profile must not bring in the plugin that bundles Zotero and Nodus, at launch or resume.
    const trimmedResume = await second.inject({ method: 'POST', url: `${trimmedUrl}/resume` });
    assert.equal(trimmedResume.statusCode, 200, trimmedResume.body);
    for (const spec of [clients[1].startSpec, clients.at(-1).attachSpec]) {
      assert.match(spec.args.join(' '), /mcp_servers\.paper-search\.command/);
      assert.doesNotMatch(spec.args.join(' '), /research-workbench|mcp_servers\.rkb/);
    }
  });

  it('checks RKB write access again when a structured Claude session resumes', async () => {
    const fixture = await createRkbFixture();
    roots.push(fixture.root);
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: { checkouts: [workDir], socket: fixture.socket } });
    await fixture.serve({ alpha: 'write' });
    const clients = [];
    const register = async () => {
      const app = Fastify({ logger: false });
      apps.push(app);
      await app.register(claudeSessionsPlugin, {
        streamJsonEnabled: true, sessionRoot: join(fixture.root, 'sessions'),
        sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' }, rkb: fixture.rkb },
        mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
        transportFactory() { const client = new FakeTransport(); clients.push(client); return client; },
      });
      return app;
    };
    const base = '/api/claude/sessions';
    const first = await register();
    const created = await first.inject({ method: 'POST', url: base, payload: { workDir, initialPrompt: 'hello', mcpServers: { add: ['rkb-write'] } } });
    assert.equal(created.statusCode, 200, created.body);
    const url = `${base}/${created.json().id}`;
    await waitFor(async () => (await first.inject({ method: 'GET', url })).json().content.includes('Structured reply'));
    await first.close();
    apps.splice(apps.indexOf(first), 1);

    // Claude resumes at boot; that attempt fails here, so the resume below is the one under test.
    FakeTransport.failNextAttach = true;
    const second = await register();
    await waitFor(() => clients[1]?.attachSpec);
    await waitFor(async () => (await second.inject({ method: 'GET', url })).json().canResume);
    await fixture.serve({ alpha: 'read' });
    const revoked = await second.inject({ method: 'POST', url: `${url}/resume` });
    assert.deepEqual([revoked.statusCode, revoked.json().code, clients.length], [503, 'rkb_scope_unverified', 2], revoked.body);
    await fixture.serve({ alpha: 'write' });
    const resumed = await second.inject({ method: 'POST', url: `${url}/resume` });
    assert.equal(resumed.statusCode, 200, resumed.body);
    const { mcpServers } = JSON.parse(await readFile(clients.at(-1).attachSpec.mcpConfigPath, 'utf8'));
    assert.deepEqual(mcpServers['rkb-write'].args.slice(1), ['alpha', '--allow-write']);
  });

  it('checks RKB write access again when a structured session resumes, and never turns a read session into a write one', async () => {
    const fixture = await createRkbFixture();
    roots.push(fixture.root);
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: { checkouts: [workDir], socket: fixture.socket } });
    await fixture.serve({ alpha: 'write' });
    const clients = [];
    const register = async () => {
      const app = Fastify({ logger: false });
      apps.push(app);
      await app.register(codexSessionsPlugin, {
        appServerEnabled: true, sessionRoot: join(fixture.root, 'sessions'),
        sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' }, rkb: fixture.rkb },
        transportFactory() { const client = new FakeTransport('codex'); clients.push(client); return client; },
      });
      return app;
    };
    const base = '/api/codex/sessions';
    const first = await register();
    const urls = [];
    for (const id of ['rkb-write', 'rkb']) {
      const created = await first.inject({ method: 'POST', url: base, payload: { workDir, initialPrompt: 'hello', mcpServers: { add: [id] } } });
      assert.equal(created.statusCode, 200, created.body);
      urls.push(`${base}/${created.json().id}`);
      await waitFor(async () => (await first.inject({ method: 'GET', url: urls.at(-1) })).json().content.includes('Structured reply'));
    }
    const { startSpec } = clients[0];
    assert.match(startSpec.args.join(' '), /mcp_servers\.rkb-write\.args=\["[^"]*rkb-mcp-launch\.mjs", "alpha", "--allow-write"\]/);
    assert.equal(startSpec.allowedEnvKeys.includes('CADRE_RKB_PROJECT_MAP_FILE'), true);
    for (const path of [fixture.rkb.projectMapFile, fixture.socket]) assert.equal(startSpec.args.join(' ').includes(path), false);
    await first.close();
    apps.splice(apps.indexOf(first), 1);

    const second = await register();
    const [writer, reader] = urls;
    await waitFor(async () => (await second.inject({ method: 'GET', url: writer })).json().canResume);
    const resume = (url, payload) => second.inject({ method: 'POST', url: `${url}/resume`, payload });
    await fixture.serve({ alpha: 'read' });
    const revoked = await resume(writer);
    assert.deepEqual([revoked.statusCode, revoked.json().code], [503, 'rkb_scope_unverified'], revoked.body);
    assert.doesNotMatch(revoked.body, /PRIVATE|private-store|projects\.json|alpha/);
    assert.equal(clients.some((client) => client.attachSpec), false);
    await fixture.serve({ alpha: 'write' });
    const read = await resume(reader, { mcpServers: { add: ['rkb-write'], remove: ['rkb'] } });
    assert.equal(read.statusCode, 200, read.body);
    assert.match(clients.at(-1).attachSpec.args.join(' '), /mcp_servers\.rkb\.args=\["[^"]*rkb-mcp-launch\.mjs", "alpha"\]/);
    assert.doesNotMatch(clients.at(-1).attachSpec.args.join(' '), /rkb-write|allow-write/);
    const resumed = await resume(writer);
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.match(clients.at(-1).attachSpec.args.join(' '), /"--allow-write"/);
  });

  it('keeps interactive Codex on the tmux provider unless opted in', () => {
    assert.equal(isCodexAppServerEnabled(''), false);
    assert.equal(isCodexAppServerEnabled('0'), false);
    assert.equal(isCodexAppServerEnabled('yes'), true);
  });
});
