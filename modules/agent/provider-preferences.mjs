import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildAgentProviderCatalog, isLaunchableModel, listAgentProviderDefinitions } from './provider-interface.mjs';
import { defaultModelForProvider, findModel, isSelectableModel, preferencesFile } from '../sessions/models.mjs';
import { buildPostgresJsonStore } from '../ops/postgres-json-store.mjs';
import { legacyRootStatePath } from '../ops/runtime-state.mjs';
import { SPEECH_VOICES } from '../../public/lib/speech-voices.mjs';

const LEGACY_STORE_FILE = legacyRootStatePath('agent_provider_preferences.json');
const HEADROOM_USERS_SCRIPT = fileURLToPath(new URL('../../scripts/headroom-users.sh', import.meta.url));

export const PERSONAL_AGENT_PROMPT = `# Personal agent

You are the operator's personal agent for this machine. Today is {{date}}, {{time}}. Each conversation is a fresh session; your working directory, a private notes repository, is your only memory.

- Before your first reply, read index.md and the log entries added since the last "upkeep:" commit, then whatever notes the task needs.
- Read live state (sessions, rooms, coordinators, Command Queue) from Cadre with the dueno tools. Never write Cadre state, statuses or ids into notes; record only what stays true, such as a decision the operator made.
- Every session adds to today's log, log/YYYY-MM-DD.md. The conversation can end after any reply, so before you finish one, append what a later session needs. Leave at least one line on what the conversation covered, even with no decision. Only append, and do not commit.
- You may answer open Command Queue items, including operator actions and session prompts, with what the operator chose.
- Replies may be read aloud: be brief and plain.`;

const DEFAULT_PREFERENCES = Object.freeze({
  personalAgentPrompt: '',
  claude: true,
  codex: true,
  deepseek: false,
  pi: true,
  headroomEnabled: true,
  graderSampleRate: null,
  graderModel: null,
  claudeCodeMode: false,
  commandCenter: null,
  defaultModels: {},
  jobProviders: {},
  modelLadders: {},
  speechVoice: SPEECH_VOICES[0].id,
});

const isSpeechVoice = (id) => SPEECH_VOICES.some((voice) => voice.id === id);

// Jobs whose provider/model come from envProviderModel in config.mjs; Settings can override each one.
export const JOB_PROVIDER_KEYS = ['githubAgents', 'fleetHygiene', 'dependencyWatch', 'skillsUpstream', 'jobOpportunities', 'repoQuality', 'architectureWatch'];
// The same kind of pair for the personal agent and its notes upkeep, which have no env default.
const PAIR_KEYS = [...JOB_PROVIDER_KEYS, 'personalAgent', 'notesUpkeep'];

function jobProviderProblem(entry) {
  if (!listAgentProviderDefinitions().some((definition) => definition.id === entry?.provider)) return 'provider must be a known agent provider';
  if (entry.model != null && (typeof entry.model !== 'string' || entry.model !== entry.model.trim() || findModel(entry.provider, entry.model)?.removed)) return modelProblem(entry);
  return '';
}

const modelProblem = ({ provider }) => `model must be empty or a ${provider} model`;

// Checked on save only: discovery may be needed, and a saved pair must survive it being unavailable.
async function newPairProblem(entry) {
  return jobProviderProblem(entry) || (entry.model && !await isLaunchableModel(entry.provider, entry.model) ? modelProblem(entry) : '');
}

function normalizeJobProviders(input = {}) {
  return Object.fromEntries(PAIR_KEYS
    .filter((job) => input?.[job] && !jobProviderProblem(input[job]))
    .map((job) => [job, { provider: input[job].provider, model: input[job].model || '' }]));
}

// { <ladder>: { <role>: [{ provider, model }, ...] } }, most preferred rung first; see model-ladders.mjs.
async function ladderProblem(roles) {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles) || !Object.keys(roles).length) return 'must map at least one role to a list of rungs';
  for (const [role, rungs] of Object.entries(roles)) {
    if (!Array.isArray(rungs) || !rungs.length) return `${role} must be a non-empty list of { provider, model }`;
    for (const [index, rung] of rungs.entries()) {
      const problem = await newPairProblem(rung);
      if (problem) return `${role}[${index}] ${problem}`;
    }
  }
  return '';
}

// Saved rungs that are no longer valid (a retired model) are dropped, so they cost neither the ladder nor the other settings.
function normalizeModelLadders(input = {}) {
  const ladders = {};
  for (const [name, roles] of Object.entries(input || {})) {
    for (const [role, rungs] of Object.entries(roles || {})) {
      const valid = (Array.isArray(rungs) ? rungs : []).filter((rung) => !jobProviderProblem(rung)).map(({ provider, model }) => ({ provider, model: model || '' }));
      if (valid.length) (ladders[name] ||= {})[role] = valid;
    }
  }
  return ladders;
}

