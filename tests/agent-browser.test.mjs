// The opt-in session browser: enabled by the operator, driven with the very command the session is sent, stopped.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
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
  const key = notice.match(/X-Browser-Key: ([\w-]+)/)[1];
  const post = async (action, body, sentKey = key) => {
    const header = sentKey ? ['-H', `X-Browser-Key: ${sentKey}`] : [];
    const { stdout } = await run('curl', ['-sS', '--unix-socket', socket, ...header, `http://browser/${action}`, '--data-binary', body]);
    return JSON.parse(stdout);
  };
  return { socket, key, post, call: (action, params = {}) => post(action, JSON.stringify(params)) };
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
  const { call, post } = client(sent[0].text);
  await call('goto', { url: origin });
  for (const body of ['null', '[1]', '"secretfixture"', '{secretfixture']) {
    assert.match((await post('type', body)).error, /JSON object/);
  }
  assert.match((await call('type', { selector: '#q', text: 'x'.repeat(70000) })).error, /too large/);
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
  await cadre(t);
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

test('the socket answers only to the key its own session was sent', async (t) => {
  await cadre(t);
  const first = await prepareBrowser('chromium', 'claude');
  const second = await prepareBrowser('chromium', 'claude');
  t.after(() => Promise.all([first.stop(), second.stop()]));
  const mine = client(first.notice);
  const theirs = client(second.notice);
  assert.notEqual(mine.key, theirs.key);
  for (const key of ['', 'wrong', theirs.key]) {
    assert.match((await mine.post('goto', '{}', key)).error, /X-Browser-Key/);
  }
});

// The processes this test has started that are still alive.
async function descendants() {
  const parents = new Map();
  for (const pid of (await readdir('/proc')).filter((name) => /^\d+$/.test(name))) {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    if (!/^State:\s*Z/m.test(status)) parents.set(Number(pid), Number(status.match(/^PPid:\s*(\d+)/m)?.[1]));
  }
  const descends = (pid) => pid > 1 && (parents.get(pid) === process.pid || descends(parents.get(pid)));
  return [...parents.keys()].filter(descends);
}

async function runtimeDir(t, prefix = 'run-') {
  const before = process.env.XDG_RUNTIME_DIR;
  const runtime = await mkdtemp(join(tmpdir(), prefix));
  process.env.XDG_RUNTIME_DIR = runtime;
  t.after(() => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; });
  return runtime;
}

test('shutdown stops browsers no session is bound to yet, and none starts after it', async (t) => {
  const runtime = await runtimeDir(t);
  const { app } = await cadre(t);
  const idle = await prepareBrowser('chromium', 'claude');
  const preparing = prepareBrowser('chromium', 'claude');
  await app.close();
  await assert.rejects(preparing, { statusCode: 503 });
  await assert.rejects(prepareBrowser('chromium', 'claude'), { statusCode: 503 });
  await assert.rejects(idle.bind('claude', 'late'), { statusCode: 409 });
  assert.deepEqual(await readdir(runtime), []);
  await cadre(t);
});

test('a stop at any point of a bind leaves no browser behind', browserTest, async (t) => {
  await cadre(t);
  for (const ticks of [0, 1, 2, 3, 5, 8, 13, 40]) {
    const browser = await prepareBrowser('chromium', 'claude');
    const bound = browser.bind('claude', 'racing').catch(() => {});
    for (let tick = 0; tick < ticks; tick += 1) await null;
    await browser.stop();
    await bound;
    assert.ok(!existsSync(client(browser.notice).socket));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await descendants(), []);
});

test('a socket path too long for Unix is refused and leaves nothing', async (t) => {
  const runtime = await runtimeDir(t, `run-${'x'.repeat(100)}-`);
  await assert.rejects(prepareBrowser('chromium', 'claude'), /too long/);
  assert.deepEqual(await readdir(runtime), []);
});

test('a browser gets none of the secrets in Cadre\'s environment', browserTest, async (t) => {
  process.env.AUTH_TOKEN = 'operator-fixture';
  process.env.PROVIDER_API_KEY = 'provider-fixture';
  t.after(() => { delete process.env.AUTH_TOKEN; delete process.env.PROVIDER_API_KEY; });
  const { browser } = await cadre(t);
  await browser('PUT', { engine: 'chromium' });
  const environments = await Promise.all((await descendants())
    .map((pid) => readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '')));
  assert.ok(environments.some((env) => env.includes('HOME=')), 'found the browser');
  assert.ok(!environments.some((env) => /operator-fixture|provider-fixture/.test(env)));
});

