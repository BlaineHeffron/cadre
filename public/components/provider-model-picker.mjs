// The provider, model and thinking-level fields of the new-session form, shared with Hand off….
import { html } from 'htm/preact';
import { useLayoutEffect } from 'preact/hooks';
import { api } from '../app/api.mjs';
import { normalizeProvider } from '../app/agent-session-nav.mjs';
import { addToast } from '../app/state.mjs';

export const DEFAULT_THINKING_LEVEL = 'medium';

const REASONING_LEVELS = Object.freeze([
  { id: 'low', label: 'Low', description: 'Fast responses with lighter reasoning' },
  { id: 'medium', label: 'Medium', description: 'Balances speed and reasoning depth' },
  { id: 'high', label: 'High', description: 'Greater reasoning depth for complex problems' },
  { id: 'xhigh', label: 'Extra high', description: 'Extra high reasoning depth for complex problems' },
  { id: 'max', label: 'Max', description: 'Maximum reasoning depth for the hardest problems' },
  { id: 'ultra', label: 'Ultra', description: 'Maximum reasoning with automatic task delegation' },
]);

export function providerLabel(provider = '') {
  const normalized = normalizeProvider(provider);
  if (normalized === 'codex') return 'Codex';
  if (normalized === 'claude') return 'Claude';
  return normalized || 'Agent';
}

export function sessionKindForProvider(provider = '', modelCatalog = null) {
  const normalized = normalizeProvider(provider);
  const entry = (modelCatalog?.providers || [])
    .find((item) => normalizeProvider(item?.id) === normalized);
  if (entry?.sessionKind || entry?.backendType) return String(entry.sessionKind || entry.backendType);
  if (normalized === 'codex' || normalized === 'claude') return normalized;
  return '';
}

// Models, defaults and efforts all come from the server's model catalog; '' until it has loaded.
// A prompt profile's own default comes before the provider's.
export function defaultModelForProvider(provider = '', modelCatalog = null, promptProfile = '') {
  const normalized = normalizeProvider(provider);
  return modelCatalog?.promptProfiles?.find((entry) => entry.id === promptProfile)?.defaultModels?.[normalized]
    || (modelCatalog?.providers || []).find((entry) => normalizeProvider(entry?.id) === normalized)?.defaultModel || '';
}

const catalogModel = (provider, model, modelCatalog) => (modelCatalog?.models?.[normalizeProvider(provider)] || []).find((entry) => entry.id === model);

export function codexReasoningLevels(model = '', modelCatalog = null) {
  const efforts = catalogModel('codex', model, modelCatalog)?.efforts || [DEFAULT_THINKING_LEVEL];
  return REASONING_LEVELS.filter((level) => efforts.includes(level.id));
}

export function defaultThinkingLevelFor(provider = '', model = '', modelCatalog = null) {
  if (!modelCatalog?.providers?.length) return '';
  return catalogModel(provider, model, modelCatalog)?.defaultEffort || DEFAULT_THINKING_LEVEL;
}

export function withDefaultModelChoice(provider = '', choices = [], modelCatalog = null, promptProfile = '') {
  const defaultModel = defaultModelForProvider(provider, modelCatalog, promptProfile);
  const normalizedChoices = Array.isArray(choices) ? choices : [];
  if (!defaultModel) return normalizedChoices;
  if (normalizedChoices.some((entry) => (entry?.id || entry) === defaultModel)) {
    return normalizedChoices;
  }
  return [{ id: defaultModel, label: defaultModel }, ...normalizedChoices];
}

export async function loadModelCatalog(modelCatalogState, modelCatalogLoading) {
  modelCatalogLoading.value = true;
  try {
    const [data, providerData, profileData] = await Promise.all([
      api.get('/agent-bus/model-catalog'),
      api.get('/agents/providers'),
      api.get('/agents/prompt-profiles'),
    ]);
    const enabled = new Set((providerData?.providers || [])
      .filter((entry) => entry?.enabled !== false)
      .map((entry) => normalizeProvider(entry?.id)));
    const providers = (data?.providers || []).filter((entry) => enabled.has(normalizeProvider(entry?.id)));
    modelCatalogState.value = {
      ...(data || {}),
      providers,
      promptProfiles: profileData?.profiles || [],
      models: Object.fromEntries(providers.map((entry) => [entry.id, data?.models?.[entry.id] || []])),
    };
  } catch (e) {
    addToast(`Failed to load model catalog: ${e.message}`, 'error');
  } finally {
    modelCatalogLoading.value = false;
  }
}

