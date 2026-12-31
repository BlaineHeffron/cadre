// The personal agent over real parts: its launch and Settings prompt, a queue answer sent through the MCP tools, the
// notes upkeep on a real git repository, and the Agents and Settings pages in headless Chromium.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright-core';
import { config } from '../config.mjs';
import { buildInProcessFastifyRequest } from '../modules/agent-bus/in-process-mcp.mjs';
import { AGENT_BUS_MCP_IN_PROCESS_CONTEXT_HEADER, consumeAgentBusMcpInProcessRequestContext } from '../modules/agent-bus/mcp-auth.mjs';
import { agentInterfacePlugin } from '../modules/agent/interface.mjs';
import { agentProviderPreferencesPlugin, getAgentProviderPreferences } from '../modules/agent/provider-preferences.mjs';
import { commandCenterAIPlugin } from '../modules/integrations/command-center-ai.mjs';
import { launchMcpToolScope } from '../modules/integrations/mcp-launch-preflight.mjs';
import { preparePromptProfileLaunch } from '../modules/integrations/prompt-profile-launch.mjs';
import { getPublicPromptProfileCatalog, resolvePromptProfile } from '../modules/integrations/prompt-profile-catalog.mjs';
import { buildScheduledAgentStore } from '../modules/integrations/scheduled-agents.mjs';
import { scheduledAgentsPlugin } from '../modules/integrations/scheduled-agents-plugin.mjs';
import { catalogModels } from '../modules/sessions/models.mjs';
import { buildMonitorMcpServer } from '../modules/platform/monitor-mcp.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const DAY = 86_400_000;
const CONFIRM = /merges, deploys or deletes anything.*confirm that option, spoken or typed/s;

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-personal-agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a personal agent session starts in the notes repository, with the prompt from Settings and the confirm rule', async (t) => {
  const dir = await tempDir(t);
  process.env.AGENT_PROVIDER_PREFERENCES_FILE = join(dir, 'preferences.json');
  const app = Fastify();
  t.after(() => app.close());
  const launched = [];
  await app.register(agentProviderPreferencesPlugin);
  await app.register(agentInterfacePlugin);
  app.post('/api/:kind/sessions', async (req) => { launched.push(req.body); return { id: 'p1', sessionName: 'codex-p1' }; });

  const started = await app.inject({ method: 'POST', url: '/api/agents/sessions', payload: { promptProfile: 'personal-agent', mcpProfile: 'dueno' } });
  assert.equal(started.statusCode, 200, started.body);
  assert.equal(launched[0].workDir, config.personalAgent.notesDir);
  assert.equal(launched[0].promptProfile, 'personal-agent');
  assert.equal(launchMcpToolScope({ promptProfile: 'personal-agent' }), 'full');
  for (const promptProfile of ['personal-agent', ' personal-agent ']) {
    const refused = await app.inject({ method: 'POST', url: '/api/agents/sessions', payload: { promptProfile, isolatedWorktree: true } });
    assert.equal(refused.statusCode, 400, refused.body);
  }
  assert.equal(launched.length, 1);
  for (const backendType of ['claude', 'codex']) {
    await assert.rejects(preparePromptProfileLaunch({ promptProfile: ' personal-agent ', backendType, sessionId: 'p2', workDir: dir }), { code: 'prompt_profile_workdir' });
  }
  assert.equal(getPublicPromptProfileCatalog().profiles.some((entry) => entry.id === 'personal-agent'), false);
  // Codex asks to trust the folder unless its per-session profile already does; no other profile gets that.
  const written = async (promptProfile) => readFile((await preparePromptProfileLaunch({ promptProfile, backendType: 'codex', sessionId: 'p3', workDir: config.personalAgent.notesDir, codexHome: dir })).prepared.filePath, 'utf8');
  assert.ok((await written('personal-agent')).endsWith(`\n[projects.${JSON.stringify(config.personalAgent.notesDir)}]\ntrust_level = "trusted"\n`));
  assert.doesNotMatch(await written('coordinator'), /trust_level/);

  assert.match(resolvePromptProfile({ promptProfile: 'personal-agent' }).body, /read index\.md and the log entries added since the last "upkeep:" commit/);
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload });
  assert.equal((await put({ personalAgentPrompt: 'Answer in French.' })).statusCode, 200);
  const custom = resolvePromptProfile({ promptProfile: 'personal-agent' }).body;
  assert.match(custom, /^Answer in French\./);
  assert.doesNotMatch(custom, /read index\.md/);
  assert.match(custom, CONFIRM);
  assert.equal((await put({ personalAgentPrompt: 7 })).statusCode, 400);
  await put({ personalAgentPrompt: '' });
  assert.match(resolvePromptProfile({ promptProfile: 'personal-agent' }).body, /read index\.md/);
});

