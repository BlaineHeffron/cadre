// Voice mode and the voice picker on the real pages: recorded speech into the microphone, the real VAD, the real audio
// and preference routes and playback. Only whisper, the speech engine and the session behind the API are stand-ins.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium, firefox } from 'playwright-core';
import { audioPlugin } from '../modules/audio/index.mjs';
import { agentProviderPreferencesPlugin } from '../modules/agent/provider-preferences.mjs';
import { stopSpeechEngine } from '../modules/telegram/tts.mjs';
import { fakeSpeechEngine } from './helpers/fake-speech-engine.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// John F. Kennedy's 1961 inaugural address (public domain), 11 seconds.
const SPEECH = join(root, 'tests/fixtures/audio/jfk-1961-inaugural.mp3');
const said = (n) => `spoken message ${n}\n\n(Voice mode: answer briefly before using tools; hand long work to subagents or background tasks.)`;

// The phone runs a Gecko browser. FIREFOX_BIN is Playwright's Firefox build (`playwright-core install firefox`). Gecko
// needs a real audio server, which `npm test` does not pass on, so run this file with node --test.
const chrome = { engine: chromium, bin: process.env.CHROMIUM_BIN, launch: { args: ['--no-sandbox', '--disable-audio-output'] } };
const gecko = { engine: firefox, bin: process.env.FIREFOX_BIN, launch: { firefoxUserPrefs: { 'media.volume_scale': '0.0' } } };
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
for (const { engine, bin, launch, name, ...options } of [
  { ...chrome, name: 'desktop', viewport: { width: 1280, height: 800 } },
  { ...chrome, ...phone, name: 'phone', isMobile: true },
  { ...gecko, ...phone, name: 'firefox-phone' }, // Gecko has no isMobile.
]) {
  test(`${name}: a spoken message reaches the session, its reply is spoken, and talking stops it`, { skip: !bin, timeout: 210000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cadre-voice-mode-'));
    const previous = { ...process.env };
    const app = Fastify();
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      stopSpeechEngine();
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      await rm(dir, { recursive: true, force: true });
    });

    const executable = async (name, source) => { await writeFile(join(dir, name), source); await chmod(join(dir, name), 0o755); };
    await writeFile(join(dir, 'clips'), '');
    await executable('whisper', `#!/bin/sh\n[ "$1" = --serve ] && exit 1\nout=; for arg; do [ "$out" = next ] && out=$arg; [ "$arg" = --output_dir ] && out=next; done\n`
      + `od -An -tu4 -j24 -N4 "$1" | tr -d ' \\n' >> '${dir}/clips'; printf ' %s\\n' "$(wc -c < "$1")" >> '${dir}/clips'\n`
      + `echo "[0.00 - 2.00] spoken message $(wc -l < '${dir}/clips' | tr -d ' ')$(cat '${dir}/more' 2>/dev/null)" > "$out/clip.txt"\n`);
    const requests = await fakeSpeechEngine(dir, SPEECH);
    Object.assign(process.env, { PATH: `${dir}:${previous.PATH}`, FLEET_TRANSCRIBE_ENGINE: 'faster-whisper', FLEET_WHISPER_BIN: join(dir, 'whisper'), AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json') });
    let previews = 0;
    const spoken = async () => (await requests()).slice(previews).map(({ text }) => text);

    const sockets = new Set();
    const inputs = [];
    const messages = [{ role: 'assistant', text: 'An old reply.', timestamp: 1 }];
    let state = { status: 'ready', capabilities: { canQueueMessage: true } };
    const setState = (change) => {
      state = { ...state, ...change };
      for (const socket of sockets) socket.send(JSON.stringify({ channel: 'claude:session:a1', type: 'content', data: { content: 'pane', state } }));
    };
    let workletFails = false;
    let turnModel = null; // Set to hold the turn model's download, or to 'fails'.
    let turnModelAsked = false;
    let workletAsked = 0;
    let transcription = null; // Set to hold a transcription.
    app.addHook('onRequest', async (req, reply) => {
      if (req.url.endsWith('vad.worklet.bundle.min.js')) workletAsked += 1;
      if (workletFails && req.url.endsWith('vad.worklet.bundle.min.js')) return reply.code(503).send('failed');
      if (req.url.endsWith('/audio/transcribe')) await transcription;
      if (req.url.includes('smart-turn')) {
        turnModelAsked = true;
        if (turnModel === 'fails') return reply.code(503).send('failed');
        await turnModel;
      }
    });
    await app.register(fastifyWebsocket);
    app.get('/ws', { websocket: true }, (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await app.register(audioPlugin, { config: {}, store: {}, sessionLauncher: {} });
    await app.register(agentProviderPreferencesPlugin);
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/speech.mp3', async (_req, reply) => reply.type('audio/mpeg').send(await readFile(SPEECH)));
    app.get('/api/auth/status', () => ({ authenticated: true }));
    app.get('/api/machines', () => ({ machines: [] }));
    let profile; // Set to make the session the Personal agent.
    const session = () => ({ id: 'a1', sessionName: 'claude-a1', workDir: '/srv/app', state, promptProfile: profile });
    app.get('/api/agents/personal', () => ({ sessions: [{ kind: 'claude', sessionId: 'a1' }] }));
    app.get('/api/claude/sessions', () => ({ sessions: [session()] }));
    app.get('/api/claude/sessions/a1', () => ({ ...session(), content: 'pane' }));
    let logFailure = null;
    let failedReads = 0;
    app.get('/api/claude/sessions/a1/transcript', (req, reply) => {
      if (!logFailure) {
        // Paged as the real route pages, with an index for the byte offset.
        const end = Number(req.query.before ?? messages.length);
        const start = Math.max(end - Number(req.query.limit ?? end), 0);
        return { text: 'log', messages: messages.slice(start, end), start };
      }
      if (req.query.limit === '20') failedReads += 1;
      return reply.code(logFailure.status).send({ error: 'No log', code: logFailure.code });
    });
    let rejectInput = false;
    app.post('/api/claude/sessions/a1/input', (req, reply) => { if (rejectInput) return reply.code(500).send({ error: 'Input rejected' }); inputs.push(req.body); setState({ status: 'working' }); return { ok: true, state: 'sent' }; });
    app.post('/api/*', () => ({ ok: true }));
    app.get('/api/*', () => ({ sessions: [], tasks: [], threads: [], items: [], machines: [] }));
    app.get('/*', (_req, reply) => reply.type('text/html').send(index));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });

    browser = await engine.launch({ executablePath: bin, headless: true, ...launch });
    const page = await (await browser.newContext(options)).newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      // The microphone is a stream the test speaks into; what the page plays is also metered.
      // Every model session the page opens, with how often it was released.
      window.models = [];
      let vad;
      Object.defineProperty(window, 'vad', {
        get: () => vad,
        set: (library) => {
          const create = library.MicVAD.new;
          const spied = new WeakSet();
          library.MicVAD.new = (options) => create({
            ...options,
            ortConfig: (runtime) => {
              options.ortConfig(runtime);
              const { InferenceSession } = runtime;
              if (spied.has(InferenceSession)) return;
              spied.add(InferenceSession);
              const open = InferenceSession.create.bind(InferenceSession);
              InferenceSession.create = async (...args) => {
                const session = await open(...args);
                const model = { released: 0 };
                window.models.push(model);
                const release = session.release.bind(session);
                session.release = () => { model.released += 1; return release(); };
                return session;
              };
            },
          });
          vad = library;
        },
      });
      // A browser that leaves audio paused, as set by window.paused.
      const resume = AudioContext.prototype.resume;
      AudioContext.prototype.resume = function paused() {
        return window.paused ? this.suspend().then(() => new Promise((_resolve, reject) => { window.failResume = reject; })) : resume.call(this);
      };
      // Such a browser starts the voice loop's context, made without options, already paused.
      window.AudioContext = class extends AudioContext {
        constructor(...options) {
          super(...options);
          if (window.paused && !options.length) this.suspend();
        }
      };
      window.asked = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        window.asked += 1;
        const context = new AudioContext({ sinkId: { type: 'none' } });
        const microphone = context.createMediaStreamDestination();
        // A real microphone delivers samples in silence too; Gecko delivers none from a stream nothing feeds.
        const room = new ConstantSourceNode(context, { offset: 0 });
        room.connect(microphone);
        room.start();
        const clip = await context.decodeAudioData(await (await fetch('/speech.mp3')).arrayBuffer());
        // By default "ask what you can do for your country", a finished sentence.
        window.say = (from = 8.1, seconds = 2.6) => {
          const source = context.createBufferSource();
          source.buffer = clip;
          source.connect(microphone);
          source.start(0, from, seconds);
          return new Promise((resolve) => { source.onended = resolve; });
        };
        window.microphone = microphone.stream.getTracks()[0];
        await window.permission;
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

    // Settings offers the voices; each can be heard before it is picked, and the pick is saved.
    await page.goto(`${origin}/settings`);
    const voices = page.getByRole('radiogroup', { name: 'Voice' });
    await voices.getByRole('radio', { name: /^Heart/, checked: true }).waitFor();
    assert.equal(await voices.getByRole('radio').count(), 8);
    for (const voice of await voices.getByRole('button').all()) {
      await voice.scrollIntoViewIfNeeded();
      const box = await voice.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= options.viewport.width);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await voices.getByRole('button', { name: 'Preview George' }).click();
    await until(() => page.evaluate(() => window.audible()), 'the preview was never audible');
    assert.equal((await requests()).at(-1).voice, 'bm_george');
    assert.equal(await voices.getByRole('radio', { name: /^George/ }).isChecked(), false, 'a preview does not pick');
    await voices.getByRole('radio', { name: /^Emma/ }).check();
    await page.getByText('Agent provider settings updated').waitFor();
    await page.reload();
    await voices.getByRole('radio', { name: /^Emma/, checked: true }).waitFor();
    if (process.env.VOICE_SHOTS) {
      await voices.locator('xpath=ancestor::div[contains(@class,"card")][1]').screenshot({ path: join(process.env.VOICE_SHOTS, `settings-${name}.png`) });
    }

    previews = (await requests()).length;
    await page.goto(`${origin}/claude/a1`);
    await page.getByLabel('Session prompt').fill('an unsent draft');
    const start = page.getByRole('button', { name: 'Voice mode', exact: true });
    const released = () => page.evaluate(() => window.microphone.readyState === 'ended');

    const releasedOnce = async (count, what) => {
      await until(() => page.evaluate((n) => window.models.length === n && window.models.every((m) => m.released > 0), count), `${what} kept a model`);
      assert.deepEqual(await page.evaluate(() => window.models.map((m) => m.released)), Array(count).fill(1));
      await page.evaluate(() => { window.models.length = 0; });
    };

    // A start that fails after the microphone opened releases it.
    workletFails = true;
    await start.click();
    await page.getByText(/^Voice mode: Starting audio failed: /).waitFor();
    await until(released, 'a failed start kept the microphone open');
    await releasedOnce(2, 'a failed start');
    workletFails = false;

    // Ended while the turn model loads: the microphone is never asked for.
    const askedBefore = await page.evaluate(() => window.asked);
    let loaded;
    turnModel = new Promise((resolve) => { loaded = resolve; });
    turnModelAsked = false;
    await start.click();
    await until(() => turnModelAsked, 'the turn model was never requested');
    await status.getByText('Loading the turn model…').waitFor();
    await page.getByRole('button', { name: 'End voice' }).click();
    loaded();
    await releasedOnce(2, 'an early end');
    assert.equal(await page.evaluate(() => window.asked), askedBefore);

    // Neither is it when that model cannot be loaded.
    turnModel = 'fails';
    await start.click();
    await releasedOnce(1, 'a failed model load');
    assert.equal(await page.evaluate(() => window.asked), askedBefore);
    turnModel = null;

    // A refused microphone releases both models.
    await page.evaluate(() => { window.permission = Promise.reject(new DOMException('refused', 'NotAllowedError')); window.permission.catch(() => {}); });
    await start.click();
    await releasedOnce(2, 'a refused microphone');
    // Not every failure is an Error.
    await page.evaluate(() => { window.permission = Promise.reject('abort code'); window.permission.catch(() => {}); });
    await start.click();
    await page.getByText('Voice mode: Waiting for the microphone failed: abort code').waitFor();
    await releasedOnce(2, 'a failure that is not an Error');

    // So does ending voice mode before the microphone is granted, and a late grant sets nothing more up.
    const workletsBefore = workletAsked;
    await page.evaluate(() => { window.microphone = null; window.permission = new Promise((resolve) => { window.grant = resolve; }); });
    await start.click();
    await until(() => page.evaluate(() => Boolean(window.microphone)), 'the microphone was never requested');
    await status.getByText('Waiting for the microphone…').waitFor();
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-permission.png`) });
    await page.getByRole('button', { name: 'End voice' }).click();
    await page.evaluate(() => window.grant());
    await until(released, 'a late grant kept the microphone open');
    await releasedOnce(2, 'ending before the grant');
    assert.equal(workletAsked, workletsBefore);
    await page.evaluate(() => { window.permission = null; });

    // Audio the browser leaves paused is reported; a tap resumes it, and the reply that waited is heard.
    // A reply that arrives during setup is not announced as speaking.
    await page.evaluate(() => { window.paused = true; });
    let turnLoaded;
    turnModel = new Promise((resolve) => { turnLoaded = resolve; });
    await start.click();
    await status.getByText('Loading the turn model…').waitFor();
    await page.waitForTimeout(1500); // The log has been read, so the next reply is news.
    messages.push({ role: 'assistant', text: 'Said while paused.', timestamp: Date.now() });
    await page.waitForTimeout(1500);
    assert.equal(await status.textContent(), 'Loading the turn model…');
    turnLoaded();
    turnModel = null;
    await status.getByText('Audio is paused; press Resume').waitFor();
    await until(async () => (await spoken()).at(-1) === 'Said while paused.', 'the reply was not prepared');
    await status.getByText('Audio is paused; press Resume').waitFor();
    assert.equal(await page.evaluate(() => window.audible()), false);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-paused.png`) });
    // A Resume that fails says why, whatever it fails with.
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.evaluate(() => window.failResume('no device'));
    await page.getByText('Voice mode: no device').waitFor();
    await page.evaluate(() => { window.paused = false; });
    await page.waitForTimeout(9000); // Longer than either warning takes.
    await page.getByRole('button', { name: 'Resume' }).click();
    await until(() => page.evaluate(() => window.audible()), 'the reply was not heard after resuming');
    for (const end = Date.now() + 2500; Date.now() < end; await page.waitForTimeout(50)) {
      assert.doesNotMatch(await status.textContent(), /No audio|silent/, 'paused time counted against the microphone');
    }
    await status.getByText('Speaking — talk to interrupt', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'End voice' }).click();
    await until(released, 'the microphone stayed open');
    await releasedOnce(2, 'ending resumed audio');
    await page.evaluate(() => { window.meter = null; }); // A closed context's meter keeps its last sound.
    previews = (await requests()).length;

    // The log cannot be read at first; its old reply is still not read out later.
    logFailure = { status: 500, code: 'transcript_read_failed' };
    await start.click();
    await until(() => failedReads > 0, 'the log was never read');
    logFailure = null;
    await status.getByText('Listening', { exact: true }).waitFor();
    // A microphone that delivers only silence does not pass for listening.
    await status.getByText('The microphone is silent; check that it is not muted or blocked').waitFor();
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-silent.png`) });

    // Speech becomes one message once the speaker stops, and the typed draft stays.
    let transcribed;
    transcription = new Promise((resolve) => { transcribed = resolve; });
    await page.evaluate(() => window.say());
    await status.getByText('Hearing you…').waitFor();
    // The silence after it does not hide a slow transcription.
    await status.getByText('Transcribing…').waitFor();
    await page.waitForTimeout(10000);
    assert.equal(await status.textContent(), 'Transcribing…');
    transcribed();
    await until(() => inputs.length === 1, 'the spoken message never arrived');
    assert.deepEqual(inputs[0], { text: said(1), enter: true, source: 'ui', queue: true });
    assert.match(await page.getByLabel('Session prompt').textContent(), /an unsent draft/);
    await status.getByText('Working — still listening').waitFor();
    const [rate, bytes] = (await readFile(join(dir, 'clips'), 'utf8')).trim().split(' ').map(Number);
    assert.equal(rate, 16000);
    assert.ok(bytes > 3 * 16000 * 2 && bytes < 6.5 * 16000 * 2, `the clip holds the utterance, not ${bytes} bytes`);

    // What the session says before its tools is heard while they run; then the rest plays, and nothing twice.
    messages.push({ role: 'assistant', text: 'Let me look.', timestamp: 2 });
    await until(() => page.evaluate(() => window.audible()), 'the early sentence was not spoken mid-turn');
    assert.deepEqual(await spoken(), ['Let me look.']);
    await status.getByText('Speaking — talk to interrupt').waitFor();
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-speaking-mid-turn.png`) });
    finishTurn('The migration is done and every check has passed. The next step is the release, which waits for you. After that I will watch the logs.');
    await until(() => page.evaluate(() => window.audible()), 'the reply was never audible');
    // The rest is synthesized while the 11-second first part plays, so no gap follows it.
    await until(async () => (await spoken()).length === 4, 'the rest of the reply was not prepared');
    assert.deepEqual((await spoken()).sort(), [
      'After that I will watch the logs.', 'Let me look.', 'The migration is done and every check has passed.', 'The next step is the release, which waits for you.',
    ]);
    const row = await page.locator('.voice-mode').boundingBox();
    assert.ok(row.x >= 0 && row.x + row.width <= options.viewport.width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    // Talking over it stops it and is heard as the next message.
    await page.evaluate(() => window.say());
    await status.getByText('Hearing you…').waitFor();
    await until(async () => !(await page.evaluate(() => window.audible())), 'the reply played on over the speaker');
    await until(() => inputs.length === 2, 'the interruption never arrived');
    assert.equal(inputs[1].text, said(2));
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.audible()), false);

    // A turn too short to be pushed as working is read out too, and the button stops it.
    state = { ...state, status: 'ready' };
    messages.push({ role: 'assistant', text: 'Banana.', timestamp: Date.now() }, { role: 'assistant', text: 'Never said.', timestamp: Date.now() + 1 });
    await until(() => page.evaluate(() => window.audible()), 'the short turn was missed');
    assert.deepEqual((await requests()).at(-1), { text: 'Banana.', voice: 'bf_emma' });
    await page.getByRole('button', { name: 'Stop speaking' }).click();
    await until(async () => !(await page.evaluate(() => window.audible())), 'Stop did not stop the reply');
    // What was queued behind it is dropped before it is synthesized; the replies after it below are spoken.
    await page.waitForTimeout(1500);
    assert.ok(!(await spoken()).includes('Never said.'), 'a stopped reply was still synthesized');

    // A reply that cannot be spoken is shown and heard to fail, and the next one is spoken.
    finishTurn('This one is unspeakable.');
    await page.getByText('Voice mode: Speech synthesis failed').waitFor();
    await until(() => page.evaluate(() => window.audible()), 'the failure was silent');
    await until(async () => !(await page.evaluate(() => window.audible())), 'the failure tone did not end');

    // Speech cannot approve a prompt; it is queued as a message.
    setState({ status: 'blocked', capabilities: { canQueueMessage: true, canAnswerInteraction: true }, interaction: { kind: 'permission', fingerprint: 'f1', options: [{ key: '1', label: 'Yes' }] } });
    await until(() => page.evaluate(() => window.audible()), 'the prompt was not announced');
    assert.equal((await spoken()).at(-1), 'The session needs your answer on screen.');
    await page.evaluate(() => window.say());
    await until(() => inputs.length === 3, 'speech during a prompt never arrived');
    assert.deepEqual(inputs[2], { text: said(3), enter: true, source: 'ui', queue: true });

    // Speech the session rejects is not put into the draft.
    rejectInput = true;
    await page.evaluate(() => window.say());
    await page.getByText('Failed: Input rejected').waitFor();
    assert.equal((await page.getByLabel('Session prompt').textContent()).trim(), 'an unsent draft');

    // "And so my fellow", two and a half seconds of thought, then the rest: one message, pause included.
    rejectInput = false;
    const heardBefore = inputs.length;
    const clipsBefore = (await readFile(join(dir, 'clips'), 'utf8')).trim().split('\n').length;
    if (process.env.SCREENSHOT_DIR) await page.getByText('Failed: Input rejected').waitFor({ state: 'hidden' });
    await page.evaluate(() => window.say(0.3, 1.3)); // "And so my fellow"
    await status.getByText('Waiting for you to finish…').waitFor();
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-waiting.png`) });
    // A reply that arrives meanwhile does not play over the continuation.
    state = { ...state, status: 'ready' };
    messages.push({ role: 'assistant', text: 'Held back.', timestamp: Date.now() });
    await until(async () => (await spoken()).at(-1) === 'Held back.', 'the reply was not prepared');
    await page.waitForTimeout(500);
    assert.equal(inputs.length, heardBefore, 'sent in the middle of the sentence');
    const rest = page.evaluate(() => window.say(8.1, 2.6));
    for (const end = Date.now() + 2000; Date.now() < end; await page.waitForTimeout(25)) {
      assert.equal(await page.evaluate(() => window.audible()), false, 'the reply played over the speaker');
    }
    await rest;
    await until(() => inputs.length === heardBefore + 1, 'the continued sentence never arrived');
    const clips = (await readFile(join(dir, 'clips'), 'utf8')).trim().split('\n');
    assert.equal(clips.length, clipsBefore + 1);
    assert.ok(Number(clips.at(-1).split(' ')[1]) > 6 * 16000 * 2, 'both halves and the pause are in the one clip');

    // A finished sentence does not wait for the patience to run out.
    await page.evaluate(() => window.say());
    const finishedAt = Date.now();
    await until(() => inputs.length === heardBefore + 2, 'the finished sentence never arrived');
    assert.ok(Date.now() - finishedAt < 3500, `a finished sentence took ${Date.now() - finishedAt} ms`);

    await page.getByRole('button', { name: 'End voice' }).click();
    await until(released, 'the microphone stayed open');
    // With voice mode off, a message goes as written.
    setState({ status: 'ready', interaction: null });
    await page.getByLabel('Session prompt').fill('typed by hand');
    await page.getByLabel('Session prompt').press('Enter');
    await until(() => inputs.at(-1).text.startsWith('typed'), 'the typed message never arrived');
    assert.equal(inputs.pop().text, 'typed by hand');

    // The patience set in Settings bounds the wait after an unfinished one.
    await page.goto(`${origin}/settings`);
    await page.getByLabel('Patience').selectOption('2');
    if (process.env.SCREENSHOT_DIR) {
      await page.getByLabel('Patience').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-settings.png`) });
    }
    state = { ...state, status: 'ready' };
    await page.goto(`${origin}/claude/a1`);
    await start.click();
    await status.getByText('Listening', { exact: true }).waitFor();
    await page.waitForTimeout(3000);
    await page.evaluate(() => window.say(0.3, 1.3));
    const stoppedAt = Date.now();
    await until(() => inputs.length === heardBefore + 3, 'the unfinished sentence was never sent');
    const waited = Date.now() - stoppedAt;
    assert.ok(waited > 1500 && waited < 3500, `patience of 2 s waited ${waited} ms`);
    await page.getByRole('button', { name: 'End voice' }).click();
    await until(released, 'the microphone stayed open');
    await releasedOnce(2, 'a normal end');

    // In a session without a log yet, the first reply is read out.
    setState({ status: 'ready', interaction: null });
    logFailure = { status: 404, code: 'transcript_not_found' };
    failedReads = 0;
    await start.click();
    await until(() => failedReads > 0, 'the missing log was never read');
    messages.splice(0, messages.length, { role: 'assistant', text: 'The first reply.', timestamp: Date.now() });
    logFailure = null;
    await until(async () => (await spoken()).at(-1) === 'The first reply.', 'the first reply was not read out');

    // Replies found in one look are all read out in order, even when the last one read has left the newest page.
    const before = (await spoken()).length;
    const now = Date.now();
    messages.push({ role: 'assistant', text: 'Second reply.', timestamp: now },
      ...Array.from({ length: 45 }, (_, i) => ({ role: 'user', text: `Queued ${i}.`, timestamp: now + i })),
      { role: 'assistant', text: 'Third reply.', timestamp: now + 100 });
    // Each plays for 11 seconds before the next is prepared.
    await until(async () => (await spoken()).at(-1) === 'Second reply.', 'the earlier reply was dropped');
    await until(async () => (await spoken()).at(-1) === 'Third reply.', 'the later reply was not read out');
    assert.deepEqual((await spoken()).slice(before), ['Second reply.', 'Third reply.']);

    // A log that replaces this one brings copies of old messages, which stay unread.
    messages.splice(0, messages.length, { role: 'assistant', text: 'Copied history.', timestamp: 1 },
      { role: 'assistant', text: 'After the clear.', timestamp: Date.now() + 200 });
    await until(async () => (await spoken()).at(-1) === 'After the clear.', 'the replaced log was not read');
    assert.deepEqual((await spoken()).slice(before), ['Second reply.', 'Third reply.', 'After the clear.']);
    await page.getByRole('button', { name: 'End voice' }).click();

    // Long speech on the Personal agent panel is cut short, not left to widen the page.
    profile = 'personal-agent';
    await writeFile(join(dir, 'more'), ` ${'and then some more words '.repeat(12)}`);
    await page.goto(`${origin}/`);
    // The orb does not claim to listen over paused audio.
    await page.evaluate(() => { window.paused = true; });
    await page.getByRole('button', { name: 'Voice mode' }).click();
    await page.getByRole('img', { name: 'Personal agent: Microphone problem' }).waitFor();
    await page.evaluate(() => { window.paused = false; });
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.getByRole('img', { name: 'Personal agent: Listening' }).waitFor();
    await status.getByText('Listening', { exact: true }).waitFor();
    await page.waitForTimeout(3000);
    await page.evaluate(() => window.say());
    await page.locator('.voice-mode-heard').getByText(/and then some/).waitFor();
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `${name}-personal-agent.png`) });
    // A phone widens its layout viewport to fit what overflows, so innerWidth would not show it.
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= options.viewport.width, 'the page scrolls sideways');
    const end = await page.getByRole('button', { name: 'End voice' }).boundingBox();
    assert.ok(end.x >= 0 && end.x + end.width <= options.viewport.width, 'End voice is off screen');
    await page.getByRole('button', { name: 'End voice' }).click();

    // An ended session's late failure is not news.
    await page.evaluate(() => { window.paused = true; });
    await page.getByRole('button', { name: 'Voice mode' }).click();
    await status.getByText('Audio is paused; press Resume').waitFor();
    await page.getByRole('button', { name: 'End voice' }).click();
    await page.evaluate(() => { window.failResume('after the end'); window.paused = false; });
    await page.waitForTimeout(500);
    assert.equal(await page.getByText('after the end').count(), 0);

    // A disabled microphone sends Gecko's worklet nothing. The turn it interrupted is dropped, so a reply is heard.
    if (engine === firefox) {
      await rm(join(dir, 'more'));
      await page.getByRole('button', { name: 'Voice mode' }).click();
      await status.getByText('Listening', { exact: true }).waitFor();
      await page.waitForTimeout(3000);
      const sent = inputs.length;
      await page.evaluate(() => { window.meter = null; window.say(0.3, 1.3); });
      await status.getByText('Hearing you…').waitFor();
      await page.evaluate(() => { window.microphone.enabled = false; });
      messages.push({ role: 'assistant', text: 'Heard while muted.', timestamp: Date.now() });
      await status.getByText('Speaking — talk to interrupt · No audio is arriving from the microphone; unmute or allow it').waitFor();
      await until(() => page.evaluate(() => window.audible()), 'a muted microphone held the reply back');
      await page.getByRole('button', { name: 'Stop speaking' }).click();
      assert.equal(inputs.length, sent, 'the interrupted turn was sent');
      await page.evaluate(() => { window.microphone.enabled = true; });
      await status.getByText(/^(Listening|Working — still listening)$/).waitFor();
      await page.evaluate(() => window.say());
      await until(() => inputs.length === sent + 1, 'the turn after unmuting never arrived');
      const bytes = Number((await readFile(join(dir, 'clips'), 'utf8')).trim().split(' ').at(-1));
      assert.ok(bytes < 5.3 * 16000 * 2, `the clip kept the dropped fragment: ${bytes} bytes`);
      await page.getByRole('button', { name: 'End voice' }).click();
    }
    assert.deepEqual(errors, []);
  });
}

