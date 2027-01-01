// The opt-in session browser: enabled by the operator, driven with the very command the session is sent, stopped.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { buildAgentInterface } from '../modules/agent/interface.mjs';
import { notifyAgentSessionDeleted } from '../modules/agent/session-delete-events.mjs';
import agentBrowserPlugin, { ensureObscura, prepareBrowser } from '../modules/sessions/agent-browser.mjs';

process.env.CADRE_BROWSER_HEADLESS = '1';
const browserTest = { skip: !process.env.CHROMIUM_BIN, timeout: 60000 };
const DASHBOARD = { type: 'ui', kind: 'dashboard', sessionId: 'browser' };
const run = promisify(execFile);

// Runs the command exactly as the notice gives it.
function client(notice) {
  const socket = notice.match(/--unix-socket (\S+)/)[1];
  return {
    socket,
    async call(action, params = {}) {
      const { stdout } = await run('curl', ['-sS', '--unix-socket', socket, `http://browser/${action}`, '-d', JSON.stringify(params)]);
      return JSON.parse(stdout);
    },
  };
}

async function site(t) {
  // The browser under test keeps its connection open.
  const app = Fastify({ forceCloseConnections: true });
  app.get('/', (_req, reply) => reply.type('text/html').send(`<title>Shop</title><body style="height:3000px">
    <input id="q" aria-label="Search"><input id="locked" readonly><button onclick="document.title='Found ' + q.value">Go</button></body>`));
  t.after(() => app.close());
  return app.listen({ host: '127.0.0.1', port: 0 });
}

async function cadre(t, { principal = DASHBOARD, detail = { state: { status: 'ready' } } } = {}) {
  const app = Fastify();
  const sent = [];
  app.addHook('onRequest', async (req) => { req.duenoAuth = { principal }; });
  app.get('/api/claude/sessions/:id', async () => detail);
  app.post('/api/claude/sessions/:id/input', async (req) => { sent.push(req.body); return { ok: true }; });
  await app.register(agentBrowserPlugin);
  t.after(() => app.close());
  const browser = async (method, payload) => {
    const response = await app.inject({ method, url: '/api/agents/browser/claude/s1', payload });
    return { status: response.statusCode, ...response.json() };
  };
  return { app, sent, browser };
}

test('the operator enables a browser, the session drives it with the command it is sent, and stop ends it', browserTest, async (t) => {
  const origin = await site(t);
  const { sent, browser } = await cadre(t);
  assert.equal((await browser('GET')).engine, null);
  assert.equal((await browser('PUT', { engine: 'chromium' })).engine, 'chromium');
  const { call, socket } = client(sent[0].text);
  assert.equal(sent[0].queue, true);

  assert.equal((await call('goto', { url: origin })).title, 'Shop');
  const shot = await call('screenshot');
  assert.equal((await readFile(shot.path)).subarray(1, 4).toString(), 'PNG');
  await call('type', { selector: '#q', text: 'hunter2' });
  assert.equal((await call('click', { selector: 'text=Go' })).title, 'Found hunter2');
  assert.match((await call('snapshot')).snapshot, /button "Go"/);
  assert.equal((await call('scroll', { dy: 500 })).url, `${origin}/`);
  assert.match((await call('goto', { url: 'file:///etc/passwd' })).error, /http/);
  assert.match((await call('fly')).error, /Unknown action/);

  const { log } = await browser('GET');
  const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(entries.map((entry) => entry.action), ['enable', 'goto', 'screenshot', 'type', 'click', 'snapshot', 'scroll', 'goto', 'unknown']);
  assert.equal(entries[3].textLength, 7);
  assert.deepEqual(entries.at(-1), { at: entries.at(-1).at, action: 'unknown', failed: 404 });

  assert.equal((await browser('DELETE')).engine, null);
  assert.ok(!existsSync(socket));
  await assert.rejects(call('screenshot'));
  assert.match(await readFile(log, 'utf8'), /"action":"stop"/);
});

test('bad requests and failed actions leave the browser working and typed text out of the log', browserTest, async (t) => {
  const origin = await site(t);
  const { sent, browser } = await cadre(t);
  await browser('PUT', { engine: 'chromium' });
  const { call, socket } = client(sent[0].text);
  await call('goto', { url: origin });
  for (const body of ['null', '[1]', '"secretfixture"', '{secretfixture']) {
    const { stdout } = await run('curl', ['-sS', '--unix-socket', socket, 'http://browser/type', '-d', body]);
    assert.match(JSON.parse(stdout).error, /JSON object/);
  }
  process.env.CADRE_BROWSER_TIMEOUT_MS = '1000';
  t.after(() => { delete process.env.CADRE_BROWSER_TIMEOUT_MS; });
  assert.match((await call('type', { selector: '#locked', text: 'secretfixture' })).error, /secretfixture/);
  await call('type', { selector: '#q', text: 'héllo 日本', extra: 'secretfixture' });
  assert.equal((await call('click', { selector: 'text=Go' })).title, 'Found héllo 日本');
  assert.ok(!(await readFile((await browser('GET')).log, 'utf8')).includes('secretfixture'));
});

