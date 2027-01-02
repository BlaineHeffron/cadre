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

async function loadWatches(dir) {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.json'));
  return (await Promise.all(names.map(async (name) => {
    try {
      const file = join(dir, name);
      const watch = JSON.parse(await readFile(file, 'utf8'));
      return { ...watch, id: watch.id || name.slice(0, -5), createdMs: watch.createdMs || (await stat(file)).mtimeMs, file, name };
    } catch {
      return null; // half-written or already moved
    }
  }))).filter(Boolean);
}

async function deliver(watch, payload) {
  const { log, retryDelaysMs } = active;
  const url = readEnv('CADRE_COMPLETION_WEBHOOK_URL') || await readText(readEnv('CADRE_COMPLETION_WEBHOOK_URL_FILE'));
  const secret = await readText(readEnv('CADRE_COMPLETION_WEBHOOK_SECRET_FILE'));
  if (!url || !secret) return false;
  const header = readEnv('CADRE_COMPLETION_WEBHOOK_SIGNATURE_HEADER') || 'X-Cadre-Signature';
  const body = JSON.stringify(payload);
  let failure;
  for (const delay of [0, ...retryDelaysMs]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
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

/**
 * session is "kind:id"; thread is a room id. A ready event needs completedTurnAt newer than the watch,
 * and the done marker when the watch names one. Never rejects.
 */
export async function emitCompletion({ event, session, thread, watchId, completedTurnAt = 0, revision = '', ...details }) {
  if (!active) return;
  const { dir, sent, log } = active;
  try {
    await Promise.all((await loadWatches(dir)).map(async (watch) => {
      if (!((session && watch.session === session) || (thread && watch.thread === thread) || watch.id === watchId)) return;
      if (event === 'ready') {
        if (!(completedTurnAt > watch.createdMs)) return;
        if (watch.doneFile && watch.marker && !(await readText(watch.doneFile)).includes(watch.marker)) return;
      }
      const owner = `${watch.id}:${watch.createdMs}`;
      const key = NON_TERMINAL.has(event) ? `${owner}:${event}:${revision}` : owner;
      if (sent.has(key)) return;
      sent.add(key);
      const delivered = await deliver(watch, {
        watchId: watch.id, event, session: watch.session, thread: watch.thread, ...details,
        doneFile: watch.doneFile, waiting: watch.waiting, askId: watch.askId, at: new Date().toISOString(),
      });
      if (!delivered) sent.delete(key);
      else if (!NON_TERMINAL.has(event)) {
        await mkdir(join(dir, 'done'), { recursive: true });
        await rename(watch.file, join(dir, 'done', watch.name));
      }
    }));
  } catch (err) {
    log.warn({ event, err: err.code || err.name }, 'Completion webhook failed');
  }
}

/** Alert from notifyPush: a blocked prompt, or the finished-work edge. */
export function emitAlertCompletion(provider, alert) {
  const asks = ['permission', 'confirmation', 'selection'].includes(alert.interaction?.kind);
  const event = alert.status === 'blocked' ? (asks ? 'needs_input' : 'blocked') : alert.status === 'ready' ? 'ready' : '';
  if (!event) return;
  void emitCompletion({
    event, session: `${provider.id}:${alert.sessionId}`, sessionName: alert.sessionName, status: alert.status,
    reason: alert.reason, snippet: String(alert.snippet || alert.interaction?.detail || '').slice(0, 300),
    completedTurnAt: alert.completedTurnAt, revision: alert.interaction?.fingerprint || alert.revision,
  });
}

async function emitTimeouts() {
  for (const watch of await loadWatches(active.dir)) {
    if (Date.now() - watch.createdMs > (watch.deadlineHours || 6) * 3_600_000) {
      await emitCompletion({ event: 'timeout', watchId: watch.id });
    }
  }
}

/** Sending is a side effect, so servers with loops suppressed pass enabled: false. Returns a stop function. */
export function startCompletionWebhook({ enabled = true, log = console, tickMs = 60_000, retryDelaysMs = [1000, 5000, 15_000] } = {}) {
  const configured = (readEnv('CADRE_COMPLETION_WEBHOOK_URL') || readEnv('CADRE_COMPLETION_WEBHOOK_URL_FILE'))
    && readEnv('CADRE_COMPLETION_WEBHOOK_SECRET_FILE');
  if (!enabled || !configured) return () => {};
  const dir = readEnv('CADRE_COMPLETION_WEBHOOK_WATCH_DIR') || join(homedir(), 'handoff', '.reid-watch');
  active = { dir, log, retryDelaysMs, sent: new Set() };
  const timer = setInterval(() => void emitTimeouts(), tickMs);
  timer.unref();
  const unsubscribe = onAgentSessionDeleted(({ kind, sessionId }) => void emitCompletion({ event: 'session_ended', session: `${kind}:${sessionId}` }));
  return () => {
    clearInterval(timer);
    unsubscribe();
    active = null;
  };
}
