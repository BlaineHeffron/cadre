// Signed completion events for sessions and rooms listed in watch files. Opt-in: nothing is sent without a watch.
import { createHmac } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { onAgentSessionDeleted } from '../agent/session-delete-events.mjs';
import { readEnv } from './cadre-env.mjs';

const NON_TERMINAL = new Set(['blocked', 'needs_input']);
let active = null;

const readText = async (path) => (path ? (await readFile(path, 'utf8').catch(() => '')).trim() : '');

async function loadWatch(dir, name) {
  try {
    const file = join(dir, name);
    const watch = JSON.parse(await readFile(file, 'utf8'));
    if (!watch.session && !watch.thread) return null;
    return { ...watch, id: watch.id || name.slice(0, -5), createdMs: watch.createdMs || (await stat(file)).mtimeMs, file, name };
  } catch {
    return null; // half-written or already moved
  }
}

async function loadWatches(dir) {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.json'));
  return (await Promise.all(names.map((name) => loadWatch(dir, name)))).filter(Boolean);
}

const identity = (watch) => JSON.stringify(watch);

async function deliver(watch, payload) {
  const { log, retryDelaysMs } = active;
  const header = readEnv('DUENO_COMPLETION_WEBHOOK_SIGNATURE_HEADER') || 'X-Cadre-Signature';
  const body = JSON.stringify(payload);
  let failure;
  for (const delay of [0, ...retryDelaysMs]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    // Read per attempt: a configured file can be briefly empty or unreadable while it is rewritten.
    const url = readEnv('DUENO_COMPLETION_WEBHOOK_URL') || await readText(readEnv('DUENO_COMPLETION_WEBHOOK_URL_FILE'));
    const secret = await readText(readEnv('DUENO_COMPLETION_WEBHOOK_SECRET_FILE'));
    if (!url || !secret) {
      failure = 'config_unavailable';
      continue;
    }
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    try {
      const response = await fetch(url, {
        method: 'POST', body, signal: AbortSignal.timeout(20_000), redirect: 'error',
        headers: { 'content-type': 'application/json', [header]: `t=${t},v1=${v1}` },
      });
      await response.body?.cancel();
      if (response.ok) return true;
      failure = `HTTP ${response.status}`;
    } catch (err) {
      failure = err.cause?.code || err.name; // messages can carry the URL
    }
  }
  log.warn({ watchId: watch.id, event: payload.event, failure }, 'Completion webhook delivery failed');
  return false;
}

// Posts one event for one watch, in turn with its others; a delivered terminal one ends and archives it unless the file changed.
function post(watch, { event, revision = '', ...details }) {
  const { dir, sent, queues } = active;
  const owner = identity(watch);
  const terminal = !NON_TERMINAL.has(event);
  const key = `${owner}:${event}:${terminal ? '' : revision}`;
  if (sent.has(owner) || sent.has(key)) return;
  sent.add(key);
  const next = (queues.get(owner) || Promise.resolve()).then(async () => {
    if (sent.has(owner)) return;
    const delivered = await deliver(watch, {
      watchId: watch.id, event, session: watch.session, thread: watch.thread, ...details,
      doneFile: watch.doneFile, waiting: watch.waiting, askId: watch.askId, at: new Date().toISOString(),
    });
    if (!delivered) sent.delete(key);
    else if (terminal) {
      sent.add(owner);
      await mkdir(join(dir, 'done'), { recursive: true });
      if (identity(await loadWatch(dir, watch.name)) === owner) await rename(watch.file, join(dir, 'done', watch.name));
    }
  });
  queues.set(owner, next.catch(() => {}));
  return next;
}

const warnFailed = (log, event) => (err) => log.warn({ event, err: err.code || err.name }, 'Completion webhook failed');

/** session is "kind:id"; thread is a room id. A ready event needs completedTurnAt newer than the watch. Never rejects. */
export async function emitCompletion({ session, thread, completedTurnAt = 0, ...details }) {
  if (!active) return;
  const { dir, log } = active;
  await loadWatches(dir).then((watches) => Promise.all(watches
    .filter((watch) => (session && watch.session === session) || (thread && watch.thread === thread))
    .filter((watch) => details.event !== 'ready' || completedTurnAt > watch.createdMs)
    .map((watch) => post(watch, details)))).catch(warnFailed(log, details.event));
}

/** Alert from notifyPush: a blocked prompt, or the finished-work edge. */
export function emitAlertCompletion(provider, alert) {
  const asks = ['permission', 'confirmation', 'selection'].includes(alert.interaction?.kind);
  const event = alert.status === 'blocked' ? (asks ? 'needs_input' : 'blocked') : alert.status === 'ready' ? 'ready' : '';
  if (!event) return;
  void emitCompletion({
    event, session: `${provider.id}:${alert.sessionId}`, sessionName: alert.sessionName, status: alert.status,
    reason: alert.reason, snippet: String(alert.snippet || alert.interaction?.detail || '').slice(0, 300),
    completedTurnAt: alert.completedTurnAt, revision: alert.promptRevision ?? alert.revision ?? alert.interaction?.fingerprint,
  });
}

async function emitTimeouts() {
  const { dir, log } = active;
  const overdue = (watch) => Date.now() - watch.createdMs > (watch.deadlineHours || 6) * 3_600_000;
  await Promise.all((await loadWatches(dir)).filter(overdue).map((watch) => post(watch, { event: 'timeout' })))
    .catch(warnFailed(log, 'timeout'));
}

/** Sending is a side effect, so servers with loops suppressed pass enabled: false. Returns a stop function. */
export function startCompletionWebhook({ enabled = true, log = console, tickMs = 60_000, retryDelaysMs = [1000, 5000, 15_000] } = {}) {
  const configured = (readEnv('DUENO_COMPLETION_WEBHOOK_URL') || readEnv('DUENO_COMPLETION_WEBHOOK_URL_FILE'))
    && readEnv('DUENO_COMPLETION_WEBHOOK_SECRET_FILE');
  if (!enabled || !configured) return () => {};
  const dir = readEnv('DUENO_COMPLETION_WEBHOOK_WATCH_DIR') || join(homedir(), 'handoff', '.reid-watch');
  active = { dir, log, retryDelaysMs, sent: new Set(), queues: new Map() };
  const timer = setInterval(() => void emitTimeouts(), tickMs);
  timer.unref();
  const unsubscribe = onAgentSessionDeleted(({ kind, sessionId }) => void emitCompletion({ event: 'session_ended', session: `${kind}:${sessionId}` }));
  return () => {
    clearInterval(timer);
    unsubscribe();
    active = null;
  };
}