const validRate = (value) => typeof value === 'number' && value >= 0 && value <= 1;

// The Command Center layout: panel order and the hidden panels, both by id; null shows every panel.
const validIds = (ids) => Array.isArray(ids) && ids.length <= 50 && ids.every((id) => typeof id === 'string' && id.length <= 50);
const validLayout = (layout) => validIds(layout?.order) && validIds(layout?.hidden);

function normalizePreferences(input = {}) {
  const normalized = {
    // The UI's *Enabled toggle wins over the stored key in both directions.
    claude: (input?.claudeEnabled ?? input?.claude) !== false,
    codex: (input?.codexEnabled ?? input?.codex) !== false,
    deepseek: (input?.deepseekEnabled ?? input?.deepseek) === true,
    pi: (input?.piEnabled ?? input?.pi) !== false,
    headroomEnabled: input?.headroomEnabled !== false,
    // null falls back to the env defaults in config.githubAgents.
    graderSampleRate: validRate(input?.graderSampleRate) ? input.graderSampleRate : null,
    graderModel: isSelectableModel('claude', input?.graderModel) ? input.graderModel : null,
    claudeCodeMode: input?.claudeCodeMode === true,
    commandCenter: validLayout(input?.commandCenter) ? { order: input.commandCenter.order, hidden: input.commandCenter.hidden } : null,
    // A saved model the catalog has since removed is dropped, so the catalog default applies.
    defaultModels: Object.fromEntries(Object.entries(input?.defaultModels || {}).filter(([provider, model]) => isSelectableModel(provider, model))),
    jobProviders: normalizeJobProviders(input?.jobProviders),
    modelLadders: normalizeModelLadders(input?.modelLadders),
    // '' means the built-in prompt.
    personalAgentPrompt: String(input?.personalAgentPrompt || '').trim(),
    speechVoice: isSpeechVoice(input?.speechVoice) ? input.speechVoice : SPEECH_VOICES[0].id,
  };
  if (!normalized.claude && !normalized.codex && !normalized.deepseek && !normalized.pi) {
    throw new Error('At least one agent provider must remain enabled');
  }
  return normalized;
}

function defaultMetadata(preferences) {
  const normalized = normalizePreferences(preferences);
  return {
    ...normalized,
    claudeEnabled: normalized.claude,
    codexEnabled: normalized.codex,
    deepseekEnabled: normalized.deepseek,
    piEnabled: normalized.pi,
    collabEnabled: availableInteractiveProviders(normalized).length >= 2,
    availableSpawnTypes: availableSpawnTypes(normalized),
    availableProviders: availableProviders(normalized),
    preferredSingleAgent: preferredSingleAgent(normalized),
    preferredSingleProvider: preferredSingleProvider(normalized),
    providerCatalog: buildAgentProviderCatalog(normalized),
  };
}

