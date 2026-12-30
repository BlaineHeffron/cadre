// Voice mode on the real session page: recorded speech into the microphone, the real VAD, the real audio routes and
// reply playback. Only the whisper and gtts-cli binaries and the session behind the API are stand-ins.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';
import { audioPlugin } from '../modules/audio/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// John F. Kennedy's 1961 inaugural address (public domain), 11 seconds.
const SPEECH = join(root, 'tests/fixtures/audio/jfk-1961-inaugural.mp3');

for (const view of [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  test(`${view.name}: a spoken message reaches the session, its reply is spoken, and talking stops it`, { skip: !process.env.CHROMIUM_BIN, timeout: 90000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cadre-voice-mode-'));
    const previous = { ...process.env };
    const app = Fastify();
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      await rm(dir, { recursive: true, force: true });
    });

    const executable = async (name, source) => { await writeFile(join(dir, name), source); await chmod(join(dir, name), 0o755); };
    await writeFile(join(dir, 'clips'), '');
    await writeFile(join(dir, 'spoken'), '');
    await executable('whisper', `#!/bin/sh\nout=; for arg; do [ "$out" = next ] && out=$arg; [ "$arg" = --output_dir ] && out=next; done\n`
      + `od -An -tu4 -j24 -N4 "$1" | tr -d ' \\n' >> '${dir}/clips'; printf ' %s\\n' "$(wc -c < "$1")" >> '${dir}/clips'\n`
      + `echo "[0.00 - 2.00] spoken message $(wc -l < '${dir}/clips' | tr -d ' ')" > "$out/clip.txt"\n`);
    await executable('gtts-cli', `#!/bin/sh\ncat "$2" >> '${dir}/spoken'; echo >> '${dir}/spoken'; cp '${SPEECH}' "$4"\n`);
    Object.assign(process.env, { PATH: `${dir}:${previous.PATH}`, FLEET_TRANSCRIBE_ENGINE: 'faster-whisper', FLEET_WHISPER_BIN: join(dir, 'whisper') });
    const spoken = async () => (await readFile(join(dir, 'spoken'), 'utf8')).split('\n').filter(Boolean);

    const sockets = new Set();
    const inputs = [];
    const messages = [{ role: 'assistant', text: 'An old reply.', timestamp: 1 }];
    let state = { status: 'ready', capabilities: { canQueueMessage: true } };
    const setState = (change) => {
      state = { ...state, ...change };
      for (const socket of sockets) socket.send(JSON.stringify({ channel: 'claude:session:a1', type: 'content', data: { content: 'pane', state } }));
    };
    await app.register(fastifyWebsocket);
    app.get('/ws', { websocket: true }, (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await app.register(audioPlugin, { config: {}, store: {}, sessionLauncher: {} });
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/speech.mp3', async (_req, reply) => reply.type('audio/mpeg').send(await readFile(SPEECH)));
    app.get('/api/auth/status', () => ({ authenticated: true }));
    const session = () => ({ id: 'a1', sessionName: 'claude-a1', workDir: '/srv/app', state });
    app.get('/api/claude/sessions', () => ({ sessions: [session()] }));
    app.get('/api/claude/sessions/a1', () => ({ ...session(), content: 'pane' }));
    app.get('/api/claude/sessions/a1/transcript', () => ({ text: 'log', messages }));
    app.post('/api/claude/sessions/a1/input', (req) => { inputs.push(req.body); setState({ status: 'working' }); return { ok: true, state: 'sent' }; });
    app.post('/api/*', () => ({ ok: true }));
    app.get('/api/*', () => ({ sessions: [], tasks: [], threads: [], items: [] }));
    app.get('/*', (_req, reply) => reply.type('text/html').send(index));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox', '--disable-audio-output'] });
    const { name, ...options } = view;
    const page = await (await browser.newContext(options)).newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      // The microphone is a stream the test speaks into; what the page plays is also metered.
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext({ sinkId: { type: 'none' } });
        const microphone = context.createMediaStreamDestination();
        const clip = await context.decodeAudioData(await (await fetch('/speech.mp3')).arrayBuffer());
        window.say = () => {
          const source = context.createBufferSource();
          source.buffer = clip;
          source.connect(microphone);
          source.start(0, 8.1, 2.6); // "ask what you can do for your country"
        };
        window.microphone = microphone.stream.getTracks()[0];
        return microphone.stream;
      };
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function tapped(target, ...rest) {
        if (target instanceof AudioDestinationNode) {
          // The reply plays through the voice loop's context; the app's own chime has another.
          if (window.meter?.context !== this.context) window.meter = new AnalyserNode(this.context);
          connect.call(this, window.meter);
        }
        return connect.call(this, target, ...rest);
      };
      window.audible = () => {
        if (!window.meter) return false;
        const samples = new Float32Array(window.meter.fftSize);
        window.meter.getFloatTimeDomainData(samples);
        return samples.some((sample) => Math.abs(sample) > 0.01);
      };
    });
    const status = page.locator('.voice-mode').getByRole('status');
    const until = async (check, what) => {
      for (const end = Date.now() + 20000; Date.now() < end; await page.waitForTimeout(25)) if (await check()) return;
      assert.fail(`${what}; status: ${await status.textContent().catch(() => 'none')}; errors: ${errors}`);
    };
    const finishTurn = (text) => {
      messages.push({ role: 'assistant', text, timestamp: Date.now() });
      setState({ status: 'ready' });
    };

    await page.goto(`${origin}/claude/a1`);
    await page.getByLabel('Session prompt').fill('an unsent draft');
    await page.getByRole('button', { name: 'Voice mode', exact: true }).click();
    await status.getByText('Listening', { exact: true }).waitFor();
    await page.waitForTimeout(3000); // A just-launched Chrome drops audio for its first seconds.

    // Speech becomes one message once the speaker stops, and the typed draft stays.
    await page.evaluate(() => window.say());
    await status.getByText('Hearing you…').waitFor();
    await until(() => inputs.length === 1, 'the spoken message never arrived');
    assert.deepEqual(inputs[0], { text: 'spoken message 1', enter: true, source: 'ui', queue: true });
    assert.match(await page.getByLabel('Session prompt').textContent(), /an unsent draft/);
    await status.getByText('Working — still listening').waitFor();
    const [rate, bytes] = (await readFile(join(dir, 'clips'), 'utf8')).trim().split(' ').map(Number);
    assert.equal(rate, 16000);
    assert.ok(bytes > 3.5 * 16000 * 2 && bytes < 5 * 16000 * 2, `the clip holds the utterance, not ${bytes} bytes`);

    // Nothing is read out mid-turn; then the new reply plays, not what came before it.
    messages.push({ role: 'assistant', text: 'Let me look.', timestamp: 2 });
    await page.waitForTimeout(1500);
    assert.deepEqual(await spoken(), []);
    finishTurn('The migration is done and every check has passed. The next step is the release, which waits for you. After that I will watch the logs.');
    await until(() => page.evaluate(() => window.audible()), 'the reply was never audible');
    // The rest is synthesized while the 11-second first part plays, so no gap follows it.
    await until(async () => (await spoken()).length === 3, 'the rest of the reply was not prepared');
    assert.deepEqual((await spoken()).sort(), [
      'After that I will watch the logs.', 'The migration is done and every check has passed.', 'The next step is the release, which waits for you.',
    ]);
    const row = await page.locator('.voice-mode').boundingBox();
    assert.ok(row.x >= 0 && row.x + row.width <= view.viewport.width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    // Talking over it stops it and is heard as the next message.
    await page.evaluate(() => window.say());
    await status.getByText('Hearing you…').waitFor();
    await until(async () => !(await page.evaluate(() => window.audible())), 'the reply played on over the speaker');
    await until(() => inputs.length === 2, 'the interruption never arrived');
    assert.equal(inputs[1].text, 'spoken message 2');
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.audible()), false);

    // A turn too short to be pushed as working is read out too, and the button stops it.
    state = { ...state, status: 'ready' };
    messages.push({ role: 'assistant', text: 'Banana.', timestamp: Date.now() });
    await until(() => page.evaluate(() => window.audible()), 'the short turn was missed');
    assert.equal((await spoken()).at(-1), 'Banana.');
    await page.getByRole('button', { name: 'Stop speaking' }).click();
    await until(async () => !(await page.evaluate(() => window.audible())), 'Stop did not stop the reply');

    // Speech cannot approve a prompt; it is queued as a message.
    setState({ status: 'blocked', capabilities: { canQueueMessage: true, canAnswerInteraction: true }, interaction: { kind: 'permission', fingerprint: 'f1', options: [{ key: '1', label: 'Yes' }] } });
    await until(() => page.evaluate(() => window.audible()), 'the prompt was not announced');
    assert.equal((await spoken()).at(-1), 'The session needs your answer on screen.');
    await page.evaluate(() => window.say());
    await until(() => inputs.length === 3, 'speech during a prompt never arrived');
    assert.deepEqual(inputs[2], { text: 'spoken message 3', enter: true, source: 'ui', queue: true });

    await page.getByRole('button', { name: 'End voice' }).click();
    await until(() => page.evaluate(() => window.microphone.readyState === 'ended'), 'the microphone stayed open');
    assert.deepEqual(errors, []);
  });
}

