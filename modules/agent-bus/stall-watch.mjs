import { stat } from 'node:fs/promises';
import { buildHookSessionPaths, knownSessions, readHookEventsSince } from '../agent/hook-events.mjs';
import { readHookSessionMetadata } from '../session-state/providers/hook.mjs';

export const STALL_MS = 30 * 60_000;

const keyOf = (ref) => `${ref.kind || ref.provider}:${ref.sessionId || ref.id}`;
const latest = (...times) => Math.max(0, ...times.map((time) => new Date(time || 0).getTime() || 0));
export const isExited = (session) => session.exited || session.lifecycle === 'interrupted'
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
    // Where one id is listed twice, the entry that says who to tell wins.
    const sessions = new Map([...knownSessions()].sort((a, b) => Boolean(a.metadata?.spawnedBy) - Boolean(b.metadata?.spawnedBy))
      .map((session) => [`${session.provider}:${session.id}`, session]));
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
      // Only the parent's own children. Spawners form a tree, so waiting on children cannot loop.
      const members = (thread.participants || []).map((ref) => sessions.get(keyOf(ref)))
        .filter((item) => item?.metadata?.spawner && keyOf(item.metadata.spawner) === keyOf(parent));
      if (members.length) watches.push({ key: `room:${thread.id}`, parent, members, room: thread });
    }
    for (const watch of watches) {
      // 'ended' is a termination, except on a worker, which says when the process exited on its own.
      watch.members = watch.members.filter((item) => (item.lifecycle !== 'ended' || item.exited) && !item.launchError && !item.metadata?.handoffTo);
    }

    // The messages that are this watch's traffic, and when (and by which message) the parent last sent work.
    const traffic = (watch) => {
      const parent = keyOf(watch.parent);
      const threadId = watch.room?.id || watch.dm;
      const messages = threadId ? store.getThread(threadId, { includeDeliveries: false }).messages : [];
      const sent = messages.filter((message) => message.from && keyOf(message.from) === parent);
      if (watch.room) return { messages, work: latest(watch.room.createdAt, ...sent.map((message) => message.createdAt)) };
      const [child] = watch.members;
      const audit = (sessionDeliveryAuditStore?.listAll({ kind: child.provider, sessionId: child.id }) || [])
        .filter((entry) => ['message', 'prompt'].includes(entry.metadata?.operation) && entry.source !== 'agent_bus');
      // A send is dated by when it began: a record can follow the prompt hook. Records are newest first, so the
      // oldest of a transaction wins; a failed or dropped one is no work.
      const dead = new Set(audit.filter((entry) => ['failed', 'dropped'].includes(entry.status)).map((entry) => entry.metadata.transactionId || entry.id));
      const began = new Map(audit.map((entry) => [entry.metadata.transactionId || entry.id, entry.metadata.startedAt || entry.createdAt]));
      const inputs = [...began].filter(([id]) => !dead.has(id)).map(([, at]) => at);
      // Forwarding switched on later (resultsSince) covers only work sent from then on.
      const work = latest(child.metadata.resultsSince === undefined && (child.created ?? child.createdAt),
        ...sent.map((message) => message.createdAt), ...inputs);
      return { messages, work, workId: sent.find((message) => message.createdAt === work)?.id };
    };

    // When the work last sent was answered, or 0.
    const answeredAt = async (watch, { messages, work, workId }) => {
      if (watch.room) {
        return latest(...messages.filter((message) => message.type === 'result' && message.createdAt >= work
          && keyOf(message.from) !== keyOf(watch.parent)).map((message) => message.createdAt));
      }
      const [child] = watch.members;
      const childKey = `${child.provider}:${child.id}`;
      const { events } = await readHookEventsSince({ workDir: child.workDir, provider: child.provider, sessionId: child.id });
      // The turn that took the work: the prompt naming the message, else (no message, or a worker's log without
      // prompt text) the first one since. An earlier turn's result can arrive later and does not answer it.
      const pickup = events.findIndex((event) => event.eventName === 'UserPromptSubmit'
        && (workId && event.prompt ? event.prompt.includes(workId) : latest(event.loggedAt) >= work));
      const from = pickup < 0 ? work : latest(events[pickup].loggedAt);
      return latest(...messages.filter((message) => {
        if (keyOf(message.from) !== childKey) return false;
        // A returned turn is keyed by its Stop's position in the log.
        if (message.idempotencyKey?.startsWith(`spawn-result:${childKey}:`)) {
          return pickup >= 0 && Number(message.idempotencyKey.split(':').at(-1)) >= pickup;
        }
        // A child that wrote to its parent itself has no second copy of that turn returned.
        return message.createdAt >= from && (message.type === 'result' || (!message.idempotencyKey
          && events.some((event) => event.eventName === 'Stop' && latest(event.loggedAt) >= message.createdAt)));
      }).map((message) => message.createdAt));
    };

    // A session waiting on children of its own progresses while they do, has STALL_MS after their report, and
    // progresses when their answer arrives.
    const times = new Map();
    const since = (session) => {
      const key = `${session.provider}:${session.id}`;
      if (!times.has(key)) {
        times.set(key, progressOf(session).then(async (own) => {
          let at = own;
          if (Date.now() - at < STALL_MS) return at;
          for (const watch of watches.filter((item) => keyOf(item.parent) === key && item.members.length)) {
            const state = traffic(watch);
            at = Math.max(at, await answeredAt(watch, state)
              || latest(state.work, ...await Promise.all(watch.members.map(since))) + STALL_MS);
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
      if (!await answeredAt(watch, state)) {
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
