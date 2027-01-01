import { config } from '../../config.mjs';
import { buildInternalBypassHeaders } from '../platform/auth.mjs';
import { buildAgentProviderCatalog, resolveAgentProviderSelection } from './provider-interface.mjs';
import { getAgentBusCredentialStore } from '../agent-bus/mcp-auth.mjs';
import { getAgentProviderPreferences, needsAgentPair, resolveJobProviderModel } from './provider-preferences.mjs';
import { describeModelLadders, resolveSpawnLadder } from './model-ladders.mjs';
import { codeModeWarnings } from './runtime-args.mjs';
import { buildPostgresJsonStore } from '../ops/postgres-json-store.mjs';
import { legacyRootStatePath, runtimeStatePath } from '../ops/runtime-state.mjs';
import { getPublicMcpCapabilityCatalog } from '../integrations/mcp-server-catalog.mjs';
import { mcpRequestForResolvedSelection } from '../integrations/mcp-capability-resolver.mjs';
import { ensureRkbProject } from '../integrations/mcp-launch-preflight.mjs';
import { isRkbServer, rkbError } from '../integrations/rkb-scope.mjs';
import { getPublicPromptProfileCatalog, promptProfileDefaultModels } from '../integrations/prompt-profile-catalog.mjs';
import { publicLaunchSkills } from '../integrations/launch-skills.mjs';
import { createAgentSessionWorktree } from '../fleet/git-worktree.mjs';
import { expandHomePath } from '../sessions/workdir.mjs';
import { buildInProcessFastifyRequest } from '../agent-bus/in-process-mcp.mjs';
import { buildHandoffPrompt, readGitSummary, visibleMessages } from '../sessions/handoff.mjs';
import { assertBrowserOperator, prepareBrowser } from '../sessions/agent-browser.mjs';

const DEFAULT_TASK_TIMEOUT_MS = 180000;
const DEFAULT_TASK_POLL_INTERVAL_MS = 1000;
const DEFAULT_TASK_LINES = 400;
const BUSY_ONE_OFF_STATUSES = new Set(['working', 'thinking', 'awaiting_response']);
const HANDOFF_SOURCE_KINDS = ['claude', 'codex', 'pi', 'agy'];
const HANDOFF_RECENT_MESSAGES = 40;
// Claude prints this link (the /rc footer and the /remote-control reply) once Remote Control is connected.
const REMOTE_CONTROL_URL_RE = /https:\/\/claude\.ai\/code\/session_[\w-]+/;
const REMOTE_CONTROL_URL_POLLS = 15;
// Selections a target provider may refuse; the handoff then starts without them and says so.
const HANDOFF_DROPPABLE_ERROR = /^(mcp_|prompt_profile_|launch_skill_)/;
const DEFAULT_IDEMPOTENCY_TTL_MS = 3_600_000;
const DEFAULT_IDEMPOTENCY_STORE_FILE = runtimeStatePath('agent_session_idempotency.json');
const LEGACY_IDEMPOTENCY_STORE_FILE = legacyRootStatePath('agent_session_idempotency.json');

function compactBody(value = {}) {
  return Object.fromEntries(Object.entries(value || {}).filter(([, entry]) => entry !== undefined));
}

