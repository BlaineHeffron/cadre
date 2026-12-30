#!/usr/bin/env node
// Measures voice mode's end of turn on recorded clips, through the voice detector and turn model the browser runs.
// Usage: node scripts/eval-voice-turn.mjs <dir> [patience seconds]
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

const [dir, patience = 4] = process.argv.slice(2);
const FRAME = 512;
const silero = await Silero.new(ort, async () => readFileSync(require.resolve('@ricky0123/vad-web/dist/silero_vad_v6.onnx')).buffer);
const judge = await loadTurnModel(ort, readFileSync(new URL('../public/models/smart-turn-v3.2-cpu.onnx', import.meta.url)));
const judgeMs = [];

// Plays one clip and then silence into the loop. Returns when each turn ended and when speech was last heard, in ms.
async function run(audio) {
  let verdict = null;
  let now = 0;
  let lastSpeech = 0;
  const ends = [];
  const turns = takeTurns({
    patienceMs: patience * 1000,
    judge: (samples) => {
      const started = performance.now();
      verdict = judge(samples).then((p) => { judgeMs.push(performance.now() - started); return p; });
      return verdict;
    },
    onEnd: () => ends.push({ at: now, speechEnd: lastSpeech }),
    onError: (error) => { throw error; },
  });
  silero.reset_state();
  const processor = new FrameProcessor(silero.process, silero.reset_state, {
    positiveSpeechThreshold: 0.3, negativeSpeechThreshold: 0.25, preSpeechPadMs: 800, redemptionMs: PAUSE_MS, minSpeechMs: 250, submitUserSpeechOnPause: false,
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
    // The model takes under a quarter second; here its verdict lands before the next frame.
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
  results.push({ ...row, split, waitMs: last.at - speechEnd });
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
