import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import {
  agentProviderPreferencesPlugin,
  resolveGraderSettings,
  getAgentProviderPreferences,
  availableInteractiveProviders,
  resolveCollabModels,
  resolveSpawnType,
  updateAgentProviderPreferences,
} from '../modules/agent/provider-preferences.mjs';

// Hermetic: agy may be installed on the host, and its availability gates the provider list.
process.env.AGY_BIN = '/nonexistent/agy';

const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeStoreFile() {
  const dir = await mkdtemp(join(tmpdir(), 'dueno-agent-provider-pref-test-'));
  tempDirs.push(dir);
  return join(dir, 'agent-provider-preferences.json');
}

describe('agent provider preferences', () => {
  it('toggles every provider off, on and off again through the Settings route', async () => {
    const storeFile = await makeStoreFile();
    const app = Fastify();
    await app.register(agentProviderPreferencesPlugin, { storeFile });
    const put = async (body) => (await app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: body })).json();
    for (const key of ['claudeEnabled', 'codexEnabled', 'deepseekEnabled', 'piEnabled']) {
      const seen = [];
      for (const value of [false, true, false, true]) seen.push((await put({ [key]: value }))[key]);
      assert.deepEqual(seen, [false, true, false, true], key);
    }
    await app.close();
  });

  it('persists provider toggles and disables collab when one provider is unavailable', async () => {
    const storeFile = await makeStoreFile();
    const updated = await updateAgentProviderPreferences({ claudeEnabled: false, codexEnabled: true, deepseekEnabled: false, piEnabled: false }, { storeFile });
    assert.equal(updated.claudeEnabled, false);
    assert.equal(updated.codexEnabled, true);
    assert.equal(updated.piEnabled, false);
    assert.equal(updated.collabEnabled, false);
    assert.deepEqual(updated.availableSpawnTypes, ['codex']);
    assert.deepEqual(updated.availableProviders, ['codex']);
    assert.equal(resolveSpawnType('claude', updated), 'codex');
    assert.equal(resolveSpawnType('collab', updated), 'codex');
    assert.equal(resolveSpawnType('deepseek', updated), 'codex');

    const loaded = await getAgentProviderPreferences({ storeFile });
    assert.equal(loaded.preferredSingleAgent, 'codex');
    assert.equal(loaded.preferredSingleProvider, 'codex');
    assert.deepEqual(loaded.availableSpawnTypes, ['codex']);
    assert.deepEqual(loaded.availableProviders, ['codex']);
  });

  it('uses one preference switch for all Pi-backed providers', async () => {
    const storeFile = await makeStoreFile();
    const updated = await updateAgentProviderPreferences({ piEnabled: true }, { storeFile });
    assert.equal(updated.piEnabled, true);
    assert.deepEqual(
      updated.providerCatalog.filter((entry) => entry.backendType === 'pi').map((entry) => entry.id),
      ['xai', 'google', 'opencode-go', 'openrouter'],
    );
  });

  it('supports Pi as the only enabled backend', async () => {
    const storeFile = await makeStoreFile();
    const updated = await updateAgentProviderPreferences({
      claudeEnabled: false,
      codexEnabled: false,
      deepseekEnabled: false,
      piEnabled: true,
    }, { storeFile });
    assert.deepEqual(updated.availableSpawnTypes, ['pi', 'collab']);
    assert.deepEqual(updated.availableProviders, ['xai', 'google', 'opencode-go', 'openrouter']);
    assert.equal(updated.preferredSingleAgent, 'pi');
    assert.equal(updated.preferredSingleProvider, 'xai');
    assert.equal(updated.collabEnabled, true);
    assert.equal(resolveSpawnType('codex', updated), 'pi');
  });

  it('can enable DeepSeek as the only spawn type', async () => {
    const storeFile = await makeStoreFile();
    const updated = await updateAgentProviderPreferences({
      claudeEnabled: false,
      codexEnabled: false,
      deepseekEnabled: true,
      piEnabled: false,
    }, { storeFile });
    assert.deepEqual(updated.availableSpawnTypes, ['deepseek']);
    assert.equal(updated.preferredSingleAgent, 'deepseek');
    assert.equal(resolveSpawnType('claude', updated), 'deepseek');
  });
});