test('notes upkeep launches with Codex disabled, through the spawn tool and the session interface', async (t) => {
  const notesDir = await tempDir(t);
  execFileSync('git', ['-C', notesDir, 'init', '-q']);
  await writeFile(join(notesDir, 'index.md'), 'new\n');
  let clock = Date.now();
  const store = buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} }, now: () => clock });
  // Registered before this change, with the provider the store defaulted to.
  await store.register({ id: 'sched_personal_agent_notes_daily', workDir: notesDir, prompt: 'Upkeep', intervalSeconds: 86400, nextRunAtEpochMs: clock });
  const app = Fastify();
  t.after(() => app.close());
  const launched = [];
  await app.register(agentInterfacePlugin, { getPreferences: async () => ({ claudeEnabled: true, codexEnabled: false, preferredSingleProvider: 'claude' }) });
  app.post('/api/:kind/sessions', async (req) => { launched.push([req.params.kind, req.body.workDir]); return { id: 'u1', sessionName: 'claude-u1' }; });
  const mcp = buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) }) });
  await app.register(scheduledAgentsPlugin, {
    store,
    config: { enabled: false },
    rootConfig: { ...config, personalAgent: { notesDir } },
    now: () => clock,
    // What server.mjs hands to spawn_session.
    sessionLauncher: ({ provider, workDir, displayName, prompt, mcpProfile, mcpServers }) =>
      mcp.handleToolCall('spawn_session', { provider, workDir, displayName, initialPrompt: prompt, mcpProfile, mcpServers }),
  });
  clock += 1;
  assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).statusCode, 200);
  assert.deepEqual(launched, [['claude', notesDir]]);
});

test('a notes directory written with ~ is under the home directory', async (t) => {
  const home = await tempDir(t);
  const out = execFileSync(process.execPath, ['--input-type=module', '--eval', `console.log((await import('./config.mjs')).config.personalAgent.notesDir)`],
    { cwd: root, env: { PATH: process.env.PATH, HOME: home, NODE_TEST_CONTEXT: '1', CADRE_PERSONAL_AGENT_DIR: '~/notes' } });
  assert.equal(String(out).trim(), join(home, 'notes'));
});

