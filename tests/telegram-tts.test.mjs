import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from '../lib/exec.mjs';
import { updateAgentProviderPreferences } from '../modules/agent/provider-preferences.mjs';
import { cleanTextForSpeech, speechSynthesisAvailable, stopSpeechEngine, synthesizeSpeech } from '../modules/telegram/tts.mjs';
import { fakeSpeechEngine } from './helpers/fake-speech-engine.mjs';

const SPEECH = fileURLToPath(new URL('fixtures/audio/jfk-1961-inaugural.mp3', import.meta.url));

// A fake engine on PATH and preferences in a directory of the test's own.
async function engine(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-tts-'));
  const previous = { ...process.env };
  t.after(async () => {
    stopSpeechEngine();
    for (const key of ['PATH', 'AGENT_PROVIDER_PREFERENCES_FILE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const spoken = await fakeSpeechEngine(dir, SPEECH);
  Object.assign(process.env, { PATH: `${dir}:${previous.PATH}`, AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json') });
  return spoken;
}

describe('telegram tts', () => {
  it('strips page prefixes, session tags, and markdown for speech', () => {
    assert.equal(
      cleanTextForSpeech('[2/3] [codex abc12345 tmux-x]\n**Done** with `fix`'),
      'Done with fix'
    );
  });

  it('speaks a link by its text', () => {
    assert.equal(cleanTextForSpeech('See [README.md](file:///srv/app/README.md) and [docs](https://example.com/a).'), 'See README.md and docs.');
  });

  it('replaces code blocks with a placeholder', () => {
    assert.equal(
      cleanTextForSpeech('Before\n```js\nconst x = 1;\n```\nAfter'),
      'Before code block omitted After'
    );
  });

  it('speaks in the voice saved in Settings, as Ogg Opus for Telegram and MP3 for browsers', async (t) => {
    const spoken = await engine(t);
    await updateAgentProviderPreferences({ speechVoice: 'bm_george' });
    const ogg = await synthesizeSpeech('hello world');
    assert.equal(ogg.subarray(0, 4).toString(), 'OggS');
    assert.ok(ogg.includes('OpusHead'));
    const mp3 = await synthesizeSpeech('hello again', { mp3: true, voice: 'af_bella' });
    assert.ok(mp3.subarray(0, 3).toString() === 'ID3' || mp3[0] === 0xff);
    assert.deepEqual(await spoken(), [{ text: 'hello world', voice: 'bm_george' }, { text: 'hello again', voice: 'af_bella' }]);
    await assert.rejects(() => updateAgentProviderPreferences({ speechVoice: 'nobody' }), /speechVoice must be one of af_heart/);
  });

  it('reports a text the engine cannot speak, and replaces an engine that stops answering', async (t) => {
    const spoken = await engine(t);
    await assert.rejects(() => synthesizeSpeech('unspeakable'), /no phonemes/);
    await assert.rejects(() => synthesizeSpeech('unanswered', { stallMs: 500 }), /speech engine stopped: stopped answering/);
    await synthesizeSpeech('still here');
    assert.equal((await spoken()).at(-1).text, 'still here');
  });

  it('retires an engine that never becomes ready, and starts another', async (t) => {
    const spoken = await engine(t);
    const uv = join(process.env.PATH.split(':')[0], 'uv');
    const working = await readFile(uv);
    await writeFile(uv, '#!/bin/sh\nexec sleep 600\n');
    await assert.rejects(() => synthesizeSpeech('hello', { timeoutMs: 100, startMs: 400 }), /still starting/);
    await assert.rejects(() => synthesizeSpeech('hello', { timeoutMs: 5000 }), /speech engine stopped: did not start in time/);
    await writeFile(uv, working);
    await synthesizeSpeech('back again');
    assert.equal((await spoken()).at(-1).text, 'back again');
  });

  it('counts a stalled conversion against the same time budget, and speaks the next reply', async (t) => {
    await engine(t);
    const stalled = (_cmd, _args, options) => exec('sleep', ['600'], options);
    const started = Date.now();
    await assert.rejects(() => synthesizeSpeech('hello', { execImpl: stalled, timeoutMs: 2000 }));
    assert.ok(Date.now() - started < 4000);
    assert.equal((await synthesizeSpeech('next')).subarray(0, 4).toString(), 'OggS');
  });

  it('fails only the caller whose time runs out while queued, and keeps the engine', async (t) => {
    const spoken = await engine(t);
    await synthesizeSpeech('warm');
    const busy = synthesizeSpeech('slow one');
    const impatient = assert.rejects(() => synthesizeSpeech('second', { timeoutMs: 300 }), /speech engine timed out/);
    const behind = synthesizeSpeech('third', { timeoutMs: 5000 });
    await Promise.all([busy, impatient, behind]);
    await synthesizeSpeech('later');
    assert.deepEqual((await spoken()).map(({ text }) => text).sort(), ['later', 'second', 'slow one', 'third', 'warm']);
  });

  it('survives lines from the engine that are not replies', async (t) => {
    const spoken = await engine(t);
    const uv = join(process.env.PATH.split(':')[0], 'uv');
    await writeFile(uv, (await readFile(uv, 'utf8')).replace('reply({ ready: true });', "console.log('startup\\nnull\\n5\\n{}'); reply({ ready: true });"));
    await synthesizeSpeech('hello');
    assert.equal((await spoken()).at(-1).text, 'hello');
  });

  it('reports why the engine stopped', async (t) => {
    await engine(t);
    await writeFile(join(process.env.PATH.split(':')[0], 'uv'), '#!/bin/sh\necho "no model" >&2\nexit 1\n');
    await assert.rejects(() => synthesizeSpeech('hello'), /speech engine stopped: no model/);
  });

  it('rejects when there is no speakable text', async () => {
    await assert.rejects(() => synthesizeSpeech('   '), /no speakable text/);
  });

  it('reports speech synthesis unavailable when a dependency is missing', async () => {
    const execImpl = async (cmd) => ({ stdout: '', stderr: '', code: cmd === 'ffmpeg' ? 0 : 1 });
    assert.equal(await speechSynthesisAvailable({ execImpl, force: true }), false);
  });

  it('reports speech synthesis available when both commands work', async () => {
    const execImpl = async () => ({ stdout: '', stderr: '', code: 0 });
    assert.equal(await speechSynthesisAvailable({ execImpl, force: true }), true);
  });
});
