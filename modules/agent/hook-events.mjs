import { appendFile, lstat, mkdir, open, opendir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveHookState } from '../session-state/providers/hook.mjs';

// Claude Code plugin that forwards lifecycle hooks to scripts/agent-hooks/log-event.mjs.
export const CLAUDE_FLEET_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/agent-hooks/claude-fleet');
// Codex runs it as its notify program at each turn end (`-c notify=[...]`, one session's launch only).
export const CODEX_NOTIFY_ARGS = ['-c', `notify=${JSON.stringify([process.execPath, resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/agent-hooks/log-event.mjs'), '--provider', 'codex'])}`];

// agy's first input on launch and resume: a priming turn its workspace hook ends before any model call.
export const AGY_CONNECT_INPUT = 'cadre:connect';
const AGY_REPLY_TAIL_BYTES = 512 * 1024;

const HOOKS_DIRNAME = join('.agent_bus', 'hooks');
const STATE_DIRNAME = join(HOOKS_DIRNAME, 'state');
const hookSessionRegistries = new Map();
const isDirectory = (path) => lstat(path).then((info) => info.isDirectory(), () => false);

export function registerHookSessionRegistry(provider, getSessions) {
  hookSessionRegistries.set(getSessions, provider);
  return () => hookSessionRegistries.delete(getSessions);
}

export function* knownSessions() {
  for (const [getSessions, provider] of hookSessionRegistries) {
    for (const [id, meta] of getSessions()) yield { ...meta, provider, id };
  }
}

export async function removeSessionHookFiles(options) {
  const paths = await buildHookSessionPaths(options);
  if (!await isDirectory(join(paths.rootDir, '.agent_bus')) || !await isDirectory(paths.hooksDir)) return;
  await rm(paths.eventsPath, { force: true });
  if (await isDirectory(paths.stateDir)) await rm(paths.statePath, { force: true });
}

// One open directory cursor keeps even very large hook directories bounded.
export function createHookEventRetention({ store, retentionDays = 7 } = {}) {
  let roots;
  let workDirs;
  let directory;
  let root;
  let running = false;
  let closed = false;
  let finished;
  function liveFiles() {
    const files = new Set();
    for (const session of knownSessions()) {
      if ((session.endedAt && !(session.resumedAt > session.endedAt)) || session.lifecycle === 'ended') continue;
      for (const id of [session.id, session.cliSessionId].filter(Boolean)) {
        files.add(`${sanitizeFileToken(session.provider)}-${sanitizeFileToken(id)}.jsonl`);
      }
    }
    return files;
  }
  return {
    async sweep({ now = Date.now() } = {}) {
      if (closed || running || !(retentionDays >= 0)) return;
      running = true;
      try {
        if (!roots) {
          const saved = await store.load().catch(() => []);
          roots = new Set(Array.isArray(saved) ? saved.filter((value) => typeof value === 'string').slice(0, 256) : []);
        }
        const before = JSON.stringify([...roots].sort());
        workDirs ||= knownSessions();
        for (let i = 0; i < 16; i++) {
          const next = workDirs.next();
          if (next.done) { workDirs = null; break; }
          if (!next.value.workDir) continue;
          const candidate = await resolveHookProjectRoot(next.value.workDir);
          if (roots.size < 256 && await isDirectory(join(candidate, '.agent_bus'))
            && await isDirectory(join(candidate, HOOKS_DIRNAME))) roots.add(candidate);
        }
        let entries = 0;
        const live = liveFiles();
        const rootLimit = Math.min(4, roots.size);
        for (let scanned = 0; scanned < rootLimit && entries < 128 && roots.size; scanned++) {
          if (!directory) {
            root = roots.values().next().value;
            roots.delete(root);
            if (!await isDirectory(join(root, '.agent_bus'))) continue;
            const hooksDir = join(root, HOOKS_DIRNAME);
            if (!await isDirectory(hooksDir)) continue;
            roots.add(root);
            directory = await opendir(hooksDir);
          }
          while (entries < 128) {
            const entry = await directory.read();
            if (!entry) { await directory.close(); directory = null; break; }
            entries++;
            if (!entry.isFile() || !/^(?:codex-app-server|claude|codex|pi|agy|deepseek)-[A-Za-z0-9._-]+\.jsonl$/.test(entry.name)
              || live.has(entry.name)) continue;
            const eventsPath = join(root, HOOKS_DIRNAME, entry.name);
            const info = await lstat(eventsPath).catch(() => null);
            if (!info?.isFile() || info.mtimeMs > now - retentionDays * 86_400_000 || liveFiles().has(entry.name)) continue;
            await rm(eventsPath, { force: true });
            const stateDir = join(root, STATE_DIRNAME);
            if (await isDirectory(stateDir)) {
              await rm(join(stateDir, entry.name.replace(/\.jsonl$/, '.json')), { force: true });
            }
          }
        }
        if (JSON.stringify([...roots].sort()) !== before) await store.save([...roots]);
      } catch (error) {
        await directory?.close().catch(() => {});
        directory = null;
        throw error;
      } finally { running = false; finished?.(); }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (running) await new Promise((resolveFinished) => { finished = resolveFinished; });
      await directory?.close();
      directory = null;
      await store.close?.();
    },
  };
}

