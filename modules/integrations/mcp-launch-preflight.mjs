import { access, chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { setPersonalAgent } from '../platform/auth.mjs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { config } from '../../config.mjs';
import { runtimeStatePath } from '../ops/runtime-state.mjs';
import { shellQuote } from '../platform/shell-quote.mjs';
import { buildAgentBusMcpUrl } from '../platform/mcp-seed.mjs';
import { CODEX_APP_SERVER_ENV_ALLOWLIST } from '../agent/codex-app-server-transport.mjs';
import { AGY_CONNECT_INPUT } from '../agent/hook-events.mjs';
import {
  AGENT_BUS_AGENT_TOOL_SCOPES,
  AGENT_SPAWN_TOOL_SCOPES,
  getAgentBusCredentialStore,
} from '../agent-bus/mcp-auth.mjs';
import {
  assertCoordinatorPath,
  COORDINATOR_CONTROL_TOOL_SCOPES,
  normalizeCredentialCoordinatorPolicy,
  normalizeLoopRegistrationPolicy,
} from '../agent-bus/coordinator-policy.mjs';
import {
  buildBusinessOsCodexConfigArgs,
  clearBusinessOsMcpForSession,
  prepareBusinessOsMcpForSession,
} from './businessos-mcp.mjs';
import {
  PAPER_SEARCH_ENV_KEYS,
  PAPER_SEARCH_READ_TOOLS,
  RESEARCH_PLUGIN_REF,
  researchProfilePaths,
} from './research-profile.mjs';
import { isRkbServer, isTrustedPath, resolveRkbProject, rkbError, rkbMainCheckout, rkbServerForWorkDir, runRkbProvisioner } from './rkb-scope.mjs';
import { remoteMcpServer, remoteMcpStdioEnv } from './mcp-remote-servers.mjs';
import {
  clearRemoteMcpServersForSession,
  prepareRemoteMcpServer,
} from './mcp-remote-credentials.mjs';

const RESEARCH_IDS = new Set(['paper-search', 'zotero', 'nodus']);
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const STDIO_PROBE_TIMEOUT_MS = 30000;

export const FLEET_SUPERVISOR_MCP_CREDENTIAL_PROFILE = 'fleet-supervisor';
export const FLEET_SUPERVISOR_MCP_TOOL_SCOPES = Object.freeze([
  ...AGENT_BUS_AGENT_TOOL_SCOPES,
  'monitor_list_claude_sessions',
  'monitor_list_codex_sessions',
  'monitor_get_session_output',
  'monitor_send_to_session',
  'monitor_terminate_session',
  'monitor_list_threads',
  'monitor_add_human_queue_item',
  'monitor_list_human_queue',
]);

// Spawned agents get only the agent-bus tools. The operator's own launches, coordinators, and a launch that
// selects the dueno-full MCP profile keep every tool. A session launched before this rule has no stored
// mcpToolScope and keeps every tool on resume.
const FULL_TOOL_PROMPT_PROFILES = new Set(['coordinator', 'command-center', 'fleet-supervisor', 'personal-agent']);
export function launchMcpToolScope({ auth = null, promptProfile = '', mcpProfile = '', coordinatorPolicy = null } = {}) {
  const full = auth?.principal?.type === 'ui' || Boolean(coordinatorPolicy)
    || FULL_TOOL_PROMPT_PROFILES.has(String(promptProfile || '')) || mcpProfile === 'dueno-full';
  return full ? 'full' : 'bus';
}
export function mcpToolScopesFor(scope) {
  return scope === 'bus' ? AGENT_BUS_AGENT_TOOL_SCOPES : undefined;
}

function credentialProfileDefaults(profile, { backendType, sessionId } = {}) {
  if (profile === FLEET_SUPERVISOR_MCP_CREDENTIAL_PROFILE) {
    return {
      principal: { type: 'service', kind: FLEET_SUPERVISOR_MCP_CREDENTIAL_PROFILE, sessionId },
      threadAllowlist: ['*'],
      toolScopes: FLEET_SUPERVISOR_MCP_TOOL_SCOPES,
    };
  }
  if (profile && profile !== 'agent') {
    throw new TypeError(`Unknown MCP credential profile: ${profile}`);
  }
  return {
    principal: { type: 'agent', kind: backendType, sessionId },
    threadAllowlist: ['@member'],
    toolScopes: Object.freeze(['*', ...AGENT_BUS_AGENT_TOOL_SCOPES]),
  };
}

/**
 * Self-hosted endpoints can be configured but not running. Any HTTP answer
 * counts as up: MCP servers legitimately reject a bare GET. A streamable-HTTP
 * GET that stays open until the probe timeout also counts — Slack's local
 * server does that.
 */
async function endpointReachable(url, { fetchImpl = fetch } = {}) {
  try {
    await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json, text/event-stream' },
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    return true;
  } catch (error) {
    return error?.name === 'TimeoutError' || error?.name === 'AbortError';
  }
}

function text(value) {
  return String(value || '').trim();
}

// On a worker the hub minted the bus token; this store only hands it back, so nothing is minted there.
export const preIssuedCredentialStore = (token) => ({
  issue: async () => (token ? { token, credential: null } : null),
  revoke: async () => false,
  authenticate: async () => ({ ok: false }),
});

function assertLoopbackUrl(value) {
  const url = new URL(text(value));
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '::1', 'localhost'].includes(url.hostname)) {
    throw new TypeError('Cadre MCP bearer URL must be loopback HTTP(S)');
  }
  return url.href;
}

