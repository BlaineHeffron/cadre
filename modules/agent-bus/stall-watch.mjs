import { stat } from 'node:fs/promises';
import { buildHookSessionPaths, knownSessions, readHookEventsSince } from '../agent/hook-events.mjs';
import { readHookSessionMetadata } from '../session-state/providers/hook.mjs';

export const STALL_MS = 30 * 60_000;

const keyOf = (ref) => `${ref.kind || ref.provider}:${ref.sessionId || ref.id}`;
const latest = (...times) => Math.max(0, ...times.map((time) => new Date(time || 0).getTime() || 0));
const isExited = (session) => session.exited || session.lifecycle === 'interrupted'
  || Boolean(session.endedAt && !(session.resumedAt > session.endedAt));

// The last sign of work: hook events, the transcript, or a structured session's journal (updatedAt). A worker's
// session reports its own (progressAt).
export async function progressOf(session) {
  const file = { workDir: session.workDir, provider: session.provider, sessionId: session.id };
  const mtime = (path) => path ? stat(path).then((info) => info.mtimeMs, () => 0) : 0;
  const hook = await readHookSessionMetadata(file);
  return latest(session.created ?? session.createdAt, session.resumedAt, session.updatedAt, session.progressAt,
    await mtime((await buildHookSessionPaths(file)).eventsPath), await mtime(hook.transcriptPath || session.transcriptPath));
}

