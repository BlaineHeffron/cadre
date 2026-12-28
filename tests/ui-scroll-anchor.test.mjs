// A reader who scrolled up on the session page keeps their place while live output slides through a capped window.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';

test('live output keeps the reading position while scrolled up and follows at the bottom', { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  const WINDOW = 200;
  const fake = { sockets: new Set(), content: '', transcript: {} };
  // The newest WINDOW lines of a log that is `end` lines long: repeated rules, prompts and replies of uneven height.
  const line = (i) => (i % 10 === 0 ? '─'.repeat(40) : i % 10 === 1 ? `❯ prompt ${i}` : i % 10 === 2 ? '' : i % 10 === 3 ? `● reply ${i} ${'wrapped words '.repeat(i % 30)}` : `  detail ${i}`);
  const pane = (end) => [...Array.from({ length: WINDOW }, (_, i) => line(end - WINDOW + i)), `✻ Working… (${end}s)`].join('\n');
  const log = (end) => ({
    text: 'log', start: end * 100,
    messages: Array.from({ length: 40 }, (_, i) => end - 40 + i).map((i) => ({
      role: i % 2 ? 'user' : 'assistant', text: `Done.\n\nmessage ${i} ${'some words '.repeat((i * 7) % 60)}`, timestamp: new Date(1.7e12 + i * 1000).toISOString(),
    })),
  });
  await app.register(fastifyWebsocket);
  app.get('/ws', { websocket: true }, (socket) => { fake.sockets.add(socket); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/session', (req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentSessionDetailPage } from '/pages/agent-session-detail.mjs';
    isAuthenticated.value = true;
    const feed = ${req.query.feed ? "{ name: 'Agent', sender: () => ({}) }" : 'null'};
    render(h('main', { class: 'main' }, h(AgentSessionDetailPage, { id: 'a1', provider: 'claude', feed })), document.getElementById('app'));
  </script>`)));
  const state = { status: 'working', capabilities: { canQueueMessage: true } };
  app.get('/api/claude/sessions/:id', () => ({ id: 'a1', content: fake.content, sessionName: 'claude-a1', state }));
  app.get('/api/claude/sessions/:id/transcript', () => fake.transcript);
  app.post('/api/*', () => ({ ok: true }));
  app.get('/api/*', () => ({ sessions: [] }));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });

  for (const view of [
    { name: 'raw terminal', box: '.terminal', url: '/session', newest: (end) => `(${end}s)` },
    { name: 'rendered capture', box: '.rendered-transcript-wrap', url: '/session', newest: (end) => `(${end}s)` },
    { name: 'rendered session log', box: '.rendered-transcript-wrap', url: '/session?feed=1', newest: (end) => `message ${end - 1}` },
  ]) {
    await t.test(view.name, async () => {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      page.setDefaultTimeout(5000);
      // On a loaded machine Chrome can rate loopback slow-2g, and the feed then polls only every 10s.
      await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: undefined }));
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      let end = 400;
      const set = () => { fake.content = pane(end); fake.transcript = view.url.includes('feed') ? log(end) : {}; };
      set();
      fake.sockets.clear();
      await page.goto(`${origin}${view.url}`);
      if (view.name === 'rendered capture') await page.locator('summary', { hasText: 'Actions' }).click();
      if (view.name === 'rendered capture') await page.getByRole('button', { name: 'Rendered transcript' }).click();
      const box = page.locator(view.box);
      const push = async (by) => {
        end += by;
        set();
        for (const socket of fake.sockets) socket.send(JSON.stringify({ channel: 'claude:session:a1', type: 'content', data: { content: fake.content, state } }));
        await box.getByText(view.newest(end)).first().waitFor({ state: 'attached' });
      };
      // Longer than the terminal's 80ms pin retry, and until scrolling has stopped and its events have fired.
      const settle = () => box.evaluate(async (el) => {
        const frame = () => new Promise(requestAnimationFrame);
        const until = performance.now() + 150;
        for (let still = 0, last = el.scrollTop; still < 5 || performance.now() < until; last = el.scrollTop) {
          await frame();
          still = el.scrollTop === last ? still + 1 : 0;
        }
      });
      const pinned = () => box.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 2);
      // Every numbered line in view, with its offset from the top of the pane.
      const reading = () => box.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const seen = {};
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          for (const match of walker.currentNode.data.matchAll(/(?:prompt|reply|detail|message) \d+/g)) {
            const range = document.createRange();
            range.setStart(walker.currentNode, match.index);
            range.setEnd(walker.currentNode, match.index + match[0].length);
            const y = range.getBoundingClientRect().top - top;
            if (y >= 0 && y < el.clientHeight - 20) seen[match[0]] = Math.round(y);
          }
        }
        return seen;
      });
      const held = async (before, label) => {
        const after = await reading();
        assert.ok(Object.keys(before).length > 2, 'numbered lines are in view');
        for (const [text, y] of Object.entries(before)) assert.ok(Math.abs((after[text] ?? Infinity) - y) <= 1, `${label}: "${text}" moved from ${y} to ${after[text]}`);
      };

      await box.getByText(view.newest(end)).first().waitFor({ state: 'attached' });
      while (!fake.sockets.size) await page.waitForTimeout(25);
      await settle();
      await push(3);
      await settle();
      assert.equal(await pinned(), true, 'follows new output at the bottom');

      await box.hover();
      await page.mouse.wheel(0, -900);
      await settle();
      let before = await reading();
      for (const by of [1, 7, 4]) {
        await push(by);
        await settle();
        await held(before, `${by} more`);
      }

      // One line above the bottom is reading too, even when the scroll starts right after an update.
      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await settle();
      await push(1);
      await box.evaluate((el) => { el.scrollTop -= 25; });
      before = await reading();
      await settle();
      await held(before, 'scroll begun just after an update');
      await push(2);
      await settle();
      await held(before, 'one line up');

      await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await settle();
      await push(5);
      await settle();
      assert.equal(await pinned(), true, 'follows again back at the bottom');
      assert.deepEqual(errors, []);
      await page.close();
    });
  }

  await t.test('alignment stays quick on repeated fragments and falls back to the oldest lines', async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/session`);
    const run = (fragments, slide, repeated = false) => page.evaluate(async ([n, by, same]) => {
      const { holdPlace } = await import('/lib/hold-place.mjs');
      document.body.innerHTML = '<pre style="overflow:auto; overflow-anchor:none; height:500px; line-height:20px"></pre>';
      const el = document.querySelector('pre');
      const show = (from) => { el.innerHTML = Array.from({ length: 2000 }, (_, j) => `${'<span>foo</span><span> bar </span>'.repeat(n)}line ${same ? (from + j) % 3 : from + j}`).join('\n'); };
      const topLine = () => el.textContent.split('\n')[Math.round(el.scrollTop / 20)].match(/line \d+/)[0];
      show(0);
      el.scrollTop = 39000;
      const line = topLine();
      const start = performance.now();
      const restore = holdPlace(el);
      const held = performance.now();
      show(by);
      el.offsetHeight;
      const shown = performance.now();
      restore();
      return { capture: held - start, restore: performance.now() - shown, before: line, after: topLine(), top: el.scrollTop };
    }, [fragments, slide, repeated]);
    for (const fragments of [1, 4]) {
      const result = await run(fragments, 1);
      t.diagnostic(`${fragments}: capture ${result.capture}ms, restore ${result.restore}ms`);
      assert.equal(result.after, result.before);
      assert.ok(result.capture + result.restore < 1000, `took ${result.capture + result.restore}ms`);
    }
    const repeated = await run(4, 1, true);
    assert.equal(repeated.after, repeated.before, 'rows that all repeat stay in step');
    assert.ok(repeated.capture + repeated.restore < 1000, `took ${repeated.capture + repeated.restore}ms`);
    assert.equal((await run(1, 1990)).top, 0, 'the view left the window, though later lines remain');
    assert.equal((await run(0, 5000)).top, 0, 'nothing shown before remains');
    await page.close();
  });

  await t.test('a scroll back to the bottom counts before its event arrives', async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/session`);
    const distance = await page.evaluate(async () => {
      const [{ h, render }, { Terminal }] = await Promise.all([import('preact'), import('/components/terminal.mjs')]);
      const host = document.body.appendChild(document.createElement('div'));
      const show = (n) => render(h(Terminal, { content: Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') }), host);
      show(200);
      const el = host.querySelector('.terminal');
      el.scrollTop = 100;
      await new Promise((done) => setTimeout(done, 200));
      el.scrollTop = el.scrollHeight;
      show(260);
      return el.scrollHeight - el.clientHeight - el.scrollTop;
    });
    assert.ok(distance <= 2, `${distance}px above the newest line`);
    await page.close();
  });
});
