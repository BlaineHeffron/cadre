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
  const { app, items, origin } = await startCoordinatorsFixture({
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
  const back = page.getByRole('link', { name: '← All coordinators' });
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

  await t.test('opens beside the list, keeping scroll position, and caps long sections', async () => {
    await page.setViewportSize({ width: 1280, height: 500 });
    await row(/^Benchmark sweep/).scrollIntoViewIfNeeded();
    const before = await row(/^Benchmark sweep/).boundingBox();
    await row(/^Benchmark sweep/).click();
    await heading('Benchmark sweep').waitFor();
    assert.equal(await page.getByText('No activity in the last 48h.').count(), 1);
    // Reduced motion still runs one-frame transitions, so wait for the settled position.
    await page.waitForFunction((y) => Math.abs(document.querySelector('.coordinator-row[aria-current]').getBoundingClientRect().y - y) < 24, before.y);
    await page.setViewportSize({ width: 1280, height: 800 });
    await row(/^Notes API/).click();
    const detail = page.getByRole('article');
    await detail.getByRole('heading', { name: 'Notes API' }).waitFor();
    await detail.getByText(/both in review/).waitFor();
    assert.deepEqual(await clipped(), [], 'beside the detail');
    const done = detail.locator('section', { has: heading(/^Done/) });
    assert.equal(await done.getByRole('link').filter({ visible: true }).count(), 4);
    await done.getByText(/^Show \d+ more$/).click();
    assert.ok(await done.getByRole('link').filter({ visible: true }).count() > 4);
    const now = detail.locator('section', { has: heading(/^Now/) });
    assert.match(await now.innerText(), /Implementer \(\w+ \/ [\w.-]+ \/ \w+\)/);
    assert.match(await now.getByRole('listitem').first().innerText(), /Needs attention/, 'blocked work leads');
    const room = now.getByRole('listitem').filter({ hasText: 'Bounded retries for sync workers' });
    assert.match(await room.innerText(), /Latest from Reviewer: Two blocking findings[\s\S]*\d+m ago/);
    assert.match(await room.getByRole('link').getAttribute('href'), /^\/collab\//);
    assert.match(await now.innerText(), /Task: Update the onboarding guide\s+Latest: Rewrote the install section/);
    await row(/^Billing cleanup/).click();
    assert.match(await detail.getByRole('listitem').filter({ hasText: 'Audit invoice rounding' }).innerText(), /Latest: No recent activity/);
    await row(/^Incident follow-ups/).click();
    await detail.getByText('Allow Bash(terraform plan)?', { exact: true }).waitFor();
  });

  await t.test('phone opens the detail alone and returns to the same row', async () => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${origin}/coordinators`);
      await heading('Needs you · 6').waitFor();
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

      for (const name of [LONG, /^Mobile sync/, /^Notes API/]) {
        await row(name).click();
        await heading(name).waitFor();
        for (const summary of await page.getByText(/^Show \d+ more$/).all()) await summary.click();
        await noOverflow(`${name} ${width}`);
        assert.deepEqual(await smallTargets(), [], `${name} tap targets at ${width}px`);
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
    await heading('Needs you · 5').waitFor();
    await page.locator('section', { has: heading(/^Active/) }).getByRole('link', { name: LONG }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Waiting on you' }).count(), 0);
  });
  assert.deepEqual(errors, []);
});
