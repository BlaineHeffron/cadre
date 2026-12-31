import { stat } from 'node:fs/promises';
import { knownSessions, readHookEventsSince } from '../agent/hook-events.mjs';
import { readHookSessionMetadata } from '../session-state/providers/hook.mjs';

export const STALL_MS = 30 * 60_000;

const keyOf = (ref) => `${ref.kind || ref.provider}:${ref.sessionId || ref.id}`;
const latest = (...times) => Math.max(0, ...times.map((time) => new Date(time || 0).getTime() || 0));
export const isExited = (session) => session.exited || session.lifecycle === 'interrupted'
  || Boolean(session.endedAt && !(session.resumedAt > session.endedAt));

// The last sign of real work: a hook the CLI ran, the transcript, or a structured session's journal (updatedAt).
// The hook log's mtime would count state observations too. A worker's session reports its own (progressAt).
export async function progressOf(session) {
  const hook = await readHookSessionMetadata({ workDir: session.workDir, provider: session.provider, sessionId: session.id });
  const path = hook.transcriptPath || session.transcriptPath;
  return latest(session.created ?? session.createdAt, session.resumedAt, session.updatedAt, session.progressAt, hook.updatedAt,
    path ? await stat(path).then((info) => info.mtimeMs, () => 0) : 0);
}

