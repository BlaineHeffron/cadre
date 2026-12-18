// Low data mode drops the socket while the page is hidden and backs off its reconnects; the session view must
// still catch up after a resume and after a send. Headless Chromium against a stubbed API and socket.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';

test('low data mode: the session view refetches after a resume from hidden and after a send', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  // Like the real stream, the fake socket pushes nothing on subscribe: an unchanged pane is never re-sent.
  const fake = { content: 'pane v1', wsDown: false, upgrades: 0, opens: 0, sockets: new Set(), sent: [] };
  await app.register(fastifyWebsocket);
  app.addHook('onRequest', async (req, reply) => {
    if (req.url !== '/ws') return;
    fake.upgrades += 1;
    if (fake.wsDown) return reply.code(503).send();
  });
  app.get('/ws', { websocket: true }, (socket) => {
    fake.opens += 1;
    fake.sockets.add(socket);
    socket.on('close', () => fake.sockets.delete(socket));
  });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/session', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    isAuthenticated.value = true;
    render(h('main', { class: 'main' }, h(AgentSessionDetailPage, { id: 'a1', provider: 'claude' })), document.getElementById('app'));
  </script>`)));
  app.get('/api/claude/sessions/:id', () => ({
    id: 'a1', content: fake.content, sessionName: 'claude-a1', state: { status: 'ready', capabilities: { canQueueMessage: true, canSendNow: true } },
  }));
  app.post('/api/claude/sessions/:id/input', (req) => { fake.sent.push(req.body.text); return { ok: true }; });
  app.post('/api/*', () => ({ ok: true }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('dueno_low_data_mode', '1');
    let hidden = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    window.setHidden = (next) => { hidden = next; document.dispatchEvent(new Event('visibilitychange')); };
  });
  const until = async (check) => { const end = Date.now() + 5000; while (!check()) { assert.ok(Date.now() < end, 'timed out'); await new Promise((r) => setTimeout(r, 25)); } };

  await page.goto(`${origin}/session`);
  await page.getByText('pane v1').waitFor();
  await until(() => fake.sockets.size === 1);

  // Hidden: low data mode closes the socket. The pane changes meanwhile; visible again, the reopened socket refetches it.
  await page.evaluate(() => window.setHidden(true));
  await until(() => fake.sockets.size === 0);
  fake.content = 'pane v2 after resume';
  await page.evaluate(() => window.setHidden(false));
  await page.getByText('pane v2 after resume').waitFor();

  // The socket drops and reconnects fail until low data mode backs off for several seconds.
  fake.wsDown = true;
  const upgrades = fake.upgrades;
  for (const socket of fake.sockets) socket.terminate();
  await until(() => fake.upgrades >= upgrades + 2);
  fake.wsDown = false;
  fake.content = 'pane v3 after send';
  const opens = fake.opens;

  // A send resumes the socket at once instead of waiting out the backoff, and the reopen refreshes the view.
  await page.getByLabel('Session prompt').fill('hello');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('pane v3 after send').waitFor({ timeout: 2500 });
  assert.equal(fake.opens, opens + 1);
  assert.deepEqual(fake.sent, ['hello']);
  assert.deepEqual(errors, []);
});