function normalizeText(value = '') {
  return typeof value === 'string' ? value.trim() : '';
}

function sanitizeFileToken(value = '') {
  return String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    || 'unknown';
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function resolveHookProjectRoot(startCwd = '') {
  const fallback = resolve(startCwd || process.cwd());
  let current = fallback;
  while (true) {
    if (await pathExists(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (!parent || parent === current) return fallback;
    current = parent;
  }
}

export async function buildHookSessionPaths({ workDir = '', provider = '', sessionId = '' } = {}) {
  const rootDir = await resolveHookProjectRoot(workDir || process.cwd());
  const safeProvider = sanitizeFileToken(provider || 'unknown');
  const safeSessionId = sanitizeFileToken(sessionId || 'unknown');
  const hooksDir = join(rootDir, HOOKS_DIRNAME);
  const stateDir = join(rootDir, STATE_DIRNAME);
  return {
    rootDir,
    hooksDir,
    stateDir,
    eventsPath: join(hooksDir, `${safeProvider}-${safeSessionId}.jsonl`),
    statePath: join(stateDir, `${safeProvider}-${safeSessionId}.json`),
  };
}

async function readJsonFile(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return {};
  }
}

async function writeJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2));
  await rename(tmpPath, path);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function acquireStateFileLock(path) {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  const startedAt = Date.now();
  while (true) {
    try {
      await mkdir(lockPath);
      return lockPath;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() - startedAt > 5000) {
        const info = await stat(lockPath).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 5000) {
          await rm(lockPath, { recursive: true, force: true }).catch(() => {});
          continue;
        }
      }
      await sleep(10);
    }
  }
}

