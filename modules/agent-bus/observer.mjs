import { stat } from 'node:fs/promises';
import { buildHookSessionPaths, createHookEventRetention, knownSessions, readHookEventsSince } from '../agent/hook-events.mjs';
import { collectProviderQuota } from '../agent/model-ladders.mjs';
import { getAgentProviderPreferencesSync } from '../agent/provider-preferences.mjs';
import { MODEL_CATALOG, defaultModelForProvider, findModel } from '../sessions/models.mjs';
import { buildPostgresJsonStore } from '../ops/postgres-json-store.mjs';
import { runtimeStatePath } from '../ops/runtime-state.mjs';
import { shouldSuppressSideEffectLoops } from '../platform/side-effect-loops.mjs';
import { HOOK_STATE_TTL_MS, readHookDerivedState } from '../session-state/providers/hook.mjs';
import { createStallWatch } from './stall-watch.mjs';

const RECOVERY_GRACE_MS = 2000;
// A worker submits a follow-up it was sent well within this; lost keystrokes stop holding results after it.
const FOLLOW_UP_START_MS = 2 * 60_000;
// After a restart the hook logs replay from the start; older Stops were already returned (or are stale), so skip them.
const SPAWN_RESULT_REPLAY_MS = 30 * 60_000;
// Claude's stop text when the requested model cannot serve the turn.
const MODEL_UNAVAILABLE_RE = /selected model|model .{0,60}(?:not available|unavailable|not exist)/i;

function terminalLookupError(err = {}) {
  const status = Number(err.statusCode || err.payload?.statusCode || 0);
  return status === 404 || err.code === 'session_not_found' || err.payload?.sessionEnded === true
    || err.payload?.state?.status === 'ended';
}