function toml(value) {
  return JSON.stringify(String(value || ''));
}

export function mcpClientConfigPath(backendType, sessionId) {
  return runtimeStatePath(`mcp_client_configs/${text(backendType)}-${text(sessionId)}.json`);
}

// agy reads MCP servers only from user or workspace config, so each session gets a private
// workspace (`--add-dir`) holding `.agents/mcp_config.json`; the repo and user config stay untouched.
// agy loads AGENTS.md from every workspace as an always-on rule.
const AGY_DUENO_RULE = `# Cadre
This session runs under Cadre. Cadre's tools (room_send, room_context, agent_dm, spawn_session and the rest) are on the MCP server \`dueno\`: call them with \`call_mcp_tool\` on server \`dueno\`. Never say they are unavailable without checking that server, and never call its HTTP endpoint or read mcp_config.json yourself.
`;
// Interactive agy leaves MCP tools out of a conversation's first turn, so the launch's first input
// (AGY_CONNECT_INPUT) is ended by this hook before any model call; the user's turns then have them.
const AGY_CONNECT_HOOK = {
  type: 'command',
  command: `grep -Eq '"lastUserInput": ?"${AGY_CONNECT_INPUT}"' && echo '${JSON.stringify({
    injectSteps: [{ errorMessage: { userMessage: 'Cadre tools connected' } }], terminationBehavior: 'terminate',
  })}' || echo {}`,
};
// Turn starts and ends go to Cadre's hook state like Claude's hooks: turn end, transcript path, returnResults.
const AGY_EVENT_HOOK = {
  type: 'command',
  command: `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL('../../scripts/agent-hooks/log-event.mjs', import.meta.url)))} --provider agy >/dev/null 2>&1; echo {}`,
};
const agyHooks = (connect) => `${JSON.stringify({
  ...(connect ? { 'cadre-connect': { PreInvocation: [AGY_CONNECT_HOOK] } } : {}),
  'cadre-events': { PreInvocation: [AGY_EVENT_HOOK], Stop: [AGY_EVENT_HOOK] },
}, null, 2)}\n`;

export function agyMcpWorkspacePath(sessionId) {
  return runtimeStatePath(`mcp_client_configs/agy-${text(sessionId)}`);
}

export function mcpClientCredentialPath(backendType, sessionId) {
  return runtimeStatePath(`mcp_client_configs/${text(backendType)}-${text(sessionId)}.token`);
}

export function mcpClientEnvPath(backendType, sessionId) {
  return runtimeStatePath(`mcp_client_configs/${text(backendType)}-${text(sessionId)}.env`);
}

function codexHttpServerArgs(id, url, { bearerTokenEnvVar = '' } = {}) {
  return [
    '-c', `mcp_servers.${id}.url=${toml(url)}`,
    '-c', `mcp_servers.${id}.enabled=true`,
    '-c', `mcp_servers.${id}.startup_timeout_sec=30`,
    '-c', `mcp_servers.${id}.tool_timeout_sec=60`,
    ...(bearerTokenEnvVar ? ['-c', `mcp_servers.${id}.bearer_token_env_var=${toml(bearerTokenEnvVar)}`] : []),
  ];
}

// Codex copies these from its own environment, so secret values never reach its argv.
function codexEnvVarsArgs(id, names) {
  return names.length ? ['-c', `mcp_servers.${id}.env_vars=[${names.map(toml).join(', ')}]`] : [];
}