async function withStateFileLock(path, fn) {
  const lockPath = await acquireStateFileLock(path);
  try {
    return await fn();
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}

function mergeStateSlot(priorState = {}, slotName = '', slotValue = {}) {
  if (!slotName) return { ...priorState };
  return {
    ...priorState,
    [slotName]: slotValue,
  };
}

function mergeSessionMetadata(priorState = {}, event = {}) {
  const prior = priorState?.session && typeof priorState.session === 'object' ? priorState.session : {};
  const transcriptPath = normalizeText(event.transcriptPath) || prior.transcriptPath || '';
  const next = {
    ...prior,
    provider: normalizeText(event.provider) || prior.provider || '',
    cliSessionId: normalizeText(event.sessionId) || prior.cliSessionId || '',
    duenoSessionId: normalizeText(event.duenoSessionId) || prior.duenoSessionId || '',
    cwd: normalizeText(event.cwd) || prior.cwd || '',
    transcriptPath,
    // Where this session's output begins in its transcript; only a resumed transcript holds older history.
    transcriptStartOffset: event.eventName === 'SessionStart' || transcriptPath !== prior.transcriptPath
      ? event.transcriptStartOffset || 0
      : prior.transcriptStartOffset || 0,
    model: normalizeText(event.model) || prior.model || '',
    updatedAt: event.loggedAt || new Date().toISOString(),
  };
  return mergeStateSlot(priorState, 'session', next);
}

export async function recordHookPayload(payload = {}, {
  provider = '',
  duenoSessionId = '',
  workDir = '',
  // Only the event log, which returnResults reads: for a reporter whose events are not reliable session state.
  logOnly = false,
} = {}) {
  const sessionId = normalizeText(payload.session_id);
  const storageSessionId = normalizeText(duenoSessionId) || sessionId;
  const cwd = normalizeText(payload.cwd) || process.cwd();
  // A turn that dies on an API error (Claude's StopFailure, agy's ERROR stop) still ends the turn: record it as a Stop.
  const failed = normalizeText(payload.hook_event_name) === 'StopFailure';
  const eventName = failed ? 'Stop' : normalizeText(payload.hook_event_name);
  const lastAssistantMessage = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()
    ? payload.last_assistant_message
    : failed ? `${normalizeText(provider) || 'session'} stopped with an error: ${payload.error || 'unknown error'}` : '';
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const paths = await buildHookSessionPaths({ workDir: normalizeText(workDir) || cwd, provider, sessionId: storageSessionId });
  const result = await withStateFileLock(paths.statePath, async () => {
    const priorState = await readJsonFile(paths.statePath);
    const loggedAt = Date.now();
    const event = {
      loggedAt: new Date(loggedAt).toISOString(),
      provider: normalizeText(provider || payload.provider || 'unknown'),
      sessionId,
      duenoSessionId: normalizeText(duenoSessionId),
      eventName,
      payload: payload && typeof payload === 'object' ? payload : {},
      turnId: normalizeText(payload.turn_id || payload.tool_use_id || ''),
      cwd,
      transcriptPath: normalizeText(payload.transcript_path || ''),
      transcriptStartOffset: normalizeText(provider || payload.provider) === 'claude' && eventName === 'SessionStart' && payload.source === 'resume'
        ? (await stat(normalizeText(payload.transcript_path)).catch(() => null))?.size || 0
        : 0,
      model: normalizeText(payload.model || ''),
      prompt: eventName === 'UserPromptSubmit' ? prompt : '',
      lastAssistantMessage: eventName === 'Stop' ? lastAssistantMessage : '',
      stopHookActive: payload.stop_hook_active === true,
      blockedByHook: false,
    };
    const limit = failed && PROVIDER_LIMIT_RE.test(String(payload.error || '')) ? {
      provider: normalizeText(payload.provider) || event.provider, model: event.model || normalizeText(priorState.session?.model),
      at: loggedAt, until: limitResetAt(lastAssistantMessage, loggedAt),
    } : null;
    if (limit) event.providerLimit = limit;
    const quota = {
      ...priorState.quota,
      ...(limit ? { limit } : {}),
      ...(payload.rateLimits?.length ? { usage: { at: loggedAt, rateLimits: payload.rateLimits } } : {}),
    };
    const derivedHookState = {
      ...deriveHookState({ provider: event.provider, eventName, payload, at: loggedAt }),
      ...(failed ? { error: normalizeText(payload.error), detail: lastAssistantMessage.trim(), ...providerLimitStop(payload.error, lastAssistantMessage, loggedAt) } : null),
    };
    let mergedState = mergeSessionMetadata(priorState, event);
    mergedState = mergeStateSlot(mergedState, 'hook', derivedHookState);
    if (Object.keys(quota).length) mergedState.quota = quota;
    delete mergedState.pendingBusMessage;

    await mkdir(paths.hooksDir, { recursive: true });
    await appendFile(paths.eventsPath, `${JSON.stringify(event)}\n`);
    if (!logOnly) await writeJsonFile(paths.statePath, mergedState);
    else if (limit) await writeJsonFile(paths.statePath, { ...priorState, quota });
    return { event, stopDecision: null };
  });

  return { ...result, paths };
}

/** The provider limit and usage a session last reported, for model-ladders.mjs. */
export async function readSessionQuota({ workDir, provider, id }) {
  return (await readJsonFile((await buildHookSessionPaths({ workDir, provider, sessionId: id })).statePath)).quota || {};
}

/** Records a limit a session on another machine hit (its worker's event) in the hub's mirror of its hook files. */
export async function recordMirroredLimit(hookFile, limit) {
  const { statePath } = await buildHookSessionPaths(hookFile);
  await withStateFileLock(statePath, async () => writeJsonFile(statePath, { ...await readJsonFile(statePath), quota: { limit } }));
}

const PROVIDER_LIMIT_RE = /quota|rate.?limit|usage limit|hit your (?:usage )?limit|billing_error|RESOURCE_EXHAUSTED|\b429\b|(?:run out of|more|no) credits|insufficient balance/i;
const RESET_UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// Claude: "resets 10am (America/New_York)", "resets Dec 7, 10am (...)". Codex: "try again at 3:05 PM", "try again at Dec 7th, 2026 3:05 PM".
const RESET_CLOCK_RE = /(?:resets?|try again)(?: at)? (?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (?:(\d{4}),? )?)?(\d{1,2})(?::(\d{2}))? ?([ap])m(?: \(([\w/+-]+)\))?/i;

function resetDurationMs(text) {
  const reset = text.match(/(?:resets?|try again) (?:in|after) ~?((?:\d+\s*[dhms][a-z]*\s*)+)/i)?.[1] || '';
  return [...reset.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, n, unit]) => sum + Number(n) * RESET_UNIT_MS[unit.toLowerCase()], 0);
}

