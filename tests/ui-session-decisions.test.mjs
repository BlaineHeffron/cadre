// A session's open Command Queue items on its own page: the real app in headless Chromium against a stubbed API.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';

const decision = (id, title, extra = {}) => ({
  id, title, question: title, status: 'open', sessionKind: 'claude', sessionId: 'a1', allowFreeform: false,
  options: [{ id: 'yes', label: 'Yes, go ahead' }, { id: 'no', label: 'No, hold it' }], ...extra,
});

for (const view of [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  test(`${view.name}: a session's queued decisions are answered from its page`, { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async (t) => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const app = Fastify();
    let browser;
    t.after(async () => { await browser?.close(); await app.close(); });
    const sockets = new Set();
    const answers = [];
    let items = [];
    let state = { status: 'ready', capabilities: { canQueueMessage: true } };
    const queue = () => ({ openCount: items.filter((item) => item.status === 'open').length, items });
    const send = (channel, type, data) => { for (const socket of sockets) socket.send(JSON.stringify({ channel, type, data })); };
    // Newest first, like the server.
    const add = (item) => { items = [item, ...items]; send('command-center:work-queue', 'item_created', queue()); };
    const settle = (id, status) => { items = items.map((item) => item.id === id ? { ...item, status } : item); };
    const session = () => ({ id: 'a1', displayName: 'Payments migration', workDir: '/srv/app', state });
    const content = Array.from({ length: 80 }, (_, i) => `● step ${i} finished`).join('\n');

    await app.register(fastifyWebsocket);
    app.get('/ws', { websocket: true }, (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/api/auth/status', () => ({ authenticated: true }));
    app.get('/api/command-center/work-queue', () => ({ ...queue(), items: items.filter((item) => item.status === 'open') }));
    app.post('/api/command-center/work-queue/:id/answer', (req) => {
      answers.push({ id: req.params.id, ...req.body });
      settle(req.params.id, 'routed');
      send('command-center:work-queue', 'item_routed', queue());
      return items.find((item) => item.id === req.params.id);
    });
    app.get('/api/claude/sessions', () => ({ sessions: [session()] }));
    app.get('/api/claude/sessions/a1', () => ({ ...session(), content, sessionName: 'claude-a1' }));
    app.post('/api/*', () => ({ ok: true }));
    app.get('/api/*', () => ({ sessions: [], tasks: [], threads: [], items: [] }));
    app.get('/*', (_req, reply) => reply.type('text/html').send(index));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
    const { name, ...options } = view;
    const page = await (await browser.newContext({ ...options, reducedMotion: 'reduce' })).newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const panel = page.getByRole('complementary', { name: 'Waiting on you' });
    const composer = page.getByLabel('Session prompt');
    // The newest line is whole inside the terminal. Read once the layout has settled.
    const newestInView = async () => {
      await page.waitForTimeout(300);
      const [line, box] = await page.locator('.terminal').evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el.querySelector('.terminal-body').lastChild);
        return [[...range.getClientRects()].at(-1).bottom, el.getBoundingClientRect().bottom];
      });
      assert.ok(line <= box + 1, `the newest line ends at ${line}, the terminal at ${box}`);
    };

    // Another session's decision and an answered one leave the page as it was.
    items = [decision('other', 'Not for this session', { sessionId: 'b2' }), decision('old', 'Already answered', { status: 'routed' })];
    await page.goto(`${origin}/claude/a1`);
    await page.getByText('step 79 finished').waitFor();
    await composer.waitFor();
    while (!sockets.size) await page.waitForTimeout(25);
    assert.equal(await panel.count(), 0);
    await newestInView();

    // Items appear live, the newest last, and a reader at the newest output stays there.
    add(decision('q1', 'Run the production migration now?', { details: 'Dual writes have been clean for 24 hours.' }));
    await panel.getByText('Run the production migration now?').waitFor();
    await newestInView();
    add(decision('q2', 'Which release should carry the ledger change?', { options: [{ id: 'r1', label: 'This week, behind a flag, with the old ledger kept readable for one release' }, { id: 'r2', label: 'Next week' }], allowFreeform: true }));
    await panel.getByText('Which release should carry the ledger change?').waitFor();
    assert.deepEqual(await panel.locator('.dashboard-action-title').allInnerTexts(), ['Run the production migration now?', 'Which release should carry the ledger change?']);
    assert.equal(await panel.getByText('Not for this session').count(), 0);
    await newestInView();

    const [side, terminal, input] = await Promise.all([panel, page.locator('.terminal'), composer].map((node) => node.boundingBox()));
    if (name === 'desktop') {
      assert.ok(side.x >= terminal.x + terminal.width - 1 && Math.abs(side.y - terminal.y) <= 1, 'beside the terminal, on its right');
      assert.ok(terminal.width > side.width, 'the terminal keeps the larger share');
    } else {
      assert.ok(side.y >= terminal.y + terminal.height - 1 && side.y + side.height <= input.y, 'between the terminal and the composer');
      assert.ok(terminal.height >= 200, 'the terminal stays readable');
    }
    assert.ok(input.y + input.height <= view.viewport.height, 'the composer stays on screen');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll');
    for (const button of await panel.getByRole('button').all()) {
      const box = await button.boundingBox();
      assert.ok(box.height >= 44, 'large targets');
      if (await button.innerText() !== 'Send') assert.ok(box.width >= side.width - 60, 'an option fills the row');
      assert.equal(await button.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight), true, 'its label is whole');
    }

    // An option answers its own item; a half-typed reply to the other one survives.
    await panel.getByLabel('Reply').fill('Next week, ');
    await panel.getByRole('button', { name: 'Yes, go ahead' }).click();
    await panel.getByText('Run the production migration now?').waitFor({ state: 'detached' });
    assert.equal(await panel.getByLabel('Reply').inputValue(), 'Next week, ');
    await panel.getByLabel('Reply').fill('Next week, after the audit');
    await panel.getByRole('button', { name: 'Send' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(answers, [{ id: 'q1', optionId: 'yes' }, { id: 'q2', answer: 'Next week, after the audit' }]);

    // Answered elsewhere, it leaves here too.
    add(decision('q3', 'Delete the old table?'));
    await panel.getByText('Delete the old table?').waitFor();
    settle('q3', 'answered');
    send('command-center:work-queue', 'item_answered', queue());
    await panel.waitFor({ state: 'detached' });

    // One filed while the socket was down shows once it reopens.
    items = [decision('q4', 'Rotate the signing key?'), ...items];
    for (const socket of sockets) socket.close();
    await panel.getByText('Rotate the signing key?').waitFor();

    // The control bar already answers the prompt on screen, so its queue item is not shown twice.
    add(decision('q5', 'Allow Bash(ls)?', { sessionInteraction: { kind: 'permission', fingerprint: 'f1' } }));
    await panel.getByText('Allow Bash(ls)?').waitFor();
    state = { status: 'blocked', revision: 2, capabilities: { canAnswerInteraction: true }, interaction: { kind: 'permission', detail: 'Allow Bash(ls)?', fingerprint: 'f1', options: [{ key: '1', label: 'Allow once' }] } };
    send('claude:session:a1', 'content', { content, state });
    await page.getByRole('button', { name: 'Allow once' }).waitFor();
    await panel.getByText('Allow Bash(ls)?').waitFor({ state: 'detached' });
    assert.equal(await panel.getByText('Rotate the signing key?').count(), 1);
    assert.deepEqual(errors, []);
  });
}
