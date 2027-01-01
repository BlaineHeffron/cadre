// An opt-in browser per session, driven over a private unix socket so every provider can use it with curl
// and a session without one has no extra tools. Cadre owns the browser; the socket path is the capability.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox } from 'playwright-core';
import { exec } from '../../lib/exec.mjs';
import { onAgentSessionDeleted } from '../agent/session-delete-events.mjs';
import { runtimeStatePath } from '../ops/runtime-state.mjs';

export const BROWSER_ENGINES = ['obscura', 'chromium', 'firefox'];
const OBSCURA = {
  version: 'v0.3.0',
  // The release archive, then the binaries it holds: a cached install is checked before every run.
  x64: ['x86_64', 'ec768f4ebe0148c32985e62114397a86974691e9f0364d14b24057aab4df1bdd', {
    obscura: 'c457242eb91f7c10fbadbc3808f1b21f4f16d35e4fd74a97afa8a60f038d7af6',
    'obscura-worker': 'ce85fc0ea3e468f703ae5fcf9c3ac2ee63b1c75404e2bf3dad581287237ab032',
  }],
  arm64: ['aarch64', '36175040350220dcb4b73624b5b056aa975b6fcb4a455f1e58ace0bcf7366082', {
    obscura: '0b0451ea2ef2d718bee8232b78ddec6a17107c638e9f416f27258cb5c79a1409',
    'obscura-worker': 'e3561f5fa8f155b69abb29fbb66415db843c03fc0a5f60656845bf32a6321645',
  }],
};
const DOWNLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
const REQUEST_LIMIT_BYTES = 64 * 1024;
// Browsers get the desktop and runtime environment only: never Cadre's tokens or provider keys.
const BROWSER_ENV_RE = /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_\w+|TZ|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|XDG_(RUNTIME_DIR|SESSION_TYPE|CURRENT_DESKTOP|CONFIG_HOME|CACHE_HOME|DATA_HOME|DATA_DIRS))$/;
const browserEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([name]) => BROWSER_ENV_RE.test(name)));
// sun_path holds 108 bytes with its NUL; Node truncates a longer one instead of refusing it.
const SOCKET_PATH_LIMIT = 107;
const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const KINDS = ['claude', 'codex', 'pi', 'agy', 'deepseek'];
const ACTIONS = ['goto', 'screenshot', 'snapshot', 'click', 'type', 'scroll'];

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const active = new Map(); // "kind-id" -> browser

// Enables and stops of one session run one at a time, so a replaced browser is closed before the next opens its profile.
const turns = new Map();
// Every browser not yet torn down, bound to a session or not: shutdown stops them all.
const pending = new Set();
let closing = false;
function inTurn(key, task) {
  const run = (turns.get(key) || Promise.resolve()).then(task);
  const tail = run.catch(() => {}).then(() => { if (turns.get(key) === tail) turns.delete(key); });
  turns.set(key, tail);
  return run;
}
const stopSessionBrowser = (key) => inTurn(key, () => active.get(key)?.stop());

// Only known fields, never typed text or error messages (Playwright's quote what was typed).
function logFields(action, params, status) {
  const fields = { action: ACTIONS.includes(action) ? action : 'unknown' };
  for (const name of ['url', 'selector', 'x', 'y', 'dy', 'enter']) {
    if (['string', 'number', 'boolean'].includes(typeof params[name])) fields[name] = params[name];
  }
  if (typeof params.text === 'string') fields.textLength = params.text.length;
  if (status >= 400) fields.failed = status;
  return fields;
}

async function matches(path, sha256) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return hash.digest('hex') === sha256;
}

let installing = null;
export function ensureObscura(options) {
  installing ||= installObscura(options).finally(() => { installing = null; });
  return installing;
}