test('a failed preparation leaves no worktree, and a failed worktree leaves no socket', async (t) => {
  await cadre(t);
  const before = process.env.XDG_RUNTIME_DIR;
  const runtime = await mkdtemp(join(tmpdir(), 'run-'));
  process.env.XDG_RUNTIME_DIR = runtime;
  t.after(() => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; });
  let worktrees = 0;
  const api = buildAgentInterface({
    getPreferences: async () => ({ providers: { codex: { enabled: true } } }),
    requestImpl: async () => ({}),
    worktreeCreator: async () => { worktrees += 1; throw new Error('no worktree'); },
  });
  const spawn = (browser) => api.createInteractiveSession({
    provider: 'codex', workDir: '/tmp', isolatedWorktree: true, browser, _serverAuthContext: { principal: DASHBOARD },
  });
  await assert.rejects(spawn('lynx'), { statusCode: 400 });
  assert.equal(worktrees, 0);
  await assert.rejects(spawn('chromium'), /no worktree/);
  assert.deepEqual(await readdir(runtime), []);

  const unbound = await prepareBrowser('chromium', 'codex');
  await assert.rejects(unbound.bind('codex', '../escape'), { statusCode: 400 });
  assert.deepEqual(await readdir(runtime), []);
});

test('only the signed-in operator enables a browser, on a running local session', async (t) => {
  for (const principal of [{ type: 'agent', kind: 'claude', sessionId: 's1' }, { type: 'ui', kind: 'operator', sessionId: 'bearer' }]) {
    const { sent, browser } = await cadre(t, { principal });
    assert.equal((await browser('PUT', { engine: 'chromium' })).status, 403);
    assert.equal((await browser('GET')).status, 403);
    assert.equal((await browser('DELETE')).status, 403);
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

test('a spawn without a browser is untouched, and only the operator may ask for one', async (t) => {
  await cadre(t);
  const { bodies, spawn } = spawner();
  await spawn({});
  assert.equal(bodies[0].initialPrompt, 'Check the shop');
  await assert.rejects(spawn({ browser: 'chromium' }, { type: 'agent', kind: 'claude', sessionId: 'a' }), { statusCode: 403 });
  await assert.rejects(spawn({ browser: 'chromium', machine: 'w1' }), { statusCode: 400 });
  await assert.rejects(prepareBrowser('chromium', 'codex-app-server'), { statusCode: 400 });
  assert.equal(bodies.length, 1);
});

test('a spawn with a browser starts with a working one', browserTest, async (t) => {
  await cadre(t);
  const origin = await site(t);
  const { bodies, spawn } = spawner();
  await spawn({ browser: 'chromium' }); // closing the app stops it
  assert.match(bodies[0].initialPrompt, /^Check the shop\n\nThe operator enabled/);
  assert.equal((await client(bodies[0].initialPrompt).call('goto', { url: origin })).title, 'Shop');
});

test('a spawn whose prompt was not delivered gets no browser, and says so', async (t) => {
  await cadre(t);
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

test('a cached Obscura that differs from the pin is not run, and other files stay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obscura-test-'));
  const home = join(dir, 'obscura-v0.3.0');
  await mkdir(home);
  await writeFile(join(home, 'obscura'), 'altered');
  await writeFile(join(home, 'notes'), 'mine');
  await assert.rejects(ensureObscura({ dir, fetchImpl: async () => new Response('tampered') }), /checksum mismatch/);
  assert.equal(await readFile(join(home, 'notes'), 'utf8'), 'mine');
});

test('the Obscura download is bounded in size and time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obscura-test-'));
  const chunk = new Uint8Array(8 * 1024 * 1024);
  const endless = async () => new Response(new ReadableStream({ pull: (stream) => stream.enqueue(chunk) }));
  await assert.rejects(ensureObscura({ dir, fetchImpl: endless }), /too large/);
  const stalled = async (_url, { signal }) => new Promise((_resolve, reject) => {
    const hold = setInterval(() => {}, 1000);
    signal.addEventListener('abort', () => { clearInterval(hold); reject(signal.reason); });
  });
  await assert.rejects(ensureObscura({ dir, fetchImpl: stalled, timeoutMs: 50 }), { name: 'TimeoutError' });
});
