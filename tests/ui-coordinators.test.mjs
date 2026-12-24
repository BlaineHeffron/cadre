import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { startCoordinatorsFixture } from './helpers/coordinators-fixture.mjs';

const LONG = /^Payments migration to the versioned ledger/;

test('coordinators overview scans on one screen and drills into one coordinator', {
  skip: !process.env.CHROMIUM_BIN, timeout: 120000,
}, async (t) => {
  let modelCalls = 0;
  let sends = 0;
  let failDm = false;
  const { app, items, inputs, say, find, origin } = await startCoordinatorsFixture({
    model: async (prompt) => {
      modelCalls++;
      assert.match(prompt, /Coordinating Payments migration/);
      if (modelCalls > 1) throw new Error('Model unavailable');
      return 'Dual writes are live; one review in flight.';
    },
    onDm: async (req, reply, server) => {
      sends++;
      if (failDm) return reply.code(503).send({ error: 'Delivery unavailable' });
      assert.match(req.body.body, /set_brief/);
      const brief = await server.inject({ method: 'POST', url: '/api/coordinators/brief', headers: { 'test-agent': JSON.stringify(req.body.target) }, payload: { text: 'Tests pass; waiting for review.' } });
      assert.equal(brief.statusCode, 200);
      return { message: { id: 'm1' } };
    },
  });
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const row = (name) => page.getByRole('link', { name });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const heading = (name) => page.getByRole('heading', { name });
  const back = page.getByRole('link', { name: 'All coordinators' });
  const detail = page.getByRole('article');
  const feed = detail.locator('.rendered-transcript');
  const composer = page.getByLabel('Session prompt');
  const draft = async () => (await composer.innerText()).trim();
  const fold = (name) => detail.getByRole('button', { name });
  const until = async (check, label) => { const end = Date.now() + 5000; while (!await check()) { assert.ok(Date.now() < end, label); await new Promise((done) => setTimeout(done, 25)); } };
  const pageHeight = () => page.evaluate(() => document.documentElement.scrollHeight);
  const noOverflow = async (label) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no overflow: ${label}`);

  const smallTargets = () => page.locator('main').locator('a, button, summary').filter({ visible: true }).evaluateAll((nodes) => nodes
    .map((node) => [node.textContent.trim(), node.getBoundingClientRect()]).filter(([, box]) => box.width < 40 || box.height < 40).map(([text]) => text));

  // Names and urgent counts that a row clips; document overflow does not show these.
  const clipped = () => page.locator('.coordinator-row').filter({ visible: true }).evaluateAll((rows) => rows.flatMap((node) => {
    const counts = node.querySelector('.coordinator-counts');
    const { left, right } = counts.getBoundingClientRect();
    const urgent = [...counts.querySelectorAll('strong')].map((count) => [count.textContent, count.getBoundingClientRect()]);
    const name = node.querySelector('.coordinator-name');
    return [...urgent.filter(([, box]) => box.left < left - 1 || box.right > right + 1).map(([text]) => text), ...(name.clientWidth < 90 ? [name.textContent] : [])];
  }));

  await t.test('groups by urgency, with ended coordinators folded away', async () => {
    await page.goto(`${origin}/coordinators`);
    await heading('Needs you · 6').waitFor();
    const headings = await page.getByRole('heading', { level: 2 }).allInnerTexts();
    assert.deepEqual(headings.map((text) => text.split(' · ')[0]), ['Needs you', 'Active', 'Idle']);
    const urgent = page.locator('section', { has: heading('Needs you · 6') });
    assert.match(await urgent.getByRole('link', { name: LONG }).innerText(), /Approve the production migration window[\s\S]*3 waiting/);
    assert.match(await urgent.getByRole('link', { name: /^Incident follow-ups/ }).innerText(), /Allow Bash\(terraform plan\)\?/);
    assert.match(await urgent.getByRole('link', { name: /^Notes API/ }).innerText(), /Ship pagination behind a flag first\?[\s\S]*1 waiting[\s\S]*1 blocked/);
    assert.match(await urgent.getByRole('link', { name: /^Search relevance/ }).innerText(), /Blocked: [\s\S]*1 blocked/, 'a blocked room participant counts');
    assert.match(await row(/^Design tokens/).innerText(), /Working without child sessions or rooms/);
    assert.match(await row(/^Docs refresh/).innerText(), /Recently finished: /);
    assert.equal(await row(/^Autumn campaign site/).isVisible(), false);
    await page.getByText('Ended · 2').click();
    assert.equal(await row(/^Autumn campaign site/).isVisible(), true);
    await page.getByText('Ended · 2').click();
    assert.deepEqual(await clipped(), []);
    assert.ok(await pageHeight() <= 800, 'desktop overview fits one screen');
    assert.equal(modelCalls + sends, 0);
  });

  await t.test('opens beside the list, keeping scroll position, with a readable feed', async () => {
    await page.setViewportSize({ width: 1280, height: 500 });
    await row(/^Benchmark sweep/).scrollIntoViewIfNeeded();
    const before = await row(/^Benchmark sweep/).boundingBox();
    await row(/^Benchmark sweep/).click();
    await heading('Benchmark sweep').waitFor();
    // Reduced motion still runs one-frame transitions, so wait for the settled position.
    await page.waitForFunction((y) => Math.abs(document.querySelector('.coordinator-row[aria-current]').getBoundingClientRect().y - y) < 24, before.y);
    await page.setViewportSize({ width: 1280, height: 800 });
    await row(/^Notes API/).click();
    await feed.getByText('I need one decision from you', { exact: false }).waitFor();
    assert.deepEqual(await clipped(), [], 'beside the detail');
    assert.equal(await feed.getByRole('table').count(), 1, 'the report is rendered, not raw text');
    assert.equal(await page.locator('.terminal').count(), 0, 'no terminal here');
    assert.doesNotMatch(await feed.innerText(), /pasted_content|environment_context|No response requested|Reply: room_send/);
    const delivered = feed.locator('details').filter({ hasText: 'Reviewer · Bounded retries for sync workers' });
    assert.ok((await delivered.boundingBox()).height < 48, 'a room result is one line');
    await delivered.locator('summary').click();
    assert.match(await delivered.getByRole('link', { name: 'Open' }).getAttribute('href'), /^\/collab\/room-/);
  });

  await t.test('the feed asks for a short pane capture, a session page for the full one', async () => {
    const session = await browser.newPage();
    const lines = [];
    session.on('request', (request) => { const url = new URL(request.url()); if (url.pathname === '/api/claude/sessions/c1') lines.push(url.searchParams.get('lines')); });
    for (const [path, expected] of [['/coordinators?open=claude%3Ac1', '200'], ['/claude/c1', '2000']]) {
      lines.length = 0;
      await session.goto(`${origin}${path}`);
      await session.getByLabel('Session prompt').waitFor();
      await until(() => lines.length > 0, `${path} loads its pane`);
      assert.equal(lines[0], expected, path);
    }
    await session.close();
  });

  await t.test('the feed follows new messages live', async () => {
    await page.locator('.rendered-transcript-wrap').evaluate((node) => { node.scrollTop = node.scrollHeight; });
    say('claude', 'c1', 'assistant', 'Merged pagination behind the flag.');
    await feed.getByText('Merged pagination behind the flag.').waitFor();
    assert.equal(await page.locator('.rendered-transcript-wrap').evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2), true, 'newest message in view');
    say('codex', 'c0', 'assistant', 'Not this feed.');
    say('claude', 'c1', 'assistant', 'Second update.');
    await feed.getByText('Second update.').waitFor();
    assert.equal(await feed.getByText('Not this feed.').count(), 0);
  });

  await t.test('children and rooms open as tiles that link to their sessions', async () => {
    assert.equal(await detail.locator('.room-tile').count(), 0, 'tiles load only when opened');
    await fold(/^Children and rooms/).click();
    assert.match(await detail.locator('.room-tile').first().innerText(), /Needs attention/, 'blocked work leads');
    const room = detail.getByRole('region', { name: 'Bounded retries for sync workers (implement and review)' });
    await room.getByText('Reading the diff now').waitFor();
    assert.equal(await room.locator('.collab-message-card').count(), 3);
    assert.match(await room.getByRole('link', { name: /^Bounded retries/ }).getAttribute('href'), /^\/collab\/room-/);
    const reviewer = room.getByRole('link', { name: /^Reviewer/ });
    assert.match(await reviewer.innerText(), /gpt-6\s+.*Thinking/s);
    assert.match(await reviewer.getAttribute('href'), /^\/codex\/child-/);
    const child = detail.getByRole('region', { name: 'Update the onboarding guide' });
    await child.getByText('Rewrote the install section').waitFor();
    assert.doesNotMatch(await child.innerText(), /pasted_content|No response requested/);
    await fold(/^Done/).click();
    assert.equal(await detail.locator('.room-tile').count(), 0);
    assert.equal(await detail.getByRole('region', { name: 'Done (48h)' }).getByRole('listitem').count(), 13);
    await fold(/^Brief/).click();
    await detail.getByText(/both in review/).waitFor();
    await fold(/^Brief/).click();
  });

  await t.test('sends one message through the session input route and keeps drafts apart', async () => {
    await composer.fill('Merge it.');
    await row(/^Mobile sync/).click();
    await heading('Mobile sync').waitFor();
    assert.equal(await draft(), '');
    await row(/^Notes API/).click();
    await heading('Notes API').waitFor();
    await until(async () => await draft() === 'Merge it.', 'the draft comes back');
    await page.reload();
    await until(async () => await draft() === 'Merge it.', 'the draft survives a reload');
    await button('Send').click();
    await feed.getByText('Merge it.').waitFor();
    assert.deepEqual(inputs, [{ session: 'claude:c1', action: 'input', text: 'Merge it.', enter: true, source: 'ui', queue: true }]);
    assert.equal(await draft(), '');
  });

  await t.test('answers a queue item and a blocking prompt in place', async () => {
    inputs.length = 0;
    await detail.getByRole('button', { name: 'Yes, go ahead' }).click();
    await until(async () => await page.getByRole('heading', { name: /^Waiting on you/ }).count() === 0, 'answered item leaves');
    assert.deepEqual(inputs, [{ item: 'q1-0', optionId: 'yes' }]);
    inputs.length = 0;
    await row(/^Incident follow-ups/).click();
    await detail.getByText('Allow Bash(terraform plan)?').waitFor();
    assert.equal(await composer.count(), 0, 'answers replace the composer');
    assert.equal(await page.getByRole('heading', { name: /^Waiting on you/ }).count(), 0, 'the prompt is not listed twice');
    await button('Yes').click();
    await composer.waitFor();
    assert.deepEqual(inputs, [{ session: 'claude:c8', action: 'keys', keys: '1', expectedRevision: 7, expectedFingerprint: 'terraform-plan', expectedInteractionKind: 'permission' }]);
    // A prompt read from an older CLI has no options, so the bar offers its fallback answers.
    for (const [kind, label] of [['permission', 'Approve'], ['confirmation', 'Yes']]) {
      find({ kind: 'claude', id: 'c8' }).state = { status: 'blocked', revision: 9, capabilities: { canQueueMessage: true, canAnswerInteraction: true }, interaction: { kind, detail: 'Allow this?', options: [], fingerprint: kind } };
      say('claude', 'c8', 'assistant', 'One more question.');
      await button(label).waitFor();
      assert.equal(await composer.count(), 0, `${kind} without options replaces the composer`);
    }
    // A free-text question is answered from the composer, guarded; a message refused on the way comes back as the draft.
    find({ kind: 'claude', id: 'c8' }).state = { status: 'blocked', revision: 11, capabilities: { canQueueMessage: true, canAnswerInteraction: true }, interaction: { kind: 'unknown_blocking', detail: 'Which region?', options: [], fingerprint: 'region' } };
    say('claude', 'c8', 'assistant', 'I need the region.');
    await detail.getByText('Which region?').waitFor();
    inputs.length = 0;
    await composer.fill('eu-west');
    await button('Send').click();
    await until(() => inputs.length === 1, 'the answer is sent');
    assert.deepEqual(inputs, [{ session: 'claude:c8', action: 'input', text: 'eu-west', enter: true, source: 'ui', expectedRevision: 11, expectedFingerprint: 'region', expectedInteractionKind: 'unknown_blocking' }]);
    await page.route('**/sessions/c8/input', (request) => request.fulfill({ status: 409, json: { error: 'A prompt opened before the message was sent' } }), { times: 1 });
    await composer.fill('Carry on.');
    await button('Send').click();
    await page.getByText(/A prompt opened before/).first().waitFor();
    await until(async () => await draft() === 'Carry on.', 'the refused message is the draft again');
    await composer.fill('');
    find({ kind: 'claude', id: 'c8' }).state = { status: 'working', revision: 12, capabilities: { canQueueMessage: true } };
  });

  await t.test('j, k and the arrow keys move between coordinators, but not while typing', async () => {
    const open = () => page.locator('.coordinator-row[aria-current] .coordinator-name').innerText();
    await row(/^Search relevance/).click();
    await heading('Search relevance').waitFor();
    await page.keyboard.press('j');
    await heading('Mobile sync').waitFor();
    await page.keyboard.press('ArrowUp');
    await heading('Search relevance').waitFor();
    await composer.click();
    await page.keyboard.type('jk');
    assert.equal(await open(), 'Search relevance');
    assert.equal(await draft(), 'jk');
    await composer.fill('');
  });

  await t.test('marks unread activity until the coordinator is viewed', async () => {
    const dot = (name) => row(name).getByLabel('New activity');
    await button('Refresh').click();
    assert.equal(await dot(/Dependency updates/).count(), 0);
    say('pi', 'c10', 'assistant', 'Bumped the parser.');
    say('codex', 'c9', 'assistant', 'Reindexed.');
    await button('Refresh').click();
    await dot(/Dependency updates/).waitFor();
    assert.equal(await dot(/Search relevance/).count(), 0, 'the open one is read as it moves');
    await row(/Dependency updates/).click();
    await heading('Dependency updates').waitFor();
    await row(/^Mobile sync/).click();
    await button('Refresh').click();
    assert.equal(await dot(/Dependency updates/).count(), 0);
  });

  await t.test('phone opens the detail alone and returns to the same row', async () => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${origin}/coordinators`);
      await heading('Needs you · 5').waitFor();
      assert.ok(await pageHeight() <= 844 * 2, `overview within two screens at ${width}px`);
      await noOverflow(`overview ${width}`);
      assert.deepEqual(await clipped(), [], `overview at ${width}px`);
      assert.deepEqual(await smallTargets(), [], `overview tap targets at ${width}px`);
      await row(/^Dependency updates/).click();
      await heading('Dependency updates').waitFor();
      assert.equal(await row(/^Notes API/).isVisible(), false);
      await page.waitForFunction(() => scrollY === 0 && document.activeElement.id === 'coordinator-detail');
      await back.click();
      await page.waitForFunction(() => /^Dependency updates/.test(document.activeElement.innerText));
      const box = await row(/^Dependency updates/).boundingBox();
      assert.ok(box.y >= 48 && box.y + box.height <= 844, 'the row it came from is in view');

      for (const name of [LONG, /^Mobile sync/, /^Billing cleanup/]) {
        await row(name).click();
        await heading(name).waitFor();
        const box = await page.locator('.composer-send').boundingBox();
        assert.ok(box.y + box.height <= 844 && await pageHeight() <= 844, `composer pinned on screen at ${width}px`);
        for (const name of ['', /^Children and rooms/, /^Done/]) {
          if (name) await fold(name).click();
          await noOverflow(`${name} ${width}`);
          assert.deepEqual(await smallTargets(), [], `${name} tap targets at ${width}px`);
          assert.deepEqual(await detail.locator('.btn').evaluateAll((nodes) => nodes.filter((node) => node.getBoundingClientRect().right > innerWidth).map((node) => node.textContent)), [], `no cut-off button at ${width}px`);
        }
        await page.goBack();
        await row(/^Notes API/).waitFor();
      }
    }
  });

  await t.test('actions run once per click and keep the last summary and brief on failure', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${origin}/coordinators?open=codex%3Ac5`);
    await heading(LONG).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Rotate the sandbox key?' }).getAttribute('href'), '/queue?item=q5-1');
    assert.equal(modelCalls + sends, 0);
    await button('Summarize').evaluate((node) => { node.click(); node.click(); });
    await page.getByText('Dual writes are live; one review in flight.', { exact: true }).waitFor();
    assert.equal(modelCalls, 1);
    await button('Summarize').click();
    await page.getByRole('alert').getByText('Model unavailable').waitFor();
    assert.equal(await page.getByText('Dual writes are live; one review in flight.', { exact: true }).count(), 1);
    await button('Ask for update').evaluate((node) => { node.click(); node.click(); });
    await page.getByText('Tests pass; waiting for review.', { exact: true }).waitFor();
    await page.getByRole('status').getByText(/Update requested/).waitFor();
    assert.equal(sends, 1);
    failDm = true;
    await button('Ask for update').click();
    await page.getByRole('alert').getByText('Delivery unavailable').waitFor();
    assert.equal(await page.getByText('Tests pass; waiting for review.', { exact: true }).count(), 1);
  });

  await t.test('refresh regroups a coordinator once its questions are answered', async () => {
    const answered = items.filter((item) => item.sessionId === 'c5');
    for (const item of answered) Object.assign(item, { status: 'answered', answer: { answeredAt: new Date().toISOString() } });
    await button('Refresh').click();
    await heading('Needs you · 4').waitFor();
    await page.locator('section', { has: heading(/^Active/) }).getByRole('link', { name: LONG }).waitFor();
    assert.equal(await page.getByRole('heading', { name: /^Waiting on you/ }).count(), 0);
  });
  assert.deepEqual(errors, []);
});