export function createAgentBusObserver({ app, store, adapters, wsManager, deliveryInFlight, observerIntervalMs, broadcast,
  broadcastAlert, broadcastThreadSnapshot, broadcastThreadSummary, threadSnapshot, enrichThread, normalizeThreadSummary,
  deliverMessage, failDelivery, hookEventsRetentionDays = 7, sessionDeliveryAuditStore = null, sweepStaleRooms }) {
  const hookRetention = createHookEventRetention({
    retentionDays: hookEventsRetentionDays,
    store: buildPostgresJsonStore({ namespace: 'hook_event_roots', filePath: runtimeStatePath('hook_event_roots.json') }),
  });
  let lastHookSweep = Date.now();
  async function recoverQueuedDeliveries() {
    const groups = new Map();
    for (const delivery of store.listDeliveries({ status: 'queued' })) {
      if (delivery.status !== 'queued' || deliveryInFlight.has(delivery.id)) continue;
      const message = store.getMessage(delivery.messageId);
      const thread = message && store.getThread(message.threadId)?.thread;
      if (!message || !thread || thread.status !== 'open' || message.createdBy === 'bootstrap') continue;
      const key = `${delivery.target.kind}:${delivery.target.sessionId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ delivery, message });
    }
    for (const group of groups.values()) group.sort((a, b) => a.message.createdAt - b.message.createdAt);

    await Promise.allSettled([...groups.values()].map(async (group) => {
      for (const { delivery, message } of group) {
        const latest = store.getDelivery(delivery.id);
        if (!latest || latest.status !== 'queued') continue;
        if (latest.lastAttemptAt && Date.now() - latest.lastAttemptAt < RECOVERY_GRACE_MS) break;
        try {
          const updated = await deliverMessage(message, latest);
          if (updated.status === 'queued') break;
          await broadcastThreadSnapshot(message.threadId);
          await broadcastThreadSummary(message.threadId);
        } catch (err) {
          const failed = await failDelivery(message, latest, err);
          if (failed.status === 'queued') break;
          if (!terminalLookupError(err)) break;
        }
      }
    }));
  }

  // A spawn_session child's turn with no background work goes to its spawner as one DM result, keyed by the Stop
  // record's position in the append-only hook log, unless the child wrote that DM itself during the
  // turn. A failed send leaves the cursor in place to retry; after a restart the keys make the replay
  // from the start a no-op.
  const spawnResultCursors = new Map();
  const observerStartedAt = Date.now();
  async function returnSpawnResults() {
    const sessions = [...knownSessions()].filter((session) => session.metadata?.spawnedBy);
    // One read per child per pass: re-reading every child's whole log for every parent Stop exhausted the heap.
    const childLogs = new Map();
    const readChildEvents = (child) => {
      const childKey = `${child.provider}:${child.id}`;
      if (!childLogs.has(childKey)) childLogs.set(childKey, readHookEventsSince({ workDir: child.workDir, provider: child.provider, sessionId: child.id }));
      return childLogs.get(childKey);
    };
    await Promise.allSettled(sessions.map(async (session) => {
      const key = `${session.provider}:${session.id}`;
      const hookFile = { workDir: session.workDir, provider: session.provider, sessionId: session.id };
      const prior = spawnResultCursors.get(key) || { cursor: 0, index: 0, turnStartedAt: 0, size: 0 };
      const { size } = await stat((await buildHookSessionPaths(hookFile)).eventsPath);
      if (size === prior.size) return;
      const { events, cursor } = await readHookEventsSince({ ...hookFile, cursor: prior.cursor });
      let { turnStartedAt } = prior;
      for (const [offset, event] of events.entries()) {
        const at = Date.parse(event.loggedAt);
        if (event.eventName === 'UserPromptSubmit') turnStartedAt = at;
        if (event.eventName !== 'Stop' || !event.lastAssistantMessage?.trim()) continue;
        // Turns logged before forwarding was switched on stay where they are.
        if (prior.index + offset < session.metadata.resultsSince) continue;
        if (Array.isArray(event.payload?.background_tasks) && event.payload.background_tasks.length) continue;
        if (at < observerStartedAt - SPAWN_RESULT_REPLAY_MS) continue;
        let outstanding = false;
        for (const child of sessions) {
          if (child.metadata.spawnedBy.kind !== session.provider || child.metadata.spawnedBy.sessionId !== session.id
            || (child.endedAt && !(child.resumedAt > child.endedAt)) || child.lifecycle === 'ended'
            || new Date(child.created ?? child.createdAt ?? 0).getTime() > at) continue;
          const { events: childEvents } = await readChildEvents(child);
          const history = childEvents.filter((item) => Date.parse(item.loggedAt) <= at);
          // Log positions keep a re-prompt after a Stop outstanding even within one clock millisecond.
          const prompt = history.findLastIndex((item) => item.eventName === 'UserPromptSubmit');
          const stop = history.findLastIndex((item) => item.eventName === 'Stop');
          const background = history[stop]?.payload?.background_tasks;
          if (prompt < 0 || stop < prompt || (Array.isArray(background) && background.length)) {
            outstanding = true; break;
          }
          // A follow-up message (tmux) or prompt (structured) to the child holds the result until the child starts it.
          // Audit records are newest first per transition; failed or dropped (including expired) sends release the hold.
          const audit = (sessionDeliveryAuditStore?.listAll({ kind: child.provider, sessionId: child.id }) || [])
            .filter((entry) => ['message', 'prompt'].includes(entry.metadata?.operation) && entry.metadata.transactionId
              && Date.parse(entry.createdAt) <= at);
          const after = (since, name) => history.some((item) => item.eventName === name && Date.parse(item.loggedAt) >= since);
          outstanding = [...new Set(audit.map((entry) => entry.metadata.transactionId))].some((transactionId) => {
            const records = audit.filter((entry) => entry.metadata.transactionId === transactionId);
            const latest = records[0];
            if (['failed', 'dropped'].includes(latest.status) || after(Date.parse(records.at(-1).createdAt), 'UserPromptSubmit')) return false;
            const sentAt = Date.parse(latest.createdAt);
            return latest.status !== 'sent' || (at - sentAt < FOLLOW_UP_START_MS && !after(sentAt, 'Stop'));
          });
          if (outstanding) break;
        }
        if (outstanding) continue;
        const waitingRoom = store.listThreads({ status: 'open' }).some((thread) => {
          if (thread.metadata?.dm || thread.createdBy?.kind !== session.provider
            || thread.createdBy?.sessionId !== session.id || thread.createdAt > at) return false;
          // Room order breaks ties within a clock millisecond; later results cannot release an earlier Stop.
          const latest = store.getThread(thread.id).messages.findLast((message) => message.createdAt <= at
            && (message.type === 'result' || (message.from?.kind === session.provider && message.from?.sessionId === session.id)));
          return latest?.type !== 'result';
        });
        if (waitingRoom) continue;
        const result = await app.agentBusLifecycle.directMessage({ from: { kind: session.provider, sessionId: session.id },
          target: session.metadata.spawnedBy, body: event.lastAssistantMessage, type: 'result',
          idempotencyKey: `spawn-result:${key}:${prior.index + offset}`, skipIfSentBetween: [turnStartedAt, at] });
        if (result.statusCode !== 200 && result.statusCode !== 410) {
          return app.log.warn({ session: key, error: result.payload?.error }, 'Spawn result return failed; retrying');
        }
      }
      spawnResultCursors.set(key, { cursor, index: prior.index + events.length, turnStartedAt, size });
    }));
  }

  // A session whose turn stopped on a provider limit reports it, as its own result, to each open room it is on
  // (participants and owner), once per block: a stop while the block it last reported is still in force adds none.
  async function reportProviderLimits() {
    const rooms = store.listThreads({ status: 'open' }).filter((thread) => !thread.metadata?.dm);
    await Promise.allSettled([...knownSessions()].map(async (session) => {
      const from = { kind: session.provider, sessionId: session.id };
      const on = rooms.filter((thread) => thread.participants?.some((item) => item.kind === from.kind && item.sessionId === from.sessionId));
      const limited = from.kind === 'claude' && findModel('claude', session.model)?.fallsBack;
      if (!on.length && !limited) return;
      const hook = await readHookDerivedState({ workDir: session.workDir, provider: from.kind, sessionId: from.sessionId });
      // A stop that fell back is not reported again while the relaunched CLI has not yet replaced it.
      if (modelFallbacks.get(`${session.id}:${hook.last_hook_event_at}`) || (limited && await fallBackToDefault(session, hook, on))) return;
      if (!on.length) return;
      // Only a block still in force (as sessions/index.mjs holds it) is reported, so a stale record never is.
      const stoppedAt = Number(hook.last_hook_event_at);
      const blockedUntil = hook.until || stoppedAt + HOOK_STATE_TTL_MS;
      if (hook.activity !== 'provider_limit' || blockedUntil <= Date.now()) return;
      for (const thread of on) {
        const reported = store.getThread(thread.id).messages.findLast((message) => message.metadata?.providerLimit
          && message.from?.kind === from.kind && message.from?.sessionId === from.sessionId);
        if (reported?.metadata.providerLimit.blockedUntil > stoppedAt) continue;
        await app.agentBusLifecycle.send({ threadId: thread.id, from, type: 'result', deliveryMode: 'enqueue',
          idempotencyKey: `provider-limit:${from.kind}:${from.sessionId}:${hook.last_hook_event_at}`, metadata: { providerLimit: { stoppedAt, blockedUntil } },
          summary: `blocked · ${from.kind}:${from.sessionId} provider limit${hook.until ? ` until ${new Date(hook.until).toISOString()}` : ''}`.slice(0, 200),
          body: `Cadre: ${from.kind}:${from.sessionId} stopped. ${hook.detail}\n`
            + (hook.until ? 'Room messages to it are held until then and delivered when it resets; they resume it.'
              : `Cadre could not read a reset time; room messages to it are held for ${HOOK_STATE_TTL_MS / 1000} s, then delivered as a retry.`) });
      }
    }));
  }

  // A Claude session on a `fallsBack` model whose turn failed on a provider limit or an unavailable model restarts the
  // same conversation on the Claude default (so it keeps its rooms), gets its last prompt again, and tells each open room it is on.
  // Tried once per failed stop (key: whether it fell back); a failed restart or re-send leaves the stop to the provider-limit report.
  const modelFallbacks = new Map();
  async function fallBackToDefault(session, hook, rooms) {
    // Settings can make a limited model the default; the catalog default then applies.
    const model = [defaultModelForProvider('claude'), MODEL_CATALOG.claude.defaultModel].find((id) => !findModel('claude', id)?.fallsBack);
    const key = `${session.id}:${hook.last_hook_event_at}`;
    const unavailable = hook.error && MODEL_UNAVAILABLE_RE.test(hook.detail);
    // Only a stop still in force on a live session: a restart must not revive an old stop or an ended session.
    const inForce = (hook.until || Number(hook.last_hook_event_at) + HOOK_STATE_TTL_MS) > Date.now();
    if (!model || modelFallbacks.has(key) || (hook.activity !== 'provider_limit' && !unavailable) || !inForce
      || (session.endedAt && !(session.resumedAt > session.endedAt))) return false;
    modelFallbacks.set(key, false);
    try {
      await adapters.claude.restartSession(app, session.id, { model });
      const { events } = await readHookEventsSince({ workDir: session.workDir, provider: 'claude', sessionId: session.id });
      const prompt = events.findLast((event) => event.eventName === 'UserPromptSubmit')?.prompt;
      // The first input to the relaunched CLI waits for its startup pane, and fails if the CLI exits while starting.
      if (prompt) await adapters.claude.injectStartupText(app, session.id, prompt);
    } catch (err) {
      app.log.warn({ session: session.id, err: err.message }, 'Model fallback failed');
      return false;
    }
    modelFallbacks.set(key, true);
    for (const thread of rooms) {
      await app.agentBusLifecycle.send({ threadId: thread.id, from: { kind: 'claude', sessionId: session.id }, deliveryMode: 'enqueue',
        idempotencyKey: `fable-fallback:${key}`,
        body: `Cadre: claude:${session.id} fell back from ${session.model} to ${model}: ${(hook.detail || hook.error).split('\n')[0]}` });
    }
    return true;
  }

  const reportStalls = createStallWatch({ app, store, adapters, broadcast, wsManager, sessionDeliveryAuditStore });

  async function observeSessions() {
    // First: a limit must be kept before the session that hit it falls back, or ends and loses its hook files.
    if (Object.keys(getAgentProviderPreferencesSync().modelLadders).length) await collectProviderQuota().catch((err) => app.log.warn({ err: err.message }, 'Provider quota collection failed'));
    await returnSpawnResults();
    await reportProviderLimits();
    await recoverQueuedDeliveries();
    await reportStalls();
  }

  if (wsManager?.onChannel) wsManager.onChannel('agent-bus', (socket, channel, data) => {
    if (data?.action !== 'subscribe') return;
    if (channel === 'agent-bus:threads') {
      const runtimeCache = new Map();
      Promise.all(store.listThreads().map(async (thread) => normalizeThreadSummary(
        thread.status === 'open'
          ? await enrichThread(thread, store.getThread(thread.id), runtimeCache)
          : thread
      ))).then((threads) => wsManager.send(socket, channel, 'threads', { threads })).catch(() => {});
      return;
    }
    const prefix = 'agent-bus:thread:';
    if (channel.startsWith(prefix)) threadSnapshot(channel.slice(prefix.length))
      .then((snapshot) => snapshot && wsManager.send(socket, channel, 'snapshot', snapshot)).catch(() => {});
  });

  let running = false;
  const interval = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await observeSessions();
      if (!shouldSuppressSideEffectLoops() && Date.now() - lastHookSweep >= 3_600_000) {
        lastHookSweep = Date.now();
        void app.agentBusLifecycle?.sweepWorktrees?.().catch((err) => app.log.warn({ err: err.message }, 'Managed worktree sweep failed'));
        void sweepStaleRooms?.().catch((err) => app.log.warn({ err: err.message }, 'Stale room sweep failed'));
        void hookRetention.sweep().catch((err) => app.log.warn({ err: err.message }, 'Hook event retention failed'));
      }
    }
    catch (err) { broadcastAlert('observer_error', { error: err.message }, 'error'); }
    finally { running = false; }
  }, observerIntervalMs);
  interval.unref?.();

  app.addHook('onClose', async () => {
    clearInterval(interval);
    await hookRetention.close();
    if (typeof store.close === 'function') await store.close();
  });
}