// Wall-clock fields of `at` in a time zone (undefined: this machine's), as if they were UTC.
function zonedClock(at, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
    day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** When the limit an error text names resets: a duration, or the next time its clock time comes round; 0 when it gives neither. */
export function limitResetAt(text = '', at = Date.now()) {
  const ms = resetDurationMs(text);
  if (ms) return at + ms;
  const match = text.match(RESET_CLOCK_RE);
  if (!match) return 0;
  const [, monthName, date, year, hour, minute = 0, half, timeZone] = match;
  try {
    const clock = zonedClock(at, timeZone);
    const today = new Date(clock);
    const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.getUTCMonth();
    if (month < 0) return 0;
    const wall = (addYears, addDays) => Date.UTC(Number(year || today.getUTCFullYear()) + addYears, month, Number(date || today.getUTCDate()) + addDays,
      (Number(hour) % 12) + (half.toLowerCase() === 'p' ? 12 : 0), Number(minute));
    let reset = wall(0, 0);
    if (reset <= clock && !year) reset = monthName ? wall(1, 0) : wall(0, 1);
    // The zone's offset at the reset, which can differ from now's.
    return reset - (zonedClock(reset - (clock - at), timeZone) - (reset - (clock - at)));
  } catch {
    return 0; // An unknown time zone.
  }
}

/**
 * A failed turn whose error (Claude's StopFailure type, agy's error text) names a provider quota or rate limit:
 * hook activity 'provider_limit' with the stop text, and the reset time when the text gives one as a duration
 * ("Resets in 37m33s"), else until 0. Other errors: null.
 */
export function providerLimitStop(error = '', text = '', at = Date.now()) {
  if (!PROVIDER_LIMIT_RE.test(String(error || ''))) return null;
  const ms = resetDurationMs(text);
  const until = ms ? at + ms : 0;
  return { activity: 'provider_limit', until, detail: `Provider limit${until ? ` until ${new Date(until).toISOString()}` : ''}: ${text.trim()}` };
}

// The reply that ended agy's turn: the last planner text after the last user input, or '' (e.g. a cancel).
async function lastAgyReply(transcriptPath = '') {
  const handle = await open(transcriptPath, 'r').catch(() => null);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, AGY_REPLY_TAIL_BYTES);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const records = buffer.toString('utf8').split('\n').map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    for (const record of records.reverse()) {
      if (record.type === 'USER_INPUT') return '';
      if (record.type === 'PLANNER_RESPONSE' && typeof record.content === 'string' && record.content.trim()) return record.content;
    }
    return '';
  } finally {
    await handle.close();
  }
}

/**
 * Maps an agy hook payload (camelCase; Stop carries no reply) onto the Claude fields recordHookPayload
 * reads. A turn's first model call is its UserPromptSubmit. The priming turn is not a turn: null.
 * returnResults gets the reply of a normal stop (NO_TOOL_CALL), agy's error text for ERROR (a waiting
 * spawner must hear of it; recorded like Claude's StopFailure), and nothing for a cancel or other stop.
 * Background work still running (fullyIdle false) holds it like Claude's background_tasks.
 */
