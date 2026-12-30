import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

// The real nav and Settings page with every kind of badge lit.
async function openNav(t, path, viewport) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  // One hook, browser first: while it is open, its keep-alive connections hold app.close().
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: join(root, 'public'), prefix: '/', wildcard: false });
  await app.register(fastifyStatic, { root: join(root, 'node_modules'), prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(join(root, 'public/index.html'), 'utf8');
  app.get('/api/*', () => ({}));
  app.get('/*', async (_req, reply) => reply.type('text/html').send(index.replace(
    '<script type="module" src="/app/app.mjs"></script>',
    `<script type="module">
      import { h, render } from 'preact';
      import Router from 'preact-router';
      import { Nav } from '/components/nav.mjs';
      import { SettingsPage } from '/pages/settings.mjs';
      import { queueOpenCount, alerts, claudeSessions, wsConnected } from '/app/state.mjs';
      wsConnected.value = true;
      queueOpenCount.value = 12;
      alerts.value = [{ acknowledged: false }, { acknowledged: false }];
      claudeSessions.value = Array.from({ length: 123 }, (_, id) => ({ id: String(id) }));
      render(h('div', {}, h(Nav), h(Router, {}, h(SettingsPage, { path: '/settings' }), h('main', { default: true }, 'Navigation fixture'))), document.getElementById('app'));
    </script>`,
  )));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport, colorScheme: 'dark' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}${path}`);
  return { page, errors };
}

test('phone navigation keeps frequent routes visible and overflow reachable; desktop retains links', {
  skip: !process.env.CHROMIUM_BIN, timeout: 30000,
}, async (t) => {
  const { page, errors } = await openNav(t, '/nav-fixture', { width: 390, height: 844 });
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.waitFor();
  if (process.env.NAV_SCREENSHOT) await page.screenshot({ path: process.env.NAV_SCREENSHOT });
  const more = nav.getByRole('button', { name: 'More navigation items' });
  const bell = nav.getByRole('menuitem', { name: 'Prompt-ready session notifications' });
  for (const width of [390, 320, 600]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of ['Queue', 'Capture', 'Agents']) {
      const link = nav.getByRole('link', { name: new RegExp(`^${name}`) });
      assert.equal(await link.isVisible(), true, `${name} at ${width}px`);
      const box = await link.boundingBox();
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width);
      await link.click();
      assert.equal(new URL(page.url()).pathname, (await link.getAttribute('href')));
    }
    assert.equal(await bell.isVisible(), false);
    assert.equal(await nav.getByRole('link', { name: 'Home', exact: true }).isVisible(), false);
    const settings = nav.getByRole('link', { name: 'Settings', exact: true });
    const gear = await settings.boundingBox();
    assert.ok(gear.height >= 44 && gear.x + gear.width <= width, `Settings at ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  // A standard phone shows the brand at the left, so the bar does not read as scrolled.
  const brand = await nav.getByText('Cadre', { exact: true }).boundingBox();
  assert.ok(brand && brand.x >= 0 && brand.x + brand.width < (await nav.getByRole('link', { name: /^Agents/ }).boundingBox()).x);
  // With a larger text size the brand is clipped, not drawn over the first link.
  const large = await page.addStyleTag({ content: '.nav-link { font-size: 19px !important } .nav-brand { font-size: 21px !important }' });
  const clipped = await nav.getByRole('link', { name: 'Cadre', exact: true }).boundingBox();
  assert.ok(clipped.x + clipped.width <= (await nav.getByRole('link', { name: /^Agents/ }).boundingBox()).x, 'large text');
  await large.evaluate((style) => style.remove());
  // The connection badge is an 8px dot here, the phone's only connection cue, so it stays solid green.
  assert.equal(await nav.locator('.nav-connection-badge').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(108, 191, 112)');
  await more.click();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  if (process.env.NAV_SCREENSHOT) await page.screenshot({ path: process.env.NAV_SCREENSHOT.replace('.png', '-overflow.png') });
  for (const group of ['Automation', 'Machines', 'Library', 'Security']) {
    assert.equal(await nav.getByText(group, { exact: true }).isVisible(), true, group);
  }
  for (const name of ['Home', 'Rooms', 'Coordinators', 'Fleet', 'GitHub', 'Schedules', 'Loop Sessions', 'Tmux', 'Saved Notes', 'Skills', 'Recordings', 'Threats', 'Files']) {
    const item = nav.getByRole('menuitem', { name: new RegExp(`^${name}(?:$|\\s)`) });
    assert.equal(await item.isVisible(), true, name);
    await item.click();
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(new URL(page.url()).pathname, ({ Home: '/', Rooms: '/collab', GitHub: '/github-agents', Schedules: '/scheduled-agents', 'Loop Sessions': '/loop-sessions', 'Saved Notes': '/capture/notes' })[name] || `/${name.toLowerCase()}`);
    await more.click();
  }
  await bell.click();
  assert.equal(await nav.getByText('No unseen prompt-ready sessions').isVisible(), true);
  await page.evaluate(async () => {
    const { claudePromptNotifications } = await import('/app/state.mjs');
    claudePromptNotifications.value = [{ kind: 'claude', sessionId: 'fixture', sessionName: 'Ready fixture', route: '/claude/fixture', label: 'Ready', detail: 'Awaiting prompt' }];
  });
  await nav.getByRole('menuitem', { name: 'Ready fixture Ready Awaiting prompt' }).click();
  assert.equal(new URL(page.url()).pathname, '/claude/fixture');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await more.click();
  await page.keyboard.press('Escape');
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await more.click();
  await page.mouse.click(2, 800);
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.deepEqual((await nav.locator('.nav-link-primary').allInnerTexts()).map((text) => text.split('\n')[0].trim()), ['Agents', 'Queue', 'Rooms', 'Coordinators', 'Capture']);
  await nav.getByRole('link', { name: 'Rooms', exact: true }).click();
  assert.equal(await more.evaluate((el) => el.classList.contains('active')), false);
  await more.click();
  await nav.getByRole('menuitem', { name: 'Fleet', exact: true }).click();
  assert.equal(await more.evaluate((el) => el.classList.contains('active')), true);
  await nav.getByRole('link', { name: 'Settings', exact: true }).click();
  assert.equal(new URL(page.url()).pathname, '/settings');
  assert.deepEqual(errors, []);
});