describe('resolveCollabModels', () => {
  it('returns default collab models and enables collab when claude and codex are on', () => {
    const resolved = resolveCollabModels();
    assert.equal(typeof resolved.codexModel, 'string');
    assert.ok(resolved.codexModel.length > 0);
    assert.equal(typeof resolved.claudeModel, 'string');
    assert.ok(resolved.claudeModel.length > 0);
    assert.equal(resolved.enabled, true);
  });

  it('trims requested overrides and keeps defaults for blank values', () => {
    const defaults = resolveCollabModels();
    const resolved = resolveCollabModels(
      { claudeEnabled: true, codexEnabled: true },
      { codexModel: '  gpt-5.6-terra  ', claudeModel: '   ' },
    );
    assert.equal(resolved.codexModel, 'gpt-5.6-terra');
    assert.equal(resolved.claudeModel, defaults.claudeModel);
    assert.equal(resolved.enabled, true);
  });

  it('derives collab availability from enabled providers with proven collaboration grades', () => {
    assert.equal(resolveCollabModels({ claudeEnabled: false, codexEnabled: true, deepseekEnabled: false, piEnabled: false }).enabled, false);
    assert.equal(resolveCollabModels({ claudeEnabled: true, codexEnabled: false, deepseekEnabled: true, piEnabled: false }).enabled, true);
    const unproven = { deepSeekE2eEvidence: { proven: false } };
    assert.deepEqual(
      availableInteractiveProviders({ claudeEnabled: true, codexEnabled: false, deepseekEnabled: true, piEnabled: false }, unproven),
      ['claude'],
    );
    assert.equal(
      resolveCollabModels(
        { claudeEnabled: true, codexEnabled: false, deepseekEnabled: true, piEnabled: false },
        {},
        unproven,
      ).enabled,
      false,
    );
  });

  it('enables collab from shorthand claude and codex keys while deepseek is on', () => {
    assert.equal(resolveCollabModels({ claude: true, codex: true, deepseek: true }).enabled, true);
  });
});

describe('session grading settings', () => {
  it('validates and persists the grader rate and model, and overrides the env defaults until cleared', async () => {
    const storeFile = await makeStoreFile();
    const app = Fastify();
    await app.register(agentProviderPreferencesPlugin, { storeFile, graderDefaults: { sampleRate: 0.25, model: 'claude-sonnet-5-5' } });
    const put = (body) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: body });
    const env = { sampleRate: 0.25, model: 'claude-sonnet-5-5' };

    const initial = (await app.inject({ method: 'GET', url: '/api/agent-provider-preferences' })).json();
    assert.equal(initial.graderSampleRate, null);
    assert.deepEqual(initial.graderDefaults, env);
    assert.ok(initial.graderModels.includes('claude-haiku-5-5'));
    assert.deepEqual(await resolveGraderSettings(env, { storeFile }), env);

    for (const body of [{ graderSampleRate: 1.5 }, { graderSampleRate: -0.1 }, { graderSampleRate: '0.5' }, { graderModel: 'gpt-6.1-sol' }]) {
      const response = await put(body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.match(response.json().error, /grader(SampleRate|Model) must be/);
    }

    const saved = await put({ graderSampleRate: 0.5, graderModel: 'claude-haiku-5-5' });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().graderSampleRate, 0.5);
    assert.equal(saved.json().claudeEnabled, true, 'other preferences are kept');
    await app.close();

    // A fresh read of the store file sees the saved values, which win over env.
    assert.equal((await getAgentProviderPreferences({ storeFile })).graderModel, 'claude-haiku-5-5');
    assert.deepEqual(await resolveGraderSettings(env, { storeFile }), { sampleRate: 0.5, model: 'claude-haiku-5-5' });
    await updateAgentProviderPreferences({ graderSampleRate: 0 }, { storeFile });
    assert.equal((await resolveGraderSettings(env, { storeFile })).sampleRate, 0, 'a saved 0 turns grading off despite env');
    await updateAgentProviderPreferences({ graderSampleRate: null, graderModel: null }, { storeFile });
    assert.deepEqual(await resolveGraderSettings(env, { storeFile }), env, 'null falls back to env');
  });
});

