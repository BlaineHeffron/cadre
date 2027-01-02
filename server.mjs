import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyRateLimit from '@fastify/rate-limit';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { assertDistinctAuthSecrets, config, loadTlsOptions } from './config.mjs';
import { authPlugin, buildInternalBypassHeaders, evaluateInternalBypass, InternalQuietLogController, trustProxyHop, verifyBrowserSessionRequest, verifyToken } from './modules/platform/auth.mjs';
import { summarizeReadiness } from './modules/ops/health-controls.mjs';
import { createDependencyHealthProbe } from './modules/ops/dependency-health.mjs';
import { WsManager } from './modules/platform/ws-manager.mjs';
import { tmuxPlugin } from './modules/platform/tmux.mjs';
import { threatPlugin } from './modules/platform/threat.mjs';
import { filesPlugin } from './modules/platform/files.mjs';
import { skillsPlugin } from './modules/integrations/skills.mjs';
import { claudeSessionsPlugin } from './modules/sessions/claude-sessions.mjs';
import { routeRemoteSessionCommands } from './modules/sessions/index.mjs';
import { codexSessionsPlugin } from './modules/sessions/codex-sessions.mjs';
import { createCodexAppServerSessionProvider } from './modules/sessions/codex-app-server-sessions.mjs';
import { getPiProviderHealth, piSessionsPlugin } from './modules/sessions/pi-sessions.mjs';
import { agySessionsPlugin } from './modules/sessions/agy-sessions.mjs';
import { deepseekSessionsPlugin, getDeepSeekProviderHealth } from './modules/sessions/deepseek-sessions.mjs';
import { coordinatorsPlugin } from './modules/agent/coordinators.mjs';
import { agentInterfacePlugin } from './modules/agent/interface.mjs';
import { onAgentSessionDeleted } from './modules/agent/session-delete-events.mjs';
import agentBrowserPlugin from './modules/sessions/agent-browser.mjs';
import { agentBusPlugin } from './modules/agent-bus/index.mjs';
import { getOpsMetricsRegistry, opsLogMethod, opsObservabilityPlugin } from './modules/ops/observability.mjs';
import { commandCenterAIPlugin, onHumanQueueChange } from './modules/integrations/command-center-ai.mjs';
import { JOB_PROVIDER_KEYS, agentProviderPreferencesPlugin } from './modules/agent/provider-preferences.mjs';
import { exec } from './lib/exec.mjs';
import { fleetPlugin } from './modules/fleet/index.mjs';
import { githubAgentsPlugin } from './modules/integrations/github-agents-plugin.mjs';
import { buildGithubAgentRepoStore } from './modules/integrations/github-agents.mjs';
import { cloudSessionsPlugin } from './modules/integrations/cloud-sessions-plugin.mjs';
import { scheduledAgentsPlugin } from './modules/integrations/scheduled-agents-plugin.mjs';
import { buildScheduledAgentStore, closeSessionVia, listEnabledAgentBackendKinds, lookupSessionStateVia } from './modules/integrations/scheduled-agents.mjs';
import { audioPlugin, stopTranscriber, transcribeClip } from './modules/audio/index.mjs';
import { quickCapturePlugin } from './modules/integrations/quick-capture.mjs';
import { pushPlugin } from './modules/platform/push.mjs';
import { startCompletionWebhook } from './modules/platform/completion-webhook.mjs';
import { researchWorkbenchPlugin } from './modules/integrations/research-workbench.mjs';
import { buildSessionDeliveryAuditStore, sessionDeliveryAuditPlugin } from './modules/sessions/delivery-audit.mjs';
import { buildMonitorMcpServer } from './modules/platform/monitor-mcp.mjs';
import { startAgentBusMcpHttpServer } from './modules/agent-bus/mcp-http.mjs';
import { getAgentBusCredentialStore } from './modules/agent-bus/mcp-auth.mjs';
import { runtimeStatePath } from './modules/ops/runtime-state.mjs';
import { assertWorkerHost, LOG_REDACT, machinesPlugin, machineState, relayBinding } from './modules/machines/index.mjs';
import {
  buildInProcessAgentBusMcpServer,
  buildInProcessFastifyRequest,
} from './modules/agent-bus/in-process-mcp.mjs';
import { createBusinessOsMcpProxy } from './modules/integrations/businessos-mcp.mjs';
import { createRemoteMcpProxy } from './modules/integrations/mcp-remote-credentials.mjs';
import { mcpOauthPlugin } from './modules/integrations/mcp-oauth-plugin.mjs';
import { collectReplayEligibleDeliveriesFromState } from './modules/agent-bus/replay-eligible.mjs';
import {
  assertCoordinatorPath,
  scheduledCoordinatorLaunchAuthContext,
} from './modules/agent-bus/coordinator-policy.mjs';
import { buildTelegramSender } from './modules/telegram/sender.mjs';
import { speechSynthesisAvailable, stopSpeechEngine, warmSpeechEngine } from './modules/telegram/tts.mjs';
import { buildTelegramBridgeLoop } from './modules/telegram/bridge-loop.mjs';
import { buildSentStore, TelegramRelayLoop } from './modules/telegram/relay.mjs';
import { buildBindingStore } from './modules/telegram/binding.mjs';
import { BusThreadIndex, busThreadParticipantKey } from './modules/telegram/bus-threads.mjs';
import {
  shouldEnableTelegramBridge,
  shouldStartAgentBusMcpHttp,
  shouldSuppressSideEffectLoops,
} from './modules/platform/side-effect-loops.mjs';
import {
  applyRevalidatedCacheHeader,
  isProtectedRoutePath,
  isRevalidatedStaticAsset,
} from './modules/platform/static-cache.mjs';

