// The real server wires a structured session's startup failure to the agent bus, whatever order it registers in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

async function openPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

test('a structured session that dies at startup is reported to its room by the running server', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-server-failure-'));
  const workDir = join(dir, 'work');
  await mkdir(join(workDir, '.git'), { recursive: true });
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'codex'), '#!/bin/sh\necho "Error: account/read failed" >&2\nexit 1\n', { mode: 0o755 });
  const port = await openPort();
  const child = spawn(process.execPath, ['server.mjs'], { cwd: resolve('.'), stdio: 'ignore', env: {
    ...process.env, HOME: dir, DM_STATE_DIR: join(dir, 'state'), PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
    HOST: '127.0.0.1', PORT: String(port), AGENT_BUS_MCP_HTTP_PORT: String(await openPort()), AUTH_TOKEN: 'startup-failure-token',
    INTERNAL_BYPASS_TOKEN: 'startup-failure-internal', BROWSER_SESSION_SECRET: 'startup-failure-browser-session-secret',
    APP_STATE_STORAGE: 'file', DATABASE_URL: '', CODEX_APP_SERVER_ENABLED: '1', CADRE_DISABLE_SIDE_EFFECTS: '1',
    CADRE_GITHUB_AGENT_POLLER_ENABLED: '0', CADRE_GITHUB_AGENTS_ENABLED: '0', CADRE_SCHEDULED_AGENT_PUMP_ENABLED: '0', TELEGRAM_BRIDGE: '0',
  } });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    await rm(dir, { recursive: true, force: true });
  });
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer startup-failure-token', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body) });
    return response.json();
  };
  for (let tries = 0; ; tries += 1) {
    try { await call('/api/agent-bus/threads'); break; }
    catch (error) { if (tries > 200) throw error; await new Promise((done) => setTimeout(done, 100)); }
  }

  const { thread } = await call('/api/agent-bus/threads', { title: 'Review', participants: [{ kind: 'codex', sessionId: 'abc12345' }, { kind: 'codex', sessionId: 'def67890' }] });  const created = await call('/api/codex/sessions', { workDir, sessionId: 'abc12345' });
  let messages = [];
  for (let tries = 0; tries < 100 && !messages.length; tries += 1) {
    await new Promise((done) => setTimeout(done, 100));
    ({ messages } = await call(`/api/agent-bus/threads/${thread.id}?messageLimit=10`));
  }
  assert.match(messages[0]?.body || '', /codex:abc12345 failed\. [\s\S]*account\/read failed/, JSON.stringify(created));
});