function codexStdioServerArgs(id, command, args, env = {}, forwardedKeys = []) {
  const envEntries = Object.entries(env).filter(([key]) => !forwardedKeys.includes(key));
  return [
    '-c', `mcp_servers.${id}.command=${toml(command)}`,
    ...(args.length ? ['-c', `mcp_servers.${id}.args=[${args.map(toml).join(', ')}]`] : []),
    ...(envEntries.length
      ? ['-c', `mcp_servers.${id}.env={${envEntries.map(([key, value]) => `${key}=${toml(value)}`).join(', ')}}`]
      : []),
    ...codexEnvVarsArgs(id, Object.keys(env).filter((key) => forwardedKeys.includes(key))),
    '-c', `mcp_servers.${id}.enabled=true`,
    '-c', `mcp_servers.${id}.startup_timeout_sec=30`,
    '-c', `mcp_servers.${id}.tool_timeout_sec=60`,
  ];
}

function codexResearchServerArgs(id, paths, env) {
  if (id === 'zotero') {
    return [
      '-c', 'mcp_servers.zotero.command="node"',
      '-c', `mcp_servers.zotero.args=[${toml(paths.zotero)}]`,
      '-c', 'mcp_servers.zotero.enabled=true',
      '-c', 'mcp_servers.zotero.default_tools_approval_mode="writes"',
      '-c', 'mcp_servers.zotero.startup_timeout_sec=30',
      '-c', 'mcp_servers.zotero.tool_timeout_sec=60',
    ];
  }
  if (id === 'nodus') {
    return [
      '-c', 'mcp_servers.nodus.command="node"',
      '-c', `mcp_servers.nodus.args=[${toml(paths.nodus)}]`,
      '-c', `mcp_servers.nodus.env={NODUS_MCP_TOKEN_FILE=${toml(paths.nodusTokenFile)}}`,
      '-c', 'mcp_servers.nodus.enabled=true',
      '-c', 'mcp_servers.nodus.default_tools_approval_mode="writes"',
      '-c', 'mcp_servers.nodus.startup_timeout_sec=30',
      '-c', 'mcp_servers.nodus.tool_timeout_sec=60',
    ];
  }
  if (id === 'paper-search') {
    const args = [
      '-c', `mcp_servers.paper-search.command=${toml(paths.paperSearch)}`,
      '-c', 'mcp_servers.paper-search.enabled=true',
      '-c', 'mcp_servers.paper-search.default_tools_approval_mode="writes"',
      '-c', 'mcp_servers.paper-search.startup_timeout_sec=30',
      '-c', 'mcp_servers.paper-search.tool_timeout_sec=60',
      ...codexEnvVarsArgs('paper-search', Object.keys(env)),
    ];
    for (const tool of PAPER_SEARCH_READ_TOOLS) {
      args.push('-c', `mcp_servers.paper-search.tools.${tool}.approval_mode="approve"`);
    }
    return args;
  }
  return [];
}

function claudeResearchServer(id, paths, env) {
  if (id === 'zotero') return { command: 'node', args: [paths.zotero] };
  if (id === 'nodus') {
    return {
      command: 'node',
      args: [paths.nodus],
      env: { NODUS_MCP_TOKEN_FILE: paths.nodusTokenFile },
    };
  }
  if (id === 'paper-search') {
    return { command: paths.paperSearch, args: [], ...(Object.keys(env).length ? { env } : {}) };
  }
  return null;
}

export async function probeDuenoCredentialHandshake({
  url,
  token,
  fetchImpl = fetch,
} = {}) {
  const target = text(url);
  if (!target || !text(token)) {
    return { state: 'degraded', reasonCode: 'credential_unusable' };
  }
  try {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'dueno-mcp-preflight', version: '0.1.0' },
        },
      }),
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return { state: 'degraded', reasonCode: 'credential_unusable' };
    }
    if (!response.ok) return { state: 'degraded', reasonCode: 'handshake_failed' };
    const payload = await response.json().catch(() => null);
    if (payload?.error) return { state: 'degraded', reasonCode: 'handshake_failed' };
    return { state: 'ready' };
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { state: 'degraded', reasonCode: 'handshake_failed' };
    }
    return { state: 'degraded', reasonCode: 'endpoint_unreachable' };
  }
}