// The models the new-session picker offers for a provider, so every list here matches it.
export function ModelSelect({ catalog, provider, value, unset, label, disabled, onChange }) {
  const key = provider === 'codex-app-server' ? 'codex' : provider;
  const choices = withDefaultModelChoice(key, catalog.models[key], catalog);
  // A saved model the provider no longer offers still shows as saved.
  const shown = !value || choices.some((entry) => entry.id === value) ? choices : [...choices, { id: value, label: value }];
  return html`
    <select class="input" style="width:auto; max-width:100%" aria-label=${label} value=${value} disabled=${disabled} key=${shown.map((entry) => entry.id).join()}
      onChange=${(e) => onChange(e.currentTarget.value)}>
      <option value="">${unset}</option>
      ${shown.map((entry) => html`<option value=${entry.id}>${entry.label || entry.id}</option>`)}
    </select>
  `;
}

// `value` is { provider, model, thinkingLevel }; onChange gets the whole next value. `afterProvider`
// renders between the provider and model fields (the new-session form's Run on).
export function ProviderModelFields({ catalog, value, onChange, promptProfile = '', afterProvider = null }) {
  const provider = normalizeProvider(value.provider);
  const providerChoices = catalog?.providers?.length
    ? catalog.providers.map((entry) => ({ id: normalizeProvider(entry.id), label: entry.label || providerLabel(entry.id) }))
    : [{ id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude' }];
  const modelChoices = withDefaultModelChoice(provider, catalog?.models?.[provider] || [], catalog, promptProfile);
  const setModel = (model, next = provider) => onChange({ provider: next, model, thinkingLevel: defaultThinkingLevelFor(next, model, catalog) });
  // A form opened before the catalog loaded has no default model or thinking level yet; fill them before it paints.
  useLayoutEffect(() => {
    if (!catalog?.providers?.length || (value.model && value.thinkingLevel)) return;
    const model = value.model || defaultModelForProvider(provider, catalog, promptProfile);
    onChange({ provider, model, thinkingLevel: value.thinkingLevel || defaultThinkingLevelFor(provider, model, catalog) });
  }, [catalog]);
  return html`
    <label class="new-agent-field">
      <span>Provider</span>
      <select
        class="input"
        value=${provider}
        onInput=${(e) => { const next = normalizeProvider(e.target.value); setModel(defaultModelForProvider(next, catalog, promptProfile), next); }}>
        ${providerChoices.map((option) => html`<option value=${option.id}>${option.label}</option>`)}
      </select>
    </label>
    ${afterProvider}
    <label class="new-agent-field">
      <span>Model</span>
      <select class="input" value=${value.model} onInput=${(e) => setModel(e.target.value)}>
        ${modelChoices.length === 0 ? html`
          <option value=${value.model}>${value.model || 'Loading models...'}</option>
        ` : modelChoices.map((model) => html`
          <option value=${model.id || model}>${model.label || model.id || model}</option>
        `)}
      </select>
    </label>
    <label class="new-agent-field">
      <span>Thinking level</span>
      ${provider === 'codex' ? html`
        <select class="input" value=${value.thinkingLevel} onInput=${(e) => onChange({ ...value, thinkingLevel: e.target.value })}>
          ${codexReasoningLevels(value.model, catalog).map((level) => html`
            <option value=${level.id} title=${level.description}>${level.label}</option>
          `)}
        </select>
      ` : html`
        <input
          class="input"
          placeholder=${DEFAULT_THINKING_LEVEL}
          value=${value.thinkingLevel}
          onInput=${(e) => onChange({ ...value, thinkingLevel: e.target.value })} />
      `}
    </label>
  `;
}