let tlsOpts = null;
try {
  tlsOpts = loadTlsOptions();
} catch (err) {
  console.error(`Server bootstrap failed during TLS setup: ${err.message}`);
  process.exit(1);
}
try {
  assertDistinctAuthSecrets();
} catch (err) {
  console.error(`Server bootstrap failed during auth setup: ${err.message}`);
  process.exit(1);
}

const isWorker = config.role === 'worker';
if (isWorker) {
  try {
    assertWorkerHost(config.host);
    const telegramConfig = (() => { try { return readFileSync(join(homedir(), '.claude/telegram/config.env'), 'utf8'); } catch { return ''; } })();
    if (/^TELEGRAM_BOT_TOKEN=\S/m.test(telegramConfig)) throw new Error('a worker must not hold a Telegram bot token; only the hub runs the bot');
  } catch (err) {
    console.error(`Server bootstrap failed in worker mode: ${err.message}`);
    process.exit(1);
  }
}
const machines = machineState(runtimeStatePath('machines'));

const sideEffectLoopsSuppressed = shouldSuppressSideEffectLoops({ port: config.port });
if (sideEffectLoopsSuppressed) {
  config.githubAgents.enabled = false;
  config.scheduledAgents.enabled = false;
  config.telegramRelay.enabled = false;
}

const app = Fastify({
  logger: { level: config.logLevel, hooks: { logMethod: opsLogMethod }, redact: LOG_REDACT },
  logController: new InternalQuietLogController(),
  bodyLimit: 12 * 1024 * 1024,
  // agentBusPlugin loads a large state file at startup and can exceed Fastify's 10s default.
  pluginTimeout: 180_000,
  trustProxy: trustProxyHop,
  ...(tlsOpts ? { https: tlsOpts } : {}),
});
if (sideEffectLoopsSuppressed) {
  app.log.warn('Side-effect loops disabled for non-service/test server; set CADRE_ALLOW_SIDE_EFFECTS=1 to override');
}

// Rate limiting — applies to ALL clients (no allowList bypass)
await app.register(fastifyRateLimit, {
  max: 200,
  timeWindow: '1 minute',
  allowList: (request) => {
    if (evaluateInternalBypass(request).allowed) return true;
    if (verifyBrowserSessionRequest(request)) return true;
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
    return verifyToken(authHeader.slice(7)) || Boolean(isWorker && machines.verifyPeer(authHeader.slice(7)));
  },
});

// WebSocket support
await app.register(fastifyWebsocket);

