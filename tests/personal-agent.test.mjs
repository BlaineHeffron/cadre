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
import { agentProviderPreferencesPlugin } from '../modules/agent/provider-preferences.mjs';
import { commandCenterAIPlugin } from '../modules/integrations/command-center-ai.mjs';
import { launchMcpToolScope } from '../modules/integrations/mcp-launch-preflight.mjs';
import { preparePromptProfileLaunch } from '../modules/integrations/prompt-profile-launch.mjs';
import { getPublicPromptProfileCatalog, resolvePromptProfile } from '../modules/integrations/prompt-profile-catalog.mjs';
import { buildScheduledAgentStore } from '../modules/integrations/scheduled-agents.mjs';
import { scheduledAgentsPlugin } from '../modules/integrations/scheduled-agents-plugin.mjs';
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

test('notes upkeep runs a session only when the notes repository has new work', async (t) => {
  const notesDir = await tempDir(t);
  const git = (...args) => execFileSync('git', ['-C', notesDir, ...args]);
  git('init', '-q');
  const store = buildScheduledAgentStore({ stateStore: { load: async () => null, save: async () => {} }, now: () => clock });
  let clock = Date.now();
  const launches = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(scheduledAgentsPlugin, {
    store,
    config: { enabled: true, tickIntervalSec: 3600 },
    rootConfig: { ...config, personalAgent: { notesDir }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} }, fleetHygiene: { repoPaths: {} } },
    now: () => clock,
    sessionLauncher: async (input) => { launches.push(input); return { id: 'u1', backendType: 'claude' }; },
  });
  const step = async () => { clock += DAY + 1; assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).statusCode, 200); };
  const mine = () => launches.filter((input) => input.taskId === 'sched_personal_agent_notes_daily');

  await step();
  assert.equal(mine().length, 0);
  await writeFile(join(notesDir, 'stray.tmp'), 'runtime artifact\n');
  await step();
  assert.equal(mine().length, 0);
  await writeFile(join(notesDir, 'index.md'), 'decided\n');
  await step();
  assert.equal(mine().length, 1);
  assert.equal(mine()[0].workDir, notesDir);
  // The stored task says codex; the launch leaves the provider to Settings.
  assert.equal((await store.get('sched_personal_agent_notes_daily')).provider, 'codex');
  assert.equal(mine()[0].provider, undefined);
  assert.match(mine()[0].prompt, /commit.*push/is);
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

    await page.goto(`${origin}/fixture/agents`);
    await page.getByRole('button', { name: 'Personal agent' }).click();
    await page.waitForURL('**/codex/p1');
    assert.deepEqual(posted, [{ promptProfile: 'personal-agent', mcpProfile: 'dueno', displayName: 'Personal agent' }]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.deepEqual(errors, []);
  });
}
