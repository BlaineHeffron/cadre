// An agy answer from the session page to the row it names, through the real session server and a real tmux pane.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';

test('an agy answer picks its own row after the highlight moved, through the real keys route and tmux', { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const home = await mkdtemp(join(tmpdir(), 'cadre-agy-answer-'));
  const socket = join(home, 'tmux.sock');
  const tmux = (...args) => execFileSync('/usr/bin/tmux', ['-S', socket, ...args], { encoding: 'utf8' });
  const previous = { ...process.env };
  const app = Fastify();
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    try { tmux('kill-server'); } catch { /* never started */ }
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(home, { recursive: true, force: true });
  });
  // The captured prompt, with a highlight that moves and wraps as agy's does and Enter taking the highlighted row.
  const picked = join(home, 'picked');
  const menu = join(home, 'menu.mjs');
  await writeFile(menu, `import { readFileSync, writeFileSync } from 'node:fs';
const pane = readFileSync(${JSON.stringify(join(root, 'tests/fixtures/terminal/agy-permission.pane'))}, 'utf8').trimEnd().split('\\n').slice(-18).join('\\r\\n');
let row = 1;
const draw = () => process.stdout.write('\\x1b[2J\\x1b[H' + pane.replace('> 1. ', '  1. ').replace('  ' + row + '. ', '> ' + row + '. '));
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => {
  for (const key of String(data).match(/\\x1b[[O][AB]|\\r/g) || []) {
    if (key === '\\r') { writeFileSync(${JSON.stringify(picked)}, String(row)); process.stdout.write('\\x1b[2J\\x1b[H' + '─'.repeat(80) + '\\r\\n>\\r\\n' + '─'.repeat(80) + '\\r\\n? for shortcuts        Gemini Neon · medium'); return; }
    row = (row + (key.endsWith('A') ? 2 : 0)) % 4 + 1;
  }
  draw();
});
draw();
`);
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin/tmux'), `#!/bin/sh\nexec /usr/bin/tmux -S '${socket}' "$@"\n`);
  await chmod(join(home, 'bin/tmux'), 0o755);
  await mkdir(join(home, 'work/.git'), { recursive: true });
  await mkdir(join(home, 'state'), { recursive: true });
  await writeFile(join(home, 'state/agy_sessions.json'), JSON.stringify([{ id: 'moved1', tmuxSession: 'agy-moved1', source: 'dashboard', workDir: join(home, 'work'), created: Date.now(), provider: 'agy', runtime: 'agy' }]));
  Object.assign(process.env, { HOME: home, PATH: `${home}/bin:${previous.PATH}`, CADRE_STATE_DIR: join(home, 'state'), APP_STATE_STORAGE: 'file', AGY_SESSIONS_STORAGE: 'file', DATABASE_URL: '', CADRE_DISABLE_SIDE_EFFECTS: '1' });
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'agy-moved1', '-x', '80', '-y', '40', process.execPath, menu);
  const { agySessionsPlugin } = await import('../modules/sessions/agy-sessions.mjs');
  await app.register(fastifyWebsocket);
  // The signed-in operator, as the login leaves them on a request.
  app.addHook('onRequest', async (req) => { req.duenoAuth = { authenticated: true, principal: { type: 'ui', kind: 'browser', sessionId: 'operator' } }; });
  app.get('/ws', { websocket: true }, () => {});
  await app.register(agySessionsPlugin, { wsManager: { broadcast() {}, onChannel() {}, channels: new Map() } });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/api/auth/status', () => ({ authenticated: true }));
  app.get('/api/*', () => ({ sessions: [], tasks: [], threads: [], items: [] }));
  app.get('/*', (_req, reply) => reply.type('text/html').send(index));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto(`${origin}/agy/moved1`);
  const first = page.getByRole('button', { name: 'Yes, run command', exact: true });
  await first.waitFor();
  // The highlight moves to "always allow" behind the page's back, while the server's cached pane still has it on the
  // first row: nothing is sent, and the page takes the new pane.
  tmux('send-keys', '-t', 'agy-moved1', 'Down');
  await first.click();
  await page.getByText('The prompt changed; nothing was sent').waitFor();
  await assert.rejects(readFile(picked));
  const answered = page.waitForResponse((response) => response.url().endsWith('/keys'));
  await first.click();
  assert.equal((await answered).status(), 200);
  assert.equal(await readFile(picked, 'utf8'), '1');
});
