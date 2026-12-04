// The real Agents page sorts by latest activity by default, on phone and desktop, and remembers a switch.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

const now = Date.now();
// 'older' was created first but finished a turn most recently.
const sessions = [
  { id: 'n1', displayName: 'newer idle', workDir: '/home/me/repo', tmuxSession: 'claude-n1', created: Math.floor((now - 60_000) / 1000), state: { status: 'ready' } },
  { id: 'o1', displayName: 'older active', workDir: '/home/me/repo', tmuxSession: 'claude-o1', created: Math.floor((now - 3_600_000) / 1000), state: { status: 'ready', completedTurnAt: now - 5_000 } },
];

test('Agents list defaults to Latest and persists the chosen sort on phone and desktop', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/fixture', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentsPage } from '/pages/agents.mjs';
    isAuthenticated.value = true;
    render(h(AgentsPage, {}), document.getElementById('app'));
  </script>`)));
  app.get('/api/claude/sessions', () => ({ sessions }));
  app.get('/api/claude/sessions/:id', (req) => ({ id: req.params.id, content: 'pane', state: { status: 'ready' }, sessionName: `claude-${req.params.id}` }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });

  for (const [viewport, rowSelector, layout] of [
    [{ width: 390, height: 844 }, '.session-card', 'phone'],
    [{ width: 1440, height: 900 }, '.agent-rail-row', 'desktop'],
  ]) {
    const page = await browser.newPage({ viewport, colorScheme: 'dark' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${origin}/fixture`);
    const rows = page.locator(rowSelector);
    const order = async () => { await rows.nth(1).waitFor(); return (await rows.allInnerTexts()).map((text) => (text.includes('older active') ? 'older' : 'newer')); };
    const sort = page.getByRole('combobox', { name: 'Sort agents' });
    assert.equal(await sort.inputValue(), 'latest');
    assert.deepEqual(await order(), ['older', 'newer'], `${layout}: latest activity first`);
    await sort.selectOption('created');
    assert.deepEqual(await order(), ['newer', 'older'], `${layout}: newest created first`);
    await page.reload();
    assert.equal(await sort.inputValue(), 'created', `${layout}: the choice survives a reload`);
    assert.deepEqual(await order(), ['newer', 'older']);
    await sort.selectOption('latest');
    assert.deepEqual(errors, []);
    await page.close();
  }
});
