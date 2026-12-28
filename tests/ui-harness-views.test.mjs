// Captured Codex, Antigravity and Pi panes on the real session page in headless Chromium, read by the real state
// detectors and session-log parser: each shows the prompt bubble, tool cards, status and choices a Claude session does.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';
import { projectCompatibility } from '../modules/session-state/contract.mjs';
import { observeCodexPane } from '../modules/session-state/providers/codex.mjs';
import { detectPaneObservations } from '../modules/session-state/providers/detector.mjs';
import { stripCodexIndent } from '../modules/session-state/providers/pane-view.mjs';
import { observePiPane } from '../modules/session-state/providers/pi.mjs';
import { createSessionStateTracker } from '../modules/session-state/tracker.mjs';
import { readConversationPage } from '../modules/telegram/transcript.mjs';

const OBSERVE = { codex: observeCodexPane, pi: observePiPane, agy: (content, options) => detectPaneObservations({ provider: 'agy', content, ...options }) };
const PROMPT = /^❯ Add cursor pagination to listNotes in src\/notes\.mjs: .* js code block showing one call\.$/;
const FIXTURES = {
  'codex-reply': { tool: 'Ran sed -i', reply: 'Added cursor pagination to listNotes in src/notes.mjs.', status: ['GPT-6.3-Astra low · ~/projects/acme-notes', '⚠ 2 warnings'] },
  'agy-reply': { tool: 'Ran(npm test)', reply: 'Cursor pagination has been added to', status: ['auto · Gemini Neon · medium'] },
  'pi-reply': { tool: 'Bash(npm test)', reply: 'listNotes now returns a page of notes', status: ['~/projects/acme-notes (main)', '$0.042 (sub) 1.3%/500k (auto)', '(xai) grok-4.6 • low'] },
  'codex-working': { tool: 'Ran ls;', busy: '✶ Working (20s · esc to interrupt)' },
  'agy-working': { tool: 'Explored(4 files', busy: '✶ Handling `null` or `undefined` cursors' },
  'pi-working': { tool: 'Bash(npm test)', busy: '✶ Working… (esc to interrupt)' },
  'codex-approval': { keys: '3', question: 'Would you like to run the following command?', context: '$ touch /tmp/sandbox1000/acme-demo.txt', choices: ['Yes, proceed (y)', "Yes, and don't ask again for commands that start with `touch /tmp/sandbox\n1000/acme-demo.txt` (p)", 'No, and tell Codex what to do differently (esc)'] },
  'agy-permission': { keys: 'Down Down Down Enter', question: 'Run this command?', context: 'rm -f /tmp/sandbox1000/acme-demo.txt', choices: ['Yes, run command', "Yes, and always allow in this conversation for commands that start with 'rm\n-f /tmp/sandbox1000/acme-demo.txt'", "Yes, and always allow for commands that start with 'rm -f /tmp/sandbox\n1000/acme-demo.txt' (Persist to settings.json)", 'No, cancel'] },
  'pi-picker': { text: '→ ✓ grok-4.6 [xai] · default', status: ['~/projects/acme-notes (main)', '$0.042 (sub) 1.3%/500k (auto)', '(xai) grok-4.6 • low'] },
};
const RULE = '─'.repeat(40);
// Output that only looks like a CLI's own chrome, and a menu already answered.
const OUTPUT = {
  'codex-ruled': ['• Results', RULE, '  CRITICAL: build failed', RULE, '  exit 1', '', '• Done'],
  'agy-ruled': ['● Results', RULE, '> quoted', RULE, '  exit 1', '', '  ████ 40%'],
  'pi-ruled': [' Results', RULE, '', RULE, ' exit 1', '', '  [████] 100%', '  ████'],
};

async function openRendered(page) {
  await page.getByText('Actions').first().click();
  await page.getByText('Rendered transcript').click();
  return page.locator('.rendered-transcript');
}

