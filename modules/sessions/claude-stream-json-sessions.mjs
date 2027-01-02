import { randomBytes } from 'node:crypto';
import { prepareHeadroomLaunch } from '../agent/headroom.mjs';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AttachmentStore } from '../agent/attachment-store.mjs';
import { ClaudeStreamJsonTransport } from '../agent/claude-stream-json-transport.mjs';
import { CODEX_APP_SERVER_ENV_ALLOWLIST, CodexAppServerTransport } from '../agent/codex-app-server-transport.mjs';
import { ProcessSupervisor } from '../agent/process-supervisor.mjs';
import { buildCodexPluginConfigArgs } from '../agent/runtime-args.mjs';
import { resolveMcpCapabilities } from '../integrations/mcp-capability-resolver.mjs';
import {
  cleanupMcpCapabilityLaunch,
  launchMcpToolScope,
  mcpToolScopesFor,
  prepareMcpCapabilityLaunch,
  preIssuedCredentialStore,
  sanitizedMcpSnapshot,
} from '../integrations/mcp-launch-preflight.mjs';
import { buildMcpCapabilityCatalog } from '../integrations/mcp-server-catalog.mjs';
import { readHookEventsSince } from '../agent/hook-events.mjs';
import { composeLaunchUserPrompt } from '../integrations/launch-skills.mjs';
import { buildPromptLaunchArgs, cleanupPromptProfileLaunch, promptProfilePath, preparePromptProfileLaunch } from '../integrations/prompt-profile-launch.mjs';
import { promptProfileDefaultModels } from '../integrations/prompt-profile-catalog.mjs';
import { runtimeStatePath } from '../ops/runtime-state.mjs';
import { permissionAuthorityForRequest } from '../platform/auth.mjs';
import { buildAgentBusMcpUrl, seedClaudeWorkspaceTrust } from '../platform/mcp-seed.mjs';
import { notifyPush } from '../platform/push.mjs';
import { emitAlertCompletion, emitCompletion } from '../platform/completion-webhook.mjs';
import { projectCompatibility } from '../session-state/contract.mjs';
import { returnResultsPatch, SPAWN_RESULT_NOTE, spawnerMetadata, stripReservedCoordinatorMetadata } from '../agent-bus/coordinator-policy.mjs';
import { createJournalStore } from './journal-store.mjs';
import { assertValidClaudeModel } from './claude-models.mjs';
import { assertValidCodexModel } from './codex-models.mjs';
import { registerProtocolSessionProvider } from './protocol-session-registry.mjs';
import { notifyAgentSessionDeleted } from '../agent/session-delete-events.mjs';
import { endSessionBrowser } from './agent-browser.mjs';
import { reportStartupFailures, resumableProtocolSessionId, SessionService } from './session-service.mjs';
import { normalizeSessionWorkDir } from './workdir.mjs';
import { discoverDeepSeekDuenoTools } from './deepseek-mcp.mjs';
import {
  claudeStreamJsonBusE2eEvidence,
  CLAUDE_STREAM_JSON_MCP_TOKEN_ENV_VAR,
  claudeStreamJsonMcpCapabilities,
  readClaudeStreamJsonVersion,
  claudeStreamJsonMcpConfigPath,
} from './claude-stream-json-mcp.mjs';
import { config } from '../../config.mjs';
import { withCadreEnv } from '../platform/cadre-env.mjs';
import { hasResearchWorkbenchLaunchProfile } from '../integrations/research-profile.mjs';

const text = (value) => String(value || '').trim();
const TRANSCRIPT = {
  claude: { source: 'stream_json_committed_text', transport: 'stream-json' },
  codex: { source: 'app_server_committed_text', transport: 'app-server' },
};
const CODEX_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const RESTART_NOTE = 'Cadre restarted during your last turn and cut it off. Check what it already did, then continue the task.';
// On a worker, as on its tmux routes, the session token and MCP origin come from the hub, which minted the token.
const fromHub = (req) => (req.duenoAuth?.principal?.type === 'hub-peer'
  ? { busCredential: String(req.body?.busCredential || ''), duenoUrl: req.duenoAuth.mcpUrl || '' } : null);

function openInteraction(session) {
  return session.interactions.find((interaction) => interaction.status === 'open') || null;
}

