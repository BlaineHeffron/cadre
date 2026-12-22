import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assertProviderModel, isProviderModelSupported, listProviderModels, normalizeModelId } from './model-catalog.mjs';
import { isCatalogModel, modelCapabilities } from './models.mjs';

export function normalizeCodexModel(model = '') {
  return normalizeModelId(model);
}

// The efforts the installed Codex CLI last fetched for each model; none when it has no readable cache.
async function readCodexCliCapabilities() {
  try {
    const { models } = JSON.parse(await readFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), 'utf8'));
    return new Map(models.filter((entry) => entry.supported_reasoning_levels?.length).map((entry) => [entry.slug, {
      efforts: entry.supported_reasoning_levels.map((level) => level.effort), defaultEffort: entry.default_reasoning_level,
    }]));
  } catch {
    return new Map();
  }
}

export async function listCodexModels(options = {}) {
  const [catalog, cli] = await Promise.all([listProviderModels('openai', options), readCodexCliCapabilities()]);
  return catalog.models.map((entry) => ({ ...entry, ...modelCapabilities('codex', entry.id), ...cli.get(entry.id) }));
}

export async function isValidCodexModel(model = '', options = {}) {
  const normalized = normalizeModelId(model);
  if (!normalized) return false;
  if (isCatalogModel('codex', normalized)) return true;
  return isProviderModelSupported('openai', normalized, options);
}

export async function assertValidCodexModel(model = '', options = {}) {
  const normalized = normalizeModelId(model);
  if (isCatalogModel('codex', normalized)) return normalized;
  return assertProviderModel('openai', normalized, options);
}
