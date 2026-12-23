import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';
import { coordinatorsPlugin } from '../modules/agent/coordinators.mjs';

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
  app.addHook('onRequest', async (req) => {
    if (req.headers['test-agent']) req.duenoAuth = { authenticated: true, principal: { type: 'agent', kind: 'codex', sessionId: 'c1' } };
  });
  const coordinator = {
    id: 'c1', kind: 'codex', promptProfile: 'coordinator', displayName: 'Cadre project', provider: 'codex', model: 'gpt-test',
    workDir: '/home/operator/projects/very-long-project-name-that-should-wrap-without-overflow', created: Date.now() / 1000 - 7200,
    state: { status: 'working' },
  };
  let modelCalls = 0;
  let sends = 0;
  let failDm = false;
  app.get('/api/agent-bus/participants', () => ({ sessions: { codex: [coordinator], claude: [{
    id: 'child1', displayName: 'Implement overview', provider: 'claude', model: 'sonnet-test', spawner: { kind: 'codex', sessionId: 'c1' }, state: { status: 'working' },
  }, {
    id: 'child2', displayName: 'No transcript child', provider: 'claude', model: 'haiku-test',
    spawner: { kind: 'codex', sessionId: 'c1' }, state: { status: 'ended' }, endedAt: Date.now(),
  }, { id: 'reviewer1', displayName: 'Reviewer', provider: 'claude', model: 'haiku-test', state: { status: 'ready' } }] } }));
  app.get('/api/agent-bus/threads', () => ({ threads: [{
    id: 'r1', title: 'Review finished', createdBy: { kind: 'codex', sessionId: 'c1' }, status: 'closed', updatedAt: Date.now(),
    participants: [{ kind: 'claude', sessionId: 'reviewer1', display_name: 'Reviewer' }],
    latestActivity: { text: 'Overview review approved. ThisLongUnbrokenActivityExcerptMustWrapWithinTheCoordinatorCardAtTheSmallestSupportedPhoneWidth', updatedAt: Date.now() - 180000, from: { kind: 'claude', sessionId: 'reviewer1' } },
  }] }));
  app.get('/api/command-center/work-queue', () => ({ items: [{
    id: 'q1', sessionKind: 'codex', sessionId: 'c1', title: 'Approve deployment', status: 'open',
  }] }));
  app.get('/api/codex/sessions/c1/transcript', () => ({ messages: [{ role: 'assistant', text: 'Building the overview.' }] }));
  app.get('/api/claude/sessions/child1/transcript', () => ({ messages: [
    { role: 'user', text: 'Implement coordinator cards with real activity records', timestamp: new Date(Date.now() - 3600000).toISOString() },
    { role: 'assistant', text: 'Finished the activity rows; checking phone layout.', timestamp: new Date(Date.now() - 120000).toISOString() },
  ] }));
  app.get('/api/claude/sessions/child2/transcript', () => ({ messages: [] }));
  app.post('/api/agent-bus/dm', async (req, reply) => {
    sends++;
    if (failDm) return reply.code(503).send({ error: 'Delivery unavailable' });
    assert.equal(req.body.target.sessionId, 'c1');
    assert.match(req.body.body, /set_brief/);
    const brief = await app.inject({ method: 'POST', url: '/api/coordinators/brief', headers: { 'test-agent': '1' }, payload: { text: 'Tests pass; waiting for review.' } });
    assert.equal(brief.statusCode, 200);
    return { message: { id: 'm1' } };
  });
  await app.register(coordinatorsPlugin, {
    backingStore: { load: async () => ({}), save: async () => {} },
    model: async (prompt) => {
      modelCalls++;
      assert.match(prompt, /Building the overview/);
      if (modelCalls > 1) throw new Error('Model unavailable');
      return 'Building a coordinator overview with one review in flight.';
    },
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
  assert.equal(await page.getByText('claude / sonnet-test', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Task: Implement coordinator cards with real activity records', { exact: true }).count(), 1);
  const latestChild = page.getByText(/Finished the activity rows; checking phone layout/);
  assert.match(await latestChild.innerText(), /2m ago/);
  assert.equal(await page.getByText(/Overview review approved/).count(), 1);
  assert.equal(await page.getByText('No recent activity', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Reviewer · claude / haiku-test / ready', { exact: true }).count(), 1);
  assert.match(await page.getByText(/Overview review approved/).innerText(), /claude:reviewer1/);
  assert.equal(modelCalls, 0);
  assert.equal(sends, 0);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  assert.equal(modelCalls, 0);
  await page.getByRole('button', { name: 'Summarize', exact: true }).evaluate((button) => { button.click(); button.click(); });
  await page.getByText('Building a coordinator overview with one review in flight.', { exact: true }).waitFor();
  assert.equal(modelCalls, 1);
  await page.getByRole('button', { name: 'Summarize', exact: true }).click();
  await page.getByRole('alert').getByText(/Model unavailable|Unable to generate summary/).waitFor();
  assert.equal(await page.getByText('Building a coordinator overview with one review in flight.', { exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Ask coordinator for an update', exact: true }).evaluate((button) => { button.click(); button.click(); });
  await page.getByText('Tests pass; waiting for review.', { exact: true }).waitFor();
  assert.equal(sends, 1);
  await page.getByRole('status').getByText(/Update requested/).waitFor();
  failDm = true;
  await page.getByRole('button', { name: 'Ask coordinator for an update', exact: true }).click();
  await page.getByRole('alert').getByText('Delivery unavailable').waitFor();
  assert.equal(sends, 2);
  assert.equal(await page.getByText('Tests pass; waiting for review.', { exact: true }).count(), 1);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no overflow at ${width}px`);
  }
  assert.deepEqual(errors, []);
});