test('the Top Bar setting moves pages between the bar and More, survives reload and resets', {
  skip: !process.env.CHROMIUM_BIN, timeout: 30000,
}, async (t) => {
  const { page, errors } = await openNav(t, '/settings', { width: 1280, height: 720 });
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const more = nav.getByRole('button', { name: 'More navigation items' });
  const card = page.locator('.card', { hasText: 'Top Bar' });
  const toggle = (name) => card.getByRole('switch', { name, exact: true });
  const bar = async () => (await nav.locator('.nav-link-primary').allInnerTexts()).map((text) => text.split('\n')[0].trim());
  const menu = async () => {
    await more.click();
    const items = (await nav.getByRole('menuitem').allInnerTexts()).map((text) => text.replace(/\s+/g, ''));
    if (process.env.NAV_SCREENSHOT) await page.screenshot({ path: process.env.NAV_SCREENSHOT.replace('.png', '-desktop-more.png') });
    await page.keyboard.press('Escape');
    return items;
  };
  const noOverflow = async () => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= width, `page at ${width}px`);
      const gear = await nav.getByRole('link', { name: 'Settings', exact: true }).boundingBox();
      assert.ok(gear.x + gear.width <= width, `Settings link at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
  };
  const defaults = ['Agents', 'Queue', 'Rooms', 'Coordinators', 'Capture'];

  await toggle('Home').waitFor();
  assert.deepEqual(await bar(), defaults);
  assert.equal((await more.innerText()).replace(/\s+/g, ''), 'More2');
  const items = await menu();
  assert.ok(items.includes('Home2'));
  assert.ok(!items.some((item) => defaults.some((name) => item.startsWith(name))), items.join());
  await noOverflow();

  await toggle('Home').click();
  await toggle('Queue').click();
  const chosen = ['Agents', 'Rooms', 'Coordinators', 'Capture', 'Home'];
  assert.deepEqual(await bar(), chosen);
  await page.reload();
  await toggle('Home').waitFor();
  assert.deepEqual(await bar(), chosen);
  assert.deepEqual([await toggle('Home').isChecked(), await toggle('Queue').isChecked()], [true, false]);
  // Threats is still in More, so the unread alerts stay on the button; Queue's count is beside its item.
  assert.equal((await more.innerText()).replace(/\s+/g, ''), 'More2');
  const moved = await menu();
  assert.ok(moved.includes('Queue12') && !moved.includes('Home2'));

  // The widest six fit, and no seventh can be chosen.
  for (const input of await card.locator('input:checked').all().then((list) => list.reverse())) await input.click();
  assert.deepEqual(await bar(), []);
  // With every page in More, the menu scrolls inside a short window to reach its last page.
  await more.click();
  const last = nav.getByRole('menuitem', { name: /^Threats/ });
  await last.scrollIntoViewIfNeeded();
  const lastBox = await last.boundingBox();
  assert.ok(lastBox.y >= 48 && lastBox.y + lastBox.height <= 720, JSON.stringify(lastBox));
  await page.keyboard.press('Escape');
  for (const name of ['Agents', 'Home', 'Threats', 'Coordinators', 'Loop Sessions', 'Saved Notes']) await toggle(name).click();
  assert.equal((await bar()).length, 6);
  assert.equal(await toggle('Queue').isDisabled(), true);
  await noOverflow();
  assert.equal((await nav.boundingBox()).height, 48, 'one row');
  // Home sits in the desktop bar, but phones keep it under More, so its count stays on the button there.
  assert.equal((await more.innerText()).replace(/\s+/g, ''), 'More');
  await page.setViewportSize({ width: 390, height: 720 });
  assert.equal((await more.innerText()).replace(/\s+/g, ''), 'More2');
  await page.setViewportSize({ width: 1280, height: 720 });

  await card.getByRole('button', { name: 'Reset to default' }).click();
  assert.deepEqual(await bar(), defaults);
  assert.deepEqual([await toggle('Home').isChecked(), await toggle('Queue').isChecked()], [false, true]);
  await page.reload();
  await toggle('Home').waitFor();
  assert.deepEqual(await bar(), defaults);
  assert.deepEqual(errors, []);
});
