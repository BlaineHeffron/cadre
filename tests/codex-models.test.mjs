import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { codexSessionsPlugin, createCodexSession } from '../modules/sessions/codex-sessions.mjs';
import { isValidCodexModel, listCodexModels, normalizeCodexModel } from '../modules/sessions/codex-models.mjs';
import { catalogModels } from '../modules/sessions/models.mjs';

const offered = catalogModels('codex').map((entry) => entry.id).sort();

describe('Codex model validation', () => {
  it('exposes the supported Codex model list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dueno-codex-models-'));
    const cacheFile = join(dir, 'model-cache.json');
    try {
      const ids = (await listCodexModels({
        forceRefresh: true,
        cacheFile,
        env: {},
      })).map((entry) => entry.id);
      assert.deepEqual(ids, offered);
      for (const id of offered) assert.equal(await isValidCodexModel(id, { forceRefresh: true, cacheFile, env: {} }), true, id);
      assert.equal(normalizeCodexModel('gpt-5.4'), 'gpt-5.4');
      assert.equal(await isValidCodexModel('gpt-5.3-codex', { forceRefresh: true, cacheFile, env: {} }), false);
      assert.equal(await isValidCodexModel('gpt-5.1-codex-mini', { forceRefresh: true, cacheFile, env: {} }), false);
      assert.equal(await isValidCodexModel('o4-mini', { forceRefresh: true, cacheFile, env: {} }), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('offers the picker the efforts and default each model has, from the Codex CLI cache when there is one', async (t) => {
    globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
    const { codexReasoningLevels, defaultThinkingLevelFor } = await import('../public/components/provider-model-picker.mjs');
    const codexHome = await mkdtemp(join(tmpdir(), 'dueno-codex-home-'));
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    t.after(async () => {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
      await rm(codexHome, { recursive: true, force: true });
    });
    const picker = async (model) => {
      const models = { codex: await listCodexModels({ forceRefresh: true, cacheFile: join(codexHome, 'catalog.json'), env: {} }) };
      const catalog = { providers: [{ id: 'codex' }], models };
      return [codexReasoningLevels(model, catalog).map((level) => level.id).join(), defaultThinkingLevelFor('codex', model, catalog)];
    };
    const base = 'low,medium,high,xhigh';
    for (const model of ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-terra']) assert.deepEqual(await picker(model), [`${base},max,ultra`, 'medium'], model);
    for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-5.6-sol']) assert.deepEqual(await picker(model), [`${base},max,ultra`, 'low'], model);
    for (const model of ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini']) assert.deepEqual(await picker(model), [base, 'medium'], model);

    // What the CLI reports wins for the models it lists; an effort the picker has no label for is not offered.
    await writeFile(join(codexHome, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-5.5', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }, { effort: 'persistent' }] },
    ] }));
    assert.deepEqual(await picker('gpt-5.5'), ['high,max', 'high']);
    assert.deepEqual(await picker('gpt-5.4'), [base, 'medium']);
  });

  it('rejects invalid models before creating a Codex session', async () => {
    await assert.rejects(
      () => createCodexSession({ model: 'o4-mini' }),
      (err) => err?.statusCode === 400 && /Unsupported Codex model "o4-mini"/.test(err.message),
    );
  });

  it('returns a 400 from the session API for invalid models', async () => {
    const app = Fastify();
    await app.register(codexSessionsPlugin, {
      wsManager: { broadcast() {}, onChannel() {} },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/codex/sessions',
      payload: { model: 'o4-mini' },
    });

    assert.equal(response.statusCode, 400);
    const payload = JSON.parse(response.body);
    assert.match(payload.error, /Unsupported Codex model "o4-mini"/);
    await app.close();
  });

  it('rejects removed Codex models returned by the API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dueno-codex-models-'));
    const cacheFile = join(dir, 'model-cache.json');
    try {
      const options = {
        forceRefresh: true,
        cacheFile,
        apiKey: 'test-key',
        fetchImpl: async () => ({
          ok: true,
          async json() {
            return {
              data: [
                { id: 'gpt-5.3-codex' },
                { id: 'gpt-5.3-codex-spark' },
                { id: 'gpt-5.5' },
              ],
            };
          },
        }),
      };

      const ids = (await listCodexModels(options)).map((entry) => entry.id);
      assert.deepEqual(ids, offered);
      assert.equal(await isValidCodexModel('gpt-5.3-codex', options), false);
      assert.equal(await isValidCodexModel('gpt-5.3-codex-spark', options), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
