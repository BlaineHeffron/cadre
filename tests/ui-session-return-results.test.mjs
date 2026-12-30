// The session header's result forwarding switch in headless Chromium against a stubbed API.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('Actions ▾ switches result forwarding, stating its cost before turning it on', { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/session', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import Router from 'preact-router';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    import { ToastContainer } from '/components/toast.mjs';
    isAuthenticated.value = true;
    const Page = ({ id, kind }) => h(AgentSessionDetailPage, { id, provider: kind });
    render(h('main', { class: 'main' }, h(Router, null, h(Page, { path: '/session', id: 'a1', kind: 'claude' }), h(Page, { path: '/:kind/:id' })), h(ToastContainer)), document.getElementById('app'));
  </script>`)));
  const puts = [];
  const fake = { returnResults: false, refuse: false, spawner: { kind: 'claude', sessionId: 'c00d1' } };
  app.get('/api/claude/sessions/:id', (req) => ({
    id: req.params.id, content: '● Done.', state: { status: 'ready' }, sessionName: `claude-${req.params.id}`, provider: 'anthropic',
    workDir: '/work/app', returnResults: fake.returnResults, spawner: fake.spawner,
  }));
  app.put('/api/claude/sessions/:id', (req, reply) => {
    if (fake.refuse) return reply.code(503).send({ error: 'Machine unreachable' });
    puts.push(req.body);
    fake.returnResults = req.body.returnResults;
    return { ok: true };
  });
  app.post('/api/*', () => ({ ok: true }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const errors = [];
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    fake.returnResults = false;
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(5000);
    page.on('pageerror', (error) => errors.push(error.message));
    const dialogs = [];
    let accept = false;
    page.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await (accept ? dialog.accept() : dialog.dismiss()); });
    const shot = (name) => process.env.RETURN_RESULTS_SCREENSHOTS
      && page.screenshot({ path: `${process.env.RETURN_RESULTS_SCREENSHOTS}/${name}-${width}x${height}.png` });
    const actions = () => page.locator('.claude-session-header summary', { hasText: 'Actions' }).click();
    const badge = page.getByRole('link', { name: 'Forwarding results to c00d1' });
    const before = puts.length;
    const stop = page.getByRole('button', { name: 'Stop forwarding' });
    // A phone's header has no room for badges, so there the Actions menu shows the state.
    const shows = async (on) => {
      if (width < 768) await actions();
      await (width < 768 ? stop : badge).waitFor({ state: on ? 'visible' : 'hidden' });
      if (width < 768) await actions();
    };

    await page.goto(`${origin}/session`);
    await page.getByText('Done.').waitFor();
    await actions();
    await shot('off');
    // Declining the stated cost changes nothing.
    await page.getByRole('button', { name: 'Forward results…' }).click();
    assert.match(dialogs.at(-1), /claude c00d1\?.*extra context and tokens every turn/);
    assert.equal(puts.length, before);
    await shows(false);

    accept = true;
    await actions();
    await page.getByRole('button', { name: 'Forward results…' }).click();
    await page.getByText('Result forwarding on').waitFor();
    await shows(true);
    if (width >= 768) assert.equal(await badge.getAttribute('href'), '/claude/c00d1');
    await actions();
    await shot('on');
    await actions();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');

    // A refusal is reported and leaves it on.
    fake.refuse = true;
    await actions();
    await stop.click();
    await page.getByText('Result forwarding not changed: Machine unreachable').waitFor();
    await shows(true);
    fake.refuse = false;

    // Turning it off costs nothing, so it does not ask.
    const asked = dialogs.length;
    await actions();
    await stop.click();
    await page.getByText('Result forwarding off').waitFor();
    await shows(false);
    assert.equal(dialogs.length, asked);
    assert.deepEqual(puts.slice(before), [{ returnResults: true }, { returnResults: false }]);
    await page.close();
  }

  // A session nobody spawned has nobody to forward to.
  fake.spawner = null;
  const page = await browser.newPage();
  await page.goto(`${origin}/session`);
  await page.getByText('Done.').waitFor();
  await page.locator('.claude-session-header summary', { hasText: 'Actions' }).click();
  assert.equal(await page.getByRole('button', { name: /forward/i }).count(), 0);
  assert.deepEqual(errors, []);
});