test('the speech route splits a reply at sentence ends and reports what it cannot speak', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-speech-route-'));
  const path = process.env.PATH;
  const app = Fastify();
  t.after(async () => { process.env.PATH = path; await app.close(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'gtts-cli'), '#!/bin/sh\ngrep -q unspeakable "$2" && exit 1\ncp "$2" "$4"\n');
  await chmod(join(dir, 'gtts-cli'), 0o755);
  process.env.PATH = `${dir}:${path}`;
  await app.register(audioPlugin, { config: {}, store: {}, sessionLauncher: {} });
  const speech = async (payload) => {
    const response = await app.inject({ method: 'POST', url: '/api/audio/speech', payload });
    const { audio, ...body } = response.json();
    return { status: response.statusCode, ...body, ...(audio ? { heard: Buffer.from(audio.split(',')[1], 'base64').toString() } : {}) };
  };
  const text = 'Done. The **retry logic** now lives in the client. Two things are left to look at before the release.';
  assert.deepEqual(await speech({ text }), { status: 200, parts: 2, heard: 'Done. The retry logic now lives in the client.' });
  assert.deepEqual(await speech({ text, part: 1 }), { status: 200, parts: 2, heard: 'Two things are left to look at before the release.' });
  assert.equal((await speech({ text, part: 2 })).code, 'invalid_speech');
  assert.equal((await speech({ text: ' ** ' })).status, 400);
  assert.deepEqual(await speech({ text: 'unspeakable' }), { status: 502, error: 'Speech synthesis failed', code: 'speech_failed' });
});