function normalizeTimeoutMs(value, fallback = DEFAULT_TASK_TIMEOUT_MS) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function normalizePollIntervalMs(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TASK_POLL_INTERVAL_MS;
  return Math.max(250, Math.min(parsed, 5000));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sessionBasePath(backendType) {
  return `/api/${backendType}/sessions`;
}

function taskOutputFromSession(session = {}) {
  return typeof session?.content === 'string' ? session.content.trim() : '';
}

function buildTaskResult(selection, sessionResult, taskResult) {
  return {
    status: 'completed',
    provider: selection.provider,
    backendType: selection.backendType,
    runtime: selection.runtime,
    executionMode: 'ephemeral_session_fallback',
    session: {
      id: sessionResult.id,
      sessionName: sessionResult.sessionName,
      initialPromptInjected: sessionResult.initialPromptInjected !== false,
    },
    task: taskResult,
  };
}

function normalizeText(value) {
  return String(value || '').trim();
}

function normalizeMs(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function normalizeIdempotencyKey(value) {
  return normalizeText(value).slice(0, 300);
}

function flagEnabled(value) {
  return value === true || ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function addDmrCompatSessionShape(result = {}) {
  const sessionId = normalizeText(result.id || result.sessionId || result.session?.id);
  const threadId = normalizeText(result.thread?.id || result.threadId || result.session?.threadId);
  return {
    ...result,
    session: {
      ...(result.session && typeof result.session === 'object' ? result.session : {}),
      id: sessionId,
      threadId,
    },
  };
}

function idempotentResultFromRecord(record = {}) {
  return addDmrCompatSessionShape({
    id: normalizeText(record.sessionId),
    provider: normalizeText(record.provider),
    backendType: normalizeText(record.backendType),
    runtime: normalizeText(record.runtime),
    executionMode: normalizeText(record.executionMode || 'interactive_session'),
    initialPromptInjected: true,
    idempotencyReplay: true,
    thread: normalizeText(record.threadId) ? { id: normalizeText(record.threadId) } : null,
  });
}

function normalizeStoreState(raw = {}) {
  const entries = {};
  const source = raw?.entries && typeof raw.entries === 'object' ? raw.entries : {};
  for (const [key, value] of Object.entries(source)) {
    const normalizedKey = normalizeIdempotencyKey(key);
    const sessionId = normalizeText(value?.sessionId);
    if (!normalizedKey || !sessionId) continue;
    entries[normalizedKey] = {
      key: normalizedKey,
      sessionId,
      threadId: normalizeText(value?.threadId),
      backendType: normalizeText(value?.backendType),
      provider: normalizeText(value?.provider),
      runtime: normalizeText(value?.runtime),
      executionMode: normalizeText(value?.executionMode || 'interactive_session'),
      createdAtMs: normalizeMs(value?.createdAtMs),
    };
  }
  return { version: 1, entries };
}

export function buildAgentSessionIdempotencyStore({
  stateStore,
  storeFile = DEFAULT_IDEMPOTENCY_STORE_FILE,
  namespace = 'agent_session_idempotency',
  env = process.env,
} = {}) {
  const backingStore = stateStore || buildPostgresJsonStore({
    namespace,
    filePath: storeFile,
    legacyFilePath: storeFile === DEFAULT_IDEMPOTENCY_STORE_FILE ? LEGACY_IDEMPOTENCY_STORE_FILE : undefined,
    env,
  });
  let loaded = false;
  let loadingPromise = null;
  let saveQueue = Promise.resolve();
  let state = normalizeStoreState(backingStore.loadSync?.() || {});

  async function load() {
    if (loaded) return;
    if (!loadingPromise) {
      loadingPromise = (async () => {
        const raw = await backingStore.load().catch(() => null);
        if (raw && typeof raw === 'object') state = normalizeStoreState(raw);
        loaded = true;
      })().finally(() => {
        loadingPromise = null;
      });
    }
    await loadingPromise;
  }

  async function save() {
    const snapshot = JSON.parse(JSON.stringify(state));
    const write = saveQueue.catch(() => {}).then(() => backingStore.save(snapshot));
    saveQueue = write.catch(() => {});
    await write;
  }

  async function get(key) {
    await load();
    const record = state.entries[normalizeIdempotencyKey(key)];
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  async function set(key, record = {}) {
    await load();
    const normalizedKey = normalizeIdempotencyKey(key);
    if (!normalizedKey) return null;
    state.entries[normalizedKey] = {
      key: normalizedKey,
      sessionId: normalizeText(record.sessionId),
      threadId: normalizeText(record.threadId),
      backendType: normalizeText(record.backendType),
      provider: normalizeText(record.provider),
      runtime: normalizeText(record.runtime),
      executionMode: normalizeText(record.executionMode || 'interactive_session'),
      createdAtMs: normalizeMs(record.createdAtMs) || Date.now(),
    };
    await save();
    return JSON.parse(JSON.stringify(state.entries[normalizedKey]));
  }

  async function close() {
    await saveQueue.catch(() => {});
    if (typeof backingStore.close === 'function') await backingStore.close();
  }

  return { get, set, close };
}

export function buildAgentInterface({
  requestImpl,
  getPreferences = getAgentProviderPreferences,
  idempotencyStore = null,
  idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  now = () => Date.now(),
  sessionExistsImpl = null,
  worktreeCreator = null,
  worktreeBaseDir = '~/.dueno-fleet/agent-worktrees',
  machineWorktree = null,
  gitSummary = readGitSummary,
} = {}) {
  if (!requestImpl) throw new Error('requestImpl is required');

  async function request(path, opts) {
    return requestImpl(path, opts);
  }

  async function getSelection(input = {}) {
    const preferences = await getPreferences();
    const fallbackProvider = preferences?.preferredSingleProvider || preferences?.preferredSingleAgent || 'codex';
    const selection = resolveAgentProviderSelection({
      provider: input.provider,
      model: input.model,
      defaultModels: promptProfileDefaultModels(input.promptProfile),
      fallbackProvider,
    });
    const catalog = buildAgentProviderCatalog(preferences);
    const providerConfig = catalog.find((entry) => entry.id === selection.provider);
    if (!providerConfig?.enabled) {
      const error = new Error(`Provider "${selection.provider}" is disabled`);
      error.statusCode = 400;
      throw error;
    }
    return { preferences, selection, providerConfig };
  }

  async function sessionExists(selection, sessionId) {
    if (!sessionId) return false;
    if (typeof sessionExistsImpl === 'function') {
      return sessionExistsImpl({ selection, sessionId });
    }
    try {
      await request(`${sessionBasePath(selection.backendType)}/${encodeURIComponent(sessionId)}?lines=1`);
      return true;
    } catch {
      return false;
    }
  }

  async function listProviders() {
    const preferences = await getPreferences();
    const providers = buildAgentProviderCatalog(preferences);
    const ladders = await describeModelLadders(preferences, now());
    return {
      preferredProvider: preferences?.preferredSingleProvider || preferences?.preferredSingleAgent || 'codex',
      collabEnabled: preferences?.collabEnabled !== false,
      providers,
      ...(Object.keys(ladders).length ? { ladders } : {}),
    };
  }

  function listMcpServers() {
    return getPublicMcpCapabilityCatalog();
  }

  function listPromptProfiles() {
    return getPublicPromptProfileCatalog();
  }

  function listLaunchSkills() {
    return { skills: publicLaunchSkills() };
  }

  // A personal agent launch that names no provider or model takes the pair saved in Settings.
  async function withPersonalAgentPair(input) {
    if (normalizeText(input.promptProfile) !== 'personal-agent' || input.provider || input.model) return input;
    const preferences = await getPreferences();
    if (!needsAgentPair(preferences, 'personalAgent')) return input;
    return { ...input, ...await resolveJobProviderModel('personalAgent', {}, { preferences }) };
  }

  async function createInteractiveSession(requested = {}) {
    const input = await withPersonalAgentPair(requested);
    if (input.browser) {
      assertBrowserOperator(input._serverAuthContext?.principal);
      if (input.machine) throw Object.assign(new Error('A browser is not supported for sessions on another machine'), { statusCode: 400 });
    }
    const { name: ladder, rung } = await resolveSpawnLadder(input, {
      principal: input._serverAuthContext?.principal, preferences: await getPreferences(), request,
    });
    const { selection } = await getSelection(rung || input);
    let requestedWorkDir = normalizeText(input.workDir);
    // The personal agent runs in its notes repository; refused here before a worktree of it is made.
    if (normalizeText(input.promptProfile) === 'personal-agent') {
      if (flagEnabled(input.isolatedWorktree)) {
        const error = new Error('The personal agent takes no isolated worktree');
        error.statusCode = 400;
        throw error;
      }
      requestedWorkDir ||= config.personalAgent.notesDir;
    }
    let sessionWorkDir = requestedWorkDir;
    let worktree = null;
    // Before the worktree, so a browser that cannot be prepared leaves none behind.
    const browser = input.browser ? await prepareBrowser(input.browser, selection.backendType) : null;
    if (flagEnabled(input.isolatedWorktree)) {
      try {
        if (!requestedWorkDir) {
          const error = new Error('workDir is required when isolatedWorktree is enabled');
          error.statusCode = 400;
          throw error;
        }
        // On another machine the worktree is made there, under that machine's own base dir.
        const createWorktree = input.machine ? (args) => machineWorktree(input.machine, { isolated: args })
          : worktreeCreator || createAgentSessionWorktree;
        worktree = await createWorktree({
          repoPath: requestedWorkDir,
          baseDir: expandHomePath(input.worktreeBaseDir || worktreeBaseDir),
          displayName: input.displayName || selection.provider,
          nowMs: now(),
        });
        sessionWorkDir = worktree.worktreePath;
      } catch (error) {
        await browser?.stop();
        throw error;
      }
    }
    const result = await request(sessionBasePath(selection.backendType), {
      method: 'POST',
      ...(input._serverAuthContext ? { authContext: input._serverAuthContext } : {}),
      body: compactBody({
        workDir: sessionWorkDir,
        machine: input.machine,
        displayName: input.displayName,
        model: selection.model,
        provider: selection.backendProvider,
        // DeepSeek takes no thinking level and always runs with the dueno MCP server alone.
        thinkingLevel: rung && selection.backendType === 'deepseek' ? undefined : input.thinkingLevel,
        mcpProfile: input.mcpProfile === 'dueno' && selection.backendType === 'deepseek' ? undefined : input.mcpProfile,
        mcpServers: input.mcpServers,
        ...(selection.backendType === 'codex' ? { codexPlugins: input.codexPlugins } : {}),
        ...(selection.backendType === 'claude' ? { codeMode: input.codeMode } : {}),
        promptProfile: input.promptProfile,
        skills: input.skills,
        initialPrompt: browser ? [input.initialPrompt, browser.notice].filter(Boolean).join('\n\n') : input.initialPrompt,
        // Isolated worktrees stay tmux: only its delete path removes the worktree.
        structured: (input.structured === true && !worktree) || undefined,
        metadata: {
          ...(ladder ? { ladder } : {}),
          ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
          ...(worktree ? {
            isolatedWorktree: true,
            requestedWorkDir,
            worktreePath: worktree.worktreePath || '',
            worktreeBranch: worktree.branch || '',
            worktreeBaseRef: worktree.baseRef || '',
            worktreeRepoPath: worktree.repoPath || requestedWorkDir || '',
          } : {}),
        },
      }),
    }).catch(async (error) => { await browser?.stop(); throw error; });

    // Only the operator's browser makes a Personal agent: agents inherit the bearer token, which is also `ui`.
    if (normalizeText(input.promptProfile) === 'personal-agent' && input._serverAuthContext?.principal?.kind === 'dashboard') {
      getAgentBusCredentialStore().grantPersonalAgent({ type: 'agent', kind: selection.backendType, sessionId: result.id });
    }

    const warnings = [...(result.warnings || []), ...codeModeWarnings(input.codeMode, result),
      // A Pi session reports its turns from Cadre's MCP extension, which a launch with no MCP servers does not load.
      ...(input.metadata?.returnToSpawner === true && selection.backendType === 'pi' && result.mcpCapabilities?.serverIds?.length === 0
        ? [{ code: 'return_results_unsupported', message: 'A Pi session with no MCP servers cannot return results; add one, or use a parentThreadId room.' }] : [])];
    if (browser) {
      // A prompt that never arrived took the notice with it, so nothing would drive the browser.
      const started = result.initialPromptError
        ? browser.stop().then(() => { throw new Error(`the session was not told about it: ${result.initialPromptError}`); })
        : browser.bind(selection.backendType, result.id);
      await started.catch((error) => warnings.push({ code: 'browser_failed', message: error.message }));
    }
    try {
      const injection = {
        injected: result.initialPromptInjected === true,
        error: result.initialPromptError || null,
      };

      return addDmrCompatSessionShape({
        // Flat snapshot fields kept for Fleet-native consumers (read result.id).
        ...result,
        // dm-runner (dmr) wire shape: external callers read the session id at
        // /session/id. Standalone sessions intentionally have no thread id.
        session: {
          ...result,
          initialPromptInjected: injection.injected,
          initialPromptError: injection.error,
        },
        workspaceDir: sessionWorkDir || '',
        requestedWorkspaceDir: requestedWorkDir,
        isolatedWorktree: Boolean(worktree),
        worktree,
        initialPromptInjected: injection.injected,
        initialPromptError: injection.error,
        provider: selection.provider,
        backendType: selection.backendType,
        runtime: selection.runtime,
        executionMode: 'interactive_session',
        thread: null,
        ...(rung ? { rung } : {}),
        ...(warnings.length ? { warnings } : {}),
      });
    } catch (error) {
      try {
        await request(`${sessionBasePath(selection.backendType)}/${encodeURIComponent(result.id)}`, {
          method: 'DELETE',
        });
      } catch {
        // Best effort cleanup on post-create failure.
      }
      throw error;
    }
  }

  const inFlightIdempotency = new Map();

  async function createInteractiveSessionIdempotent(input = {}) {
    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
    if (!idempotencyKey || !idempotencyStore) {
      return createInteractiveSession(input);
    }
    const existingPromise = inFlightIdempotency.get(idempotencyKey);
    if (existingPromise) return existingPromise;
    const promise = (async () => {
      const record = await idempotencyStore.get(idempotencyKey);
      const ttlMs = Number(idempotencyTtlMs || DEFAULT_IDEMPOTENCY_TTL_MS);
      const fresh = record && (now() - normalizeMs(record.createdAtMs)) <= ttlMs;
      if (fresh && await sessionExists(record, record.sessionId)) {
        return idempotentResultFromRecord(record);
      }
      const created = await createInteractiveSession(input);
      await idempotencyStore.set(idempotencyKey, {
        sessionId: created.id,
        threadId: created.thread?.id || created.session?.threadId || '',
        backendType: created.backendType,
        provider: created.provider,
        runtime: created.runtime,
        executionMode: created.executionMode,
        createdAtMs: now(),
      });
      return created;
    })().finally(() => {
      inFlightIdempotency.delete(idempotencyKey);
    });
    inFlightIdempotency.set(idempotencyKey, promise);
    return promise;
  }

  async function waitForOneOffTask(selection, sessionId, {
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_TASK_POLL_INTERVAL_MS,
    lines = DEFAULT_TASK_LINES,
  } = {}) {
    const startedAt = Date.now();
    let lastSession = null;
    let sawBusy = false;

    while ((Date.now() - startedAt) < timeoutMs) {
      const session = await request(`${sessionBasePath(selection.backendType)}/${encodeURIComponent(sessionId)}?lines=${lines}`);
      const state = String(session?.state?.state || '').trim();
      const status = String(session?.state?.status || '').trim();
      const detail = String(session?.state?.reason || session?.state?.detail || '').trim();
      const output = taskOutputFromSession(session);
      lastSession = session;
      if (BUSY_ONE_OFF_STATUSES.has(status)) sawBusy = true;

      if (status === 'blocked') {
        const error = new Error(detail || `Task requires interactive input (${status})`);
        error.statusCode = 409;
        error.taskResult = {
          state,
          status,
          reason: session?.state?.reason || null,
          revision: session?.state?.revision ?? null,
          detail: detail || null,
          output,
          timedOut: false,
        };
        throw error;
      }

      // New sessions are often `ready` before the injected prompt starts work.
      // Ending that early deletes the session before it can write its result.
      if (status === 'ended' || (status === 'ready' && sawBusy)) {
        return {
          state,
          status,
          reason: session?.state?.reason || null,
          revision: session?.state?.revision ?? null,
          detail: detail || null,
          output,
          timedOut: false,
        };
      }

      await sleep(pollIntervalMs);
    }

    const timeoutError = new Error(`Timed out waiting for ${selection.provider} task completion`);
    timeoutError.statusCode = 504;
    timeoutError.taskResult = {
      state: lastSession?.state?.state || null,
      status: lastSession?.state?.status || null,
      reason: lastSession?.state?.reason || null,
      revision: lastSession?.state?.revision ?? null,
      detail: lastSession?.state?.detail || null,
      output: taskOutputFromSession(lastSession),
      timedOut: true,
    };
    throw timeoutError;
  }

  async function runOneOffTask(input = {}) {
    const { selection } = await getSelection(input);
    const timeoutMs = normalizeTimeoutMs(input.timeoutMs);
    const pollIntervalMs = normalizePollIntervalMs(input.pollIntervalMs);
    const sessionResult = await request(sessionBasePath(selection.backendType), {
      method: 'POST',
      body: compactBody({
        workDir: input.workDir,
        displayName: input.displayName,
        model: selection.model,
        provider: selection.backendProvider,
        thinkingLevel: input.thinkingLevel,
        initialPrompt: input.prompt,
        mcpProfile: input.mcpProfile,
        mcpServers: input.mcpServers,
        ...(selection.backendType === 'codex' ? { codexPlugins: input.codexPlugins } : {}),
        promptProfile: input.promptProfile,
        skills: input.skills,
        metadata: input.metadata,
      }),
    });

    if (sessionResult?.initialPromptInjected === false) {
      const error = new Error(sessionResult?.initialPromptError || 'Initial prompt injection failed');
      error.statusCode = 500;
      throw error;
    }

    let taskResult = null;
    try {
      taskResult = await waitForOneOffTask(selection, sessionResult.id, {
        timeoutMs,
        pollIntervalMs,
        lines: input.lines,
      });
      return buildTaskResult(selection, sessionResult, taskResult);
    } catch (error) {
      taskResult = error?.taskResult || null;
      error.taskExecution = {
        status: 'failed',
        provider: selection.provider,
        backendType: selection.backendType,
        runtime: selection.runtime,
        executionMode: 'ephemeral_session_fallback',
        session: {
          id: sessionResult.id,
          sessionName: sessionResult.sessionName,
        },
        task: taskResult,
      };
      throw error;
    } finally {
      try {
        await request(`${sessionBasePath(selection.backendType)}/${encodeURIComponent(sessionResult.id)}`, {
          method: 'DELETE',
        });
      } catch {
        // Best effort cleanup.
      }
    }
  }

  async function findHandoffSource(sessionId) {
    for (const kind of HANDOFF_SOURCE_KINDS) {
      const listed = await request(sessionBasePath(kind)).catch(() => null);
      if ((listed?.sessions || []).some((session) => session?.id === sessionId)) {
        return { kind, detail: await request(`${sessionBasePath(kind)}/${encodeURIComponent(sessionId)}?lines=50`) };
      }
    }
    throw Object.assign(new Error(`Session not found: ${sessionId}`), { statusCode: 404, code: 'session_not_found' });
  }

  // A session the caller may act on while it is idle: an agent only one it spawned, the operator (UI, token) any.
  async function findIdleSource(sessionId, input, action) {
    const id = normalizeText(sessionId);
    const { kind, detail } = await findHandoffSource(id);
    const principal = input._serverAuthContext?.principal;
    if (principal?.type === 'agent' && !(detail.spawner?.kind === String(principal.kind) && detail.spawner?.sessionId === String(principal.sessionId))) {
      throw Object.assign(new Error(`Session ${id} was not spawned by this agent; an agent may ${action} only sessions it spawned`), {
        statusCode: 403, code: 'handoff_not_owner',
      });
    }
    const status = String(detail?.state?.status || '');
    // A provider-limit stop shows as blocked but holds no turn.
    if (BUSY_ONE_OFF_STATUSES.has(status) || (status === 'blocked' && detail.state.interaction?.kind !== 'provider_limit')) {
      throw Object.assign(new Error(`Session ${id} is mid-turn (${status}); wait for it to finish or interrupt it first`), {
        statusCode: 409, code: 'handoff_source_busy',
      });
    }
    return { id, kind, detail };
  }

  // Lets the operator chat with an idle Claude session from the Claude app (Code tab), in full context, while it
  // keeps running here. A live session without Code Mode turns Remote Control on in place; otherwise the same
  // conversation relaunches with it and without Code Mode. The session keeps both choices on later resumes.
  async function makeSessionChattable(sessionId, input = {}) {
    const { id, kind, detail } = await findIdleSource(sessionId, input, 'make chattable');
    if (kind !== 'claude') {
      throw Object.assign(new Error(`Remote Control is a Claude Code feature; to talk to this ${kind} session from your phone, use the Telegram voice line`), {
        statusCode: 400, code: 'remote_control_unsupported',
      });
    }
    const path = `${sessionBasePath(kind)}/${encodeURIComponent(id)}`;
    const name = normalizeText(detail.remoteControl) || (normalizeText(detail.displayName).replace(/\s+/g, ' ').replace(/^-+/, '') || `Cadre ${id}`).slice(0, 80);
    if (detail.codeMode || detail.sessionEnded) {
      await request(`${path}/restart`, { method: 'POST', body: { remoteControl: name } });
    } else if (!detail.remoteControl) {
      // On a connected session /remote-control opens its disconnect dialog, so it is sent only once.
      await request(`${path}/input`, { method: 'POST', body: { text: `/remote-control ${name}`, enter: true } });
      await request(path, { method: 'PUT', body: { remoteControl: name } });
    }
    let url = '';
    for (let poll = 0; !url && poll < REMOTE_CONTROL_URL_POLLS; poll += 1) {
      if (poll) await sleep(1000);
      url = (await request(`${path}?lines=50`).catch(() => ({}))).content?.match(REMOTE_CONTROL_URL_RE)?.[0] || '';
    }
    return {
      id, name, url, relaunched: Boolean(detail.codeMode || detail.sessionEnded),
      instructions: `Open the Claude app → Code → ${name}${url ? ` (or ${url})` : ''}.`,
    };
  }

  // Starts a session on another provider or model from a text-only brief of this one. The source is left
  // as it is (idle and resumable); a source mid-turn is refused rather than interrupted.
  async function handoffSession(sessionId, input = {}) {
    const { id, kind, detail } = await findIdleSource(sessionId, input, 'hand off');
    const transcript = `${sessionBasePath(kind)}/${encodeURIComponent(id)}/transcript`;
    const [recent, earliest] = await Promise.all([
      request(`${transcript}?limit=${HANDOFF_RECENT_MESSAGES}`).catch(() => ({})),
      // The paged reader reads backward from `before`, so a page ending early in the log starts at the first task.
      request(`${transcript}?limit=5000&before=262144`).catch(() => ({})),
    ]);
    const workDir = normalizeText(detail.workDir);
    const machine = detail.machine?.id || '';
    const initialPrompt = buildHandoffPrompt({
      source: { id, provider: detail.provider || kind, model: detail.model },
      firstTask: visibleMessages(earliest.messages).find((message) => message.role === 'user')?.text || '',
      messages: (recent.messages || []).slice(-HANDOFF_RECENT_MESSAGES),
      git: machine ? null : await gitSummary(workDir),
      workDir,
    });
    const handoffFrom = { sessionId: id, kind, provider: detail.provider || kind, model: detail.model || '' };
    const base = {
      provider: input.provider,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      workDir,
      machine: machine || undefined,
      displayName: detail.displayName ? `${detail.displayName} (handoff)` : undefined,
      initialPrompt,
      structured: input.structured,
      // Claude to Claude only; elsewhere it would just warn.
      ...(kind === 'claude' && typeof detail.codeMode === 'boolean' && (await getSelection(input)).selection.backendType === 'claude'
        ? { codeMode: detail.codeMode } : {}),
      metadata: { handoffFrom, ...(detail.ladder ? { ladder: detail.ladder } : {}) },
      _serverAuthContext: input._serverAuthContext,
    };
    const sourceServerIds = detail.mcpCapabilities?.serverIds;
    const { mcpProfile, mcpServers } = Array.isArray(sourceServerIds) ? mcpRequestForResolvedSelection(detail.mcpCapabilities) : {};
    const selection = compactBody({
      mcpProfile,
      // Removals travel too, so a server taken out of the source's profile stays out. DeepSeek refuses even an empty change.
      mcpServers: mcpServers?.add.length || mcpServers?.remove.length ? mcpServers : undefined,
      // Only a granted source hands the Personal profile on; this browser launch would otherwise grant it.
      promptProfile: detail.promptProfile === 'personal-agent' && !getAgentBusCredentialStore().isPersonalAgent({ type: 'agent', kind, sessionId: id })
        ? undefined : detail.promptProfile,
      skills: detail.skills?.length ? detail.skills : undefined,
    });
    let created;
    const dropped = [];
    try {
      created = await createInteractiveSession({ ...base, ...selection });
    } catch (error) {
      const code = String(error.code || error.payload?.code || '');
      // A session that has RKB never continues silently without it.
      if (!HANDOFF_DROPPABLE_ERROR.test(code) || !Object.keys(selection).length || sourceServerIds?.some(isRkbServer)) throw error;
      dropped.push({ selection, reason: error.message, code });
      created = await createInteractiveSession(base);
    }
    const handoffTo = { sessionId: created.id, kind: created.backendType, provider: created.provider, model: input.model || '' };
    let linkError = null;
    await request(`${sessionBasePath(kind)}/${encodeURIComponent(id)}`, { method: 'PUT', body: { handoffTo } })
      .catch((error) => { linkError = error.message; });
    return { ...created, handoffFrom, handoffTo, dropped, ...(linkError ? { linkError } : {}), handoffPromptChars: initialPrompt.length };
  }

  return {
    listProviders,
    listMcpServers,
    listPromptProfiles,
    listLaunchSkills,
    createInteractiveSession,
    handoffSession,
    makeSessionChattable,
    createInteractiveSessionIdempotent,
    runOneOffTask,
  };
}

export async function agentInterfacePlugin(app, opts = {}) {
  const requestImpl = buildInProcessFastifyRequest({
    app,
    buildHeaders: () => buildInternalBypassHeaders(),
  });

  const idempotencyStore = opts.idempotencyStore || buildAgentSessionIdempotencyStore({ env: opts.env || process.env });
  const api = buildAgentInterface({
    requestImpl,
    getPreferences: opts.getPreferences || getAgentProviderPreferences,
    idempotencyStore,
    idempotencyTtlMs: opts.idempotencyTtlMs || config.agentInterface.sessionIdempotencyTtlMs,
    now: opts.now || (() => Date.now()),
    sessionExistsImpl: opts.sessionExistsImpl,
    worktreeCreator: opts.worktreeCreator,
    worktreeBaseDir: opts.worktreeBaseDir || config.agentInterface.worktreeBaseDir,
    machineWorktree: (machine, body) => app.machineWorktree(machine, body),
  });

  app.addHook('onClose', async () => {
    if (typeof idempotencyStore.close === 'function') await idempotencyStore.close();
  });

  app.get('/api/agents/providers', async () => api.listProviders());
  app.get('/api/agents/mcp-servers', async () => api.listMcpServers());
  app.get('/api/agents/prompt-profiles', async () => api.listPromptProfiles());
  app.get('/api/agents/skills', async () => api.listLaunchSkills());

  app.get('/api/agents/personal', () => ({ sessions: getAgentBusCredentialStore().personalAgents() }));

  app.post('/api/agents/sessions', async (req, reply) => {
    try {
      return await api.createInteractiveSessionIdempotent({
        ...(req.body || {}),
        _serverAuthContext: req.duenoAuth || null,
      });
    } catch (error) {
      return reply.code(error.statusCode || 500).send({
        error: error.message,
        code: error.code || error.payload?.code || null,
      });
    }
  });

  app.post('/api/agents/sessions/:id/handoff', async (req, reply) => {
    try {
      return await api.handoffSession(req.params.id, { ...(req.body || {}), _serverAuthContext: req.duenoAuth || null });
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ error: error.message, code: error.code || error.payload?.code || null });
    }
  });

  app.post('/api/agents/sessions/:id/remote-control', async (req, reply) => {
    try {
      return await api.makeSessionChattable(req.params.id, { _serverAuthContext: req.duenoAuth || null });
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ error: error.message, code: error.code || error.payload?.code || null });
    }
  });

  app.post('/api/agents/rkb-project', async (req, reply) => {
    try {
      const auth = req.duenoAuth;
      if (!auth?.authenticated) throw rkbError('mcp_forbidden', 'RKB project setup requires an authenticated credential', 403);
      if (app.isRemoteSession?.(auth.principal)) throw rkbError('mcp_machine_unsupported', 'RKB runs only on the hub, not for sessions on another machine', 400);
      return await ensureRkbProject(req.body?.workDir, { coordinatorPolicy: auth.coordinatorPolicy });
    } catch (error) {
      return reply.code(error.statusCode || 500).send({ error: error.message, code: error.code || null, reason: error.reason });
    }
  });

  app.post('/api/agents/tasks', async (req, reply) => {
    try {
      return await api.runOneOffTask(req.body || {});
    } catch (error) {
      return reply.code(error.statusCode || 500).send({
        error: error.message,
        code: error.code || error.payload?.code || null,
        execution: error.taskExecution || null,
      });
    }
  });
}
