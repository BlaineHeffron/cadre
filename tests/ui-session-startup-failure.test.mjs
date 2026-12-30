// A session that died at startup, rendered in the session card and page in headless Chromium.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('a session that died at startup shows Failed and the launch error in its card and page', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  const failed = { id: 'a1', state: { status: 'ended' }, sessionEnded: true, launchError: 'Error: account/read failed' };
  app.get('/failed', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { SessionCard } from '/components/session-card.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    isAuthenticated.value = true;
    render(h('main', { class: 'main' }, h(SessionCard, { session: ${JSON.stringify(failed)}, provider: 'codex' }),
      h(AgentSessionDetailPage, { id: 'a1', provider: 'codex' })), document.getElementById('app'));
  </script>`)));
  app.get('/api/codex/sessions/:id', () => ({ ...failed, content: '' }));
  app.get('/open', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { connectWs } from '/app/ws-client.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    isAuthenticated.value = true;
    connectWs();
    render(h('main', { class: 'main' }, h(AgentSessionDetailPage, { id: 'b2', provider: 'claude' })), document.getElementById('app'));
  </script>`)));
  // Alive when the page opens; the sweep finds the failure afterwards.
  let died = false;
  app.get('/api/claude/sessions/:id', () => ({ id: 'b2', content: 'booting', state: { status: died ? 'ended' : 'starting' }, ...(died ? { launchError: failed.launchError } : {}) }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`${origin}/failed`);
  const card = page.locator('.session-card');
  await card.getByText('Failed', { exact: true }).waitFor();
  await card.getByText('Error: account/read failed').waitFor();
  const banner = page.getByRole('alert');
  await banner.getByText('Error: account/read failed').waitFor();

  let socket;
  let onSubscribed;
  const subscribed = new Promise((resolve) => { onSubscribed = resolve; });
  await page.routeWebSocket(/\/ws$/, (ws) => {
    socket = ws;
    ws.onMessage((message) => { if (JSON.parse(message).channel === 'claude:sessions') onSubscribed(); });
  });
  await page.goto(`${origin}/open`);
  await page.getByText('booting').waitFor();
  await subscribed;
  assert.equal(await page.getByRole('alert').count(), 0);
  died = true;
  socket.send(JSON.stringify({ channel: 'claude:sessions', type: 'sessions', data: { sessions: [{ id: 'b2', launchError: failed.launchError }] } }));
  await page.getByRole('alert').getByText('Error: account/read failed').waitFor();
});
