// The nav and Agents page mounted as the app mounts them, in headless Chromium against a stubbed API:
// with a session open, the view fills the window.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('a desktop session fills the window: full-height rail, edge-to-edge pane, reading column inside', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/fixture', (_req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { html } from 'htm/preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { Nav } from '/components/nav.mjs';
    import { AgentsPage } from '/pages/agents.mjs';
    isAuthenticated.value = true;
    render(html\`<\${Nav} /><main class="main"><\${AgentsPage} /></main>\`, document.getElementById('app'));
  </script>`)));
  app.get('/api/claude/sessions', () => ({ sessions: [{ id: 'a1', displayName: 'first task', workDir: '/home/me/repo', tmuxSession: 'claude-a1', state: { status: 'working' } }] }));
  app.get('/api/claude/sessions/:id', (req) => ({ id: req.params.id, content: `● ${'The reply reads as prose. '.repeat(30)}`, state: { status: 'working' }, sessionName: 'claude-a1' }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/fixture`);
  await page.locator('.terminal', { hasText: 'The reply reads as prose.' }).waitFor();

  const box = async (selector) => {
    const { x, y, width, height } = await page.locator(selector).first().boundingBox();
    return { left: Math.round(x), top: Math.round(y), right: Math.round(x + width), bottom: Math.round(y + height) };
  };
  // The toolbar and rail form one full-height sidebar from the window's top-left corner.
  const side = await box('.agents-desktop-toolbar');
  const rail = await box('.agents-desktop-rail');
  assert.deepEqual([side.left, side.top, rail.left, rail.top, rail.bottom], [0, 0, 0, side.bottom, 900]);
  assert.equal(rail.right, side.right);
  // The nav and the session sit beside it and run to the right and bottom edges.
  const nav = await box('.nav');
  const detail = await box('.agents-desktop-detail');
  assert.deepEqual([nav.left, nav.top, nav.right], [side.right, 0, 1600]);
  assert.deepEqual([detail.left, detail.top, detail.right, detail.bottom], [side.right, nav.bottom, 1600, 900]);
  // Inside the pane the transcript reads in a centred column, while its scroll area keeps the full width.
  const column = await page.locator('.terminal').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { width: el.offsetWidth, left: parseFloat(cs.paddingLeft), right: parseFloat(cs.paddingRight) };
  });
  assert.equal(column.width, detail.right - detail.left);
  assert.equal(column.left, column.right);
  assert.ok(column.width - column.left - column.right <= 880, `reading column ${column.width - column.left - column.right}px`);
  assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth), 1600);

  // Beside the side list the bar turns compact, then wraps: every label and count stays whole and inside it.
  const wide = ['/agents', '/queue', '/collab', '/coordinators', '/loop-sessions', '/capture/notes'];
  for (const [width, pages] of [981, 1024, 1280].flatMap((w) => [[w, null], [w, wide]])) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async (paths) => {
      const [state, { saveNavShortList }] = await Promise.all([import('/app/state.mjs'), import('/components/nav.mjs')]);
      state.piSessions.value = Array.from({ length: 123 }, (_, id) => ({ id: String(id) }));
      state.queueOpenCount.value = 12;
      state.agentBusAlerts.value = Array.from({ length: 12 }, () => ({}));
      state.alerts.value = [{ acknowledged: false }];
      saveNavShortList(paths);
    }, pages);
    await page.locator('.nav-more-btn .badge').waitFor();
    const { height, cut } = await page.locator('.nav').evaluate((bar) => {
      const outer = bar.getBoundingClientRect();
      const inside = (el) => {
        const r = el.getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth && r.left >= outer.left && r.right <= outer.right && r.top >= outer.top && r.bottom <= outer.bottom;
      };
      return { height: outer.height, cut: [...bar.querySelectorAll('.nav-link, .nav-link-badge')].filter((el) => !inside(el)).map((el) => el.textContent.trim()) };
    });
    const at = `${pages ? 'widest six' : 'default'} at ${width}px`;
    assert.deepEqual(cut, [], at);
    // How much fits on a row depends on the machine's fonts, so the narrow widths may take two.
    assert.ok(height <= (width < 1280 ? 90 : 48), `${at}: bar is ${height}px tall`);
    assert.equal((await box('.agents-desktop-detail')).top, (await box('.nav')).bottom, at);
    if (process.env.NAV_SCREENSHOT) await page.screenshot({ path: process.env.NAV_SCREENSHOT.replace('.png', `-split-${pages ? 'six' : 'default'}-${width}.png`) });
  }

  // A short desktop window scrolls the view instead of squeezing the rail and session below 360px.
  await page.setViewportSize({ width: 981, height: 420 });
  assert.ok((await box('.agents-desktop-rail')).bottom - (await box('.agents-desktop-rail')).top >= 360);
  await page.locator('.claude-control-bar').scrollIntoViewIfNeeded();
  const composer = await box('.claude-control-bar');
  assert.ok(composer.top >= 0 && composer.bottom <= 420, `composer on screen: ${JSON.stringify(composer)}`);
  assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth), 981);
  assert.deepEqual(errors, []);
});