test('the agent reads an open queue item and answers it through to the waiting session, but not an operator action', async (t) => {
  const agent = { principal: { type: 'agent', kind: 'claude', sessionId: 'personal' }, authenticated: true };
  const delivered = [];
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (req) => { req.duenoAuth = consumeAgentBusMcpInProcessRequestContext(req.headers[AGENT_BUS_MCP_IN_PROCESS_CONTEXT_HEADER]) || { principal: { type: 'ui', kind: 'dashboard' } }; });
  await app.register(commandCenterAIPlugin, { enqueueSessionCommand: async (kind, id, command) => { delivered.push([kind, id, command.text]); return { ok: true }; } });
  const mcp = buildMonitorMcpServer({ requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) }) });
  const call = (name, args) => mcp.handleToolCall(name, args, { authContext: agent });
  const add = async (body) => (await app.inject({ method: 'POST', url: '/api/command-center/work-queue', payload: body })).json();

  const item = await add({ title: 'Which database?', options: ['Postgres', 'SQLite'], sessionKind: 'claude', sessionId: 'waiting', passThrough: true });
  const listed = await call('monitor_list_human_queue', { compact: false });
  const open = listed.items.find((entry) => entry.id === item.id);
  assert.equal(open.title, 'Which database?');
  const answered = await call('monitor_answer_human_queue_item', { id: item.id, optionId: open.options[1].id });
  assert.equal(answered.status, 'routed');
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].slice(0, 2), ['claude', 'waiting']);
  assert.match(delivered[0][2], /SQLite/);

  // An operator action stays with the dashboard.
  const action = await call('monitor_add_human_queue_item', { title: 'Restart?', question: 'Restart?', operatorAction: { method: 'POST', path: '/api/agent-bus/threads/thr_1/end' } });
  await assert.rejects(call('monitor_answer_human_queue_item', { id: action.id, optionId: 'approve' }), /authenticated operator/);
});

test('notes upkeep runs daily at the set time on the saved provider and model, until switched off', async (t) => {
  const notesDir = await tempDir(t);
  execFileSync('git', ['-C', notesDir, 'init', '-q']);
  const storeFile = join(await tempDir(t), 'preferences.json');
  let saved = null;
  const stateStore = { load: async () => saved, save: async (state) => { saved = state; } };
  let clock = new Date(2030, 0, 1, 12, 0).getTime();
  const launches = [];
  const start = async () => {
    const app = Fastify();
    t.after(() => app.close());
    await app.register(agentProviderPreferencesPlugin, { storeFile });
    await app.register(scheduledAgentsPlugin, {
      store: buildScheduledAgentStore({ stateStore, now: () => clock }),
      config: { enabled: true, tickIntervalSec: 3600 },
      rootConfig: { ...config, personalAgent: { notesDir }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} }, fleetHygiene: { repoPaths: {} } },
      preferences: { storeFile },
      now: () => clock,
      lookupSessionState: async () => ({ lifecycle: 'ended' }),
      sessionLauncher: async (input) => { launches.push(input); return { id: 'u1', backendType: 'claude' }; },
    });
    return app;
  };
  let app = await start();
  const mine = () => launches.filter((input) => input.taskId === 'sched_personal_agent_notes_daily');
  const step = async (...at) => { clock = new Date(...at).getTime(); assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).statusCode, 200); };
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/agents/scheduled/notes-upkeep', payload });

  assert.equal((await put({ enabled: true, time: '25:00' })).statusCode, 400);
  const task = (await put({ enabled: true, time: '03:30' })).json();
  assert.equal(task.nextRunAtEpochMs, new Date(2030, 0, 2, 3, 30).getTime());
  await app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: { jobProviders: { notesUpkeep: { provider: 'claude', model: 'claude-haiku-5-5' } } } });
  await step(2030, 0, 2, 3, 29);
  assert.equal(mine().length, 0);
  // A clean repository still runs: committed notes go stale too.
  await step(2030, 0, 2, 3, 31);
  assert.deepEqual(mine().map(({ provider, model, workDir }) => [provider, model, workDir]), [['claude', 'claude-haiku-5-5', notesDir]]);
  assert.match(mine()[0].prompt, /prune.*commit/is);

  // A restart keeps the time of day, and a run that started late does not move it.
  await app.close();
  app = await start();
  await step(2030, 0, 3, 9, 0);
  assert.equal(mine().length, 2);
  const next = (await app.inject('/api/agents/scheduled')).json().tasks.find((entry) => entry.id === task.id).nextRunAtEpochMs;
  assert.equal(next, new Date(2030, 0, 4, 3, 30).getTime());

  assert.equal((await put({ enabled: false })).json().status, 'canceled');
  await app.close();
  app = await start();
  await step(2030, 0, 5, 9, 0);
  assert.equal(mine().length, 2);
});