async function installObscura({ dir = runtimeStatePath('browser'), fetchImpl = fetch, timeoutMs = 180000 } = {}) {
  if (process.platform !== 'linux' || !OBSCURA[process.arch]) throw fail('Obscura is pinned for Linux x64 and arm64 only');
  const [arch, sha256, binaries] = OBSCURA[process.arch];
  const home = join(dir, `obscura-${OBSCURA.version}`);
  const intact = await Promise.all(Object.entries(binaries).map(([name, pin]) => matches(join(home, name), pin)));
  if (intact.every(Boolean)) return join(home, 'obscura');

  const url = `https://github.com/h4ckf0r0day/obscura/releases/download/${OBSCURA.version}/obscura-${arch}-linux.tar.gz`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw fail(`Obscura download failed: HTTP ${response.status}`, 502);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > DOWNLOAD_LIMIT_BYTES) throw fail('Obscura download is too large', 502);
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== sha256) throw fail(`Obscura checksum mismatch: expected ${sha256}, got ${digest}`, 502);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dir, 'obscura-download-'));
  try {
    await writeFile(join(staging, 'obscura.tar.gz'), archive);
    const extracted = await exec('tar', ['xzf', join(staging, 'obscura.tar.gz'), '-C', staging], { timeout: 60000 });
    if (extracted.code) throw fail(`Obscura extraction failed: ${extracted.stderr}`, 500);
    // Replaces only the pinned files; anything else in the directory stays.
    for (const name of Object.keys(binaries)) await rename(join(staging, name), join(home, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return join(home, 'obscura');
}

// The service may start before the desktop session exports its variables.
async function desktopEnv() {
  let env = process.env;
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) {
    const { stdout = '' } = await exec('systemctl', ['--user', 'show-environment']);
    const desktop = stdout.split('\n').filter((line) => /^(WAYLAND_DISPLAY|DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)=/.test(line));
    env = { ...env, ...Object.fromEntries(desktop.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) };
    if (!env.WAYLAND_DISPLAY && !env.DISPLAY) throw fail('No desktop session to open a browser window on', 409);
  }
  return { ...browserEnv(env), ...(env.WAYLAND_DISPLAY ? { MOZ_ENABLE_WAYLAND: '1' } : {}) };
}

async function launchObscura(dir) {
  const bin = await ensureObscura();
  const ready = join(dir, 'obscura.ready');
  await rm(ready, { force: true });
  const token = randomUUID();
  const child = spawn(bin, ['serve', '--quiet', '--port', '0', '--ready-file', ready, '--storage-dir', join(dir, 'profile-obscura')],
    { stdio: 'ignore', env: { ...browserEnv(), OBSCURA_CDP_TOKEN: token } });
  let exited = null;
  const gone = new Promise((resolve) => {
    child.on('error', (error) => { exited = error.message; resolve(); });
    child.on('exit', (code) => { exited ??= `exit ${code}`; resolve(); });
  });
  const kill = async () => {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    await gone;
    clearTimeout(force);
  };
  try {
    for (let tries = 0; !existsSync(ready); tries += 1) {
      if (exited || tries > 100) throw fail(`Obscura did not start${exited ? `: ${exited}` : ''}`, 500);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    const { host, port } = JSON.parse(await readFile(ready, 'utf8'));
    const browser = await chromium.connectOverCDP(`http://${host}:${port}`, { headers: { Authorization: `Bearer ${token}` } });
    return { context: browser.contexts()[0] || await browser.newContext(), close: async () => { try { await browser.close(); } finally { await kill(); } } };
  } catch (error) {
    await kill();
    throw error;
  }
}

async function launch(engine, dir) {
  if (engine === 'obscura') return launchObscura(dir);
  const headless = process.env.CADRE_BROWSER_HEADLESS === '1';
  const options = { headless, env: headless ? browserEnv() : await desktopEnv() };
  if (engine === 'chromium') {
    // Playwright turns the sandbox off by default; a window on the operator's desktop keeps it.
    Object.assign(options, { chromiumSandbox: !headless, args: ['--ozone-platform-hint=auto'], executablePath: process.env.CHROMIUM_BIN || undefined });
  }
  const context = await (engine === 'firefox' ? firefox : chromium).launchPersistentContext(join(dir, `profile-${engine}`), options);
  return { context, close: () => context.close() };
}

async function act(context, dir, action, params) {
  const page = context.pages().at(-1) || await context.newPage();
  page.setDefaultTimeout(Number(process.env.CADRE_BROWSER_TIMEOUT_MS) || 30000);
  const where = async () => ({ url: page.url(), title: await page.title() });
  if (action === 'goto') {
    if (!/^https?:\/\//i.test(params.url)) throw fail('goto needs an http(s) "url"');
    await page.goto(params.url);
  } else if (action === 'screenshot') {
    const path = join(dir, `shot-${Date.now()}.png`);
    await page.screenshot({ path });
    return { path, ...await where() };
  } else if (action === 'snapshot') {
    return { ...await where(), snapshot: await page.locator('body').ariaSnapshot() };
  } else if (action === 'click') {
    if (params.selector) await page.click(params.selector);
    else await page.mouse.click(Number(params.x), Number(params.y));
  } else if (action === 'type') {
    if (params.selector) await page.fill(params.selector, String(params.text ?? ''));
    else await page.keyboard.type(String(params.text ?? ''));
    if (params.enter) await page.keyboard.press('Enter');
  } else if (action === 'scroll') {
    await page.mouse.wheel(0, Number(params.dy) || 600);
  } else {
    throw fail(`Unknown action: ${action}`, 404);
  }
  return where();
}

const notice = (engine, socket, key) => `The operator enabled a browser for you (${engine}). Drive it with:
curl -sS --unix-socket ${socket} -H 'X-Browser-Key: ${key}' http://browser/ACTION -d 'JSON'
ACTION and JSON: goto {"url"}; screenshot {} (returns a PNG path); snapshot {} (page text tree); click {"selector"} or {"x","y"}; type {"text","selector"?,"enter"?}; scroll {"dy"}.`;

// The socket answers before the session has an id (a spawn puts the notice in its first prompt);
// bind() then launches the browser in that session's own directory, and actions wait for it.
export async function prepareBrowser(engine, kind) {
  if (!KINDS.includes(kind)) throw fail(`${kind} sessions cannot have a browser`);
  if (!BROWSER_ENGINES.includes(engine)) throw fail(`browser must be one of: ${BROWSER_ENGINES.join(', ')}`);
  if (engine === 'obscura') await ensureObscura();
  // Not under /tmp where possible: DeepSeek's sandbox gives the session a private one.
  const socketDir = await mkdtemp(join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'cadre-browser-'));
  const socket = join(socketDir, 's');
  // The socket can be listed by other processes; only this session is sent the key.
  const secret = randomBytes(24).toString('base64url');
  const expected = Buffer.from(secret);
  const authorized = (given) => Buffer.byteLength(given) === expected.length && timingSafeEqual(Buffer.from(given), expected);
  let settle;
  const ready = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  ready.catch(() => {});
  let key = '';
  let dir = '';
  let launching = null;
  let teardown = null;
  const record = (entry) => appendFile(join(dir, 'actions.log'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`).catch(() => {});

  const server = createServer(async (request, reply) => {
    const action = request.url.slice(1);
    let status = 200;
    let result;
    let params = {};
    try {
      if (!authorized(String(request.headers['x-browser-key'] || ''))) throw fail('Missing or wrong X-Browser-Key', 401);
      request.setEncoding('utf8');
      let body = '';
      let size = 0;
      // An oversized body is read to its end, so the refusal can be answered, but not kept.
      for await (const chunk of request) {
        size += Buffer.byteLength(chunk);
        if (size <= REQUEST_LIMIT_BYTES) body += chunk;
      }
      if (size > REQUEST_LIMIT_BYTES) throw fail('The body is too large', 413);
      let parsed = null;
      try { parsed = JSON.parse(body || '{}'); } catch { /* refused below */ }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('The body must be a JSON object');
      params = parsed;
      result = await act((await ready).context, dir, action, params);
    } catch (error) {
      status = error.statusCode || 500;
      result = { error: error.message };
    }
    if (dir) await record(logFields(action, params, status));
    reply.writeHead(status, { 'Content-Type': 'application/json' }).end(`${JSON.stringify(result)}\n`);
  });
  try {
    if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) throw fail(`Browser socket path is too long, shorten XDG_RUNTIME_DIR: ${socket}`, 500);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  } catch (error) {
    await rm(socketDir, { recursive: true, force: true });
    throw error;
  }

  const browser = {
    engine,
    notice: notice(engine, socket, secret),
    get log() { return dir && join(dir, 'actions.log'); },
    async bind(kind, sessionId) {
      if (!SESSION_ID_RE.test(sessionId)) {
        await browser.stop();
        throw fail('Invalid session id');
      }
      key = `${kind}-${sessionId}`;
      await inTurn(key, async () => {
        await active.get(key)?.stop();
        if (teardown) throw fail('Browser stopped', 409);
        active.set(key, browser);
        try {
          dir = join(runtimeStatePath('browser'), key);
          // One promise for both, so a stop meanwhile waits and nothing launches after it.
          launching = mkdir(dir, { recursive: true, mode: 0o700 }).then(() => {
            if (teardown) throw fail('Browser stopped', 409);
            return launch(engine, dir);
          });
          const launched = await launching;
          if (teardown) throw fail('Browser stopped', 409);
          // The operator closing the window stops the browser.
          launched.context.on('close', () => { void browser.stop(); });
          settle.resolve(launched);
          await record({ action: 'enable', engine });
        } catch (error) {
          settle.reject(error);
          await browser.stop();
          throw error;
        }
      });
    },
    // Every caller gets the same teardown, and it stays listed until the browser is really gone.
    stop() {
      teardown ||= (async () => {
        settle.reject(fail('Browser stopped', 409));
        server.close();
        server.closeAllConnections();
        const launched = await launching?.catch(() => null);
        await launched?.close().catch(() => {});
        await rm(socketDir, { recursive: true, force: true });
        if (dir) await record({ action: 'stop' });
        if (active.get(key) === browser) active.delete(key);
        pending.delete(browser);
      })();
      return teardown;
    },
  };
  pending.add(browser);
  if (closing) {
    await browser.stop();
    throw fail('Cadre is shutting down', 503);
  }
  return browser;
}

// For a confirmed end of the session's process. Stops the browser it had then, not a later one; the profile stays.
export function endSessionBrowser(kind, sessionId) {
  const key = `${kind}-${sessionId}`;
  const browser = active.get(key);
  return browser ? inTurn(key, () => browser.stop()) : Promise.resolve();
}

// A dashboard sign-in, which a bare bearer token is not. Not a boundary against whoever holds AUTH_TOKEN:
// that is the sign-in credential (docs/agent-browser.md).
export function assertBrowserOperator(principal) {
  if (principal?.kind !== 'dashboard') throw fail('Browser controls need a dashboard sign-in', 403);
}

export default async function agentBrowserPlugin(app) {
  const path = '/api/agents/browser/:kind/:id';
  const session = (req) => {
    const { kind, id } = req.params;
    if (!KINDS.includes(kind) || !SESSION_ID_RE.test(id)) throw fail('Unknown session', 404);
    return { kind, id, key: `${kind}-${id}` };
  };
  const status = (key) => ({ engine: active.get(key)?.engine || null, log: active.get(key)?.log || null });

  app.get(path, async (req) => {
    assertBrowserOperator(req.duenoAuth?.principal);
    return status(session(req).key);
  });

  app.put(path, async (req) => {
    assertBrowserOperator(req.duenoAuth?.principal);
    const { kind, id, key } = session(req);
    const headers = { cookie: req.headers.cookie || '', authorization: req.headers.authorization || '', origin: req.headers.origin || '', host: req.headers.host || '' };
    const url = `/api/${kind}/sessions/${encodeURIComponent(id)}`;
    const detail = await app.inject({ method: 'GET', url, headers });
    const found = detail.statusCode < 400 ? detail.json() : null;
    if (!found || found.sessionEnded || found.state?.status === 'ended') throw fail('Session is not running', 404);
    if (found.machine) throw fail('A browser is not supported for sessions on another machine', 409);
    // nono refuses the socket, and its grants are fixed at launch.
    if (found.sandbox === 'nono') throw fail('A browser is not supported for nono-sandboxed sessions', 409);
    const browser = await prepareBrowser(req.body?.engine || 'obscura', kind);
    await browser.bind(kind, id);
    const sent = await app.inject({ method: 'POST', url: `${url}/input`, headers, payload: { text: browser.notice, enter: true, queue: true, source: 'ui' } });
    if (sent.statusCode >= 400) {
      await browser.stop();
      throw fail(`Could not tell the session about its browser: ${sent.json().error}`, sent.statusCode);
    }
    return status(key);
  });

  app.delete(path, async (req) => {
    assertBrowserOperator(req.duenoAuth?.principal);
    const { key } = session(req);
    await stopSessionBrowser(key);
    return status(key);
  });

  closing = false;
  const unsubscribe = onAgentSessionDeleted(async ({ kind, sessionId }) => {
    if (!KINDS.includes(kind) || !SESSION_ID_RE.test(sessionId)) return;
    await stopSessionBrowser(`${kind}-${sessionId}`);
    // Cookies and logins go with the session; the action log stays.
    await Promise.all(BROWSER_ENGINES.map((engine) => rm(join(runtimeStatePath('browser'), `${kind}-${sessionId}`, `profile-${engine}`), { recursive: true, force: true })));
  });
  app.addHook('onClose', async () => {
    unsubscribe();
    closing = true;
    await Promise.all([...pending].map((browser) => browser.stop()));
  });
}