// Auth
await app.register(authPlugin, isWorker ? { workerMachines: machines } : {});
// The machine supervisors are the hub's one machine loop, gated by the side-effect switch like every other loop.
await app.register(machinesPlugin, { role: config.role, store: machines, credentialStore: getAgentBusCredentialStore(), hubMcpUrl: config.machines.hubMcpUrl,
  supervise: !sideEffectLoopsSuppressed, routeCommands: routeRemoteSessionCommands, wsManager: { broadcast: (...args) => wsManager.broadcast(...args) } });
await app.register(agentProviderPreferencesPlugin, {
  graderDefaults: { sampleRate: config.githubAgents.graderSampleRate, model: config.githubAgents.graderModel },
  jobDefaults: Object.fromEntries(JOB_PROVIDER_KEYS.map((job) => [job, { provider: config[job].provider, model: config[job].model }])),
  ...(sideEffectLoopsSuppressed ? {} : { exec }),
});

// WebSocket manager (must be after websocket plugin)
const wsManager = new WsManager(app);
const sessionDeliveryAuditStore = buildSessionDeliveryAuditStore();

// Tmux integration
await app.register(tmuxPlugin, { wsManager });

// Threat detection
await app.register(threatPlugin, { wsManager, sideEffectLoopsSuppressed });

// File browser
await app.register(filesPlugin);

// Skills registry
await app.register(skillsPlugin);

// The session plugins keep this object to report failures to the agent bus, registered below.
app.decorate('agentBusLifecycle', {});

// Claude Code sessions
await app.register(claudeSessionsPlugin, { wsManager, sessionDeliveryAuditStore });

// Codex sessions
await app.register(codexSessionsPlugin, { wsManager, sessionDeliveryAuditStore });

// Explicit task provider; ordinary Codex sessions continue using tmux.
const codexAppServer = await createCodexAppServerSessionProvider({
  logger: app.log, deliveryAuditStore: sessionDeliveryAuditStore,
});
app.addHook('onClose', () => codexAppServer.close());

// Pi coding-agent sessions (multi-provider, non-Anthropic models)
await app.register(piSessionsPlugin, { wsManager, sessionDeliveryAuditStore });

// Google Antigravity CLI sessions (interactive `agy` in tmux; enabled when the binary is installed)
await app.register(agySessionsPlugin, { wsManager, sessionDeliveryAuditStore });

// DeepSeek Harness sessions (ACP JSON-RPC over stdio; no tmux transport)
await app.register(deepseekSessionsPlugin, { wsManager, sessionDeliveryAuditStore });

// Direct session delivery audit
await app.register(sessionDeliveryAuditPlugin, { store: sessionDeliveryAuditStore });

// Opt-in per-session browser
await app.register(agentBrowserPlugin);

// Unified agent interface for provider selection and one-off execution
await app.register(agentInterfacePlugin);

// Local Zotero/Nodus research bridge. Dedicated auth; Codex-only fixed profile.
await app.register(researchWorkbenchPlugin, { wsManager });

// Agent collaboration bus
await app.register(agentBusPlugin, { wsManager, sessionDeliveryAuditStore });

await app.register(opsObservabilityPlugin);

// Command center AI (persistent overseer session)
await app.register(commandCenterAIPlugin, { wsManager });
await app.register(coordinatorsPlugin);

// BusinessOS fleet monitoring
await app.register(fleetPlugin, { wsManager });

const githubAgentRepoStore = buildGithubAgentRepoStore({ defaultAutoReviewEnabled: config.githubAgents.autoReviewEnabled });
const scheduledAgentStore = buildScheduledAgentStore({ env: process.env });

// The commit this process runs, read before a later deploy can move the checkout.
const deployedSha = (await exec('git', ['-C', import.meta.dirname, 'rev-parse', 'HEAD'])).stdout.trim();

// Scheduled recurring agents
await app.register(scheduledAgentsPlugin, {
  store: scheduledAgentStore,
  config: config.scheduledAgents,
  rootConfig: config,
  sessionLauncher: launchScheduledAgentSession,
  lookupSessionState: lookupScheduledAgentSessionState,
  closeSession: closeScheduledAgentSession,
  listLedger: () => githubAgentRepoStore.listLedger(1000),
  request: (...args) => internalRequest(...args),
  listGithubRepos: () => githubAgentRepoStore.listRepos(),
  deployedSha: () => deployedSha,
});