export async function agyHookPayload(payload = {}) {
  if (payload.lastUserInput === AGY_CONNECT_INPUT) return null;
  const stop = payload.hookEventName === 'Stop';
  const error = stop && payload.terminationReason === 'ERROR';
  const eventName = error ? 'StopFailure' : stop ? 'Stop' : Number(payload.invocationNum) > 0 ? 'PostToolUse' : 'UserPromptSubmit';
  const reply = async () => {
    if (payload.terminationReason === 'NO_TOOL_CALL') return lastAgyReply(payload.transcriptPath);
    return payload.terminationReason === 'ERROR' ? `agy stopped with an error: ${payload.error || 'unknown error'}` : '';
  };
  return {
    session_id: payload.conversationId,
    hook_event_name: eventName,
    transcript_path: payload.transcriptPath,
    cwd: payload.cwd,
    model: payload.modelName,
    ...(eventName === 'UserPromptSubmit' ? { prompt: payload.lastUserInput } : {}),
    ...(stop ? {
      last_assistant_message: await reply(),
      ...(error ? { error: payload.error || '' } : {}),
      ...(payload.fullyIdle === false ? { background_tasks: ['agy'] } : {}),
    } : {}),
  };
}

/**
 * Maps a Codex notify payload onto the Claude fields recordHookPayload reads. agent-turn-complete is Codex's only turn
 * event (no turn start, nothing for an interrupted or failed turn), so it yields the turn's prompt and its Stop together,
 * logged only: a Stop with no turn start would leave a working session looking idle.
 */
export function codexNotifyPayloads(payload = {}) {
  if (payload.type !== 'agent-turn-complete') return [];
  const turn = { session_id: payload['thread-id'], cwd: payload.cwd, turn_id: payload['turn-id'] };
  return [{ ...turn, hook_event_name: 'UserPromptSubmit', prompt: (payload['input-messages'] || []).join('\n') },
    { ...turn, hook_event_name: 'Stop', last_assistant_message: payload['last-assistant-message'] || '' }];
}

export async function recordRuntimeHookEvent({
  workDir = '',
  provider = '',
  sessionId = '',
  eventName = '',
  data = {},
} = {}) {
  const normalizedEventName = normalizeText(eventName);
  if (!normalizedEventName) {
    throw new Error('Missing eventName for runtime hook event');
  }

  const paths = await buildHookSessionPaths({ workDir, provider, sessionId });
  const loggedAt = Date.now();
  const event = {
    loggedAt: new Date(loggedAt).toISOString(),
    provider: normalizeText(provider || 'unknown'),
    sessionId: normalizeText(sessionId),
    eventName: normalizedEventName,
    source: 'runtime',
    data: data && typeof data === 'object' ? data : {},
  };
  await withStateFileLock(paths.statePath, async () => {
    const priorState = await readJsonFile(paths.statePath);
    const nextState = mergeStateSlot(priorState, 'runtime', deriveHookState({
      provider: event.provider,
      eventName: normalizedEventName,
      data: event.data,
      at: loggedAt,
      source: 'runtime',
    }));

    await mkdir(paths.hooksDir, { recursive: true });
    await appendFile(paths.eventsPath, `${JSON.stringify(event)}\n`);
    await writeJsonFile(paths.statePath, nextState);
  });
  return { event, paths };
}

export async function readHookEventsSince({ workDir = '', provider = '', sessionId = '', cursor = 0 } = {}) {
  const paths = await buildHookSessionPaths({ workDir, provider, sessionId });
  try {
    const content = await readFile(paths.eventsPath, 'utf8');
    const safeCursor = Number.isFinite(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
    // Stop at the last complete line, so a line still being appended is read whole on a later call.
    const nextCursor = content.lastIndexOf('\n') + 1;
    if (safeCursor >= nextCursor) {
      return { events: [], cursor: nextCursor, path: paths.eventsPath };
    }
    const slice = content.slice(safeCursor, nextCursor);
    const events = slice
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    return { events, cursor: nextCursor, path: paths.eventsPath };
  } catch {
    return { events: [], cursor: 0, path: paths.eventsPath };
  }
}

/** Fable-class models default to high effort; other models keep the caller's or CLI default. */
export function defaultClaudeEffort(thinkingLevel = '', model = '') {
  return thinkingLevel || (/fable/i.test(String(model)) ? 'high' : '');
}
