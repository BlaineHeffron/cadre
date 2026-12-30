// Structured sessions whose CLI process dies at startup, through the real transports and a fake binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { AgentBusCredentialStore } from '../modules/agent-bus/mcp-auth.mjs';
import { claudeStreamJsonSessionsPlugin } from '../modules/sessions/claude-stream-json-sessions.mjs';
import { reportStartupFailures } from '../modules/sessions/session-service.mjs';

// A test server never routes its agents through the production proxy.
process.env.CADRE_DISABLE_SIDE_EFFECTS = '1';

for (const kind of ['claude', 'codex']) {
  test(`a structured ${kind} session whose process exits during startup is listed as failed and reported`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cadre-structured-failure-'));
    const workDir = join(root, 'work');
    await mkdir(join(workDir, '.git'), { recursive: true });
    const binary = join(root, kind);
    await writeFile(binary, '#!/bin/sh\n[ "$1" = --version ] && echo "1.0.0" && exit 0\necho "Error: account/read failed" >&2\nsleep 0.3\nexit 1\n', { mode: 0o755 });
    let saved = null;
    const credentialStore = new AgentBusCredentialStore({ mode: 'issue_only',
      store: { mode: 'memory', async load() { return saved; }, async save(next) { saved = structuredClone(next); }, async close() {} } });
    const reports = [];
    const app = Fastify({ logger: false });
    app.decorate('agentBusLifecycle', { sessionFailed: async (report) => { reports.push(report); } });
    t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
    await app.register(claudeStreamJsonSessionsPlugin, {
      provider: kind, binary, credentialStore, sessionRoot: join(root, 'sessions'),
      mcpDiscovery: async () => ({ authenticated: true, discoveredToolCount: 1 }),
      e2eEvidence: { proven: true, expectedVersion: 'test' },
      sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9, path: '/mcp' } },
    });

    await app.inject({ method: 'POST', url: `/api/${kind}/sessions`, payload: { workDir, sessionId: 'abc12345' } });    let session;
    for (let tries = 0; tries < 200 && !(session?.launchError && reports.length); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      [session] = (await app.inject(`/api/${kind}/sessions`)).json().sessions;
    }

    assert.equal(session.state.status, 'ended');
    assert.match(session.launchError, /^Agent process exited during startup: /);
    // Codex dies before its app-server starts here; a running App Server's stderr is never journaled.
    assert.equal(session.launchError.match(/account\/read failed/g).length, 1, session.launchError);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].sessionId, 'abc12345');
    assert.equal(reports[0].error, session.launchError);
  });
}

test('a resumed claude session that dies before answering is reported with that attempt\'s error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cadre-structured-resume-failure-'));
  const workDir = join(root, 'work');
  await mkdir(join(workDir, '.git'), { recursive: true });
  const binary = join(root, 'claude');
  // The first attempt answers one turn and exits; the resumed one dies at once.
  await writeFile(binary, `#!/bin/sh
case "$*" in *--resume*) echo "Error: resume exploded" >&2; sleep 0.3; exit 1;; esac
echo "first attempt noise" >&2
read -r prompt
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
sleep 0.3
`, { mode: 0o755 });
  let saved = null;
  const credentialStore = new AgentBusCredentialStore({ mode: 'issue_only',
    store: { mode: 'memory', async load() { return saved; }, async save(next) { saved = structuredClone(next); }, async close() {} } });
  const reports = [];
  const app = Fastify({ logger: false });
  app.decorate('agentBusLifecycle', { sessionFailed: async (report) => { reports.push(report); } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await app.register(claudeStreamJsonSessionsPlugin, {
    binary, credentialStore, sessionRoot: join(root, 'sessions'),
    mcpDiscovery: async () => ({ authenticated: true, discoveredToolCount: 1 }),
    e2eEvidence: { proven: true, expectedVersion: 'test' },
    sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9, path: '/mcp' } },
  });
  const current = async () => (await app.inject('/api/claude/sessions/abc12345')).json();
  const until = async (check) => {
    for (let tries = 0; tries < 200; tries += 1) {
      const session = await current();
      if (check(session)) return session;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('condition timeout');
  };

  await app.inject({ method: 'POST', url: '/api/claude/sessions', payload: { workDir, sessionId: 'abc12345', initialPrompt: 'hello' } });
  const first = await until((session) => session.canResume);
  assert.equal(first.launchError, '');
  assert.equal(reports.length, 0);

  await app.inject({ method: 'POST', url: '/api/claude/sessions/abc12345/resume' });
  const resumed = await until((session) => session.launchError);
  assert.match(resumed.launchError, /resume exploded/);
  assert.doesNotMatch(resumed.launchError, /first attempt noise/);
  assert.equal(reports.length, 1);
});

test('a task-owned session is left to its task to report', () => {
  let listener;
  const reports = [];
  reportStartupFailures({ subscribe: (fn) => { listener = fn; } }, 'claude', { sessionFailed: async (report) => { reports.push(report.sessionId); } });
  const failed = { launchError: 'boom', attempts: [{ attemptId: 'a' }] };
  listener({ ...failed, id: 'task', taskId: 't1' });
  listener({ ...failed, id: 'plain', attempts: [{ attemptId: 'b' }] });
  assert.deepEqual(reports, ['plain']);
});
