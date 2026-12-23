import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('coordinator cards render activity and run actions only on click, retaining summaries on failure', {
  skip: !process.env.CHROMIUM_BIN, timeout: 30000,
}, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/fixture', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { CoordinatorsPage } from '/pages/coordinators.mjs';
    render(h(CoordinatorsPage), document.getElementById('app'));
  </script>`)));
  const coordinator = {
    id: 'c1', kind: 'codex', displayName: 'Cadre project', provider: 'codex', model: 'gpt-test',
    workDir: '/home/operator/projects/very-long-project-name-that-should-wrap-without-overflow', created: Date.now() / 1000 - 7200,
    state: { status: 'working' },
    now: [{ type: 'session', id: 'child1', title: 'Implement overview', state: 'working', href: '/claude/child1' }],
    waiting: [{ type: 'queue', id: 'q1', title: 'Approve deployment', state: 'open', href: '/queue?item=q1' }],
    done: [{ type: 'room', id: 'r1', title: 'Review finished', state: 'closed', href: '/collab/r1' }],
    summary: null, brief: null,
  };
  let modelCalls = 0;
  let sends = 0;
  app.get('/api/coordinators', () => ({ coordinators: [coordinator] }));
  app.post('/api/coordinators/codex/c1/summarize', async (_req, reply) => {
    modelCalls++;
    if (modelCalls > 1) return reply.code(503).send({ error: 'Model unavailable' });
    coordinator.summary = { text: 'Building a coordinator overview with one review in flight.', updatedAt: Date.now() };
    return { summary: coordinator.summary };
  });
  app.post('/api/coordinators/codex/c1/ask-update', () => {
    sends++;
    coordinator.brief = { text: 'Tests pass; waiting for review.', updatedAt: Date.now() };
    return { ok: true };
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/fixture`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Cadre project' }).waitFor();
  for (const title of ['Now', 'Waiting on you', 'Done (last 48h)']) {
    assert.equal(await page.getByRole('heading', { name: new RegExp(title.replace(/[()]/g, '\\$&')) }).count(), 1);
  }
  assert.equal(await page.getByRole('link', { name: 'Approve deployment' }).getAttribute('href'), '/queue?item=q1');
  assert.equal(await page.getByText('Working', { exact: true }).count(), 1);
  assert.equal(modelCalls, 0);
  assert.equal(sends, 0);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  assert.equal(modelCalls, 0);
  await page.getByRole('button', { name: 'Summarize', exact: true }).evaluate((button) => { button.click(); button.click(); });
  await page.getByText('Building a coordinator overview with one review in flight.', { exact: true }).waitFor();
  assert.equal(modelCalls, 1);
  await page.getByRole('button', { name: 'Summarize', exact: true }).click();
  await page.getByRole('alert').getByText('Model unavailable').waitFor();
  assert.equal(await page.getByText('Building a coordinator overview with one review in flight.', { exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Ask coordinator for an update', exact: true }).evaluate((button) => { button.click(); button.click(); });
  await page.getByText('Tests pass; waiting for review.', { exact: true }).waitFor();
  assert.equal(sends, 1);
  await page.getByRole('status').getByText(/Update requested/).waitFor();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no overflow at ${width}px`);
  }
  assert.deepEqual(errors, []);
});