// GitHub PR/issue listener agents
await app.register(githubAgentsPlugin, { wsManager, repoStore: githubAgentRepoStore });

// Claude Code cloud sessions: owners, the 60 s state watcher (a side-effect loop) and room attach
await app.register(cloudSessionsPlugin, {
  wsManager,
  pollEnabled: !sideEffectLoopsSuppressed,
  watchPr: (watch, owner) => githubAgentRepoStore.putWatch(watch, owner),
});

// Audio recording transcript/summary evidence ingestion
await app.register(audioPlugin, { wsManager });

// Phone-friendly quick capture notes
await app.register(quickCapturePlugin);

// Web Push alerts for installed PWAs; sending is a side effect.
await app.register(pushPlugin, { sendEnabled: !sideEffectLoopsSuppressed });
const stopCompletionWebhook = startCompletionWebhook({ enabled: !sideEffectLoopsSuppressed, log: app.log });
app.addHook('onClose', async () => stopCompletionWebhook());

await app.register(mcpOauthPlugin);

app.addHook('onSend', async (request, reply, payload) => {
  const { pathname } = new URL(request.raw.url || '/', 'http://localhost');
  if (isRevalidatedStaticAsset(pathname)) {
    reply.header('Cache-Control', 'no-cache, must-revalidate');
  }
  return payload;
});

// Static files
await app.register(fastifyStatic, {
  root: resolve('node_modules'),
  prefix: '/vendor/npm/',
  decorateReply: false,
  setHeaders(res, path) {
    applyRevalidatedCacheHeader(res, path);
  },
});

await app.register(fastifyStatic, {
  root: resolve('public'),
  prefix: '/',
  setHeaders(res, path) {
    // Prevent aggressive caching of JS modules and HTML so updates are seen immediately
    applyRevalidatedCacheHeader(res, path);
  },
});

// SPA fallback for deep links (e.g. /claude/:id, /tmux/pane/:target)
app.setNotFoundHandler((request, reply) => {
  const method = request.raw.method || 'GET';
  const rawUrl = request.raw.url || '/';
  const { pathname } = new URL(rawUrl, 'http://localhost');

  // Preserve API/WS and non-GET behavior as real 404s.
  if (isProtectedRoutePath(rawUrl) || (method !== 'GET' && method !== 'HEAD')) {
    return reply.code(404).send({ error: 'Not Found' });
  }

  // Missing static assets should stay 404, not index fallback.
  const staticExt = /\.(?:mjs|js|css|map|json|svg|png|jpg|jpeg|gif|webp|ico|txt|xml|woff|woff2|ttf|eot)$/i;
  if (staticExt.test(pathname)) {
    return reply.code(404).send({ error: 'Not Found' });
  }

  return reply.type('text/html').sendFile('index.html');
});

async function runInternalProbe(url) {
  const response = await app.inject({
    method: 'GET',
    url,
    headers: {
      accept: 'application/json',
      ...buildInternalBypassHeaders(),
    },
  });
  let payload = null;
  try {
    payload = response.body ? JSON.parse(response.body) : null;
  } catch {
    payload = null;
  }
  return { statusCode: response.statusCode, payload };
}

const internalRequest = buildInProcessFastifyRequest({ app, buildHeaders: buildInternalBypassHeaders });

let inProcessMonitorMcp = null;

function getInProcessMonitorMcpServer() {
  if (!inProcessMonitorMcp) {
    inProcessMonitorMcp = buildMonitorMcpServer({ requestImpl: internalRequest });
  }
  return inProcessMonitorMcp;
}