// Tells a parent once when a child it spawned (spawn_session with returnResults, or a room it owns) makes no progress
// for STALL_MS or exits, with no result since the work it was last sent. A failed start is sessionFailed's report.
export function createStallWatch({ app, store, adapters, broadcast, wsManager, sessionDeliveryAuditStore }) {
  const startedAt = Date.now();
  const judged = new Map(); // watch key -> the state it was last settled in, so idle children's logs are read once

  return async function reportStalls() {
    const sessions = new Map([...knownSessions()].map((session) => [`${session.provider}:${session.id}`, session]));
    const threads = store.listThreads();
    const dms = new Map(threads.filter((thread) => thread.metadata?.dm).map((thread) => [thread.metadata.dmKey, thread.id]));
    const watches = [];
    for (const [key, child] of sessions) {
      const parent = child.metadata?.spawnedBy;
      if (parent) watches.push({ key: `child:${key}`, parent, members: [child], dm: dms.get([key, keyOf(parent)].sort().join('|')) });
    }
    for (const thread of threads) {
      const parent = thread.createdBy;
      if (thread.status !== 'open' || thread.metadata?.dm || !adapters[parent?.kind]) continue;
      const members = (thread.participants || []).filter((ref) => keyOf(ref) !== keyOf(parent)).map((ref) => sessions.get(keyOf(ref))).filter(Boolean);
      if (members.length) watches.push({ key: `room:${thread.id}`, parent, members, room: thread });
    }
    for (const watch of watches) {
      watch.members = watch.members.filter((item) => item.lifecycle !== 'ended' && !item.launchError && !item.metadata?.handoffTo);
    }

    // The messages that are this watch's traffic, and when the parent last sent work.
    const traffic = (watch) => {
      const parent = keyOf(watch.parent);
      const threadId = watch.room?.id || watch.dm;
      const messages = threadId ? store.getThread(threadId, { includeDeliveries: false }).messages : [];
      const sent = messages.filter((message) => message.from && keyOf(message.from) === parent).map((message) => message.createdAt);
      if (watch.room) return { messages, work: latest(watch.room.createdAt, ...sent) };
      const [child] = watch.members;
      const inputs = (sessionDeliveryAuditStore?.listAll({ kind: child.provider, sessionId: child.id }) || [])
        .filter((entry) => ['message', 'prompt'].includes(entry.metadata?.operation) && entry.source !== 'agent_bus'
          && !['failed', 'dropped'].includes(entry.status)).map((entry) => entry.createdAt);
      // Forwarding switched on later (resultsSince) covers only work sent from then on.
      return { messages, work: latest(child.metadata.resultsSince === undefined && (child.created ?? child.createdAt), ...sent, ...inputs) };
    };

    const hasResult = async (watch, { messages, work }) => {
      if (watch.room) {
        return messages.some((message) => message.type === 'result' && message.createdAt >= work && keyOf(message.from) !== keyOf(watch.parent));
      }
      const [child] = watch.members;
      const { events } = await readHookEventsSince({ workDir: child.workDir, provider: child.provider, sessionId: child.id });
      // A follow-up sent mid-turn starts later; the earlier turn's result does not answer it.
      const from = latest(events.find((event) => event.eventName === 'UserPromptSubmit' && latest(event.loggedAt) >= work)?.loggedAt) || work;
      // A child that wrote to its parent itself has no second copy of that turn returned.
      return messages.some((message) => message.createdAt >= from && keyOf(message.from) === `${child.provider}:${child.id}`
        && (message.type === 'result' || (!message.idempotencyKey && events.some((event) => event.eventName === 'Stop'
          && latest(event.loggedAt) >= message.createdAt))));
    };

    // A session waiting on children of its own progresses while they do, and has STALL_MS after their report.
    const times = new Map();
    const since = (session) => {
      const key = `${session.provider}:${session.id}`;
      if (!times.has(key)) {
        times.set(key, progressOf(session).then(async (own) => {
          let at = own;
          if (Date.now() - at < STALL_MS) return at;
          for (const watch of watches.filter((item) => keyOf(item.parent) === key && item.members.length)) {
            const state = traffic(watch);
            if (await hasResult(watch, state)) continue;
            at = Math.max(at, latest(state.work, ...await Promise.all(watch.members.map(since))) + STALL_MS);
          }
          return at;
        }));
      }
      return times.get(key);
    };

    for (const watch of watches) {
      if (!watch.members.length) continue;
      const exited = watch.members.find(isExited);
      const progress = latest(...await Promise.all(watch.members.map(since)));
      // Messages and the audit log are read only for a child that has gone quiet or exited.
      if (!exited && Date.now() - progress < STALL_MS) continue;
      const state = traffic(watch);
      if (!state.work) continue;
      const own = watch.members.map((item) => `${item.provider}:${item.id}`);
      const at = latest(state.work, progress,
        ...state.messages.filter((message) => message.from && own.includes(keyOf(message.from)) && !message.idempotencyKey).map((message) => message.createdAt));
      // What went quiet before this process started was reported by the last one, or is long abandoned.
      if ((!exited && Date.now() - at < STALL_MS) || at < startedAt - STALL_MS) continue;
      const mark = exited ? `exit:${state.work}` : `stall:${at}`;
      if (judged.get(watch.key) === mark) continue;
      if (!await hasResult(watch, state)) {
        const who = exited ? `${exited.provider}:${exited.id}` : own.join(', ');
        const body = exited ? `Cadre: ${who} exited without a result.` : `Cadre: ${who} stalled: no progress for ${STALL_MS / 60_000} minutes.`;
        const idempotencyKey = `stall-watch:${watch.key}:${mark}`;
        if (watch.room) {
          const notice = await store.createMessage({ threadId: watch.room.id, from: { kind: 'system', sessionId: 'agent-bus' },
            targets: [watch.parent], createdBy: 'agent-bus', body, idempotencyKey });
          broadcast(wsManager, `agent-bus:thread:${watch.room.id}`, 'message_created', notice);
        } else {
          const [child] = watch.members;
          const sent = await app.agentBusLifecycle.directMessage({ from: { kind: child.provider, sessionId: child.id },
            target: watch.parent, body, idempotencyKey, senderEnded: true });
          // A parent that is gone (404, 410) has nobody to tell.
          if (sent.statusCode >= 400 && ![404, 410].includes(sent.statusCode)) {
            app.log.warn({ session: who, error: sent.payload?.error }, 'Stall report failed; retrying');
            continue;
          }
        }
      }
      judged.set(watch.key, mark);
    }
  };
}
