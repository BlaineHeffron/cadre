// The session header's browser control in headless Chromium against a stubbed API.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('Actions ▾ enables a browser of the chosen kind, shows it and stops it', { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify({ forceCloseConnections: true });
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/session', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    import { ToastContainer } from '/components/toast.mjs';
    isAuthenticated.value = true;
    render(h('main', { class: 'main' }, h(AgentSessionDetailPage, { id: 'a1', provider: 'claude' }), h(ToastContainer)), document.getElementById('app'));
  </script>`)));
  const calls = [];
  let engine = null;
  app.get('/api/claude/sessions/:id', () => ({ id: 'a1', content: '● Done.', state: { status: 'ready' }, sessionName: 'claude-a1' }));
  app.get('/api/agents/browser/claude/a1', () => ({ engine }));
  app.put('/api/agents/browser/claude/a1', (req) => { calls.push(req.body.engine); engine = req.body.engine; return { engine }; });
  app.delete('/api/agents/browser/claude/a1', () => { calls.push('stop'); engine = null; return { engine }; });
  app.post('/api/*', () => ({ ok: true }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const actions = () => page.locator('.claude-session-header summary', { hasText: 'Actions' }).click();
  await page.goto(`${origin}/session`);
  await page.getByText('Done.').waitFor();
  await actions();
  await page.getByRole('button', { name: 'Enable Firefox window' }).click();
  await page.getByText('Browser: firefox').waitFor();
  await actions();
  assert.equal(await page.getByRole('button', { name: /^Enable / }).count(), 0);
  await page.getByRole('button', { name: 'Stop browser' }).click();
  await page.getByText('Browser: firefox').waitFor({ state: 'detached' });
  assert.deepEqual(calls, ['firefox', 'stop']);
});