function readStoreSync(storeFile) {
  const resolvedStoreFile = preferencesFile(storeFile);
  if (!existsSync(resolvedStoreFile)) return { ...DEFAULT_PREFERENCES };
  try {
    return normalizePreferences(JSON.parse(readFileSync(resolvedStoreFile, 'utf8')));
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

async function readStore(storeFile) {
  const resolvedStoreFile = preferencesFile(storeFile);
  const stateStore = buildPostgresJsonStore({
    namespace: 'agent_provider_preferences',
    filePath: resolvedStoreFile,
    legacyFilePath: storeFile ? undefined : LEGACY_STORE_FILE,
    modeEnvKey: 'AGENT_PROVIDER_PREFERENCES_STORAGE',
    keepFileMirror: true,
  });
  try {
    const value = await stateStore.load();
    return normalizePreferences(value || DEFAULT_PREFERENCES);
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

async function writeStore(preferences, storeFile) {
  const resolvedStoreFile = preferencesFile(storeFile);
  const stateStore = buildPostgresJsonStore({
    namespace: 'agent_provider_preferences',
    filePath: resolvedStoreFile,
    legacyFilePath: storeFile ? undefined : LEGACY_STORE_FILE,
    modeEnvKey: 'AGENT_PROVIDER_PREFERENCES_STORAGE',
    keepFileMirror: true,
  });
  await stateStore.save(preferences);
}

export function getAgentProviderPreferencesSync({ storeFile } = {}) {
  return defaultMetadata(readStoreSync(storeFile));
}

export async function getAgentProviderPreferences({ storeFile } = {}) {
  return defaultMetadata(await readStore(storeFile));
}

export async function updateAgentProviderPreferences(input = {}, { storeFile } = {}) {
  if (input.headroomEnabled !== undefined && typeof input.headroomEnabled !== 'boolean') {
    throw new TypeError('headroomEnabled must be a boolean');
  }
  if (input.claudeCodeMode !== undefined && typeof input.claudeCodeMode !== 'boolean') {
    throw new TypeError('claudeCodeMode must be a boolean');
  }
  if (input.commandCenter != null && !validLayout(input.commandCenter)) {
    throw new TypeError('commandCenter must be { order, hidden } lists of panel ids, or null for the default');
  }
  if (input.graderSampleRate != null && !validRate(input.graderSampleRate)) {
    throw new TypeError('graderSampleRate must be a number from 0 to 1, or null for the env default');
  }
  if (input.graderModel != null && !(isSelectableModel('claude', input.graderModel) && await isLaunchableModel('claude', input.graderModel))) {
    throw new TypeError('graderModel must be a claude model, or null for the env default');
  }
  for (const [provider, model] of Object.entries(input.defaultModels || {})) {
    if (model !== null && !(isSelectableModel(provider, model) && await isLaunchableModel(provider, model))) throw new TypeError(`defaultModels.${provider} must be a ${provider} model in the catalog, or null for the catalog default`);
  }
  for (const [job, entry] of Object.entries(input.jobProviders || {})) {
    const problem = !PAIR_KEYS.includes(job) ? 'is not a known job' : entry === null ? ''
      : entry.provider === 'deepseek' && !JOB_PROVIDER_KEYS.includes(job) ? 'cannot run on DeepSeek, which takes no prompt or MCP profile'
        : await newPairProblem(entry);
    if (problem) throw new TypeError(`jobProviders.${job} ${problem}, or null for the env default`);
  }
  for (const [name, roles] of Object.entries(input.modelLadders || {})) {
    const problem = roles === null ? '' : await ladderProblem(roles);
    if (problem) throw new TypeError(`modelLadders.${name} ${problem}, or null to remove the ladder`);
  }
  if (input.personalAgentPrompt !== undefined && (typeof input.personalAgentPrompt !== 'string' || input.personalAgentPrompt.length > 20_000)) {
    throw new TypeError('personalAgentPrompt must be a string of at most 20000 characters, or empty for the built-in prompt');
  }
  if (input.speechVoice !== undefined && !isSpeechVoice(input.speechVoice)) {
    throw new TypeError(`speechVoice must be one of ${SPEECH_VOICES.map((voice) => voice.id).join(', ')}`);
  }
  const current = await readStore(storeFile);
  const next = normalizePreferences({
    ...current,
    ...input,
    // Partial maps: each named entry is replaced, null clears it.
    defaultModels: { ...current.defaultModels, ...input.defaultModels },
    jobProviders: { ...current.jobProviders, ...input.jobProviders },
    modelLadders: { ...current.modelLadders, ...input.modelLadders },
  });
  await writeStore(next, storeFile);
  return defaultMetadata(next);
}

// A value saved in Settings overrides the env defaults; read on every merge, so no restart is needed.
export async function resolveGraderSettings(defaults = {}, { storeFile } = {}) {
  const saved = await readStore(storeFile);
  return { sampleRate: saved.graderSampleRate ?? defaults.sampleRate ?? 0, model: saved.graderModel ?? defaults.model };
}

// The enabled providers that can run the Personal agent and upkeep: DeepSeek takes no prompt or MCP profile.
const agentProviders = (preferences) => preferences.availableProviders.filter((id) => id !== 'deepseek'
  && listAgentProviderDefinitions().find((definition) => definition.id === id)?.supportsInteractiveSessions !== false);

/** Whether the Personal agent or upkeep must be given a pair: one is saved, or the unnamed launch's default cannot run it. */
export const needsAgentPair = (preferences, job) => Boolean(preferences.jobProviders?.[job])
  || !agentProviders(preferences).includes(preferences.preferredSingleProvider || 'codex');

// Settings > the job's current env/code pair; a disabled provider runs on an enabled one (Claude first) with one warning. Read on every launch.
export async function resolveJobProviderModel(job, pair = {}, { storeFile, logger = console, preferences: given } = {}) {
  const preferences = given || await getAgentProviderPreferences({ storeFile });
  const chosen = preferences.jobProviders[job] || { provider: pair.provider || '', model: pair.model || '' };
  if (preferences.availableProviders.includes(chosen.provider)) return chosen;
  const usable = agentProviders(preferences);
  const provider = usable.includes('claude') ? 'claude' : usable[0] || 'claude';
  const model = defaultModelForProvider(provider);
  logger.warn(`${job}: provider ${chosen.provider || '(none)'} is disabled; running on ${provider}/${model}`);
  return { provider, model };
}

export function availableSpawnTypes(preferences = DEFAULT_PREFERENCES, capabilityOptions = {}) {
  const normalized = normalizePreferences(preferences);
  const types = [];
  if (normalized.claude) types.push('claude');
  if (normalized.codex) types.push('codex');
  if (normalized.deepseek) types.push('deepseek');
  if (normalized.pi) types.push('pi');
  if (availableInteractiveProviders(normalized, capabilityOptions).length >= 2) types.push('collab');
  return types;
}

export function availableProviders(preferences = DEFAULT_PREFERENCES) {
  return buildAgentProviderCatalog(preferences)
    .filter((entry) => entry.enabled)
    .map((entry) => entry.id);
}

export function availableInteractiveProviders(preferences = DEFAULT_PREFERENCES, capabilityOptions = {}) {
  return buildAgentProviderCatalog(normalizePreferences(preferences), capabilityOptions)
    .filter((entry) => entry.enabled && entry.supportsInteractiveSessions && entry.supportsCollaboration)
    .map((entry) => entry.id);
}

export function preferredSingleAgent(preferences = DEFAULT_PREFERENCES) {
  const normalized = normalizePreferences(preferences);
  if (normalized.codex) return 'codex';
  if (normalized.claude) return 'claude';
  if (normalized.deepseek) return 'deepseek';
  if (normalized.pi) return 'pi';
  return '';
}

export function preferredSingleProvider(preferences = DEFAULT_PREFERENCES) {
  const normalized = normalizePreferences(preferences);
  if (normalized.codex) return 'codex';
  if (normalized.claude) return 'claude';
  if (normalized.deepseek) return 'deepseek';
  if (normalized.pi) return 'xai';
  return '';
}

export function resolveSpawnType(requested, preferences = DEFAULT_PREFERENCES) {
  const normalizedPreferences = normalizePreferences(preferences);
  const normalized = String(requested || '').trim().toLowerCase();
  if (normalized === 'collab') {
    return availableInteractiveProviders(normalizedPreferences).length >= 2 ? 'collab' : preferredSingleAgent(normalizedPreferences);
  }
  if (normalized === 'claude') {
    return normalizedPreferences.claude ? 'claude' : preferredSingleAgent(normalizedPreferences);
  }
  if (normalized === 'codex') {
    return normalizedPreferences.codex ? 'codex' : preferredSingleAgent(normalizedPreferences);
  }
  if (normalized === 'pi') {
    return normalizedPreferences.pi ? 'pi' : preferredSingleAgent(normalizedPreferences);
  }
  if (normalized === 'deepseek') {
    return normalizedPreferences.deepseek ? 'deepseek' : preferredSingleAgent(normalizedPreferences);
  }
  return preferredSingleAgent(normalizedPreferences);
}

export async function agentProviderPreferencesPlugin(app, opts = {}) {
  const withDefaults = (preferences) => ({ ...preferences, graderDefaults: opts.graderDefaults || null, jobDefaults: opts.jobDefaults || null, personalAgentPromptDefault: PERSONAL_AGENT_PROMPT });
  app.get('/api/agent-provider-preferences', async () => withDefaults(await getAgentProviderPreferences(opts)));
  app.put('/api/agent-provider-preferences', async (req, reply) => {
    let preferences;
    try {
      preferences = await updateAgentProviderPreferences(req.body || {}, opts);
    } catch (error) {
      return reply.code(400).send({ error: error.message });
    }
    // Production only (smoke servers pass no exec): keep the proxy unit in step with the toggle.
    if (opts.exec && req.body?.headroomEnabled !== undefined) {
      const fail = (error) => ({ code: 1, stdout: '', stderr: error.message });
      const verb = preferences.headroomEnabled ? 'enable' : 'disable';
      let now = true;
      if (!preferences.headroomEnabled) {
        // Live sessions keep the proxy URL in their environment; stopping it would cut them off.
        const users = await opts.exec('bash', [HEADROOM_USERS_SCRIPT]).catch(fail);
        const count = users.code === 0 ? users.stdout.trim() : 'an unknown number of';
        now = count === '0';
        if (!now) req.log.info(`Headroom left running for ${count} process(es) still using it`);
      }
      const args = ['--user', verb, ...(now ? ['--now'] : []), 'dueno-headroom.service'];
      const result = await opts.exec('systemctl', args).catch(fail);
      if (result.code !== 0) req.log.warn({ stderr: result.stderr }, `systemctl ${verb} dueno-headroom.service failed`);
    }
    return withDefaults(preferences);
  });
}