async function launchScheduledAgentSession({
  type,
  prompt,
  targetSession,
  workDir,
  provider,
  model,
  displayName,
  parentThreadId,
  taskId,
  trustedCoordinatorMetadata,
  mcpProfile,
  mcpServers,
  promptProfile,
} = {}) {
  if (type === 'inject') {
    await internalRequest(`/api/${encodeURIComponent(targetSession.kind)}/sessions/${encodeURIComponent(targetSession.sessionId)}/input`, {
      method: 'POST',
      body: { text: prompt, enter: true, source: 'scheduled_loop' },
    });
    return { id: targetSession.sessionId };
  }
  const authContext = trustedCoordinatorMetadata
    ? scheduledCoordinatorLaunchAuthContext(trustedCoordinatorMetadata, { scheduleId: taskId, workDir })
    : null;
  if (authContext) {
    await assertCoordinatorPath(authContext.coordinatorPolicy, workDir, 'scheduled workDir');
  }
  return getInProcessMonitorMcpServer().handleToolCall('spawn_session', {
    provider,
    workDir,
    displayName,
    ...(model ? { model } : {}),
    initialPrompt: prompt,
    ...(parentThreadId ? { parentThreadId } : {}),
    mcpProfile,
    mcpServers,
    promptProfile,
  }, authContext ? { authContext } : null);
}

function lookupScheduledAgentSessionState(sessionId, targetKind = '') {
  return lookupSessionStateVia(internalRequest, sessionId, targetKind);
}

function closeScheduledAgentSession(entry) {
  return closeSessionVia(internalRequest, (id) => getInProcessMonitorMcpServer().handleToolCall('monitor_terminate_session', { session_id: id }), entry);
}

const telegramBusThreads = new BusThreadIndex();

async function listTelegramBusThreadsBySession() {
  const payload = await internalRequest('/api/agent-bus/state?messageLimit=0&deliveryLimit=0')
    .catch((error) => {
      app.log.warn(`telegram bus thread discovery failed: ${error.message || error}`);
      return null;
    });
  // A transient bus failure must not flip sessions back to session-scoped
  // topics, so reuse the last successful mapping.
  if (!payload) return telegramBusThreads.current();
  return telegramBusThreads.update(payload);
}

async function listTelegramSessions() {
  const output = [];
  const busThreads = await listTelegramBusThreadsBySession();
  for (const kind of await listEnabledAgentBackendKinds(internalRequest)) {
    const payload = await internalRequest(`/api/${kind}/sessions?includeReadOnly=true`).catch((error) => {
      app.log.warn(`telegram session discovery ${kind} failed: ${error.message || error}`);
      return null;
    });
    const sessions = Array.isArray(payload?.sessions) ? payload.sessions : [];
    for (const session of sessions) {
      if (!session?.id || !session?.workDir) continue;
      const busThread = busThreads.get(busThreadParticipantKey(kind, session.id)) || null;
      output.push({
        id: session.id,
        tmuxSession: session.tmuxSession || '',
        workDir: session.workDir,
        runtime: kind,
        state: session.state || null,
        name: session.displayName || session.name || '',
        created: Number(session.created || 0),
        cliSessionId: session.cliSessionId || '',
        ...(session.launchError ? { launchError: session.launchError } : {}),
        busThreadId: busThread?.id || '',
        busThreadTitle: busThread?.title || '',
        ...(session.machine ? { machine: session.machine } : {}),
      });
    }
  }
  return output;
}

async function getStorageHealth() {
  try {
    const response = await runInternalProbe('/api/agent-bus/state?status=open&messageLimit=0&deliveryLimit=0');
    if (response.statusCode >= 400) {
      return {
        status: 'failed',
        detail: `agent_bus_state_${response.statusCode}`,
        data: response.payload,
      };
    }
    return {
      status: 'ok',
      detail: 'agent_bus_store_ready',
    };
  } catch (error) {
    return {
      status: 'failed',
      detail: error.message || 'storage_probe_failed',
    };
  }
}

const getDependencyHealth = createDependencyHealthProbe();

async function getReadinessReport() {
  const [storage, agentBusMcp, piProvider, deepseekProvider, dependencies] = await Promise.all([
    getStorageHealth(),
    getAgentBusMcpHealth().then((health) => {
      const detail = health.enabled === false
        ? 'mcp_http_disabled'
        : (health.ok ? 'mcp_http_ready' : (health.error || 'mcp_http_unreachable'));
      return {
        status: health.ok ? 'ok' : 'degraded',
        detail,
        data: health,
      };
    }),
    getPiProviderHealth(),
    Promise.resolve(getDeepSeekProviderHealth()).then((health) => ({
      status: 'ok',
      detail: health.ok ? 'deepseek_acp_ready' : `deepseek_optional_${health.detail || 'unavailable'}`,
      data: health,
    })),
    getDependencyHealth(),
  ]);
  return summarizeReadiness({
    warnings: getOpsMetricsRegistry().warningHealth(),
    storage,
    agentBusMcp,
    piProvider,
    deepseekProvider,
    dependencies,
  });
}