for (const view of [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  test(`${view.name}: Codex, Antigravity and Pi panes read like a Claude session`, { skip: !process.env.CHROMIUM_BIN, timeout: 90000 }, async (t) => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const app = Fastify();
    let browser;
    t.after(async () => { await browser?.close(); await app.close(); });
    const sessions = {};
    for (const id of Object.keys(FIXTURES)) {
      const kind = id.split('-')[0];
      const pane = await readFile(new URL(`./fixtures/terminal/${id}.pane`, import.meta.url), 'utf8');
      const content = kind === 'codex' ? stripCodexIndent(pane) : pane; // as the server sends it
      const state = projectCompatibility(createSessionStateTracker({ now: () => 100 }).observe(id, [
        { source: 'process', kind: 'lifecycle', value: { lifecycle: 'running' }, observedAt: 100, expiresAt: 0, fingerprint: 'process:running' },
        ...OBSERVE[kind](pane, { observedAt: 100, expiresAt: 0 }),
      ]));
      sessions[id] = { id, displayName: 'Notes API', workDir: '/srv/acme-notes', sessionName: id, state, content };
    }
    for (const [id, lines] of Object.entries(OUTPUT)) {
      const content = lines.join('\n');
      sessions[id] = { ...sessions['pi-reply'], id, sessionName: id, content: id.startsWith('codex') ? stripCodexIndent(content) : content };
    }
    // The approval was answered and the input box is back, but the page still holds the blocked state.
    sessions['codex-stale'] = { ...sessions['codex-approval'], id: 'codex-stale', content: `${sessions['codex-approval'].content}\n${RULE}\n› \n${RULE}\n` };
    const sent = [];
    await app.register(fastifyWebsocket);
    app.get('/ws', { websocket: true }, () => {});
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/api/auth/status', () => ({ authenticated: true }));
    app.get('/api/:kind/sessions/:id/transcript', async ({ params: { kind, id }, query }) => {
      const log = fileURLToPath(new URL(`./fixtures/terminal/${kind}-reply.jsonl`, import.meta.url));
      if (id.endsWith('-reply')) return { text: 'log', ...(await readConversationPage(log, kind, query)) };
      return { text: 'log', start: 0, messages: [{ role: 'user', text: '<div>example</div>' }, { role: 'user', text: '# AGENTS.md instructions are unclear, please fix' }] };
    });
    app.get('/api/:kind/sessions/:id', (req) => sessions[req.params.id]);
    app.get('/api/:kind/sessions', (req) => ({ sessions: Object.values(sessions).filter(({ id }) => id.startsWith(`${req.params.kind}-`)) }));
    app.post('/api/:kind/sessions/:id/keys', (req) => { sent.push({ id: req.params.id, ...req.body }); return { ok: true }; });
    app.post('/api/*', () => ({ ok: true }));
    app.get('/api/*', () => ({ sessions: [], tasks: [], threads: [], items: [] }));
    app.get('/*', (_req, reply) => reply.type('text/html').send(index));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
    const { name, ...options } = view;
    const context = await browser.newContext({ ...options, reducedMotion: 'reduce' });
    const errors = [];
    for (const [id, want] of Object.entries(FIXTURES)) {
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on('pageerror', (error) => errors.push(`${id}: ${error.message}`));
      await page.goto(`${origin}/${id.split('-')[0]}/${id}`);
      const terminal = page.locator('.terminal-body');
      await terminal.waitFor();
      const text = await terminal.textContent();
      // No logo art, dead input box or key hints.
      // Pi's picker has a search row of its own.
      assert.doesNotMatch(text, want.text ? /[▀▄█]|%\/500k/ : /[▀▄█]|\? for shortcuts|^[›>] *$|↑\/↓ Navigate|Press enter/m, id);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${id}: no sideways scroll`);
      if (want.tool) {
        const bubble = terminal.locator('.ansi-prompt').first();
        assert.match((await bubble.textContent()).trim().replace(/\s+/g, ' '), PROMPT, id);
        assert.ok(await terminal.locator('.ansi-tool').filter({ hasText: want.tool }).count(), `${id}: a card for ${want.tool}`);
      }
      if (want.busy) assert.ok(text.trimEnd().split('\n').at(-1).startsWith(want.busy), `${id}: ${JSON.stringify(text.slice(-120))}`);
      if (want.text) assert.ok(text.includes(want.text), id);
      if (want.status) assert.deepEqual(await page.locator('.terminal-status > span').allInnerTexts(), want.status, id);
      if (want.reply) {
        const reply = terminal.locator('.ansi-prose').filter({ hasText: want.reply });
        assert.equal(await reply.count(), 1, `${id}: the reply is prose`);
        // Every table row stays one line high; what does not fit scrolls.
        const table = await terminal.locator('.ansi-table').evaluate((node) => ({ height: node.getBoundingClientRect().height, line: parseFloat(getComputedStyle(node).lineHeight), rows: node.textContent.trimEnd().split('\n').length }));
        assert.ok(table.height < table.line * (table.rows + 1.5), `${id}: ${JSON.stringify(table)}`);
      }
      if (want.question) {
        assert.ok(text.includes(want.context), `${id}: what is being approved stays in view`);
        assert.ok(!text.includes(want.question) && !text.includes('1. Yes'), `${id}: the prompt appears once`);
        await page.getByText(want.question).last().waitFor();
        assert.deepEqual(await page.locator('.control-row-primary button').allInnerTexts(), want.choices, `${id}: choices as the pane shows them`);
        // The last choice is sent under the server's guards, but not once another command has taken the prompt's place.
        const { state, content } = sessions[id];
        const answer = page.locator('.control-row-primary button').last();
        // Only the command differs here: the question and choices are the same.
        const rows = content.split('\n');
        const command = rows.findLastIndex((row) => row.replace(/\x1b\[[\d;]*m/g, '').trim() === want.context);
        rows[command] = rows[command].replace('acme-demo', 'other');
        sessions[id] = { ...sessions[id], content: rows.join('\n') };
        await answer.click();
        await page.getByText('The prompt changed; nothing was sent').waitFor();
        assert.deepEqual(sent, []);
        sessions[id] = { ...sessions[id], content };
        await page.reload();
        await answer.waitFor();
        const request = page.waitForResponse((response) => response.url().endsWith('/keys'));
        await answer.click();
        await request;
        assert.deepEqual(sent.splice(0), [{ id, keys: want.keys, expectedRevision: state.revision, expectedFingerprint: state.interaction.fingerprint, expectedInteractionKind: state.interaction.kind }]);
        // The rendered view has no terminal, so the command stands with the choices.
        await openRendered(page);
        assert.equal(await page.locator('.terminal-body').count(), 0);
        assert.ok((await page.locator('.approval-context').innerText()).includes(want.context), `${id}: rendered view names the command`);
        assert.deepEqual(await page.locator('.control-row-primary button').allInnerTexts(), want.choices, id);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${id}: no sideways scroll`);
      }
      if (want.reply) {
        const rendered = await openRendered(page);
        await rendered.locator('table').waitFor();
        assert.match(await rendered.locator('.transcript-user').innerText(), /^Add cursor pagination to listNotes/, id);
        assert.ok(await rendered.locator('li').count() >= 3 && await rendered.locator('pre').count(), `${id}: list and code block`);
        assert.equal(await rendered.locator('.transcript-user-label').count(), 1, `${id}: the only user message is the operator's`);
        assert.doesNotMatch(await rendered.innerText(), /AGENTS\.md|environment_context|USER_REQUEST/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${id}: no sideways scroll`);
      }
      await page.close();
    }
    for (const [id, lines] of Object.entries(OUTPUT)) {
      const page = await context.newPage();
      await page.goto(`${origin}/${id.split('-')[0]}/${id}`);
      await page.locator('.terminal-body').getByText('Results').waitFor();
      const text = (await page.locator('.terminal-body').textContent()).replace(/\s+/g, ' ');
      for (const line of lines.filter(Boolean)) assert.ok(text.includes(line.replace(/^[\s•●]+/, '')), `${id} keeps ${line}: ${text}`);
      // A message that only looks like injected context is the operator's, for every CLI.
      const rendered = await openRendered(page);
      await rendered.getByText('instructions are unclear').waitFor();
      assert.equal(await rendered.locator('.transcript-user-label').count(), 2, id);
      await page.close();
    }
    const stale = await context.newPage();
    await stale.goto(`${origin}/codex/codex-stale`);
    await stale.locator('.approval-prompt-title').waitFor();
    assert.deepEqual(await stale.locator('.control-row-primary button').allInnerTexts(), ['Escape'], 'an answered menu offers nothing');
    assert.deepEqual(errors, []);
  });
}