test('upkeep skips a stored task whose notes repository is gone or no longer configured', async (t) => {
  const notesDir = await tempDir(t);
  const elsewhere = await tempDir(t);
  execFileSync('git', ['-C', elsewhere, 'init', '-q']);
  let clock = Date.now();
  const store = buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} }, now: () => clock });
  const launched = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(scheduledAgentsPlugin, {
    store, config: { enabled: false }, rootConfig: { ...config, personalAgent: { notesDir } }, now: () => clock,
    sessionLauncher: async (input) => { launched.push(input.workDir); return { id: 'u1', backendType: 'claude' }; },
  });
  // A directory that is no repository, then a repository other than the configured one.
  for (const workDir of [notesDir, elsewhere]) {
    await store.register({ id: 'sched_personal_agent_notes_daily', workDir, prompt: 'Upkeep', intervalSeconds: 86400, nextRunAtEpochMs: clock });
    clock += 1;
    const step = await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
    assert.equal(step.json().tasks[0].action, 'notesUnavailable', step.body);
  }
  assert.deepEqual(launched, []);
});

test('a personal agent launch takes the provider and model saved in Settings, unless it names its own', async (t) => {
  process.env.AGENT_PROVIDER_PREFERENCES_FILE = join(await tempDir(t), 'preferences.json');
  const app = Fastify();
  t.after(() => app.close());
  const launched = [];
  await app.register(agentProviderPreferencesPlugin);
  await app.register(agentInterfacePlugin);
  app.post('/api/:kind/sessions', async (req) => { launched.push([req.params.kind, req.body.model]); return { id: 'p1', sessionName: 'p1' }; });
  const start = (payload) => app.inject({ method: 'POST', url: '/api/agents/sessions', payload: { mcpProfile: 'dueno', ...payload } });
  await app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: { jobProviders: { personalAgent: { provider: 'claude', model: 'claude-sonnet-5-6' } } } });

  await start({ promptProfile: 'personal-agent' });
  await start({ promptProfile: 'personal-agent', provider: 'codex', model: 'gpt-5.5' });
  await start({ provider: 'codex', model: 'gpt-5.5' });
  assert.deepEqual(launched, [['claude', 'claude-sonnet-5-6'], ['codex', 'gpt-5.5'], ['codex', 'gpt-5.5']]);
});

test('with Claude disabled, a saved Claude pair runs the personal agent and upkeep on an enabled provider', async (t) => {
  const notesDir = await tempDir(t);
  execFileSync('git', ['-C', notesDir, 'init', '-q']);
  const storeFile = join(await tempDir(t), 'preferences.json');
  const pair = { provider: 'claude', model: 'claude-haiku-5-5' };
  await writeFile(storeFile, JSON.stringify({ claudeEnabled: false, jobProviders: { personalAgent: pair, notesUpkeep: pair } }));
  let clock = Date.now();
  const store = buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} }, now: () => clock });
  const launched = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(agentInterfacePlugin, { getPreferences: () => getAgentProviderPreferences({ storeFile }) });
  app.post('/api/:kind/sessions', async (req) => { launched.push([req.params.kind, req.body.model]); return { id: 'p1' }; });
  await app.register(scheduledAgentsPlugin, {
    store, config: { enabled: false }, rootConfig: { ...config, personalAgent: { notesDir } }, now: () => clock,
    preferences: { storeFile },
    sessionLauncher: async ({ provider, model }) => { launched.push([provider, model]); return { id: 'u1', backendType: provider }; },
  });
  const response = await app.inject({ method: 'POST', url: '/api/agents/sessions', payload: { promptProfile: 'personal-agent' } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().backendType, 'codex');
  await store.register({ id: 'sched_personal_agent_notes_daily', workDir: notesDir, prompt: 'Upkeep', intervalSeconds: 86400, nextRunAtEpochMs: clock });
  clock += 1;
  await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
  assert.deepEqual(launched.map(([provider]) => provider), ['codex', 'codex']);
  assert.ok(launched.every(([, model]) => model && model !== pair.model), JSON.stringify(launched));
});

