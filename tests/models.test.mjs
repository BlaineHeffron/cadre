// One catalog: changing a provider's default, in the catalog or in Settings, moves every consumer.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { config } from '../config.mjs';
import { buildAgentModelCatalog } from '../modules/agent-bus/routes.mjs';
import { assertAgentProviderModelPair, buildAgentProviderCatalog, resolveAgentProviderSelection } from '../modules/agent/provider-interface.mjs';
import { agentProviderPreferencesPlugin, resolveJobProviderModel } from '../modules/agent/provider-preferences.mjs';
import { launchFleetSupervisorAI, resetCommandCenterRuntimeStateForTests, resolveCommandCenterTarget } from '../modules/integrations/command-center-ai.mjs';
import { defaultSessionLauncher } from '../modules/integrations/github-agents-plugin.mjs';
import { assertAgyModel } from '../modules/sessions/agy-models.mjs';
import { buildDeepSeekChildEnv } from '../modules/sessions/deepseek-sessions.mjs';
import { MODEL_CATALOG, catalogModels } from '../modules/sessions/models.mjs';
import { assertPiProviderModel, listPiModels } from '../modules/sessions/pi-model-catalog.mjs';

const dir = mkdtempSync(join(tmpdir(), 'cadre-models-'));
process.env.AGENT_PROVIDER_PREFERENCES_FILE = join(dir, 'preferences.json');
process.env.CODEX_HOME = dir;
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const shipped = Object.fromEntries(Object.entries(MODEL_CATALOG).map(([id, entry]) => [id, entry.defaultModel]));
afterEach(() => {
  for (const [id, model] of Object.entries(shipped)) MODEL_CATALOG[id].defaultModel = model;
});

const PI = ['xai', 'google', 'opencode-go', 'openrouter'];
const piOptions = {
  cacheFile: join(dir, 'pi.json'), env: {}, forceRefresh: true,
  execImpl: async () => ({ code: 0, stdout: PI.flatMap((id) => catalogModels(id).map((entry) => `${id}  ${entry.id}`)).join('\n') }),
};
const quiet = { warn() {}, error() {} };

/** What each consumer uses when no model is named, as { consumer: model }. */
async function defaultsInUse(app) {
  const picker = await buildAgentModelCatalog({ listPiModelsImpl: () => listPiModels(piOptions), listAgyModelsImpl: async () => catalogModels('agy') });
  const launched = async (pair) => {
    let model;
    await defaultSessionLauncher({ ...pair, workDir: dir, prompt: 'x', env: {}, enqueueSessionCommand: async () => {}, createSession: async (_type, options) => { ({ model } = options); return { id: 's' }; } });
    return model;
  };
  let supervisor;
  await launchFleetSupervisorAI({ provider: 'claude' }, {
    createSession: async (_type, options) => { supervisor = options.model; return { id: 's', sessionName: 's' }; }, scheduleStartup: () => {}, getPreferences: () => ({}),
  });
  resetCommandCenterRuntimeStateForTests();
  const settings = (await app.inject('/api/agent-provider-preferences')).json();
  const inUse = {
    codex: { appServer: resolveAgentProviderSelection({ provider: 'codex-app-server' }).model, commandCenter: resolveCommandCenterTarget({ provider: 'codex' }, {}).model },
    claude: {
      commandCenter: resolveCommandCenterTarget({ provider: 'claude' }, {}).model,
      supervisor,
      disabledJobProvider: (await resolveJobProviderModel('repoQuality', { provider: 'deepseek' }, { logger: quiet })).model,
      repoQualityJob: await launched(await resolveJobProviderModel('repoQuality', config.repoQuality)),
    },
    agy: { launch: await assertAgyModel('', { binary: '' }) },
    deepseek: { childEnv: buildDeepSeekChildEnv({ sourceEnv: {} }).DEEPSEEK_MODEL },
    xai: { githubAgentsJob: await launched(await resolveJobProviderModel('githubAgents', config.githubAgents)) },
  };
  for (const id of Object.keys(MODEL_CATALOG)) {
    Object.assign(inUse[id] ||= {}, {
      selection: resolveAgentProviderSelection({ provider: id }).model,
      providerCatalog: buildAgentProviderCatalog().find((entry) => entry.id === id).defaultModel,
      settings: settings.providerCatalog.find((entry) => entry.id === id).defaultModel,
      // The picker does not offer the DeepSeek harness.
      ...(id === 'deepseek' ? {} : { picker: picker.providers.find((entry) => entry.id === id).defaultModel }),
      ...(PI.includes(id) ? { piLaunch: await assertPiProviderModel(id, '', piOptions) } : {}),
    });
  }
  return inUse;
}

const expected = (inUse, defaults) => Object.fromEntries(Object.entries(inUse)
  .map(([id, consumers]) => [id, Object.fromEntries(Object.keys(consumers).map((name) => [name, defaults[id]]))]));

// A model other than the shipped default, where the provider has one.
const other = Object.fromEntries(Object.keys(MODEL_CATALOG).map((id) => [id, catalogModels(id).findLast((entry) => entry.id !== shipped[id])?.id || shipped[id]]));

describe('model catalog', () => {
  it('names a listed default and unique ids for every provider', () => {
    for (const [id, { defaultModel, models }] of Object.entries(MODEL_CATALOG)) {
      assert.ok(catalogModels(id).some((entry) => entry.id === defaultModel), id);
      assert.equal(new Set(models.map((entry) => entry.id)).size, models.length, id);
      assert.ok(catalogModels(id).every((entry) => entry.label), id);
    }
    assert.ok(catalogModels('claude').some((entry) => entry.id === config.githubAgents.graderModel));
  });

  it('moves every consumer when a catalog default changes', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    await app.register(agentProviderPreferencesPlugin);
    const before = await defaultsInUse(app);
    assert.deepEqual(before, expected(before, shipped));
    for (const [id, model] of Object.entries(other)) MODEL_CATALOG[id].defaultModel = model;
    const after = await defaultsInUse(app);
    assert.deepEqual(after, expected(after, other));
  });

  it('moves every consumer when Settings saves a default, without a restart, and back when it is cleared', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    await app.register(agentProviderPreferencesPlugin);
    const put = (defaultModels) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: { defaultModels } });
    for (const bad of [{ codex: shipped.claude }, { codex: 'gpt-5.3-codex' }, { codex: '' }, { nope: 'x' }]) {
      const response = await put(bad);
      assert.equal(response.statusCode, 400, JSON.stringify(bad));
      assert.match(response.json().error, /^defaultModels\.\w+ must be/);
    }
    for (const [id, model] of Object.entries(other)) assert.equal((await put({ [id]: model })).statusCode, 200);
    const saved = await defaultsInUse(app);
    assert.deepEqual(saved, expected(saved, other));
    await put(Object.fromEntries(Object.keys(other).map((id) => [id, null])));
    const cleared = await defaultsInUse(app);
    assert.deepEqual(cleared, expected(cleared, shipped));
  });
});
