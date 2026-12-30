// Menus in real headless Chromium: a press outside or Escape closes them; a press inside does not.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';

test('open menus close on an outside press or Escape and stay open for presses inside', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  app.get('/fixture', (_req, reply) => reply.type('text/html').send(`<!doctype html><body>
    <details class="more-menu" id="actions"><summary>Actions</summary><div class="more-menu-list"><button id="inside">Rename</button></div></details>
    <details class="agents-filter-menu" id="filters"><summary>Filters</summary><label><input type="checkbox" id="filter">Working</label></details>
    <details class="transcript-fold" id="fold"><summary>Output</summary>text</details>
    <button id="toggle" data-menu-toggle onclick="const m = document.getElementById('actions'); m.open = !m.open">mode</button>
    <p id="outside">page</p>
    <script type="module">import { dismissMenusOnOutsidePress } from '/lib/dismiss-menus.mjs'; dismissMenusOnOutsidePress(); window.ready = true;</script>
  </body>`));
  await app.listen({ port: 0, host: '127.0.0.1' });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${app.server.address().port}/fixture`);
  await page.waitForFunction(() => window.ready);
  const open = (id) => page.locator(`#${id}`).evaluate((el) => el.open);

  await page.click('#actions > summary');
  await page.click('#inside');
  assert.equal(await open('actions'), true, 'a press inside keeps the menu open');
  await page.click('#outside');
  assert.equal(await open('actions'), false, 'a press outside closes it');

  await page.click('#filters > summary');
  await page.click('#filter');
  assert.equal(await open('filters'), true);
  await page.click('#actions > summary');
  assert.deepEqual([await open('actions'), await open('filters')], [true, false], 'opening one menu closes the other');
  await page.keyboard.press('Escape');
  assert.equal(await open('actions'), false, 'Escape closes it');

  await page.click('#toggle');
  assert.equal(await open('actions'), true, 'its toggle button opens it');
  await page.click('#toggle');
  assert.equal(await open('actions'), false, 'and closes it again');

  await page.click('#fold > summary');
  await page.click('#outside');
  assert.equal(await open('fold'), true, 'content folds are not menus');
});