test('with DeepSeek first among the enabled providers, the personal agent and upkeep run on one that can take their profiles', async (t) => {
  const notesDir = await tempDir(t);
  execFileSync('git', ['-C', notesDir, 'init', '-q']);
  const storeFile = join(await tempDir(t), 'preferences.json');
  await writeFile(storeFile, JSON.stringify({ claudeEnabled: false, codexEnabled: false, deepseekEnabled: true, piEnabled: true }));
  const preferences = await getAgentProviderPreferences({ storeFile });
  assert.equal(preferences.preferredSingleProvider, 'deepseek');
  let clock = Date.now();
  const store = buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} }, now: () => clock });
  const launched = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(agentProviderPreferencesPlugin, { storeFile });
  await app.register(agentInterfacePlugin, { getPreferences: () => getAgentProviderPreferences({ storeFile }) });
  app.post('/api/:kind/sessions', async (req) => { launched.push(req.params.kind); return { id: 'p1' }; });
  await app.register(scheduledAgentsPlugin, {
    store, config: { enabled: false }, rootConfig: { ...config, personalAgent: { notesDir } }, now: () => clock,
    preferences: { storeFile },
    sessionLauncher: async ({ provider }) => { launched.push(provider); return { id: 'u1', backendType: provider }; },
  });
  const response = await app.inject({ method: 'POST', url: '/api/agents/sessions', payload: { promptProfile: 'personal-agent' } });
  assert.equal(response.statusCode, 200, response.body);
  await store.register({ id: 'sched_personal_agent_notes_daily', workDir: notesDir, prompt: 'Upkeep', intervalSeconds: 86400, nextRunAtEpochMs: clock });
  clock += 1;
  await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
  assert.equal(launched.length, 2);
  assert.equal(launched[0], 'pi');
  assert.ok(preferences.availableProviders.includes(launched[1]) && launched[1] !== 'deepseek', launched[1]);
  for (const job of ['personalAgent', 'notesUpkeep']) {
    const saved = await app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: { jobProviders: { [job]: { provider: 'deepseek' } } } });
    assert.equal(saved.statusCode, 400, saved.body);
  }
});

