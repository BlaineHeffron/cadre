import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { exec } from '../../lib/exec.mjs';
import { getAgentProviderPreferences } from '../agent/provider-preferences.mjs';

const WORKER = fileURLToPath(new URL('../../scripts/kokoro-tts.py', import.meta.url));

const SESSION_TAG_RE = /^\[[^\]]{1,80}\]\s*/;
const PAGE_PREFIX_RE = /^\[\d+\/\d+\]\s*/;

export function cleanTextForSpeech(text = '') {
  return String(text || '')
    .replace(PAGE_PREFIX_RE, '')
    .replace(SESSION_TAG_RE, '')
    .replace(/```[\s\S]*?```/g, ' code block omitted ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// One engine run per chunk keeps each within its deadline; a longer message becomes several voice notes.
const MAX_SPEECH_CHARS = 3000;

// A chunk of at least minChars ends at the next sentence end.
export function speechChunks(text = '', maxChars = MAX_SPEECH_CHARS, minChars = maxChars) {
  const chunks = [];
  for (const word of cleanTextForSpeech(text).split(' ').filter(Boolean)) {
    const last = chunks.at(-1) || '';
    const ended = last.length >= minChars && /[.!?:]$/.test(last);
    if (last && !ended && last.length + word.length < maxChars) chunks[chunks.length - 1] += ` ${word}`;
    else chunks.push(word);
  }
  return chunks;
}

// One engine process for every reply, so the model loads once. It takes requests in turn.
let worker = null;

function startWorker(startMs = 60000) {
  if (worker) return worker;
  // Offline: downloads belong to `kokoro-tts.py --setup`, so a start that takes long is stuck.
  // Its own process group: `uv run` is a parent of the engine, and a stuck engine must go too.
  const child = spawn('uv', ['run', '--offline', '--script', WORKER], { detached: true });
  const pending = new Map();
  // Requests the engine has not answered, oldest first, each with how long it may take once its turn comes.
  const current = { child, pending, unanswered: new Map(), sequence: 0 };
  let log = '';
  const startLimit = setTimeout(() => {
    log += '\ndid not start in time';
    stopSpeechEngine(current);
  }, startMs).unref();
  current.ready = new Promise((resolve, reject) => {
    const fail = (reason) => {
      clearTimeout(startLimit);
      clearTimeout(current.watchdog);
      if (worker === current) worker = null;
      const error = new Error(`speech engine stopped: ${log.trim().split('\n').at(-1) || reason}`);
      reject(error);
      for (const request of pending.values()) request.reject(error);
    };
    child.on('error', (error) => fail(error.message));
    child.on('close', (code, signal) => fail(signal || code));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let reply;
      try { reply = JSON.parse(line); } catch { /* `uv` or Python may print before the engine takes stdout. */ }
      if (reply?.ready) { clearTimeout(startLimit); resolve(); }
      if (!current.unanswered.delete(reply?.id)) return;
      watchEngine(current);
      if (reply.error) pending.get(reply.id)?.reject(new Error(reply.error));
      else pending.get(reply.id)?.resolve();
    });
    current.stall = () => {
      log += '\nstopped answering';
      stopSpeechEngine(current);
    };
  });
  current.ready.catch(() => {}); // Each request reports it.
  child.stderr.on('data', (chunk) => { log = `${log}${chunk}`.slice(-2000); });
  child.stdin.on('error', () => {}); // `close` reports a dead engine.
  // An idle engine does not keep the server alive; it exits when its stdin closes.
  for (const handle of [child, child.stdin, child.stdout, child.stderr]) handle.unref();
  worker = current;
  return current;
}

// Replaces an engine that stops answering. A caller giving up says nothing about that: it may still be queued.
function watchEngine(engine) {
  clearTimeout(engine.watchdog);
  const [limit] = engine.unanswered.values();
  if (limit !== undefined) engine.watchdog = setTimeout(engine.stall, limit).unref();
}

export function stopSpeechEngine(engine = worker) {
  if (!engine) return;
  if (worker === engine) worker = null;
  try { process.kill(-engine.child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

// A busy engine does not notice its stdin closing, and a restart must not leave it holding the GPU.
process.on('exit', () => stopSpeechEngine());

// Loads the model ahead of the first reply.
export function warmSpeechEngine() {
  startWorker();
}


async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// `timeLeft` is what remains of the caller's budget.
async function runEngine(request, timeLeft, { startMs, stallMs = 15000 + 20 * request.text.length }) {
  const engine = startWorker(startMs);
  await within(engine.ready, timeLeft(), 'speech engine is still starting');
  const id = ++engine.sequence;
  const done = new Promise((resolve, reject) => { engine.pending.set(id, { resolve, reject }); });
  engine.unanswered.set(id, stallMs);
  if (engine.unanswered.size === 1) watchEngine(engine);
  engine.child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
  try {
    await within(done, timeLeft(), 'speech engine timed out');
  } finally {
    engine.pending.delete(id);
  }
}

let cachedDependencyCheck = null;

async function commandWorks(execImpl, cmd, args) {
  try {
    const result = await execImpl(cmd, args, { timeout: 5000 });
    return result.code === 0;
  } catch {
    return false;
  }
}

export async function speechSynthesisAvailable({ execImpl = exec, force = false } = {}) {
  if (!force && cachedDependencyCheck !== null) return cachedDependencyCheck;
  const available = await Promise.all([
    commandWorks(execImpl, 'uv', ['--version']),
    commandWorks(execImpl, 'ffmpeg', ['-version']),
  ]);
  cachedDependencyCheck = available.every(Boolean);
  return cachedDependencyCheck;
}

// Telegram voice notes must be Ogg Opus; browsers get MP3. Without `voice`, the one saved in Settings speaks.
// `timeoutMs` covers the whole call: engine start, speech and conversion.
export async function synthesizeSpeech(text, { execImpl = exec, mp3 = false, voice, timeoutMs = 90000, startMs, stallMs } = {}) {
  const deadline = Date.now() + timeoutMs;
  const timeLeft = () => Math.max(1, deadline - Date.now());
  const speech = String(text || '').trim();
  if (!speech) throw new Error('no speakable text');
  const workDir = await mkdtemp(join(tmpdir(), 'telegram-tts-'));
  const wavPath = join(workDir, 'speech.wav');
  const outPath = join(workDir, mp3 ? 'speech.mp3' : 'speech.ogg');
  try {
    await runEngine({ text: speech, voice: voice || (await getAgentProviderPreferences()).speechVoice, out: wavPath }, timeLeft, { startMs, stallMs });
    const codec = mp3 ? ['-c:a', 'libmp3lame', '-b:a', '64k'] : ['-c:a', 'libopus', '-b:a', '48k'];
    const convert = await execImpl('ffmpeg', ['-y', '-i', wavPath, ...codec, outPath], { timeout: timeLeft() });
    if (convert.code !== 0) throw new Error(`ffmpeg failed: ${convert.stderr || convert.code}`);
    return await readFile(outPath);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
