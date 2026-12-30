// The real engine: every offered voice through scripts/kokoro-tts.py. It needs uv, ffmpeg and about 2 GB of
// downloads, so it runs only where CADRE_TTS_DIR names a model directory: CADRE_TTS_DIR=~/.dueno-fleet/tts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stopSpeechEngine, synthesizeSpeech } from '../modules/telegram/tts.mjs';
import { SPEECH_VOICES } from '../public/lib/speech-voices.mjs';

test('every offered voice speaks, each differently', { skip: !process.env.CADRE_TTS_DIR, timeout: 1200000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-kokoro-'));
  t.after(async () => { stopSpeechEngine(); await rm(dir, { recursive: true, force: true }); });
  const heard = new Set();
  await synthesizeSpeech('Ready.', { voice: 'af_heart', timeoutMs: 900000 }); // A first run downloads.
  for (const { id, label } of SPEECH_VOICES) {
    const file = join(dir, `${id}.ogg`);
    const audio = await synthesizeSpeech(`Hi, this is ${label}. The migration is done and every check has passed.`, { voice: id });
    await writeFile(file, audio);
    const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '16000', '-']);
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
    const seconds = samples.length / 16000;
    const loudness = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    assert.ok(seconds > 2 && seconds < 10, `${id} spoke for ${seconds} s`);
    assert.ok(loudness > 500, `${id} is silent`);
    heard.add(createHash('sha256').update(pcm).digest('hex'));
    t.diagnostic(`${id}: ${seconds.toFixed(1)} s`);
  }
  assert.equal(heard.size, SPEECH_VOICES.length);
});