test('simultaneous enables leave one browser, which stop ends', browserTest, async (t) => {
  const { sent, browser } = await cadre(t);
  const results = await Promise.all([1, 2, 3].map(() => browser('PUT', { engine: 'chromium' })));
  assert.deepEqual(results.map((result) => result.status), [200, 200, 200]);
  const sockets = sent.map((message) => client(message.text).socket);
  assert.equal(sockets.filter((socket) => existsSync(socket)).length, 1);
  assert.equal((await browser('DELETE')).engine, null);
  assert.equal(sockets.filter((socket) => existsSync(socket)).length, 0);
});

test('the socket sits in the runtime directory, which a private /tmp does not hide', async (t) => {
  const before = process.env.XDG_RUNTIME_DIR;
  const runtime = await mkdtemp(join(tmpdir(), 'run-'));
  process.env.XDG_RUNTIME_DIR = runtime;
  t.after(() => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; });
  const browser = await prepareBrowser('chromium', 'claude');
  t.after(() => browser.stop());
  assert.ok(client(browser.notice).socket.startsWith(`${runtime}/cadre-browser-`));
});

test('deleting a session stops its browser and drops its profile', browserTest, async (t) => {
  const { sent, browser } = await cadre(t);
  await browser('PUT', { engine: 'chromium' });
  const { log } = await browser('GET');
  const dir = join(log, '..');
  assert.ok((await readdir(dir)).includes('profile-chromium'));
  await notifyAgentSessionDeleted({ kind: 'claude', sessionId: 's1' });
  assert.ok(!existsSync(client(sent[0].text).socket));
  assert.ok(!(await readdir(dir)).includes('profile-chromium'));
});

test('only the signed-in operator enables a browser, on a running local session', async (t) => {
  for (const principal of [{ type: 'agent', kind: 'claude', sessionId: 's1' }, { type: 'ui', kind: 'operator', sessionId: 'bearer' }]) {
    const { sent, browser } = await cadre(t, { principal });
    assert.equal((await browser('PUT', { engine: 'chromium' })).status, 403);
    assert.deepEqual(sent, []);
  }
  assert.equal((await (await cadre(t, { detail: { state: { status: 'ended' } } })).browser('PUT', {})).status, 404);
  assert.equal((await (await cadre(t, { detail: { machine: { id: 'w1' } } })).browser('PUT', {})).status, 409);
  assert.equal((await (await cadre(t, { detail: { sandbox: 'nono' } })).browser('PUT', {})).status, 409);
  assert.equal((await (await cadre(t)).browser('PUT', { engine: 'lynx' })).status, 400);
});

function spawner(created = {}) {
  const bodies = [];
  const api = buildAgentInterface({
    getPreferences: async () => ({ providers: { codex: { enabled: true } } }),
    requestImpl: async (path, { method, body } = {}) => {
      if (method === 'POST' && path === '/api/codex/sessions') { bodies.push(body); return { id: 'spawned1', ...created }; }
      return {};
    },
  });
  const spawn = (extra, principal = DASHBOARD) => api.createInteractiveSession({
    provider: 'codex', workDir: '/tmp', initialPrompt: 'Check the shop', _serverAuthContext: { principal }, ...extra,
  });
  return { bodies, spawn };
}

test('a spawn without a browser is untouched, and only the operator may ask for one', async () => {
  const { bodies, spawn } = spawner();
  await spawn({});
  assert.equal(bodies[0].initialPrompt, 'Check the shop');
  await assert.rejects(spawn({ browser: 'chromium' }, { type: 'agent', kind: 'claude', sessionId: 'a' }), { statusCode: 403 });
  await assert.rejects(spawn({ browser: 'chromium', machine: 'w1' }), { statusCode: 400 });
  await assert.rejects(prepareBrowser('chromium', 'codex-app-server'), { statusCode: 400 });
  assert.equal(bodies.length, 1);
});

test('a spawn with a browser starts with a working one', browserTest, async (t) => {
  const origin = await site(t);
  const { bodies, spawn } = spawner();
  await spawn({ browser: 'chromium' });
  await cadre(t); // closing it stops every browser
  assert.match(bodies[0].initialPrompt, /^Check the shop\n\nThe operator enabled/);
  assert.equal((await client(bodies[0].initialPrompt).call('goto', { url: origin })).title, 'Shop');
});

test('a spawn whose prompt was not delivered gets no browser, and says so', async () => {
  const { bodies, spawn } = spawner({ initialPromptError: 'CLI not ready' });
  const result = await spawn({ browser: 'chromium' });
  assert.deepEqual(result.warnings.map((warning) => warning.code), ['browser_failed']);
  assert.match(result.warnings[0].message, /CLI not ready/);
  assert.ok(!existsSync(client(bodies[0].initialPrompt).socket));
});

test('Obscura is not installed unless the download matches its pinned checksum', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obscura-test-'));
  await assert.rejects(ensureObscura({ dir, fetchImpl: async () => new Response('tampered') }), /checksum mismatch/);
  assert.deepEqual(await readdir(dir), []);
});