function sumCounter(metrics, name, predicate = null) {
  return (metrics?.counters || [])
    .filter((item) => item?.name === name)
    .filter((item) => (typeof predicate === 'function' ? predicate(item) : true))
    .reduce((sum, item) => sum + Number(item?.value || 0), 0);
}

function gaugeValue(metrics, name) {
  const gauge = (metrics?.gauges || []).find((item) => item?.name === name);
  const value = gauge?.value;
  return typeof value === 'number' ? value : null;
}

function buildOpsHighlights({ readiness, agentBus, controls }) {
  const highlights = [];
  const replayEligibleCount = Number(agentBus?.replayEligibleCount || 0);
  const activeKillSwitches = Array.isArray(controls?.killSwitchesActive) ? controls.killSwitchesActive.length : 0;

  if (readiness?.ready === false || readiness?.status === 'failed') {
    highlights.push({
      key: 'readiness',
      severity: 'p0',
      message: readiness?.summary || 'Readiness checks are failing.',
    });
  } else if (readiness?.status === 'degraded') {
    highlights.push({
      key: 'readiness',
      severity: 'p1',
      message: readiness?.summary || 'Readiness is degraded.',
    });
  }

  if (replayEligibleCount > 0) {
    highlights.push({
      key: 'agent_bus_replay',
      severity: 'p1',
      message: `${replayEligibleCount} agent-bus deliveries are eligible for replay.`,
    });
  }

  if (activeKillSwitches > 0) {
    highlights.push({
      key: 'kill_switches',
      severity: 'p1',
      message: `${activeKillSwitches} production-control kill switches are active.`,
    });
  }

  return highlights;
}

app.get('/api/health/live', async () => ({
  status: 'ok',
  uptime: process.uptime(),
}));

app.get('/api/health/ready', async (_req, reply) => {
  const readiness = await getReadinessReport();
  if (!readiness.ready) reply.code(503);
  return readiness;
});

// Compatibility endpoint
app.get('/api/health', async () => ({ status: 'ok' }));

app.get('/api/ops/summary', async () => {
  const [readiness, metrics, agentBusState, opsStatus, controlEvents] = await Promise.all([
    getReadinessReport(),
    runInternalProbe('/api/ops/metrics').then((response) => response.payload).catch(() => null),
    runInternalProbe('/api/agent-bus/state?status=open&includeMessages=false&messageLimit=0&deliveryLimit=20')
      .then((response) => response.payload)
      .catch(() => null),
    runInternalProbe('/api/ops/status').then((response) => response.payload).catch(() => null),
    runInternalProbe('/api/ops/events?limit=10&sinceHours=24').then((response) => response.payload).catch(() => null),
  ]);
  const replayEligibleDeliveries = collectReplayEligibleDeliveriesFromState(agentBusState, { limit: 10 });
  const agentBus = {
    openThreadCount: Number(agentBusState?.threadCount || 0),
    replayEligibleCount: replayEligibleDeliveries.length,
    replayEligibleDeliveries,
  };

  return {
    readiness,
    controls: opsStatus?.controls || null,
    controlAudit: opsStatus?.controlAudit || null,
    metrics,
    agentBus,
    controlEvents,
    highlights: buildOpsHighlights({
      readiness,
      agentBus,
      controls: opsStatus?.controls || null,
    }),
  };
});

// Telegram bridge sidecar
let telegramBridge = null;
let telegramBridgeRestartTimer = null;
let telegramBridgeEnabled = shouldEnableTelegramBridge({ sideEffectLoopsSuppressed });
const agentBusMcpHttpEnabled = shouldStartAgentBusMcpHttp({ sideEffectLoopsSuppressed });
let agentBusMcpHttpServer = null;
let tailnetMcpHttpServer = null;
let telegramRelayLoop = null;

