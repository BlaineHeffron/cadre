import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentBusParticipants } from '../modules/agent-bus/participants.mjs';
import { buildAgentModelCatalog } from '../modules/agent-bus/routes.mjs';
import { MODEL_CATALOG, catalogModels } from '../modules/sessions/models.mjs';

describe('agent-bus model catalog route data', () => {
  it('exposes Pi provider identities with one Pi backend/session kind', async () => {
    const catalog = await buildAgentModelCatalog({
      listAgyModelsImpl: async () => [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }],
      listCodexModelsImpl: async () => [{ id: 'gpt-5.5', label: 'GPT-5.5' }],
      listProviderModelsImpl: async (provider) => {
        assert.equal(provider, 'anthropic');
        return {
          models: [
            { id: 'claude-opus-5', label: 'Claude Opus 5' },
            { id: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
          ],
        };
      },
      listPiModelsImpl: async () => ({
        providers: [
          { id: 'openai', label: 'OpenAI', defaultModel: 'gpt-5.5' },
          { id: 'xai', label: 'xAI', defaultModel: 'grok-4.3' },
          { id: 'google', label: 'Google', defaultModel: 'gemini-3.5-flash' },
          { id: 'opencode-go', label: 'OpenCode Go', defaultModel: 'glm-5.2' },
        ],
        models: {
          openai: [{ id: 'gpt-5.5', label: 'GPT-5.5' }],
          xai: [{ id: 'grok-4.3', label: 'Grok 4.3' }],
          google: [{ id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' }],
          'opencode-go': [{ id: 'glm-5.2', label: 'GLM-5.2' }],
        },
      }),
    });

    assert.deepEqual(catalog.providers.map((entry) => entry.id), [
      'codex',
      'claude',
      'agy',
      'openai',
      'xai',
      'google',
      'opencode-go',
    ]);
    assert.equal(catalog.providers.find((entry) => entry.id === 'claude')?.defaultModel, 'claude-opus-5');
    assert.deepEqual(catalog.providers[2], {
      id: 'agy', label: 'Antigravity', backendType: 'agy', runtime: 'agy', sessionKind: 'agy', defaultModel: 'gemini-4-neon-medium',
    });
    assert.deepEqual(catalog.providers.slice(3).map((entry) => ({
      id: entry.id,
      backendType: entry.backendType,
      runtime: entry.runtime,
      sessionKind: entry.sessionKind,
      defaultModel: entry.defaultModel,
    })), [
      { id: 'openai', backendType: 'pi', runtime: 'pi', sessionKind: 'pi', defaultModel: 'gpt-5.5' },
      { id: 'xai', backendType: 'pi', runtime: 'pi', sessionKind: 'pi', defaultModel: 'grok-4.3' },
      { id: 'google', backendType: 'pi', runtime: 'pi', sessionKind: 'pi', defaultModel: 'gemini-3.5-flash' },
      { id: 'opencode-go', backendType: 'pi', runtime: 'pi', sessionKind: 'pi', defaultModel: 'glm-5.2' },
    ]);
    assert.deepEqual(Object.keys(catalog.models), ['codex', 'claude', 'agy', 'openai', 'xai', 'google', 'opencode-go']);
  });

  it('keeps other provider results when one discovery source fails', async () => {
    const warnings = [];
    const catalog = await buildAgentModelCatalog({
      listAgyModelsImpl: async () => [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }],
      listCodexModelsImpl: async () => {
        throw new Error('codex unavailable');
      },
      listProviderModelsImpl: async () => ({
        models: [{ id: 'claude-opus-4-8', label: 'Claude Opus 4.8' }],
      }),
      listPiModelsImpl: async () => ({
        providers: [{ id: 'xai', label: 'xAI', defaultModel: 'grok-4.3' }],
        models: { xai: [{ id: 'grok-4.3', label: 'Grok 4.3' }] },
      }),
      logger: { warn(message) { warnings.push(message); } },
    });

    assert.deepEqual(catalog.models.codex, []);
    assert.deepEqual(catalog.models.claude.map((entry) => entry.id), ['claude-opus-4-8']);
    assert.deepEqual(catalog.models.xai.map((entry) => entry.id), ['grok-4.3']);
    assert.match(warnings[0], /codex unavailable/);
  });

  it('keeps known xAI launch candidates when fresh Pi discovery omits xAI', async () => {
    const catalog = await buildAgentModelCatalog({
      listAgyModelsImpl: async () => [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }],
      listCodexModelsImpl: async () => [],
      listProviderModelsImpl: async () => ({ models: [] }),
      listPiModelsImpl: async () => ({
        source: 'pi',
        providers: [{ id: 'google', label: 'Google', defaultModel: 'gemini-3.5-flash' }],
        models: {
          xai: [],
          google: [{ id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' }],
          'opencode-go': [],
        },
      }),
    });

    assert.equal(catalog.providers.find((entry) => entry.id === 'xai')?.defaultModel, MODEL_CATALOG.xai.defaultModel);
    assert.deepEqual(catalog.models.xai, catalogModels('xai'));
  });

  it('prefers provider flagship defaults over alphabetically first catalog ids', async () => {
    const catalog = await buildAgentModelCatalog({
      listAgyModelsImpl: async () => [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }],
      listCodexModelsImpl: async () => catalogModels('codex').reverse(),
      listProviderModelsImpl: async () => ({ models: catalogModels('claude').reverse() }),
      listPiModelsImpl: async () => ({
        providers: [{ id: 'xai', label: 'xAI', defaultModel: 'grok-4.6' }],
        models: {
          xai: [
            { id: 'grok-4.3', label: 'Grok 4.3' },
            { id: 'grok-4.6', label: 'Grok 4.6' },
            { id: 'grok-4.7', label: 'Grok 4.7' },
          ],
        },
      }),
    });

    assert.equal(catalog.providers.find((entry) => entry.id === 'codex')?.defaultModel, MODEL_CATALOG.codex.defaultModel);
    assert.equal(catalog.providers.find((entry) => entry.id === 'claude')?.defaultModel, MODEL_CATALOG.claude.defaultModel);
    assert.equal(catalog.providers.find((entry) => entry.id === 'xai')?.defaultModel, 'grok-4.6');
  });
});

describe('room participants on a discovered model the catalog does not list', () => {
  const codexOnly = { id: 'gpt-discovered', label: 'Discovered' };
  const piOnly = { id: 'kimi-discovered', label: 'Discovered' };
  const adapters = Object.fromEntries(['claude', 'codex', 'pi'].map((kind) => [kind, {}]));
  const { planParticipant } = createAgentBusParticipants({
    adapters,
    readProviderPreferences: () => ({ claudeEnabled: true, codexEnabled: true, piEnabled: true }),
    defaultThinkingLevelForKind: () => 'medium',
    listModels: () => buildAgentModelCatalog({
      listCodexModelsImpl: async () => [...catalogModels('codex'), codexOnly],
      listProviderModelsImpl: async () => ({ models: catalogModels('claude') }),
      listPiModelsImpl: async () => ({ models: { 'opencode-go': [...catalogModels('opencode-go'), piOnly] } }),
      listAgyModelsImpl: async () => [],
    }),
  });
  const plan = async (participant, model = '') => {
    const { resolvedSelection } = await planParticipant({ create: true, ...participant }, '/work', { model });
    return [resolvedSelection.provider, resolvedSelection.model];
  };
  const room = (model) => Promise.all(['claude', 'codex', 'opencode-go'].map(async (kind) => (await plan({ kind }, model))[1]));

  it('gives a room default model only to the provider that serves it', async () => {
    const { claude, codex, 'opencode-go': go } = MODEL_CATALOG;
    assert.deepEqual(await room(piOnly.id), [claude.defaultModel, codex.defaultModel, piOnly.id]);
    assert.deepEqual(await room(codexOnly.id), [claude.defaultModel, codexOnly.id, go.defaultModel]);
    assert.deepEqual(await room('kimi-k3'), [claude.defaultModel, codex.defaultModel, 'kimi-k3']);
  });

  it('infers the Pi provider of a participant from its model', async () => {
    assert.deepEqual(await plan({ kind: 'pi', model: piOnly.id }), ['opencode-go', piOnly.id]);
    assert.deepEqual(await plan({ kind: 'pi' }, piOnly.id), ['opencode-go', piOnly.id]);
  });

  it('refuses a room default model no provider lists, unless every participant names its own', async () => {
    await assert.rejects(plan({ kind: 'claude' }, 'gpt-typo'), { statusCode: 400, message: /No provider lists the default model "gpt-typo"/ });
    assert.deepEqual(await plan({ kind: 'claude', model: 'claude-opus-4-8' }, 'gpt-typo'), ['claude', 'claude-opus-4-8']);
  });
});