// The visible conversation, text only: prompts and committed replies (tool calls and reasoning are not text blocks).
export function conversationMessages(session) {
  const textOf = (entry) => (entry.blocks || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim();
  return session.transcript
    .filter((entry) => ['user.message', 'message.committed'].includes(entry.type) && textOf(entry))
    .map((entry) => ({ role: entry.type === 'user.message' ? 'user' : 'assistant', text: textOf(entry), timestamp: entry.observedAt }));
}

function content(session) {
  let value = '';
  const deltaTurns = new Set(session.transcript.filter((entry) => entry.type === 'message.delta').map((entry) => entry.turnId));
  for (const entry of session.transcript) {
    if (entry.type === 'user.message') {
      const prompt = (entry.blocks || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
      if (prompt) value += `${value ? '\n\n' : ''}> ${prompt}`;
    } else if (entry.type === 'message.delta' && entry.delta?.type === 'text') value += String(entry.delta.text || '');
    else if (entry.type === 'message.committed' && !deltaTurns.has(entry.turnId)) {
      value += (entry.blocks || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
    }
  }
  return value;
}

// Shared by structured Claude (stream-json) and Codex (app-server) interactive sessions.
export function projectClaudeStreamJsonSession(session, kind = 'claude') {
  const state = projectCompatibility(session.canonicalState);
  const canResume = session.lifecycle === 'interrupted' && !session.taskId && Boolean(resumableProtocolSessionId(session));
  return {
    id: session.id, name: `${kind}-${session.id}`, sessionName: `${kind}-${session.id}`,
    displayName: session.displayName, provider: kind, runtime: kind, model: session.model,
    ...TRANSCRIPT[kind], transcriptGrade: 'committed_text',
    workDir: session.workDir, created: session.createdAt, content: content(session),
    endedAt: session.endedAt || null, resumedAt: session.resumedAt || null,
    promptProfile: session.metadata?.promptProfile || '',
    diagnostics: session.diagnostics.map((entry) => entry.message || '').join('\n'),
    state, canonicalState: session.canonicalState,
    pendingResponse: state.execution === 'working' ? { sentAt: session.updatedAt } : null,
    sessionEnded: ['ended', 'interrupted'].includes(session.lifecycle),
    canResume, nonResumable: !canResume && session.nonResumable, endedWithHistory: session.endedWithHistory, attachCommand: '',
    attempts: session.attempts, turns: session.turns, negotiated: session.negotiated,
    mcpCapabilities: session.mcpCapabilities,
    handoffFrom: session.metadata?.handoffFrom || null, handoffTo: session.metadata?.handoffTo || null,
    spawner: session.metadata?.spawner || session.metadata?.spawnedBy || null,
    returnResults: Boolean(session.metadata?.spawnedBy),
    ladder: session.metadata?.ladder || null,
    launchError: session.launchError || '',
  };
}

function errorReply(reply, error, extra = {}) {
  return reply.code(error?.statusCode || 500).send({ error: error?.message || 'Structured session request failed', code: error?.code || null, ...extra });
}

export async function claudeStreamJsonSessionsPlugin(app, {
  provider: kind = 'claude',
  wsManager, transportFactory = null, supervisor = null, journal = null,
  binary = kind, credentialStore, sourceConfig = config,
  mcpDiscovery = discoverDeepSeekDuenoTools,
  mcpCatalog = null,
  versionReader = readClaudeStreamJsonVersion, e2eEvidence = null,
  sessionRoot = runtimeStatePath(kind === 'claude' ? 'claude_stream_json_sessions' : `${kind}_app_server_interactive_sessions`),
  sessionDeliveryAuditStore = null, attachmentStore = null,
} = {}) {
  const claude = kind === 'claude';
  const label = claude ? 'Claude' : 'Codex';
  const project = (session) => projectClaudeStreamJsonSession(session, kind);
  await mkdir(sessionRoot, { recursive: true });
  const processSupervisor = supervisor || new ProcessSupervisor({ ledgerPath: resolve(sessionRoot, 'ledger.json') });
  await processSupervisor.init();
  const service = new SessionService({
    provider: kind, journal: journal || createJournalStore({ rootDir: resolve(sessionRoot, 'journal') }),
    attachmentStore: attachmentStore || new AttachmentStore({ rootDir: resolve(sessionRoot, 'attachments') }),
    deliveryAuditStore: sessionDeliveryAuditStore, logger: app.log,
    transportFactory: (spec) => transportFactory?.(spec) || (claude ? new ClaudeStreamJsonTransport({
      binary, env: spec.env, supervisor: processSupervisor, capabilityEvidence: spec.capabilityEvidence, scopeSessionId: spec.sessionId,
    }) : new CodexAppServerTransport({ binary, env: spec.env, supervisor: processSupervisor })),
  });
  await service.init();
  reportStartupFailures(service, kind, app.agentBusLifecycle, app.log);
  // Interactive Codex stays off the task registry; task launches keep their own bounded provider.
  const unregister = claude ? registerProtocolSessionProvider('claude', { service, project }) : () => {};

  async function cleanupAttempt(sessionId, generation = 1, reason = 'attempt_ended', serverIds = null) {
    const selected = serverIds || service.get(sessionId)?.mcpCapabilities?.serverIds || [];
    await cleanupMcpCapabilityLaunch({
      backendType: kind, sessionId, sourceConfig, reason,
      ...(claude ? { claudeConfigPath: claudeStreamJsonMcpConfigPath(sessionRoot, sessionId, generation) } : {}),
      serverIds: selected,
      ...(credentialStore ? { credentialStore } : {}),
    });
  }

  async function cleanupSessionLaunch(sessionId, generation = 1, reason = 'attempt_ended', serverIds = null) {
    await Promise.all([
      cleanupAttempt(sessionId, generation, reason, serverIds),
      cleanupPromptProfileLaunch({ backendType: kind, sessionId }),
    ]);
  }

  // Scoped credential, MCP config, and launch args for one attempt. A resumed attempt reuses the
  // persisted MCP selection; the provider replays the system prompt it recorded at first launch.
  async function prepareAttempt({ id, workDir, body = {}, generation = 1, resolvedMcp, permissionMode, codexPlugins, hub = null, mcpToolScope = 'full' }) {
    // Validate plugins before issuing a credential; tmux's default plugin removals apply here too.
    const pluginArgs = claude ? [] : buildCodexPluginConfigArgs(codexPlugins ?? undefined);
    const mcpPreparation = await prepareMcpCapabilityLaunch({
      resolved: resolvedMcp, backendType: kind, sessionId: id, workDir,
      sourceConfig, attemptGeneration: generation, rotation: generation > 1, toolScopes: mcpToolScopesFor(mcpToolScope),
      serverAllowlist: resolvedMcp.serverIds,
      ...(claude ? { claudeConfigPath: claudeStreamJsonMcpConfigPath(sessionRoot, id, generation) } : {}),
      duenoCredentialEnvVar: CLAUDE_STREAM_JSON_MCP_TOKEN_ENV_VAR,
      ...(hub ? { credentialStore: preIssuedCredentialStore(hub.busCredential), duenoUrl: hub.duenoUrl } : credentialStore ? { credentialStore } : {}),
    });
    if (!mcpPreparation.credentialToken) {
      const error = new Error(`${label} ${claude ? 'stream-json' : 'app-server'} requires an authenticated Cadre MCP credential`);
      error.statusCode = 503; error.code = `${kind}_mcp_credential_required`; throw error;
    }
    const promptLaunch = generation > 1 ? null : (await preparePromptProfileLaunch({
      promptProfile: body.promptProfile, backendType: kind, sessionId: id, workDir,
    })).prepared;
    const promptArgs = buildPromptLaunchArgs({ runtime: kind, promptLaunch });
    const headroom = await prepareHeadroomLaunch(kind);
    const env = {
      ...process.env,
      ...headroom.env,
      ...withCadreEnv({
        [CLAUDE_STREAM_JSON_MCP_TOKEN_ENV_VAR]: mcpPreparation.credentialToken,
        DUENO_SESSION_ID: id,
        DUENO_PROVIDER: kind,
        DUENO_SESSION_WORK_DIR: workDir,
      }),
    };
    if (!claude) {
      // Read-only Codex asks before untrusted commands; full access never asks, matching the tmux runtime.
      const approvalPolicy = { 'read-only': 'untrusted', 'danger-full-access': 'never' }[permissionMode] || 'on-request';
      // MCP server secrets reach Codex by name through its environment, never its argv.
      const { codexEnv } = mcpPreparation;
      return { env: { ...env, ...codexEnv }, preflight: mcpPreparation.preflight, approvalPolicy,
        allowedEnvKeys: [...CODEX_APP_SERVER_ENV_ALLOWLIST, ...Object.keys(codexEnv)],
        // Instructions go over JSON-RPC (thread/start), not argv.
        ...(promptLaunch?.body ? { developerInstructions: promptLaunch.body } : {}),
        args: [...headroom.args, ...pluginArgs, ...mcpPreparation.prepared.codexArgs,
        ...(headroom.modelProvider ? ['-c', `model_provider=${JSON.stringify(headroom.modelProvider)}`] : [])] };
    }
    const discovery = await mcpDiscovery({ url: hub?.duenoUrl || buildAgentBusMcpUrl(sourceConfig), token: mcpPreparation.credentialToken });
    const evidence = e2eEvidence || claudeStreamJsonBusE2eEvidence({
      cliVersion: await versionReader(binary),
    });
    const capabilityEvidence = claudeStreamJsonMcpCapabilities({
      discoveryProven: discovery?.authenticated === true, e2eEvidence: evidence,
    });
    if (capabilityEvidence.busParticipation !== 'authenticated_scoped') {
      const error = new Error(`Claude stream-json Agent Bus E2E proof requires Claude Code ${evidence.expectedVersion}`);
      error.statusCode = 503; error.code = 'claude_mcp_capability_unproven'; throw error;
    }
    await seedClaudeWorkspaceTrust(workDir, { logger: app.log });
    return {
      env, preflight: mcpPreparation.preflight, promptArgs, capabilityEvidence,
      mcpConfigPath: mcpPreparation.prepared.claudeConfigPath,
    };
  }

  let listTimer = null;
  function broadcastList() {
    if (!wsManager || listTimer) return;
    listTimer = setTimeout(() => {
      listTimer = null;
      wsManager.broadcast(`${kind}:sessions`, 'sessions', { sessions: service.list().map(project) });
    }, 250);
    listTimer.unref?.();
  }
  // Open interactions reach the Command Queue through the tmux path's push; settled ones, and ended or resuming sessions, close their items.
  let queueSync = Promise.resolve();
  async function syncCommandQueue(session, requested) {
    const { interaction, capabilities } = session.canonicalState;
    const fingerprint = capabilities.canAnswerInteraction ? interaction.fingerprint : null;
    const { closeStaleSessionQueueItems } = await import('../integrations/command-center-ai.mjs');
    await closeStaleSessionQueueItems(kind, session.id, fingerprint, { wsManager });
    if (requested && fingerprint) {
      await notifyPush({ id: kind, displayName: label }, {
        sessionId: session.id, sessionName: session.displayName || `${kind}-${session.id}`, status: 'blocked',
        reason: session.canonicalState.reason, revision: session.canonicalState.revision, interaction: { ...interaction, structured: true }, route: `/${kind}/${session.id}`,
      }, { wsManager });
    }
  }
  const unsubscribe = service.subscribe((session, event) => {
    const transportType = event.type === 'transport.event' ? String(event.data?.event?.type || '') : '';
    if (transportType.startsWith('interaction.') || event.type === 'session.interrupted'
      || (event.type === 'session.lifecycle' && ['ended', 'starting'].includes(event.data?.lifecycle))) {
      queueSync = queueSync.then(() => syncCommandQueue(session, transportType === 'interaction.requested'))
        .catch((error) => app.log.warn({ id: session.id, err: error.message }, 'Structured Command Queue sync failed'));
    }
    const projected = project(session);
    const appended = event.type === 'transport.event' && event.data?.event?.type === 'message.delta'
      ? String(event.data.event.delta?.text || '') : '';
    wsManager?.broadcast(`${kind}:session:${session.id}`, 'content', {
      revision: projected.state.revision, cursor: event.seq, appended,
      content: appended ? undefined : projected.content, state: projected.state,
      canonicalState: projected.canonicalState, pendingResponse: projected.pendingResponse,
    });
    broadcastList();
    const ref = { sessionId: session.id, sessionName: session.displayName || `${kind}-${session.id}` };
    if (transportType === 'turn.settled' && !session.queuedPrompts.length) {
      const { status, reason, completedTurnAt } = projected.canonicalState;
      if (status === 'ready') emitAlertCompletion({ id: kind }, { ...ref, status, reason, completedTurnAt });
    }
    // A crash, exit or uncertain turn interrupts without an 'ended' lifecycle event; stale attempt events are not applied.
    const ending = event.type === 'session.interrupted' || event.type === 'session.lifecycle'
      || (event.data?.disposition === 'applied' && ['attempt.exited', 'turn.settled'].includes(transportType));
    if (ending && ['ended', 'interrupted'].includes(session.lifecycle)) {
      void emitCompletion({ event: 'session_ended', session: `${kind}:${session.id}`, sessionName: ref.sessionName, status: 'ended' });
    }
    // While (re)starting, the launching route owns credential cleanup; a stale exit must not revoke the new attempt.
    if (event.type === 'transport.event' && event.data?.event?.type === 'attempt.exited' && session.lifecycle !== 'starting') {
      const generation = session.attempts.find((attempt) => attempt.attemptId === event.data.event.provenance?.attemptId)?.generation || 1;
      void cleanupAttempt(session.id, generation, 'attempt_process_ended', session.mcpCapabilities?.serverIds);
      // A late exit of a replaced attempt leaves the browser alone.
      if (event.data.event.provenance?.attemptId === session.attempts.at(-1)?.attemptId) void endSessionBrowser(kind, session.id);
    }
  });

  function requireSession(id) {
    const session = service.get(String(id || ''));
    if (session) return session;
    const error = new Error(`${label} session not found: ${id}`);
    error.statusCode = 404; error.code = 'session_not_found'; throw error;
  }

  async function interactionAuthority(req, session, interaction) {
    try {
      return permissionAuthorityForRequest(req, {
        tool: interaction?.toolCall?.name || `${kind}.permission`,
        scope: 'permission.approve', risk: 'provider_tool_execution',
      });
    } catch (error) {
      if (error.authorityAudit) {
        await service.recordInteractionAuthority(session.id, {
          interactionId: interaction.interactionId, authority: error.authorityAudit,
        }).catch(() => {});
      }
      throw error;
    }
  }

  app.get(`/api/${kind}/sessions`, async () => ({ sessions: service.list().map(project) }));
  app.post(`/api/${kind}/sessions`, async (req, reply) => {
    let id = '';
    let selectedMcpServerIds = [];
    try {
      const workDir = await normalizeSessionWorkDir(req.body?.workDir);
      if (!workDir) return reply.code(400).send({ error: `workDir is required for ${label} sessions` });
      // As on tmux, the spawner comes from the credential, and the observer returns its turns from the hook log.
      const hub = fromHub(req);
      const metadata = {
        ...(hub ? stripReservedCoordinatorMetadata(req.body?.metadata)
          : { ...req.body?.metadata, ...spawnerMetadata(req.duenoAuth?.principal, req.body?.metadata) }),
        promptProfile: text(req.body?.promptProfile),
        mcpToolScope: launchMcpToolScope({ auth: req.duenoAuth, promptProfile: req.body?.promptProfile,
          mcpProfile: req.body?.mcpProfile, coordinatorPolicy: req.duenoAuth?.coordinatorPolicy }),
      };
      // Resolve launch skills before starting so an unknown skill cannot orphan a process.
      const initialPrompt = composeLaunchUserPrompt({ skillIds: req.body?.skills,
        initialPrompt: metadata.spawnedBy && req.body?.initialPrompt ? `${req.body.initialPrompt}\n\n${SPAWN_RESULT_NOTE}` : req.body?.initialPrompt });
      const requestedId = req.body?.sessionId || randomBytes(8).toString('hex');
      if (typeof requestedId !== 'string' || !/^[a-f0-9]{8,32}$/.test(requestedId) || service.get(requestedId)) throw Object.assign(new Error('Invalid or duplicate sessionId'), { statusCode: 400 });
      id = requestedId;
      const model = await (claude ? assertValidClaudeModel : assertValidCodexModel)(text(req.body?.model) || promptProfileDefaultModels(req.body?.promptProfile)?.[kind]);
      const resolvedMcp = resolveMcpCapabilities({
        request: {
          ...(req.body?.mcpProfile !== undefined ? { mcpProfile: req.body.mcpProfile } : {}),
          ...(req.body?.mcpServers !== undefined ? { mcpServers: req.body.mcpServers } : {}),
        },
        provider: kind, runtime: kind, require: ['dueno'],
        catalog: mcpCatalog || buildMcpCapabilityCatalog({ sourceConfig }),
      });
      // Research Workbench sessions handle untrusted input, so Codex gets the tmux path's read-only sandbox.
      const permissionMode = !claude && hasResearchWorkbenchLaunchProfile(req.body?.metadata)
        // Automated spawns and coordinators have no human to approve tools, so they default to tmux's full access.
        ? 'read-only' : text(req.body?.permissionMode)
          || (req.body?.structured === true || req.body?.promptProfile === 'coordinator' ? 'danger-full-access' : 'workspace-write');
      if (!claude && !CODEX_SANDBOX_MODES.has(permissionMode)) {
        return reply.code(400).send({ error: `Unsupported Codex permission mode: ${permissionMode}`, code: 'unsupported_permission_mode' });
      }
      selectedMcpServerIds = resolvedMcp.serverIds;
      const thinkingLevel = text(req.body?.thinkingLevel);
      const codexPlugins = claude ? null : req.body?.codexPlugins;
      const { preflight, ...launch } = await prepareAttempt({ id, workDir, body: req.body || {}, resolvedMcp, permissionMode, codexPlugins, hub, mcpToolScope: metadata.mcpToolScope });
      let session = await service.start({
        ...launch, metadata, sessionId: id, displayName: text(req.body?.displayName), workDir, model, thinkingLevel, codexPlugins, permissionMode,
        mcpCapabilities: sanitizedMcpSnapshot(resolvedMcp, preflight),
      });
      if (initialPrompt) {
        await service.prompt(id, { blocks: [{ type: 'text', text: initialPrompt }], idempotencyKey: `initial:${id}`, source: 'session_create' });
        session = service.get(id);
      }
      return {
        ...project(session),
        mcpWarnings: resolvedMcp.warnings.map((warning) => ({ ...warning })),
        initialPromptInjected: Boolean(initialPrompt),
      };
    } catch (error) {
      if (id && service.get(id) && !['ended', 'interrupted'].includes(service.get(id).lifecycle)) {
        await service.terminate(id, { reason: 'start_failed' }).catch(() => {});
      }
      if (id) await cleanupSessionLaunch(id, 1, 'start_failed', selectedMcpServerIds);
      return errorReply(reply, error);
    }
  });
  app.get(`/api/${kind}/sessions/:id`, async (req, reply) => {
    try { return project(requireSession(req.params.id)); } catch (error) { return errorReply(reply, error); }
  });
  function resume(session, { waitForBus = false, prompt = null, hub = null } = {}) {
    let generation = 0;
    const serverIds = session.mcpCapabilities?.serverIds || [];
    return service.resume(session.id, {
      prepare: async (current) => {
        generation = current.generation + 1;
        // At boot the Cadre MCP listener starts after the app listens, so a restart resume retries prepare for a minute.
        for (let tries = 1; ; tries += 1) {
          try {
            const { preflight: _preflight, ...launch } = await prepareAttempt({
              id: current.id, workDir: current.workDir, generation, resolvedMcp: { ...session.mcpCapabilities, serverIds }, permissionMode: current.permissionMode, codexPlugins: current.codexPlugins, hub,
              mcpToolScope: current.metadata?.mcpToolScope,
            });
            return launch;
          } catch (error) {
            if (!waitForBus || closing || tries >= 60) throw error;
            await cleanupAttempt(session.id, generation, 'resume_failed', serverIds);
            await delay(1000, undefined, { ref: false });
          }
        }
      },
      // Runs under the session lock, so the principal's credential is still the one this request issued.
      cleanup: async () => {
        await cleanupAttempt(session.id, generation, 'resume_failed', serverIds);
      },
      prompt,
    });
  }
  // Reattach an interrupted session (e.g. after a Fleet restart) to its provider conversation.
  app.post(`/api/${kind}/sessions/:id/resume`, async (req, reply) => {
    try {
      return project(await resume(requireSession(req.params.id), { hub: fromHub(req) }));
    } catch (error) {
      const session = service.get(req.params.id);
      // Offer Start Fresh only while the session is still down (not after a concurrent resume won).
      return errorReply(reply, error, ['ended', 'interrupted'].includes(session?.lifecycle) && !session.taskId
        ? { freshSession: { workDir: session.workDir, model: session.model, displayName: session.displayName } } : {});
    }
  });
  const input = async (req, reply) => {
    try {
      const session = requireSession(req.params.id);
      if (req.body?.blocks != null && !Array.isArray(req.body.blocks)) {
        const error = new TypeError('blocks must be an array when provided');
        error.statusCode = 400; error.code = 'invalid_prompt_blocks'; throw error;
      }
      const blocks = Array.isArray(req.body?.blocks) && req.body.blocks.length
        ? structuredClone(req.body.blocks) : [{ type: 'text', text: text(req.body?.text || req.body?.keys) }];
      // `queue` marks a message, not an answer, even if a prompt opened since it was written.
      const queue = req.body?.queue === true;
      const interaction = queue ? null : openInteraction(session);
      let sent;
      if (interaction) {
        if (req.body?.enter === false) {
          const error = new Error('Keystrokes cannot answer an open interaction');
          error.statusCode = 400; error.code = 'unsupported_capability'; throw error;
        }
        await service.answerInteraction(session.id, {
          interactionId: interaction.interactionId,
          optionId: text(req.body?.optionId || req.body?.text || req.body?.keys),
          authority: await interactionAuthority(req, session, interaction),
        expected: req.body || {},
        });
      } else {
        service.assertExpectedState(session.id, req.body || {});
        sent = await service.prompt(req.params.id, {
          queue, blocks, idempotencyKey: text(req.body?.idempotencyKey) || randomBytes(16).toString('hex'),
          source: text(req.body?.source) || 'api',
        });
      }
      return { ok: true, state: sent?.queued ? 'queued' : 'sent' };
    } catch (error) { return errorReply(reply, error); }
  };
  app.post(`/api/${kind}/sessions/:id/input`, input);
  app.post(`/api/${kind}/sessions/:id/startup-input`, input);
  app.post(`/api/${kind}/sessions/:id/interaction`, async (req, reply) => {
    try {
      const session = requireSession(req.params.id);
      const interaction = text(req.body?.interactionId)
        ? session.interactions.find((item) => item.interactionId === text(req.body.interactionId))
        : openInteraction(session);
      if (!interaction) {
        const error = new Error(`No open ${label} interaction`);
        error.statusCode = 409; error.code = 'interaction_not_open'; throw error;
      }
      await service.answerInteraction(session.id, {
        interactionId: interaction.interactionId,
        optionId: text(req.body?.optionId) || undefined,
        text: text(req.body?.text) || undefined,
        authority: await interactionAuthority(req, session, interaction),
        expected: req.body || {},
      });
      return { ok: true, state: 'sent' };
    } catch (error) { return errorReply(reply, error); }
  });
  app.post(`/api/${kind}/sessions/:id/keys`, async (req, reply) => {
    try {
      const session = requireSession(req.params.id);
      const keys = text(req.body?.keys);
      if (keys === 'Escape' || keys === 'C-c') return { ok: true, ...(await service.cancel(req.params.id)) };
      // Dashboard and Telegram buttons post an exact option key.
      const option = (openInteraction(session)?.options || []).find((item) => item.optionId === keys);
      if (option) { req.body = { ...req.body, optionId: option.optionId }; return input(req, reply); }
      const error = new Error(`${label} ${claude ? 'stream-json' : 'app-server'} does not support terminal keys: ${keys || '(empty)'}`);
      error.statusCode = 400; error.code = 'unsupported_capability'; throw error;
    } catch (error) { return errorReply(reply, error); }
  });
  app.post(`/api/${kind}/sessions/:id/enter`, async (req, reply) => {
    try { requireSession(req.params.id); return { ok: true, noop: true }; } catch (error) { return errorReply(reply, error); }
  });
  app.post(`/api/${kind}/sessions/:id/escape`, async (req, reply) => {
    try { return { ok: true, ...(await service.cancel(req.params.id)) }; } catch (error) { return errorReply(reply, error); }
  });
  app.get(`/api/${kind}/sessions/:id/transcript`, async (req, reply) => {
    try {
      const session = requireSession(req.params.id);
      if (req.query?.cursor !== undefined) return { ino: 0, ...(await service.repliesSince(session.id, req.query.cursor)) };
      return { text: content(session), entries: session.transcript, messages: conversationMessages(session), source: TRANSCRIPT[kind].source, transcriptGrade: 'committed_text' };
    } catch (error) { return errorReply(reply, error); }
  });
  app.put(`/api/${kind}/sessions/:id`, async (req, reply) => {
    try {
      if (req.body?.returnResults !== undefined) {
        const { id, workDir, metadata } = requireSession(req.params.id);
        const patch = await returnResultsPatch(req.duenoAuth?.principal, metadata, req.body.returnResults,
          { workDir, provider: kind, sessionId: id });
        if (patch) await service.updateMetadata(id, patch);
        return { ok: true, id, returnResults: Boolean(requireSession(id).metadata?.spawnedBy) };
      }
      if (!req.body?.handoffTo) return reply.code(409).send({ error: `Only handoffTo can be set on a structured ${kind} session`, code: 'unsupported_for_structured_session' });
      await service.updateMetadata(requireSession(req.params.id).id, { handoffTo: req.body.handoffTo });
      return { ok: true, id: req.params.id };
    } catch (error) { return errorReply(reply, error); }
  });
  app.get(`/api/${kind}/sessions/:id/events`, async (req, reply) => {
    try { requireSession(req.params.id); return await service.cursor(req.params.id, req.query); } catch (error) { return errorReply(reply, error); }
  });
  app.delete(`/api/${kind}/sessions/:id`, async (req, reply) => {
    try {
      const existing = service.get(req.params.id);
      if (!existing) {
        await notifyAgentSessionDeleted({ kind, sessionId: req.params.id });
        return { ok: true, status: 'already_gone', residual: [] };
      }
      const generation = existing.attempts.at(-1)?.generation || 1;
      const serverIds = existing.mcpCapabilities?.serverIds || [];
      const verdict = await service.delete(req.params.id, { reason: 'Deleted' });
      if (verdict.ok) await notifyAgentSessionDeleted({ kind, sessionId: req.params.id });
      await cleanupAttempt(req.params.id, generation, 'session_terminated', serverIds);
      const sessionPath = resolve(sessionRoot, existing.id);
      const cleanup = (path, operation) => { void operation.catch((error) => {
        app.log.warn({ id: existing.id, path, err: error.message }, 'Session artifact cleanup failed');
      }); };
      cleanup(promptProfilePath(kind, existing.id), rm(promptProfilePath(kind, existing.id), { force: true }));
      // Drop every attempt directory, including one a concurrent resume created after generation was read.
      if (verdict.ok) cleanup(sessionPath, rm(sessionPath, { recursive: true, force: true }));
      // 'terminated' is the delete contract shared with the tmux route and its MCP/agent-bus consumers.
      return verdict.ok ? { ...verdict, status: 'terminated' } : reply.code(500).send(verdict);
    } catch (error) { return errorReply(reply, error); }
  });
  // Claude sessions a Cadre restart interrupted resume on their conversation. A turn the restart cut off is reported
  // to the agent first, unless its Stop already reached the hook log: that Stop is the turn's one spawn result.
  let closing = false;
  // A worker has no token to resume with until its hub mints one, so its sessions wait for the hub's resume.
  for (const session of claude && config.role !== 'worker' ? service.list() : []) {
    const attempt = session.attempts.at(-1);
    const cut = session.turns.at(-1);
    if (attempt?.endReason !== 'fleet_restart' || !project(session).canResume) continue;
    const { events } = await readHookEventsSince({ workDir: session.workDir, provider: kind, sessionId: session.id });
    const stopped = events.findLast((event) => event.eventName === 'UserPromptSubmit' || event.eventName === 'Stop')?.lastAssistantMessage?.trim();
    const prompt = cut?.status === 'unknown' && cut.generation === attempt.generation && !stopped
      ? { blocks: [{ type: 'text', text: RESTART_NOTE }], idempotencyKey: `restart:${cut.turnId}`, source: 'fleet_restart' } : null;
    void resume(session, { waitForBus: true, prompt })
      .catch((error) => app.log.warn({ id: session.id, err: error.message }, `${label} session did not resume after restart`));
  }
  app.addHook('onClose', async () => {
    closing = true;
    if (listTimer) clearTimeout(listTimer);
    unsubscribe(); unregister();
    await service.close({ interrupt: true });
    await Promise.all(service.list().map((session) => cleanupSessionLaunch(
      session.id, session.attempts.at(-1)?.generation || 1, 'fleet_shutdown', session.mcpCapabilities?.serverIds,
    )));
    await processSupervisor.close();
  });
  return { service };
}

export function isStructuredAutomatedSpawnsEnabled(kind, value = process.env.CADRE_STRUCTURED_AUTOMATED_SPAWNS) {
  const raw = String(value || '').trim();
  return /^(1|true|yes)$/i.test(raw) || raw.split(',').map((entry) => entry.trim()).includes(kind);
}

// Serves structured and tmux sessions on the same /api/{kind}/sessions routes. Automated spawns
// (body.structured) start structured; human (UI principal) and coordinator-authority creates stay
// tmux. Per-session routes dispatch on which runtime owns the id; lists and ws broadcasts merge.
export async function hybridSessionsPlugin(app, { tmuxPlugin, ...options }) {
  const kind = options.provider || 'claude';
  const ws = options.wsManager;
  const lists = { tmux: null, structured: [] };
  const wsFor = (side) => ws && Object.assign(Object.create(ws), {
    broadcast(channel, type, data) {
      if (channel !== `${kind}:sessions`) return ws.broadcast(channel, type, data);
      lists[side] = data.sessions;
      if (!lists.tmux) return undefined; // Never publish a merged list that drops unseen tmux sessions.
      return ws.broadcast(channel, type, { sessions: [...lists.tmux, ...lists.structured] });
    },
    onChannel: (prefix, handler) => ws.onChannel(prefix, (socket, channel, data) => (
      owned(String(channel).split(':')[2]) ? undefined : handler(socket, channel, data))),
  });
  const routes = new Map();
  const record = (method) => (url, handler) => { routes.set(`${method} ${url}`, handler); };
  const { service } = await claudeStreamJsonSessionsPlugin({
    log: app.log, agentBusLifecycle: app.agentBusLifecycle, addHook: app.addHook.bind(app), get: record('GET'), post: record('POST'), put: record('PUT'), delete: record('DELETE'),
  }, { ...options, wsManager: wsFor('structured') });
  // Ids stay structured after delete so they 404 instead of reaching tmux.
  const known = new Set();
  const owned = (id) => Boolean(id) && (known.has(String(id)) || Boolean(service.get(String(id)) && known.add(String(id))));
  app.addHook('onRoute', (route) => {
    const key = `${route.method} ${route.url}`;
    const own = routes.get(key);
    const tmux = route.handler;
    routes.delete(key);
    if (key === `GET /api/${kind}/sessions`) {
      route.handler = async (req, reply) => {
        const listed = await tmux(req, reply);
        return { ...listed, sessions: [...listed.sessions, ...(await own(req, reply)).sessions] };
      };
    } else if (own) {
      route.handler = (req, reply) => {
        const structured = req.params?.id ? owned(req.params.id)
          : req.body?.structured === true && !req.duenoAuth?.coordinatorPolicy && req.duenoAuth?.principal?.type !== 'ui';
        if (structured && !req.params?.id && (req.body?.sandbox ?? 'none') !== 'none') {
          return reply.code(400).send({ error: 'Structured sessions do not support a sandbox', code: 'sandbox_unsupported' });
        }
        return (structured ? own : tmux)(req, reply);
      };
    } else if (route.url.startsWith(`/api/${kind}/sessions/:id`)) {
      route.handler = (req, reply) => (owned(req.params?.id) ? reply.code(409).send({
        error: `${route.method} ${route.url} is not supported for structured ${kind} sessions`, code: 'unsupported_for_structured_session',
      }) : tmux(req, reply));
    }
  });
  await tmuxPlugin(app, { ...options, wsManager: wsFor('tmux') });
  for (const [key, handler] of routes) {
    const [method, url] = key.split(' ');
    app.route({ method, url, handler });
  }
}
