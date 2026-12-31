import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineWorker } from '../../lib/engine-worker.mjs';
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

// One engine process for every reply, so the model loads once.
// Offline: downloads belong to `kokoro-tts.py --setup`, so a start that takes long is stuck.
const engines = engineWorker('speech engine', 'uv', ['run', '--offline', '--script', WORKER]);

export const stopSpeechEngine = engines.stop;

// Loads the model ahead of the first reply.
export function warmSpeechEngine() {
  engines.start();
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
  const engine = engines.start(startMs);
  await within(engine.ready, timeLeft(), 'speech engine is still starting');
  await within(engines.send(engine, request, stallMs), timeLeft(), 'speech engine timed out');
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
