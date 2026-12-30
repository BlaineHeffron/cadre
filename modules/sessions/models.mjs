// The one list of model ids, labels, efforts and defaults. To add a model or change a default, see docs/models.md.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runtimeStatePath } from '../ops/runtime-state.mjs';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const ULTRA = [...EFFORTS, 'max', 'ultra'];
// agy model ids carry the effort.
const agy = (base, label, efforts = ['medium', 'low', 'high']) => efforts.map((effort) => ({
  id: `${base}-${effort}`, label: `${label} (${effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1)})`,
}));

// Provider: defaultModel, models, and efforts for models that list none. Model: id, label, efforts, defaultEffort
// (medium when unset), removed (never offered, even when discovered) and fallsBack (a limited model whose sessions
// restart on the provider default). An id several providers serve belongs to the first one here.
export const MODEL_CATALOG = {
  codex: {
    defaultModel: 'gpt-6.3-astra',
    efforts: EFFORTS,
    models: [
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ULTRA },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ULTRA, defaultEffort: 'low' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ULTRA, defaultEffort: 'low' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ULTRA, defaultEffort: 'low' },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ULTRA, defaultEffort: 'low' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra', efforts: ULTRA },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol', efforts: ULTRA },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', efforts: ULTRA },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', efforts: ULTRA, defaultEffort: 'low' },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.4', label: 'GPT-5.4' },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
      { id: 'gpt-5.3-codex', removed: true },
      { id: 'gpt-5.3-codex-spark', removed: true },
    ],
  },
  claude: {
    defaultModel: 'claude-opus-5-6',
    graderModel: 'claude-sonnet-5-6',
    models: [
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-opus-5', label: 'Claude Opus 5' },
      { id: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'claude-fable-5-2', label: 'Fable 5.2', defaultEffort: 'high', fallsBack: true },
      { id: 'claude-haiku-3-5-20241022', removed: true },
      { id: 'claude-opus-4-20250514', removed: true },
      { id: 'claude-opus-4-6', removed: true },
      { id: 'claude-opus-4-7', removed: true },
      { id: 'claude-sonnet-4-20250514', removed: true },
      { id: 'claude-sonnet-4-7', removed: true },
      { id: 'claude-sonnet-5', removed: true },
      { id: 'fable', removed: true },
    ],
  },
  // `agy models` as of agy 1.6.1, plus ids earlier releases listed.
  agy: {
    defaultModel: 'gemini-4-neon-medium',
    models: [
      ...agy('gemini-4-neon', 'Gemini 4 Neon', ['medium', 'low', 'high', 'xhigh']),
      ...agy('gemini-4-carbon', 'Gemini 4 Carbon'),
      ...agy('gemini-helium', 'Gemini Helium', ['medium', 'low', 'high', 'xhigh']),
      ...agy('gemini-4-argon', 'Gemini 4 Argon'),
      ...agy('gemini-4-hydrogen', 'Gemini 4 Hydrogen', ['medium', 'low', 'high', 'xhigh']),
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
      { id: 'gemini-pro-orchestrator-g1-pro', label: 'Orchestrator (Argon)' },
      ...agy('gemini-3.8-flash', 'Gemini 3.8 Flash'),
      ...agy('claude-opus-5-5', 'Claude Opus 5.5'),
      ...agy('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
      { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
    ],
  },
  xai: {
    defaultModel: 'grok-4.7',
    models: [
      { id: 'grok-4.7', label: 'Grok 4.7' },
      { id: 'grok-4.6', label: 'Grok 4.6' },
      { id: 'grok-4.5', label: 'Grok 4.5' },
      { id: 'grok-4.3', label: 'Grok 4.3' },
      { id: 'grok-build-0.1', label: 'Grok Build 0.1' },
    ],
  },
  google: {
    defaultModel: 'gemini-3.5-flash',
    models: [{ id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' }],
  },
  'opencode-go': {
    defaultModel: 'glm-5.3',
    models: [
      { id: 'glm-5.3', label: 'GLM-5.3' },
      { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash' },
      { id: 'glm-5.2', label: 'GLM-5.2' },
      { id: 'glm-5.1', label: 'GLM-5.1' },
      { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
      { id: 'kimi-k3', label: 'Kimi K3' },
      { id: 'kimi-k2.7-code', label: 'Kimi K2.7 Code' },
      { id: 'kimi-k2.6', label: 'Kimi K2.6' },
      { id: 'minimax-m3.1-flash', label: 'MiniMax M3.1 Flash' },
      { id: 'minimax-m3', label: 'MiniMax-M3' },
      { id: 'minimax-m2.7', label: 'MiniMax-M2.7' },
      { id: 'mimo-v2.6-pro', label: 'MiMo-V2.6-Pro' },
      { id: 'mimo-v2.6-flash', label: 'MiMo-V2.6-Flash' },
      { id: 'mimo-v2.5-pro', label: 'MiMo V2.5 Pro' },
      { id: 'mimo-v2.5', label: 'MiMo V2.5' },
      { id: 'qwen4-max', label: 'Qwen4 Max' },
      { id: 'qwen3.8-max', label: 'Qwen3.8 Max' },
      { id: 'qwen3.8-flash', label: 'Qwen3.8 Flash' },
      { id: 'qwen3.7-max', label: 'Qwen3.7 Max' },
      { id: 'qwen3.7-plus', label: 'Qwen3.7 Plus' },
      { id: 'qwen3.6-plus', label: 'Qwen3.6 Plus' },
      { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
      { id: 'grok-4.7', label: 'Grok 4.7' },
      { id: 'grok-4.5', label: 'Grok 4.5' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
      { id: 'hy4', label: 'HY4' },
      { id: 'hy3', label: 'HY3' },
      { id: 'iceman-contributor-free', label: 'Iceman Contributor Free' },
    ],
  },
  openrouter: {
    defaultModel: 'z-ai/glm-5.3-flash',
    models: [
      { id: 'z-ai/glm-5.3-flash', label: 'Z.ai GLM 5.3 Flash' },
      { id: 'google/gemini-4-carbon', label: 'Gemini 4 Carbon' },
    ],
  },
  deepseek: {
    defaultModel: 'deepseek-v4-pro',
    models: [
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
      { id: 'deepseek-flash', label: 'DeepSeek Flash' },
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
    ],
  },
};

const DEFAULT_PREFERENCES_FILE = runtimeStatePath('agent_provider_preferences.json');
export const preferencesFile = (storeFile = '') => resolve(storeFile || process.env.AGENT_PROVIDER_PREFERENCES_FILE || DEFAULT_PREFERENCES_FILE);

/** The provider's catalog models as { id, label }, without removed ones. */
export const catalogModels = (provider) => (MODEL_CATALOG[provider]?.models || [])
  .filter((entry) => !entry.removed).map(({ id, label }) => ({ id, label }));

export const isCatalogModel = (provider, id) => catalogModels(provider).some((entry) => entry.id === id);

/** The catalog entry of a model, removed ones included; a trailing variant such as `[1m]` is ignored. */
export function findModel(provider, model = '') {
  const id = String(model || '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
  return MODEL_CATALOG[provider]?.models.find((entry) => entry.id === id);
}

export const providerForModel = (model) => Object.keys(MODEL_CATALOG).find((provider) => findModel(provider, model)) || '';

export const modelCapabilities = (provider, model) => ({
  efforts: findModel(provider, model)?.efforts || MODEL_CATALOG[provider]?.efforts,
  defaultEffort: findModel(provider, model)?.defaultEffort,
});

/** An id that may be saved: discovery can offer models the catalog does not list, but never removed ones. */
export const isSelectableModel = (provider, id) => Boolean(MODEL_CATALOG[provider]) && typeof id === 'string' && id !== '' && id === id.trim() && !findModel(provider, id)?.removed;

/** The default saved in Settings, else the catalog's. Read on every call, so a saved change needs no restart. */
export function defaultModelForProvider(provider) {
  let saved = '';
  try { saved = JSON.parse(readFileSync(preferencesFile(), 'utf8')).defaultModels?.[provider]; } catch { /* nothing saved */ }
  return isSelectableModel(provider, saved) ? saved : MODEL_CATALOG[provider]?.defaultModel || '';
}

/** The provider default when `models` offers it, else the first model offered. */
export function offeredDefault(provider, models = []) {
  const id = defaultModelForProvider(provider);
  return models.some((entry) => entry.id === id) ? id : models[0]?.id || id;
}