async function getAgentBusMcpHealth() {
  const url = `http://${config.agentBusMcpHttp.host}:${config.agentBusMcpHttp.port}${config.agentBusMcpHttp.path}`;

  if (!agentBusMcpHttpEnabled) {
    return {
      ok: true,
      enabled: false,
      listening: false,
      reachable: false,
      url,
      reason: 'side_effect_loops_suppressed',
    };
  }

  const listening = Boolean(agentBusMcpHttpServer?.listening);

  if (!listening) {
    return {
      ok: false,
      enabled: true,
      listening: false,
      reachable: false,
      url,
      error: 'MCP HTTP listener is not running',
    };
  }

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(1500),
    });

    return {
      ok: response.ok,
      enabled: true,
      listening: true,
      reachable: response.ok,
      url,
      status: response.status,
    };
  } catch (err) {
    return {
      ok: false,
      enabled: true,
      listening: true,
      reachable: false,
      url,
      error: err.message || 'Failed to reach MCP HTTP listener',
    };
  }
}

app.get('/api/agent-bus/mcp-health', async () => getAgentBusMcpHealth());

function createInProcessAgentBusMcpServer() {
  // Build monitor MCP tools and inject them as extra tools into the agent-bus MCP server
  const monitorMcp = getInProcessMonitorMcpServer();

  return buildInProcessAgentBusMcpServer({ requestImpl: internalRequest, monitorMcp });
}

function clearTelegramBridgeRestartTimer() {
  if (!telegramBridgeRestartTimer) return;
  clearTimeout(telegramBridgeRestartTimer);
  telegramBridgeRestartTimer = null;
}

function scheduleTelegramBridgeRestart(delayMs = 5000) {
  if (sideEffectLoopsSuppressed) return false;
  if (!telegramBridgeEnabled || telegramBridge || telegramBridgeRestartTimer) return false;
  app.log.warn(`Telegram bridge will retry start in ${delayMs}ms`);
  telegramBridgeRestartTimer = setTimeout(() => {
    telegramBridgeRestartTimer = null;
    startTelegramBridge();
  }, delayMs);
  telegramBridgeRestartTimer.unref?.();
  return true;
}

// The bridge and the relay share one sender so its ping cooldown spans every Telegram message.
let sharedTelegramSender = null;
function telegramSender() {
  sharedTelegramSender ||= buildTelegramSender({ stateDir: join(homedir(), '.claude/telegram'), logger: app.log, ttsAvailable: speechSynthesisAvailable });
  return sharedTelegramSender;
}

function startTelegramBridge() {
  if (sideEffectLoopsSuppressed) {
    telegramBridgeEnabled = false;
    return false;
  }
  if (telegramBridge) return false;
  clearTelegramBridgeRestartTimer();
  const stateDir = join(homedir(), '.claude/telegram');
  telegramBridge = buildTelegramBridgeLoop({
    stateDir,
    sender: telegramSender(),
    listSessions: listTelegramSessions,
    requestImpl: internalRequest,
    watchQueue: onHumanQueueChange,
    transcribe: transcribeClip,
    logger: app.log,
  });
  const started = telegramBridge.start();
  if (!started) {
    telegramBridge = null;
    return false;
  }
  warmSpeechEngine();
  app.log.info('Telegram bridge started in-process');
  return true;
}

// Closed rooms and deleted sessions say so in their Telegram topic while the bridge runs.
app.agentBusLifecycle.onRoomClosed = (thread) => void telegramBridge?.noticeTopicEnded(`thread:${thread.id}`);
onAgentSessionDeleted(({ sessionId }) => void telegramBridge?.noticeTopicEnded(`session:${sessionId}`));

function stopTelegramBridge() {
  if (!telegramBridge) return false;
  telegramBridge.stop();
  telegramBridge = null;
  return true;
}

// Telegram bridge API
app.get('/api/telegram/bridge', async () => ({
  enabled: telegramBridgeEnabled,
  running: Boolean(telegramBridge?.running),
  restartPending: telegramBridgeRestartTimer !== null,
  status: telegramBridge?.status?.() || null,
}));

