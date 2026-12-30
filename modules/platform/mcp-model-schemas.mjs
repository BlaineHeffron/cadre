import { normalizeModelId } from '../sessions/model-catalog.mjs';
import { catalogModels } from '../sessions/models.mjs';
import { getAgentProviderDefinition, isLaunchableModel, normalizeAgentProvider } from '../agent/provider-interface.mjs';

export const MCP_AGENT_PROVIDERS = Object.freeze(['claude', 'codex', 'xai', 'google', 'opencode-go', 'openrouter']);

export const MCP_PROVIDER_SCHEMA = Object.freeze({
  type: 'string',
  description: 'From monitor_list_agent_providers.',
});

export const MCP_AGENT_MODEL_SCHEMA = Object.freeze({ type: 'string' });

export async function assertMcpProviderModel(provider = '', model = '', { allowEmpty = true } = {}) {
  const normalizedProvider = normalizeAgentProvider(provider);
  const normalizedModel = normalizeModelId(model);
  if (!getAgentProviderDefinition(normalizedProvider)) {
    const error = new Error(`Unsupported agent provider "${normalizedProvider || provider}"`);
    error.statusCode = 400;
    throw error;
  }
  if (!normalizedModel) {
    if (allowEmpty) return '';
    throw unsupportedModelError(normalizedProvider, normalizedModel);
  }
  if (!['claude', 'codex'].includes(normalizedProvider)) return normalizedModel;
  if (!await isLaunchableModel(normalizedProvider, normalizedModel)) {
    throw unsupportedModelError(normalizedProvider, normalizedModel);
  }
  return normalizedModel;
}

function unsupportedModelError(provider, model) {
  const allowed = catalogModels(provider === 'claude' ? 'claude' : 'codex').map((entry) => entry.id);
  const label = provider === 'claude' ? 'Claude' : 'Codex';
  const error = new Error(`Unsupported ${label} model "${model}". Allowed models: ${allowed.join(', ')}`);
  error.statusCode = 400;
  return error;
}