test('the speech route splits a reply at sentence ends and reports what it cannot speak', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-speech-route-'));
  const path = process.env.PATH;
  const app = Fastify();
  t.after(async () => { stopSpeechEngine(); delete process.env.AGENT_PROVIDER_PREFERENCES_FILE; process.env.PATH = path; await app.close(); await rm(dir, { recursive: true, force: true }); });
  const requests = await fakeSpeechEngine(dir, SPEECH);
  Object.assign(process.env, { PATH: `${dir}:${path}`, AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json') });
  await app.register(audioPlugin, { config: {}, store: {}, sessionLauncher: {} });
  const speech = async (payload) => {
    const response = await app.inject({ method: 'POST', url: '/api/audio/speech', payload });
    const { audio, ...body } = response.json();
    return { status: response.statusCode, ...body, ...(audio ? { heard: (await requests()).at(-1).text } : {}) };
  };
  const text = 'Done. The **retry logic** now lives in the client. Two things are left to look at before the release.';
  assert.deepEqual(await speech({ text }), { status: 200, parts: 2, heard: 'Done. The retry logic now lives in the client.' });
  assert.deepEqual(await speech({ text, part: 1 }), { status: 200, parts: 2, heard: 'Two things are left to look at before the release.' });
  assert.equal((await speech({ text, part: 2 })).code, 'invalid_speech');
  assert.equal((await speech({ text: ' ** ' })).status, 400);
  assert.deepEqual(await speech({ warm: true }), { status: 200, warming: true });
  await speech({ text, voice: 'am_puck' });
  await speech({ text, voice: '../nobody' });
  assert.deepEqual((await requests()).slice(-2).map(({ voice }) => voice), ['am_puck', 'af_heart']);
  assert.deepEqual(await speech({ text: 'unspeakable' }), { status: 502, error: 'Speech synthesis failed', code: 'speech_failed' });
});