function stdioProbeEnv(serverEnv = {}) {
  const env = { ...serverEnv };
  for (const key of ['PATH', 'HOME']) {
    if (!env[key] && process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function probeCause(error) {
  const message = text(error?.message || error);
  return message.slice(0, 300);
}

async function stdioServerReady(command, args = [], env = {}) {
  const transport = new StdioClientTransport({
    command, args, env: stdioProbeEnv(env), stderr: 'pipe',
  });
  const client = new Client({ name: 'dueno-mcp-preflight', version: '1' });
  try {
    try {
      await client.connect(transport, { timeout: STDIO_PROBE_TIMEOUT_MS });
    } catch (error) {
      return { state: 'degraded', reasonCode: 'mcp_initialize_failed', cause: probeCause(error) };
    }
    try {
      const result = await client.listTools(undefined, { timeout: STDIO_PROBE_TIMEOUT_MS });
      return { state: 'ready', toolCount: result.tools.length };
    } catch (error) {
      return { state: 'degraded', reasonCode: 'mcp_tools_list_failed', cause: probeCause(error) };
    }
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

function handshakeRequiredOutsideTests() {
  return !process.env.NODE_TEST_CONTEXT;
}

function mcpLaunchError(message, code, cause) {
  const error = new Error(cause ? `${message}: ${cause}` : message);
  error.statusCode = 503;
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

/** Nearest package.json's dependencies are installed where Node would look for them; no server is started. */
async function nodeDependenciesResolve(entry) {
  for (let dir = dirname(entry); ; dir = dirname(dir)) {
    const pkg = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null);
    if (pkg) {
      const lookup = createRequire(entry).resolve.paths;
      const found = await Promise.all(Object.keys(pkg.dependencies || {}).map((dep) => Promise.any(
        (lookup(dep) || []).map((base) => access(join(base, dep, 'package.json'))),
      ).then(() => true, () => false)));
      return found.every(Boolean);
    }
    if (dirname(dir) === dir) return true;
  }
}

async function researchServerFailure(id, paths) {
  const files = { zotero: [paths.zotero], 'paper-search': [paths.paperSearch], nodus: [paths.nodus, paths.nodusTokenFile] }[id] || [];
  const checks = await Promise.all(files.map((path) => access(path).then(() => true, () => false)));
  if (!files.length || !checks.every(Boolean)) return 'health_check_failed';
  if (id !== 'paper-search' && !await nodeDependenciesResolve(files[0])) return 'dependencies_missing';
  return '';
}

async function writeClaudeConfig(sessionId, mcpServers, configPath = mcpClientConfigPath('claude', sessionId)) {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600).catch(() => {});
  return configPath;
}

async function writePiConfig(sessionId, mcpServers) {
  const configPath = mcpClientConfigPath('pi', sessionId);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600).catch(() => {});
  return configPath;
}

async function writePrivateFile(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
  return path;
}

export async function prepareAgentBusCredentialLaunch({
  backendType,
  sessionId,
  attemptGeneration = 1,
  threadAllowlist,
  serverAllowlist = ['dueno'],
  toolScopes,
  credentialProfile = 'agent',
  inheritSpawnScopes = true,
  coordinatorPolicy = null,
  loopRegistrationPolicy = null,
  credentialStore = getAgentBusCredentialStore(),
  rotation = false,
} = {}) {
  const profileDefaults = credentialProfileDefaults(credentialProfile, { backendType, sessionId });
  const normalizedCoordinatorPolicy = normalizeCredentialCoordinatorPolicy(coordinatorPolicy);
  const normalizedLoopRegistrationPolicy = normalizeLoopRegistrationPolicy(loopRegistrationPolicy);
  const baseToolScopes = toolScopes || profileDefaults.toolScopes;
  const resolvedToolScopes = [...new Set([
    ...baseToolScopes,
    ...(inheritSpawnScopes ? AGENT_SPAWN_TOOL_SCOPES : []),
    ...(normalizedCoordinatorPolicy ? COORDINATOR_CONTROL_TOOL_SCOPES : []),
  ])];
  // A new launch may reuse an id; only a resume keeps what the session was granted.
  if (!rotation) setPersonalAgent(profileDefaults.principal, false);
  const issued = await credentialStore.issue({
    principal: profileDefaults.principal,
    attemptGeneration,
    threadAllowlist: threadAllowlist || profileDefaults.threadAllowlist,
    serverAllowlist,
    toolScopes: resolvedToolScopes,
    coordinatorPolicy: normalizedCoordinatorPolicy,
    loopRegistrationPolicy: normalizedLoopRegistrationPolicy,
    reason: rotation ? 'rotate' : 'issue',
  });
  return issued ? { ...issued, credentialStore } : null;
}

export async function cleanupAgentBusCredentialLaunch({
  backendType,
  sessionId,
  credentialProfile = 'agent',
  credentialStore = getAgentBusCredentialStore(),
  reason = 'attempt_ended',
} = {}) {
  const profileDefaults = credentialProfileDefaults(credentialProfile, { backendType, sessionId });
  await Promise.all([
    rm(mcpClientCredentialPath(backendType, sessionId), { force: true }).catch(() => {}),
    credentialStore.revoke({
      principal: profileDefaults.principal,
      reason,
    }).catch(() => false),
  ]);
}

/** The RKB server for this workDir, once it has confirmed its scope. It issues and writes nothing, so Restart also runs it before its kill. */
export async function verifiedRkbServer(id, workDir, sourceConfig = config) {
  const server = await rkbServerForWorkDir(sourceConfig.rkb, workDir, { write: id === 'rkb-write' });
  const ready = await stdioServerReady(server.command, server.args, server.env);
  if (ready.state !== 'ready') {
    throw mcpLaunchError(id === 'rkb-write'
      ? 'RKB did not confirm write access to this project; its queue may be down, hold the project or allow only reads. Ask the operator to check the queue, or pick a read-only RKB profile'
      : 'The RKB adapter did not confirm access scoped to this project', 'rkb_scope_unverified');
  }
  return { ...server, toolCount: ready.toolCount };
}

/** Creates an RKB project for an unmapped repository. Only an explicit request may call this; a mapped repository is left as it is. */
export async function ensureRkbProject(workDir, { coordinatorPolicy = null, sourceConfig = config, timeoutMs = 90_000 } = {}) {
  const { rkb } = sourceConfig;
  if (!isTrustedPath(workDir)) throw rkbError('rkb_workdir_invalid', 'workDir must be an absolute path on the hub', 400);
  // The policy check trims its path, so what it approved must be the very path used here.
  const authorize = async (path, label) => {
    if (coordinatorPolicy && await assertCoordinatorPath(coordinatorPolicy, path, label) !== await realpath(path).catch(() => '')) {
      throw rkbError('mcp_forbidden', `${label} must be a canonical path`, 403);
    }
  };
  await authorize(workDir, 'workDir');
  if (!isTrustedPath(rkb.projectMapFile)) throw rkbError('rkb_not_configured', 'RKB needs an absolute CADRE_RKB_PROJECT_MAP_FILE');
  const mapped = await resolveRkbProject(rkb.projectMapFile, workDir).catch((error) => {
    if (error.code !== 'rkb_project_unmapped') throw error;
  });
  if (mapped) return { status: 'already_mapped' };
  const checkout = await rkbMainCheckout(workDir);
  await authorize(checkout, 'The main checkout of workDir');
  if (![rkb.provisionerPath, rkb.mcpPath].every(isTrustedPath)) {
    throw rkbError('rkb_setup_disabled', 'RKB project setup is off; ask the operator to set absolute CADRE_RKB_PROVISIONER_PATH and CADRE_RKB_MCP_PATH, or to map this repository');
  }
  await runRkbProvisioner(rkb, checkout, timeoutMs);
  await verifiedRkbServer('rkb-write', workDir, sourceConfig).catch(() => {
    throw rkbError('rkb_setup_unverified', 'RKB project setup ran, but its queue did not confirm write access for this repository; ask the operator to check it');
  });
  return { status: 'ready' };
}

/** Private boundary. Returned prepared material must never be persisted or exposed. */
export async function prepareMcpCapabilityLaunch({
  resolved,
  backendType,
  sessionId,
  workDir = '',
  sourceConfig = config,
  attemptGeneration = 1,
  threadAllowlist,
  serverAllowlist,
  toolScopes,
  credentialProfile = 'agent',
  inheritSpawnScopes = true,
  coordinatorPolicy = null,
  loopRegistrationPolicy = null,
  credentialStore = getAgentBusCredentialStore(),
  rotation = false,
  fetchImpl = fetch,
  requireLiveDuenoHandshake = handshakeRequiredOutsideTests(),
  duenoUrl = '',
  claudeConfigPath = '',
  duenoCredentialEnvVar = '',
  stdioEnv = process.env,
} = {}) {
  const serverIds = Array.isArray(resolved?.serverIds) ? resolved.serverIds : [];
  const preflight = {};
  const codexArgs = ['-c', 'mcp_servers={}'];
  const claudeServers = {};
  const piServers = {};
  const agyServers = {};
  const codexEnv = {};
  const paths = researchProfilePaths(sourceConfig.researchWorkbench || {});
  let businessOsPrepared = false;
  let remotePrepared = false;
  let busCredential = null;

  try {
    busCredential = await prepareAgentBusCredentialLaunch({
      backendType,
      sessionId,
      attemptGeneration,
      ...(serverAllowlist ? { serverAllowlist } : {}),
      threadAllowlist,
      toolScopes,
      credentialProfile,
      inheritSpawnScopes,
      coordinatorPolicy,
      loopRegistrationPolicy,
      credentialStore,
      rotation,
    });
    for (const id of serverIds) {
      if (id === 'dueno') {
        // A worker session dials its paired hub's MCP origin, never a caller-supplied URL.
        const configuredUrl = buildAgentBusMcpUrl(sourceConfig);
        const url = duenoUrl || (duenoCredentialEnvVar ? assertLoopbackUrl(configuredUrl) : configuredUrl);
        const authorization = busCredential?.token ? `Bearer ${busCredential.token}` : '';
        if (backendType === 'codex') codexArgs.push(...codexHttpServerArgs(id, url, {
          bearerTokenEnvVar: busCredential?.token ? 'DUENO_AGENT_BUS_TOKEN' : '',
        }));
        if (backendType === 'claude') claudeServers.dueno = {
          type: 'http', url,
          ...(authorization ? { headers: { Authorization: duenoCredentialEnvVar
            ? `Bearer \${${duenoCredentialEnvVar}}`
            : authorization } } : {}),
        };
        if (backendType === 'pi') piServers.dueno = {
          url,
          ...(authorization ? { headers: { Authorization: authorization } } : {}),
        };
        if (backendType === 'agy') agyServers.dueno = {
          serverUrl: url,
          ...(authorization ? { headers: { Authorization: authorization } } : {}),
        };
        const handshake = busCredential?.token
          ? await probeDuenoCredentialHandshake({
            url,
            token: busCredential.token,
            fetchImpl,
          })
          : { state: 'degraded', reasonCode: 'credential_unusable' };
        if (handshake.state !== 'ready') {
          const localAuth = busCredential?.token
            ? await credentialStore.authenticate(busCredential.token)
            : { ok: false };
          const allowLocalOnly = !requireLiveDuenoHandshake
            && handshake.reasonCode === 'endpoint_unreachable'
            && localAuth?.ok === true;
          if (!allowLocalOnly) {
            throw mcpLaunchError(
              'Issued Cadre credential is not usable by the live MCP endpoint',
              handshake.reasonCode === 'endpoint_unreachable'
                ? 'mcp_endpoint_unreachable'
                : 'mcp_credential_unusable',
            );
          }
        }
        preflight[id] = { state: 'ready' };
        continue;
      }

      if (id === 'businessos') {
        const descriptor = await prepareBusinessOsMcpForSession({
          input: { selectedMcpServers: ['businessos'] },
          backendType,
          sessionId,
          sourceConfig,
        });
        businessOsPrepared = true;
        if (backendType === 'codex') codexArgs.push(...buildBusinessOsCodexConfigArgs(descriptor));
        if (backendType === 'claude') claudeServers.businessos = { type: 'http', url: descriptor.url };
        if (backendType === 'pi') piServers.businessos = { url: descriptor.url };
        preflight[id] = { state: 'ready' };
        continue;
      }

      if (isRkbServer(id)) {
        const { command, args, env, toolCount } = await verifiedRkbServer(id, workDir, sourceConfig);
        if (backendType === 'codex') {
          codexArgs.push(...codexStdioServerArgs(id, command, args, env, Object.keys(env)),
            '-c', `mcp_servers.${id}.default_tools_approval_mode="writes"`);
          Object.assign(codexEnv, env);
        }
        if (backendType === 'claude') claudeServers[id] = { command, args, env };
        if (backendType === 'pi') piServers[id] = { command, args, env };
        preflight[id] = { state: 'ready', toolCount };
        continue;
      }

      if (RESEARCH_IDS.has(id)) {
        const required = id === 'nodus' ? ['nodus', 'nodusTokenFile'] : [id === 'paper-search' ? 'paperSearch' : id];
        const missing = required.find((key) => !paths[key]);
        if (missing) {
          const envKey = {
            zotero: 'RESEARCH_WORKBENCH_ZOTERO_MCP_PATH',
            nodus: 'RESEARCH_WORKBENCH_NODUS_MCP_PATH',
            paperSearch: 'RESEARCH_WORKBENCH_PAPER_SEARCH_PATH',
            nodusTokenFile: 'RESEARCH_WORKBENCH_NODUS_TOKEN_FILE',
          }[missing];
          preflight[id] = { state: 'degraded', reasonCode: `missing_${envKey}` };
          continue;
        }
        if (id === 'nodus' && preflight.zotero?.state !== 'ready') {
          preflight[id] = { state: 'degraded', reasonCode: 'dependency_unavailable' };
          continue;
        }
        const failure = await researchServerFailure(id, paths);
        if (failure) {
          preflight[id] = { state: 'degraded', reasonCode: failure };
          continue;
        }
        const serverEnv = id === 'paper-search'
          ? remoteMcpStdioEnv({ envKeys: PAPER_SEARCH_ENV_KEYS }, { env: stdioEnv })
          : {};
        if (backendType === 'codex') {
          codexArgs.push(...codexResearchServerArgs(id, paths, serverEnv));
          Object.assign(codexEnv, serverEnv);
        }
        if (backendType === 'claude') claudeServers[id] = claudeResearchServer(id, paths, serverEnv);
        if (backendType === 'pi') piServers[id] = claudeResearchServer(id, paths, serverEnv);
        preflight[id] = { state: 'ready' };
        continue;
      }

      const remote = remoteMcpServer(id, { sourceConfig });
      if (remote?.transport === 'stdio' && text(remote.command)) {
        const args = [...remote.args, ...(remote.appendWorkDir && text(workDir) ? [text(workDir)] : [])];
        const serverEnv = remoteMcpStdioEnv(remote, { env: stdioEnv, workDir });
        const hasEnv = Object.keys(serverEnv).length > 0;
        if (backendType === 'codex') {
          // A name Codex reads for itself (OPENAI_API_KEY) goes by name only when it already holds that value;
          // a differing DM_MCP_* alias stays inline so it never replaces Codex's own key.
          const forwardedKeys = remote.envKeys.filter((key) => serverEnv[key]
            && (!CODEX_APP_SERVER_ENV_ALLOWLIST.includes(key) || text(stdioEnv[key]) === serverEnv[key]));
          codexArgs.push(...codexStdioServerArgs(id, remote.command, args, serverEnv, forwardedKeys));
          for (const key of forwardedKeys) codexEnv[key] = serverEnv[key];
        }
        if (backendType === 'claude') claudeServers[id] = { command: remote.command, args, ...(hasEnv ? { env: serverEnv } : {}) };
        if (backendType === 'pi') piServers[id] = { command: remote.command, args, ...(hasEnv ? { env: serverEnv } : {}) };
        const stdioReady = await stdioServerReady(remote.command, args, serverEnv);
        if (stdioReady.state !== 'ready') {
          const operation = stdioReady.reasonCode === 'mcp_initialize_failed' ? 'initialize' : 'tools/list';
          throw mcpLaunchError(`MCP ${operation} failed for ${id}`, stdioReady.reasonCode, stdioReady.cause);
        }
        preflight[id] = { state: 'ready', toolCount: stdioReady.toolCount };
        continue;
      }
      if (remote?.transport === 'http') {
        if (remote.healthProbe && !await endpointReachable(remote.url)) {
          preflight[id] = { state: 'degraded', reasonCode: 'health_check_failed' };
          continue;
        }
        const prepared = await prepareRemoteMcpServer({ serverId: id, backendType, sessionId, sourceConfig });
        if (!prepared?.url) {
          preflight[id] = { state: 'degraded', reasonCode: prepared?.reasonCode || 'credential_unavailable' };
          continue;
        }
        remotePrepared = true;
        if (backendType === 'codex') codexArgs.push(...codexHttpServerArgs(id, prepared.url));
        if (backendType === 'claude') claudeServers[id] = { type: 'http', url: prepared.url };
        if (backendType === 'pi') piServers[id] = { url: prepared.url };
        preflight[id] = { state: 'ready' };
        continue;
      }

      const error = new Error(`No private MCP launch factory exists for ${id}`);
      error.statusCode = 400;
      error.code = 'mcp_server_unconfigured';
      throw error;
    }

    // The plugin bundles Zotero and Nodus, so paper-search runs without it beside RKB or in a papers-rkb profile.
    const papersOnly = ['papers-rkb', 'papers-rkb-write'].includes(resolved?.profileId) || serverIds.some(isRkbServer);
    if (backendType === 'codex' && serverIds.some((id) => RESEARCH_IDS.has(id) && !(papersOnly && id === 'paper-search'))) {
      const pluginRef = text(sourceConfig.researchWorkbench?.pluginRef || RESEARCH_PLUGIN_REF);
      codexArgs.unshift('-c', `plugins.${toml(pluginRef)}.enabled=true`);
    }

    const preparedClaudeConfigPath = backendType === 'claude'
      ? await writeClaudeConfig(sessionId, claudeServers, claudeConfigPath || undefined)
      : '';
    const piConfigPath = backendType === 'pi' && serverIds.length > 0
      ? await writePiConfig(sessionId, piServers)
      : '';
    // Every agy session gets the workspace for its event hooks; MCP config, rule and priming need dueno.
    const agyWorkspaceDir = backendType === 'agy'
      ? dirname(dirname(await writePrivateFile(join(agyMcpWorkspacePath(sessionId), '.agents', 'hooks.json'), agyHooks(Boolean(agyServers.dueno)))))
      : '';
    if (agyServers.dueno) {
      await writePrivateFile(join(agyWorkspaceDir, '.agents', 'mcp_config.json'), `${JSON.stringify({ mcpServers: agyServers }, null, 2)}\n`);
      await writePrivateFile(join(agyWorkspaceDir, 'AGENTS.md'), AGY_DUENO_RULE);
    }
    const credentialPath = backendType === 'codex' && serverIds.includes('dueno') && busCredential?.token
      ? await writePrivateFile(mcpClientCredentialPath(backendType, sessionId), `${String(busCredential.token)}\n`)
      : '';
    // NUL-delimited NAME=value records; the tmux pane exports them without echoing a value.
    const envPath = Object.keys(codexEnv).length
      ? await writePrivateFile(mcpClientEnvPath(backendType, sessionId),
        Object.entries(codexEnv).map(([key, value]) => `${key}=${value}\0`).join(''))
      : '';
    return {
      preflight,
      credentialToken: duenoCredentialEnvVar && serverIds.includes('dueno') ? busCredential?.token || '' : '',
      codexEnv,
      prepared: {
        codexArgs,
        claudeConfigPath: preparedClaudeConfigPath,
        piConfigPath,
        agyWorkspaceDir,
        agyConnect: Boolean(agyServers.dueno),
        piExtensionPath: backendType === 'pi' && piConfigPath
          ? resolve(dirname(fileURLToPath(import.meta.url)), 'pi-mcp-extension.mjs')
          : '',
        credentialPath,
        credentialEnvVar: credentialPath ? 'DUENO_AGENT_BUS_TOKEN' : '',
        envPath,
        credential: busCredential?.credential || null,
      },
    };
  } catch (error) {
    if (businessOsPrepared) {
      await clearBusinessOsMcpForSession({ backendType, sessionId, sourceConfig }).catch(() => {});
    }
    if (remotePrepared) {
      await clearRemoteMcpServersForSession({ backendType, sessionId, sourceConfig }).catch(() => {});
    }
    await rm(claudeConfigPath || mcpClientConfigPath(backendType, sessionId), { force: true }).catch(() => {});
    await rm(mcpClientEnvPath(backendType, sessionId), { force: true }).catch(() => {});
    await cleanupAgentBusCredentialLaunch({
      backendType, sessionId, credentialProfile, credentialStore, reason: 'launch_failed',
    });
    throw error;
  }
}

export async function cleanupMcpCapabilityLaunch({
  backendType,
  sessionId,
  credentialProfile = 'agent',
  sourceConfig = config,
  credentialStore = getAgentBusCredentialStore(),
  reason = 'attempt_ended',
  claudeConfigPath = '',
  serverIds = null,
} = {}) {
  const selected = Array.isArray(serverIds) ? serverIds : null;
  const remoteCredentialSelected = selected?.some((id) => {
    const server = remoteMcpServer(id, { sourceConfig });
    return server?.transport === 'http' && server.auth !== 'none';
  });
  await Promise.all([
    rm(claudeConfigPath || mcpClientConfigPath(backendType, sessionId), { force: true }).catch(() => {}),
    rm(mcpClientEnvPath(backendType, sessionId), { force: true }).catch(() => {}),
    ...(backendType === 'agy' ? [rm(agyMcpWorkspacePath(sessionId), { recursive: true, force: true }).catch(() => {})] : []),
    cleanupAgentBusCredentialLaunch({ backendType, sessionId, credentialProfile, credentialStore, reason }),
    ...(!selected || selected.includes('businessos')
      ? [clearBusinessOsMcpForSession({ backendType, sessionId, sourceConfig }).catch(() => {})] : []),
    ...(!selected || remoteCredentialSelected
      ? [clearRemoteMcpServersForSession({ backendType, sessionId, sourceConfig }).catch(() => {})] : []),
  ]);
}

export function sanitizedMcpSnapshot(resolved, preflight = {}) {
  return Object.freeze({
    profileId: resolved.profileId,
    serverIds: Object.freeze([...(resolved.serverIds || [])]),
    catalogVersion: resolved.catalogVersion,
    configurationDigest: resolved.configurationDigest,
    provider: resolved.provider,
    runtime: resolved.runtime,
    preflight: Object.freeze(Object.fromEntries(
      Object.entries(preflight).map(([id, state]) => [id, Object.freeze({
        state: state?.state === 'degraded' ? 'degraded' : 'ready',
        ...(state?.reasonCode ? { reasonCode: text(state.reasonCode) } : {}),
        ...(Number.isInteger(state?.toolCount) ? { toolCount: state.toolCount } : {}),
      })])
    )),
  });
}