app.post('/api/telegram/bridge/start', async (req, reply) => {
  if (sideEffectLoopsSuppressed) {
    telegramBridgeEnabled = false;
    return reply.code(403).send({ error: 'Side-effect loops are disabled' });
  }
  telegramBridgeEnabled = true;
  if (telegramBridge) return reply.code(409).send({ error: 'Bridge already running' });
  const ok = startTelegramBridge();
  if (!ok) return reply.code(500).send({ error: 'Failed to start bridge' });
  return { ok: true };
});

app.post('/api/telegram/bridge/stop', async () => {
  telegramBridgeEnabled = false;
  clearTelegramBridgeRestartTimer();
  stopTelegramBridge();
  return { ok: true };
});

function buildTelegramRelayLoop() {
  const stateDir = join(homedir(), '.claude/telegram');
  return new TelegramRelayLoop({
    config: config.telegramRelay,
    sender: telegramSender(),
    sentStore: buildSentStore({ stateDir }),
    bindingStore: buildBindingStore({ stateDir }),
    listSessions: listTelegramSessions,
    resolveBinding: relayBinding(internalRequest),
    onReply: (reply) => telegramBridge?.voiceReply(reply),
    logger: app.log,
  });
}

function startTelegramRelay() {
  if (!telegramRelayLoop) telegramRelayLoop = buildTelegramRelayLoop();
  return telegramRelayLoop.start();
}

app.get('/api/telegram/relay', async () => {
  if (!telegramRelayLoop) {
    return {
      enabled: Boolean(config.telegramRelay.enabled),
      running: false,
      lastTickAt: null,
      sessionsSeen: 0,
      terminalSessionsSeen: 0,
      orphanSessionsSeen: 0,
      unresolvedSessions: 0,
      pendingPartialBytes: 0,
      transcriptDeliveries: 0,
      transcriptBytesAdvanced: 0,
      lastError: null,
      lastErrorAt: null,
      errorCount: 0,
      lastSuccessAt: null,
    };
  }
  return telegramRelayLoop.status();
});

app.addHook('onClose', async () => {
  telegramRelayLoop?.stop();
});

// Graceful shutdown
async function shutdown() {
  app.log.info('Shutting down...');
  telegramBridgeEnabled = false;
  clearTelegramBridgeRestartTimer();
  stopTelegramBridge();
  telegramRelayLoop?.stop();
  stopSpeechEngine(); // Also lets a request waiting on the engine finish, so `close` is not held up.
  stopTranscriber();
  for (const server of [agentBusMcpHttpServer, tailnetMcpHttpServer].filter(Boolean)) {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  agentBusMcpHttpServer = null;
  tailnetMcpHttpServer = null;
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start
try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`Server listening on ${tlsOpts ? 'https' : 'http'}://${config.host}:${config.port}`);

  if (agentBusMcpHttpEnabled) {
    agentBusMcpHttpServer = startAgentBusMcpHttpServer({
      metaUrl: import.meta.url,
      host: config.agentBusMcpHttp.host,
      port: config.agentBusMcpHttp.port,
      path: config.agentBusMcpHttp.path,
      log: app.log,
      serverFactory: createInProcessAgentBusMcpServer(),
      businessOsMcpProxy: createBusinessOsMcpProxy({ log: app.log }),
      mcpServerProxy: createRemoteMcpProxy({ log: app.log }),
    });
    // Paired workers' sessions reach this through `tailscale serve`; it serves only /mcp and always needs a token.
    if (config.machines.tailnetMcpPort) {
      tailnetMcpHttpServer = startAgentBusMcpHttpServer({
        metaUrl: import.meta.url,
        host: '127.0.0.1',
        port: config.machines.tailnetMcpPort,
        path: config.agentBusMcpHttp.path,
        log: app.log,
        serverFactory: createInProcessAgentBusMcpServer(),
        requireCredential: true,
        machineRoutes: app.machineRoutes,
      });
    }
  } else {
    app.log.warn('Agent Bus MCP HTTP listener disabled by side-effect suppression');
  }

  // Start telegram bridge by default (disable with TELEGRAM_BRIDGE=0)
  if (telegramBridgeEnabled) {
    startTelegramBridge();
  }

  if (config.telegramRelay.enabled) {
    startTelegramRelay();
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

export { app, wsManager };