test('a model only discovery offers can be saved and launched by the spawn tool', async (t) => {
  const dir = await tempDir(t);
  const pi = join(dir, 'pi');
  await writeFile(pi, '#!/bin/sh\nprintf "provider  model\\nxai  grok-9-new\\n"\n', { mode: 0o755 });
  const before = { ...process.env };
  Object.assign(process.env, { AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json'), PI_BIN: pi, PI_MODEL_CATALOG_CACHE_FILE: join(dir, 'models.json') });
  t.after(() => { process.env = before; });
  const app = Fastify();
  t.after(() => app.close());
  await app.register(agentProviderPreferencesPlugin);
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload });
  const saved = await put({ defaultModels: { xai: 'grok-9-new' }, jobProviders: { personalAgent: { provider: 'xai', model: 'grok-9-new' } } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().providerCatalog.find((entry) => entry.id === 'xai').defaultModel, 'grok-9-new');
  assert.equal((await put({ defaultModels: { xai: 'grok-0-missing' } })).statusCode, 400);

  const posted = [];
  const mcp = buildMonitorMcpServer({ requestImpl: async (path, options) => { posted.push(options?.body); return { id: 'x1', providers: [] }; } });
  await mcp.handleToolCall('spawn_session', { provider: 'xai', model: 'grok-9-new', workDir: dir });
  assert.equal(posted.at(-1).model, 'grok-9-new');
});

for (const view of [{ name: 'desktop', viewport: { width: 1280, height: 800 } }, { name: 'phone', viewport: { width: 390, height: 844 } }]) {
  test(`${view.name}: the Agents button starts a personal agent session, and Settings edits its prompt`, { skip: !process.env.CHROMIUM_BIN, timeout: 30000 }, async (t) => {
    const dir = await tempDir(t);
    process.env.AGENT_PROVIDER_PREFERENCES_FILE = join(dir, 'preferences.json');
    const app = Fastify();
    let browser;
    t.after(async () => { await browser?.close(); await app.close(); });
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    await app.register(agentProviderPreferencesPlugin);
    execFileSync('git', ['-C', dir, 'init', '-q']);
    await app.register(scheduledAgentsPlugin, {
      store: buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} } }),
      config: { enabled: false },
      rootConfig: { ...config, personalAgent: { notesDir: dir } },
    });
    app.get('/api/agent-bus/model-catalog', () => ({ providers: [{ id: 'claude', label: 'Claude' }], models: { claude: catalogModels('claude') } }));
    app.get('/api/agents/providers', () => ({ providers: [{ id: 'claude' }] }));
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/fixture/:page', (req, reply) => reply.type('text/html').send(index.replace('<script type="module" src="/app/app.mjs"></script>', `<script type="module">
      import { h, render } from 'preact';
      import Router from 'preact-router';
      import { isAuthenticated } from '/app/state.mjs';
      import { AgentsPage } from '/pages/agents.mjs';
      import { SettingsPage } from '/pages/settings.mjs';
      isAuthenticated.value = true;
      render(h(Router, null, h({ agents: AgentsPage, settings: SettingsPage }['${req.params.page}'], { path: '/fixture/:page' }), h(() => 'session', { path: '/codex/:id' })), document.getElementById('app'));
    </script>`)));
    const posted = [];
    app.post('/api/agents/sessions', (req) => { posted.push(req.body); return { id: 'p1', backendType: 'codex' }; });
    app.get('/api/machines', () => ({ machines: [] }));
    app.get('/api/*', () => ({}));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: view.viewport });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(`${origin}/fixture/settings`);
    const prompt = page.getByRole('textbox', { name: 'Personal agent system prompt' });
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="Personal agent system prompt"]')?.value.startsWith('# Personal agent'));
    await prompt.fill('Answer in French.');
    await page.getByRole('button', { name: 'Save prompt' }).click();
    await page.getByRole('button', { name: 'Save prompt', disabled: true }).waitFor();
    await page.reload();
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="Personal agent system prompt"]')?.value === 'Answer in French.');
    await page.getByRole('button', { name: 'Reset to built-in' }).click();
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="Personal agent system prompt"]')?.value.startsWith('# Personal agent'));

    for (const [label, model] of [['Personal agent', 'claude-sonnet-5-6'], ['Upkeep', 'claude-haiku-5-5']]) {
      await page.getByRole('combobox', { name: `${label} provider` }).selectOption('claude');
      await page.getByRole('combobox', { name: `${label} model` }).selectOption(model);
    }
    await page.getByRole('switch', { name: /Daily notes upkeep/ }).check();
    await page.getByText(/^Next run /).waitFor();
    await page.getByLabel('Upkeep time').fill('03:30');
    await page.getByText(/Next run .*3:30/).waitFor();
    await page.reload();
    await page.getByText(/Next run .*3:30/).waitFor();
    assert.equal(await page.getByLabel('Upkeep time').inputValue(), '03:30');
    await page.waitForFunction(() => document.querySelector('select[aria-label="Upkeep model"]')?.value === 'claude-haiku-5-5');
    assert.equal(await page.getByRole('combobox', { name: 'Personal agent model' }).inputValue(), 'claude-sonnet-5-6');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

    await page.goto(`${origin}/fixture/agents`);
    await page.getByRole('button', { name: 'Personal agent' }).click();
    await page.waitForURL('**/codex/p1');
    assert.deepEqual(posted, [{ promptProfile: 'personal-agent', mcpProfile: 'dueno', displayName: 'Personal agent' }]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.deepEqual(errors, []);
  });
}
