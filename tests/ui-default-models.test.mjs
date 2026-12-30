// The real Agents, Alerts and Settings pages in headless Chromium, on the real model catalog and preferences routes.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';
import { buildAgentModelCatalog } from '../modules/agent-bus/routes.mjs';
import { buildAgentProviderCatalog } from '../modules/agent/provider-interface.mjs';
import { agentProviderPreferencesPlugin } from '../modules/agent/provider-preferences.mjs';
import { getPublicPromptProfileCatalog } from '../modules/integrations/prompt-profile-catalog.mjs';
import { MODEL_CATALOG, catalogModels } from '../modules/sessions/models.mjs';

test('a default saved in Settings is what the new-session form offers, even when the form opens before the catalog loads', { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-ui-models-'));
  process.env.AGENT_PROVIDER_PREFERENCES_FILE = join(dir, 'preferences.json');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = Fastify();
  let browser;
  t.after(async () => { await browser?.close(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  await app.register(agentProviderPreferencesPlugin);
  const index = await readFile(`${root}public/index.html`, 'utf8');
  app.get('/fixture/:page', (req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
    import { h, render } from 'preact';
    import { isAuthenticated } from '/app/state.mjs';
    import { AgentsPage } from '/pages/agents.mjs';
    import { DashboardPage } from '/pages/dashboard.mjs';
    import { SettingsPage } from '/pages/settings.mjs';
    import { ScheduledAgentsPage } from '/pages/scheduled-agents.mjs';
    isAuthenticated.value = true;
    render(h({ agents: AgentsPage, dashboard: DashboardPage, settings: SettingsPage, scheduled: ScheduledAgentsPage }['${req.params.page}'], {}), document.getElementById('app'));
  </script>`)));
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let holding = false;
  let providerPrefs = {};
  app.get('/api/agent-bus/model-catalog', async () => { if (holding) await held; return buildAgentModelCatalog({ listPiModelsImpl: async () => ({}), listAgyModelsImpl: async () => [...catalogModels('agy'), { id: 'gemini-discovered', label: 'Discovered Gemini' }] }); });
  app.get('/api/agents/providers', () => ({ providers: buildAgentProviderCatalog(providerPrefs, { agyAvailable: true }) }));
  app.get('/api/agents/prompt-profiles', () => getPublicPromptProfileCatalog());
  const posted = [];
  app.post('/api/*', (req) => { posted.push(req.body); return { id: 'x1' }; });
  app.get('/api/machines', () => ({ role: 'hub', canAdd: false, machines: [] }));
  app.get('/api/*', () => ({}));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`${origin}/fixture/settings`);
  const setting = page.getByRole('combobox', { name: 'codex default model' });
  await page.getByText(`In use: ${MODEL_CATALOG.codex.defaultModel}.`).waitFor();
  await setting.selectOption('gpt-6.1-sol');
  await page.getByText('In use: gpt-6.1-sol.').waitFor();

  // Every list in Settings offers what the new-session form offers, for every enabled provider.
  const listed = {};
  for (const name of await page.getByRole('combobox', { name: / default model$/ }).evaluateAll((all) => all.map((el) => el.getAttribute('aria-label')))) {
    listed[name.replace(' default model', '')] = (await page.getByRole('combobox', { name }).locator('option').allInnerTexts()).slice(1);
  }
  await page.goto(`${origin}/fixture/agents`);
  await page.getByRole('button', { name: 'New session', exact: true }).first().click();
  const picker = page.locator('form.new-agent-form');
  await picker.locator('option[value="gpt-6.1-sol"]').waitFor({ state: 'attached' });
  const offered = await picker.getByLabel('Provider').locator('option').evaluateAll((all) => all.map((el) => el.value));
  assert.deepEqual(Object.keys(listed), offered);
  // Only discovery offers this one: a failed discovery would leave both lists on the same fallback.
  assert.ok(listed.agy.includes('Discovered Gemini'), listed.agy.join());
  for (const provider of offered) {
    await picker.getByLabel('Provider').selectOption(provider);
    assert.deepEqual(listed[provider], await picker.getByLabel('Model').locator('option').allInnerTexts(), provider);
  }

  // The schedule form offers the same providers and models, and a provider change drops the model picked for the last one.
  await page.goto(`${origin}/fixture/scheduled`);
  const schedule = page.locator('form', { hasText: 'Add scheduled agent' });
  const scheduleProvider = schedule.locator('label', { hasText: 'Provider' }).locator('select').first();
  const scheduleModel = schedule.getByRole('combobox', { name: 'Model' });
  await scheduleModel.locator('option[value="gpt-6.1-sol"]').waitFor({ state: 'attached' });
  assert.deepEqual(await scheduleProvider.locator('option').evaluateAll((all) => all.map((el) => el.value)), offered);
  for (const provider of offered) {
    await scheduleProvider.selectOption(provider);
    assert.deepEqual((await scheduleModel.locator('option').allInnerTexts()).slice(1), listed[provider], provider);
  }
  await scheduleProvider.selectOption('codex');
  await scheduleModel.selectOption('gpt-6.1-sol');
  await scheduleProvider.selectOption('claude');
  assert.equal(await scheduleModel.inputValue(), '');
  await scheduleModel.selectOption('claude-haiku-5-5');
  await schedule.getByLabel('Workdir').fill('/tmp/x');
  await schedule.getByLabel('Prompt').fill('check');
  await Promise.all([page.waitForResponse(/agents\/scheduled$/), schedule.getByRole('button', { name: 'Save' }).click()]);
  const { provider, model } = posted.pop();
  assert.deepEqual([provider, model], ['claude', 'claude-haiku-5-5']);

  // With the form's default provider disabled, it saves an offered one without a Provider pick, also after a save.
  providerPrefs = { codexEnabled: false };
  await page.goto(`${origin}/fixture/scheduled`);
  const save = schedule.getByRole('button', { name: 'Save' });
  for (const round of ['first', 'after a save']) {
    await schedule.getByLabel('Workdir').fill('/tmp/x');
    await schedule.getByLabel('Prompt').fill('check');
    await Promise.all([page.waitForResponse(/agents\/scheduled$/), save.click()]);
    assert.equal(posted.pop().provider, 'claude', round);
    await page.waitForFunction(() => document.querySelector('textarea').value === '');
  }
  providerPrefs = {};

  holding = true;
  await page.goto(`${origin}/fixture/agents`);
  await page.getByRole('button', { name: 'New session', exact: true }).first().click();
  const form = page.locator('form.new-agent-form');
  assert.equal(await form.getByLabel('Model').innerText(), 'Loading models...');
  release();
  await form.locator('option[value="gpt-6.1-sol"]').waitFor({ state: 'attached' });
  const shown = async () => [await form.getByLabel('Model').inputValue(), await form.getByLabel('Thinking level').inputValue()];
  assert.deepEqual(await shown(), ['gpt-6.1-sol', 'low']);
  await form.getByLabel('Provider').selectOption('claude');
  assert.deepEqual(await shown(), [MODEL_CATALOG.claude.defaultModel, 'medium']);
  // The coordinator profile preselects its own model, on Claude only, and leaves one the operator picked.
  await form.locator('summary', { hasText: 'Advanced' }).click();
  const style = form.getByRole('region', { name: 'Style prompt' }).getByRole('combobox');
  await style.selectOption('coordinator');
  assert.deepEqual(await shown(), ['claude-sonnet-5-6', 'medium']);
  await form.getByLabel('Provider').selectOption('codex');
  assert.deepEqual(await shown(), ['gpt-6.1-sol', 'low']);
  await form.getByLabel('Provider').selectOption('claude');
  assert.deepEqual(await shown(), ['claude-sonnet-5-6', 'medium']);
  await style.selectOption('none');
  assert.deepEqual(await shown(), [MODEL_CATALOG.claude.defaultModel, 'medium']);
  await form.getByLabel('Model').selectOption('claude-fable-5-2');
  assert.deepEqual(await shown(), ['claude-fable-5-2', 'high']);
  await style.selectOption('coordinator');
  assert.deepEqual(await shown(), ['claude-fable-5-2', 'high']);

  // The Alerts page names no model, so the server's default applies.
  await page.goto(`${origin}/fixture/dashboard`);
  await Promise.all([page.waitForResponse(/supervisor\/launch/), page.getByRole('button', { name: 'Launch Supervisor' }).click()]);
  assert.deepEqual(posted, [{ provider: 'codex' }]);
  assert.deepEqual(errors, []);
});
