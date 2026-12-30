#!/usr/bin/env node
// Measures voice mode's end of turn on recorded clips, through the voice detector and turn model the browser runs.
// Usage: node scripts/eval-voice-turn.mjs <dir> [patience seconds] [--fixed]
// --fixed measures what voice mode did before the turn model: every 800 ms of silence ends the turn.
// The held-out clips are the ids in scripts/voice-turn-heldout.txt: of the English, non-synthetic clips in rows 0-99,
// 1500-1599, ..., 28500-28599 of the data set's train split, those with an odd SHA-1 of the id (the even ones tuned).
// <dir> holds the clips and rows.json: [{ file, endpoint_bool }], endpoint_bool false for a sentence cut off midway, as in
// https://huggingface.co/datasets/pipecat-ai/smart-turn-data-v3.2-test. Needs ffmpeg.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { loadTurnModel, PAUSE_MS, takeTurns } from '../public/lib/voice-turn.mjs';

const require = createRequire(import.meta.url);
const ort = require('onnxruntime-web/wasm');
const vad = (file) => require(`../node_modules/@ricky0123/vad-web/dist/${file}`);
const { FrameProcessor } = vad('frame-processor.js');
const { Silero } = vad('models/index.js');
const { Message } = vad('messages.js');

const args = process.argv.slice(2);
const fixed = args.includes('--fixed');
const [dir, patience = 4] = args.filter((arg) => arg !== '--fixed');
const pauseMs = fixed ? 800 : PAUSE_MS;
const FRAME = 512;
const silero = await Silero.new(ort, async () => readFileSync(require.resolve('@ricky0123/vad-web/dist/silero_vad_v6.onnx')).buffer);
const judge = await loadTurnModel(ort, readFileSync(new URL('../public/models/smart-turn-v3.2-cpu.onnx', import.meta.url)));
const judgeMs = [];

// Plays one clip and then silence into the loop. Returns when each turn ended and when speech was last heard, in ms.
async function run(audio) {
  let verdict = null;
  let now = 0;
  let lastSpeech = 0;
  let readyAt = 0; // When the model's last verdict is there, its running time counted.
  const ends = [];
  const turns = takeTurns({
    patienceMs: patience * 1000,
    ...(fixed ? { pauseMs, sendMs: pauseMs } : {}),
    judge: (samples) => {
      if (fixed) return (verdict = Promise.resolve(1));
      const started = performance.now();
      const asked = now;
      verdict = judge(samples).then((p) => {
        judgeMs.push(performance.now() - started);
        readyAt = asked + judgeMs.at(-1);
        return p;
      });
      return verdict;
    },
    onEnd: () => ends.push({ at: now, sentAt: Math.max(now, readyAt) }),
    onError: (error) => { throw error; },
  });
  silero.reset_state();
  const processor = new FrameProcessor(silero.process, silero.reset_state, {
    positiveSpeechThreshold: 0.3, negativeSpeechThreshold: 0.25, preSpeechPadMs: 800, redemptionMs: pauseMs, minSpeechMs: 250, submitUserSpeechOnPause: false,
  }, FRAME / 16);
  processor.resume();
  const input = new Float32Array(audio.length + 16000 * (Number(patience) + 2));
  input.set(audio);
  for (let offset = 0; offset + FRAME <= input.length; offset += FRAME) {
    now += FRAME / 16;
    await processor.process(input.slice(offset, offset + FRAME), (event) => {
      if (event.msg === Message.FrameProcessed) {
        if (event.probs.isSpeech >= 0.3) lastSpeech = now;
        turns.frame(event.frame);
      } else if (event.msg === Message.SpeechStart) turns.speechStart();
      else if (event.msg === Message.VADMisfire) turns.misfire();
      else if (event.msg === Message.SpeechEnd) turns.pause();
    });
    // The verdict lands before the next frame here; a turn is not sent sooner than the model would have answered.
    if (verdict) { await verdict; await null; verdict = null; }
  }
  return { ends, speechEnd: lastSpeech };
}

const decode = (file) => {
  const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { maxBuffer: 1e9 });
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
};
const results = [];
for (const row of JSON.parse(readFileSync(join(dir, 'rows.json')))) {
  const { ends, speechEnd } = await run(decode(join(dir, row.file)));
  if (!ends.length) { results.push({ ...row, silent: true }); continue; }
  const last = ends.at(-1);
  // A turn that ended while more of the clip was still to be spoken split the utterance.
  const split = ends.some((end) => end.at < speechEnd);
  results.push({ ...row, split, waitMs: last.sentAt - speechEnd });
}

const heard = results.filter((r) => !r.silent);
const finished = heard.filter((r) => r.endpoint_bool);
const unfinished = heard.filter((r) => !r.endpoint_bool);
const percent = (part, all) => `${part}/${all} (${(100 * part / all).toFixed(1)}%)`;
const quantile = (values, q) => Math.round([...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))]);
console.log(`clips ${results.length}, no speech detected ${results.length - heard.length}, patience ${patience} s`);
for (const pause of [1, 2, 3]) {
  console.log(`cut off in a ${pause} s mid-sentence pause: ${percent(unfinished.filter((r) => r.split || r.waitMs < pause * 1000).length, unfinished.length)}`);
}
console.log(`finished utterances split at a pause inside them: ${percent(finished.filter((r) => r.split).length, finished.length)}`);
const waits = finished.map((r) => r.waitMs);
console.log(`finished: wait after speech p50 ${quantile(waits, 0.5)} ms, p75 ${quantile(waits, 0.75)} ms, p90 ${quantile(waits, 0.9)} ms; within 1 s ${percent(waits.filter((w) => w <= 1000).length, waits.length)}`);
console.log(`turn model: p50 ${quantile(judgeMs, 0.5)} ms, p95 ${quantile(judgeMs, 0.95)} ms per pause`);