describe('job provider settings', () => {
  it('validates a per-job pair, merges it into the saved map and clears it with null', async () => {
    const storeFile = await makeStoreFile();
    const app = Fastify();
    const jobDefaults = { repoQuality: { provider: 'claude', model: 'claude-opus-5-5' } };
    await app.register(agentProviderPreferencesPlugin, { storeFile, jobDefaults });
    const put = (body) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: body });

    const initial = (await app.inject({ method: 'GET', url: '/api/agent-provider-preferences' })).json();
    assert.deepEqual([initial.jobProviders, initial.jobDefaults], [{}, jobDefaults]);
    for (const jobProviders of [{ nightly: { provider: 'codex' } }, { repoQuality: { provider: 'nope' } }, { repoQuality: { provider: 'codex', model: 'claude-opus-5-5' } }]) {
      const response = await put({ jobProviders });
      assert.equal(response.statusCode, 400, JSON.stringify(jobProviders));
      assert.match(response.json().error, /^jobProviders\.\w+ /);
    }
    await put({ jobProviders: { repoQuality: { provider: 'codex', model: 'gpt-5.5' } } });
    const saved = (await put({ jobProviders: { fleetHygiene: { provider: 'xai' } } })).json();
    assert.deepEqual(saved.jobProviders, { fleetHygiene: { provider: 'xai', model: '' }, repoQuality: { provider: 'codex', model: 'gpt-5.5' } });
    assert.deepEqual((await put({ jobProviders: { repoQuality: null } })).json().jobProviders, { fleetHygiene: { provider: 'xai', model: '' } });
    await app.close();
  });
});

describe('model ladder settings', () => {
  const ladder = { default: [{ provider: 'opencode-go', model: 'kimi-k2.6' }, { provider: 'claude', model: '' }] };

  it('saves ladders, keeps them across other updates, rejects a bad rung and clears one with null', async () => {
    const storeFile = await makeStoreFile();
    const app = Fastify();
    await app.register(agentProviderPreferencesPlugin, { storeFile });
    const put = (payload) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload });
    assert.deepEqual((await put({ modelLadders: { cheap: ladder, big: ladder } })).json().modelLadders, { cheap: ladder, big: ladder });
    assert.deepEqual((await put({ codexEnabled: false })).json().modelLadders, { cheap: ladder, big: ladder });
    for (const bad of [{}, [], { default: [] }, { default: [{ provider: 'nope', model: '' }] }, { default: [{ provider: 'codex', model: 'claude-opus-5-5' }] }, { reviewer: 'x' }]) {
      const res = await put({ modelLadders: { cheap: bad } });
      assert.equal(res.statusCode, 400, res.body);
      assert.match(res.json().error, /^modelLadders\.cheap /);
    }
    assert.deepEqual((await put({ modelLadders: { big: null } })).json().modelLadders, { cheap: ladder });
    await app.close();
  });

  it('drops only the saved rung that is no longer valid', async () => {
    const storeFile = await makeStoreFile();
    await writeFile(storeFile, JSON.stringify({ codexEnabled: false, modelLadders: {
      cheap: { default: [{ provider: 'codex', model: 'gpt-retired' }, ladder.default[0]], reviewer: [null] }, broken: 7 } }));
    const loaded = await getAgentProviderPreferences({ storeFile });
    assert.equal(loaded.codexEnabled, false);
    assert.deepEqual(loaded.modelLadders, { cheap: { default: [ladder.default[0]] } });
  });
});
