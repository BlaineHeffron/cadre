import assert from 'node:assert/strict';
import { test } from 'node:test';
import { takeTurns } from '../public/lib/voice-turn.mjs';

const FRAME = new Float32Array(512); // 32 ms

// A turn that has been spoken and then paused, with the model giving these verdicts in order.
async function paused(...verdicts) { return pausedWith(2000, ...verdicts); }

async function pausedWith(patienceMs, ...verdicts) {
  const sent = [];
  let asked = 0;
  const turns = takeTurns({ patienceMs, judge: async () => { asked += 1; return verdicts.shift(); }, onEnd: (audio) => sent.push(audio), onError: assert.fail });
  const play = async (ms) => { for (let at = 0; at < ms; at += 32) { turns.frame(FRAME); await null; } };
  turns.speechStart();
  await play(320);
  turns.pause();
  await play(0);
  return { turns, play, sent, asked: () => asked };
}

test('a finished turn is sent after 60% of the patience, an unfinished one when patience runs out', async () => {
  const finished = await paused(0.99);
  await finished.play(672);
  assert.equal(finished.sent.length, 0);
  await finished.play(64);
  assert.equal(finished.sent.length, 1);

  const unfinished = await paused(0.1);
  await unfinished.play(1400);
  assert.equal(unfinished.sent.length, 0);
  await unfinished.play(128);
  assert.equal(unfinished.sent.length, 1);
});

// The detector reports the pause 500 ms in, and speech again only a few frames after it resumes.
test('a turn wrongly called finished stays open through a two-second pause at default patience', async () => {
  const { turns, play, sent } = await pausedWith(4000, 0.99);
  await play(1700); // With the 500 ms already heard out, 2.2 s of silence.
  turns.speechStart();
  await play(3000);
  assert.equal(sent.length, 0);
});

test('sounds too short to be speech neither ask the model again nor move the deadline', async () => {
  const { turns, play, sent, asked } = await paused(0.1);
  for (let noise = 0; noise < 3; noise += 1) {
    turns.speechStart();
    await play(384);
    assert.equal(turns.misfire(), true);
    await play(64);
  }
  assert.equal(sent.length, 0);
  await play(192); // 500 ms of pause, then 1.5 s of noise and silence.
  assert.equal(sent.length, 1);
  assert.equal(asked(), 1);
});

test('speech that resumes keeps the turn open, and a noise before any speech is dropped', async () => {
  const { turns, play, sent } = await paused(0.99, 0.99);
  turns.speechStart();
  await play(3000);
  assert.equal(sent.length, 0);
  turns.pause();
  await play(704);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].length > 3 * 16000, 'the pause and both halves are one turn');

  turns.speechStart();
  assert.equal(turns.misfire(), false);
  await play(3000);
  assert.equal(sent.length, 1);
});