const eventAt = (event) => latest(event.occurredAt || event.loggedAt);
const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// Tells a parent once when a child it spawned (spawn_session with returnResults, or a room it owns) makes no progress
// for STALL_MS, or each time one exits, with no result since the work it was last sent. A failed start is sessionFailed's report.
export function createStallWatch({ app, store, adapters, broadcast, wsManager, sessionDeliveryAuditStore }) {
  const startedAt = Date.now();
  const judged = new Set(); // stalls and exits already settled, so an idle child's log is read once
  const seenExits = new Set(); // an exit is judged a pass later, after its last turn's result has been returned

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

    // The messages that are this watch's traffic, when the parent last sent work, and what that work said.
    const traffic = (watch) => {
      const parent = keyOf(watch.parent);
      const threadId = watch.room?.id || watch.dm;
      const messages = threadId ? store.getThread(threadId, { includeDeliveries: false }).messages : [];
      const sent = messages.filter((message) => message.from && keyOf(message.from) === parent)
        .map((message) => ({ at: message.createdAt, mark: message.id }));
      if (watch.room) return { messages, work: latest(watch.room.createdAt, ...sent.map((item) => item.at)) };
      const [child] = watch.members;
      const audit = (sessionDeliveryAuditStore?.listAll({ kind: child.provider, sessionId: child.id }) || [])
        .filter((entry) => ['message', 'prompt'].includes(entry.metadata?.operation) && entry.source !== 'agent_bus');
      // A send is dated by when it began: a record can follow the prompt hook. Records are newest first, so the
      // oldest of a transaction wins; a failed or dropped one is no work.
      const idOf = (entry) => entry.metadata.transactionId || entry.id;
      const dead = new Set(audit.filter((entry) => ['failed', 'dropped'].includes(entry.status)).map(idOf));
      const inputs = [...new Map(audit.filter((entry) => !dead.has(idOf(entry))).map((entry) => [idOf(entry),
        // Codex's prompt is logged late, so its turn is known by the text; other logs are in send order.
        { at: latest(entry.metadata.startedAt || entry.createdAt),
          mark: child.provider === 'codex' ? flat(entry.textPreview).replace(/\.\.\.$/, '') : '' }])).values()];
      // A worker's inputs are stamped on its hub entry (inputAt).
      const all = [...sent, ...inputs, { at: latest(child.inputAt) },
        { at: child.metadata.resultsSince === undefined ? latest(child.created ?? child.createdAt) : 0 }];
      const last = all.reduce((best, item) => item.at > best.at ? item : best, { at: 0 });
      // Forwarding switched on later covers only work sent from then on.
      return { messages, work: last.at >= (child.metadata.resultsSinceAt || 0) ? last.at : 0, mark: last.mark };
    };

    // When the work last sent was answered, or 0.
    const answeredAt = async (watch, { messages, work, mark }) => {
      if (watch.room) {
        // Cadre's own failure and provider-limit notices do not answer the room.
        return latest(...messages.filter((message) => message.type === 'result' && message.createdAt >= work
          && message.from.kind !== 'system' && !message.metadata?.providerLimit && keyOf(message.from) !== keyOf(watch.parent))
          .map((message) => message.createdAt));
      }
      const [child] = watch.members;
      const childKey = `${child.provider}:${child.id}`;
      const { events } = await readHookEventsSince({ workDir: child.workDir, provider: child.provider, sessionId: child.id });
      // The turn that took the work: the first prompt since it that carries it (or any, with nothing to match).
      // An earlier turn's result can arrive later, or for the same words, and does not answer it.
      const pickup = events.findIndex((event) => event.eventName === 'UserPromptSubmit' && eventAt(event) >= work
        && (!mark || !event.prompt || flat(event.prompt).includes(mark)));
      // Codex logs a prompt only when its turn ends, after anything the child wrote during it.
      const from = pickup >= 0 && child.provider !== 'codex' ? eventAt(events[pickup]) : work;
      return latest(...messages.filter((message) => {
        if (keyOf(message.from) !== childKey) return false;
        // A returned turn is keyed by its Stop's position in the log.
        if (message.idempotencyKey?.startsWith(`spawn-result:${childKey}:`)) {
          return pickup >= 0 && Number(message.idempotencyKey.split(':').at(-1)) >= pickup;
        }
        // A child that wrote to its parent itself has no second copy of that turn returned.
        return message.createdAt >= from && (message.type === 'result' || (!message.idempotencyKey && pickup >= 0
          && events.slice(pickup).some((event) => event.eventName === 'Stop' && eventAt(event) >= message.createdAt)));
      }).map((message) => message.createdAt));
    };

    // A session waiting on children of its own progresses when they do: their real progress and answers, and the
    // work it sends them.
    const times = new Map();
    const since = (session) => {
      const key = `${session.provider}:${session.id}`;
      if (!times.has(key)) {
        times.set(key, progressOf(session).then(async (own) => {
          let at = own;
          if (Date.now() - at < STALL_MS) return at;
          for (const watch of watches.filter((item) => keyOf(item.parent) === key && item.members.length)) {
            const state = traffic(watch);
            if (!state.work) continue;
            at = latest(at, state.work, await answeredAt(watch, state),
              ...await Promise.all(watch.members.filter((item) => !isExited(item)).map(since)));
          }
          return at;
        }));
      }
      return times.get(key);
    };

    // Returns false when the report could not be sent, to try again.
    const report = async (watch, members, mark, what) => {
      const who = members.map((item) => `${item.provider}:${item.id}`).join(', ');
      const body = `Cadre: ${who} ${what}`;
      const idempotencyKey = `stall-watch:${mark}`;
      if (watch.room) {
        const notice = await store.createMessage({ threadId: watch.room.id, from: { kind: 'system', sessionId: 'agent-bus' },
          targets: [watch.parent], createdBy: 'agent-bus', body, idempotencyKey });
        broadcast(wsManager, `agent-bus:thread:${watch.room.id}`, 'message_created', notice);
        return true;
      }
      const sent = await app.agentBusLifecycle.directMessage({ from: { kind: members[0].provider, sessionId: members[0].id },
        target: watch.parent, body, idempotencyKey, senderEnded: true });
      // A parent that is gone (404, 410) has nobody to tell.
      if (sent.statusCode < 400 || [404, 410].includes(sent.statusCode)) return true;
      app.log.warn({ session: who, error: sent.payload?.error }, 'Stall report failed; retrying');
      return false;
    };

    // What went quiet before this process started was reported by the last one, or is long abandoned.
    const abandoned = (at) => at < startedAt - STALL_MS;
    for (const watch of watches) {
      for (const member of watch.members.filter(isExited)) {
        // One report for each attempt that exits.
        const mark = `exit:${watch.key}:${member.id}:${member.exitedAt || member.activeAttemptId || member.endedAt}`;
        if (judged.has(mark)) continue;
        if (!seenExits.has(mark)) { seenExits.add(mark); continue; }
        const state = traffic(watch);
        if (!state.work || abandoned(latest(state.work, await since(member)))) continue;
        if (await answeredAt(watch, state) || await report(watch, [member], mark, 'exited without a result.')) judged.add(mark);
      }
      const live = watch.members.filter((item) => !isExited(item));
      if (!live.length) continue;
      const progress = latest(...await Promise.all(live.map(since)));
      // Messages and the audit log are read only for a child that has gone quiet.
      if (Date.now() - progress < STALL_MS) continue;
      const state = traffic(watch);
      if (!state.work) continue;
      const own = live.map((item) => `${item.provider}:${item.id}`);
      const at = latest(state.work, progress,
        ...state.messages.filter((message) => message.from && own.includes(keyOf(message.from)) && !message.idempotencyKey).map((message) => message.createdAt));
      const mark = `stall:${watch.key}:${at}`;
      if (Date.now() - at < STALL_MS || abandoned(at) || judged.has(mark)) continue;
      if (await answeredAt(watch, state) || await report(watch, live, mark, `stalled: no progress for ${STALL_MS / 60_000} minutes.`)) judged.add(mark);
    }
  };
}
