// The Command Center in headless Chromium: the real app, layout store, audio routes, VAD and voice mode. Only the
// whisper, the speech engine and the sessions behind the API are stand-ins.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { chromium } from 'playwright-core';
import { agentProviderPreferencesPlugin } from '../modules/agent/provider-preferences.mjs';
import { audioPlugin } from '../modules/audio/index.mjs';
import { stopSpeechEngine } from '../modules/telegram/tts.mjs';
import { fakeSpeechEngine } from './helpers/fake-speech-engine.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const SPEECH = join(root, 'tests/fixtures/audio/jfk-1961-inaugural.mp3');
// Set to a directory to keep the screenshots.
const SHOTS = process.env.COMMAND_CENTER_SCREENSHOTS;

for (const view of [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  test(`${view.name}: the Command Center keeps its layout across devices and shows the Personal agent's real state`, { skip: !process.env.CHROMIUM_BIN, timeout: 90000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cadre-command-center-'));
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
    await executable('whisper', `#!/bin/sh\nout=; for arg; do [ "$out" = next ] && out=$arg; [ "$arg" = --output_dir ] && out=next; done\necho "[0.00 - 2.00] what needs me" > "$out/clip.txt"\n`);
    await fakeSpeechEngine(dir, SPEECH);
    Object.assign(process.env, {
      PATH: `${dir}:${previous.PATH}`, FLEET_TRANSCRIBE_ENGINE: 'faster-whisper', FLEET_WHISPER_BIN: join(dir, 'whisper'),
      AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json'),
    });

    const sockets = new Set();
    const launched = [];
    const inputs = [];
    const messages = [];
    // Another live session must not be taken for the Personal agent.
    // A newer session that only names the profile, which the server never granted, must not be either.
    const sessions = [{ id: 'a0', sessionName: 'claude-a0', workDir: '/srv/app', created: 9, state: { status: 'working' } },
      { id: 'x9', sessionName: 'claude-x9', promptProfile: 'personal-agent', created: 1900000000000, state: { status: 'working' } }];
    const personal = () => sessions.find((session) => session.id === 'p1');
    const push = () => {
      for (const socket of sockets) socket.send(JSON.stringify({ channel: 'claude:sessions', type: 'sessions', data: { sessions } }));
    };
    const setStatus = (status) => { personal().state = { status, capabilities: { canQueueMessage: true } }; push(); };
    await app.register(fastifyWebsocket);
    // As the server does: a subscriber gets the current list, and a heartbeat gets its pong.
    app.get('/ws', { websocket: true }, (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('message', (raw) => {
        const { action, channel } = JSON.parse(raw);
        if (action === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
        if (action === 'subscribe' && channel === 'claude:sessions') socket.send(JSON.stringify({ channel, type: 'sessions', data: { sessions } }));
      });
    });
    await app.register(agentProviderPreferencesPlugin);
    await app.register(audioPlugin, { config: {}, store: {}, sessionLauncher: {} });
    await app.register(fastifyStatic, { root: `${root}public`, prefix: '/', index: false, wildcard: false });
    await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
    const index = await readFile(`${root}public/index.html`, 'utf8');
    app.get('/speech.mp3', async (_req, reply) => reply.type('audio/mpeg').send(await readFile(SPEECH)));
    app.get('/api/auth/status', () => ({ authenticated: true }));
    app.post('/api/agents/sessions', (req) => {
      launched.push(req.body);
      sessions.push({ id: 'p1', sessionName: 'claude-p1', promptProfile: 'personal-agent', created: 1700000000000, state: { status: 'ready', capabilities: { canQueueMessage: true } } });
      // The grant follows the listing, with no further change to the session list.
      setTimeout(() => { grants = ['p1', 'p2']; }, 1500);
      return { id: 'p1', backendType: 'claude' };
    });
    let grants = [];
    app.get('/api/agents/personal', () => ({ sessions: grants.map((sessionId) => ({ kind: 'claude', sessionId })) }));
    app.get('/api/claude/sessions', () => ({ sessions }));
    app.get('/api/claude/sessions/p1', () => personal());
    app.get('/api/claude/sessions/p1/transcript', () => ({ messages }));
    app.post('/api/claude/sessions/p1/input', (req) => { inputs.push(req.body); setStatus('working'); return { ok: true }; });
    app.get('/api/threats/alerts', () => ({ alerts: [{ id: 't1', severity: 'high', message: 'Unknown SSH login', category: 'auth', timestamp: 1 }] }));
    app.get('/api/agents/scheduled', () => ({ tasks: [{ id: 'sched_dependency_watch_15day', status: 'active', intervalSeconds: 86400 }] }));
    app.get('/api/*', () => ({}));
    app.get('/*', (_req, reply) => reply.type('text/html').send(index));
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--no-sandbox', '--disable-audio-output'] });
    const errors = [];
    const { name, ...options } = view;
    // Each call is a separate device: its own storage, only the server in common.
    const openDevice = async () => {
      const page = await (await browser.newContext({ ...options, colorScheme: 'dark' })).newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (error) => errors.push(error.message));
      // The microphone is a stream the test speaks into.
      await page.addInitScript(() => {
        window.microphones = 0;
        navigator.mediaDevices.getUserMedia = async () => {
          window.microphones += 1;
          const context = new AudioContext({ sinkId: { type: 'none' } });
          const microphone = context.createMediaStreamDestination();
          const clip = await context.decodeAudioData(await (await fetch('/speech.mp3')).arrayBuffer());
          window.say = () => {
            const source = context.createBufferSource();
            source.buffer = clip;
            source.connect(microphone);
            source.start(0, 8.1, 2.6);
          };
          return microphone.stream;
        };
      });
      await page.goto(`${origin}/`);
      await page.getByRole('heading', { name: 'Command Center' }).waitFor();
      return page;
    };
    const panelsOf = (page) => page.locator('[data-panel]').evaluateAll((nodes) => nodes.map((node) => node.dataset.panel));
    const shot = async (page, label) => {
      if (!SHOTS) return;
      await mkdir(SHOTS, { recursive: true });
      await page.waitForTimeout(400); // The page fades in.
      if (label !== 'customize') await page.locator('.agent-orb').evaluate((orb) => orb.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: join(SHOTS, `${view.viewport.width}x${view.viewport.height}-${label}.png`) });
    };
    const fits = async (page) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    const page = await openDevice();
    await page.getByText('Unknown SSH login').waitFor();
    await page.getByText('Dependency Watch').waitFor();
    assert.deepEqual(await panelsOf(page), ['agent', 'attention', 'briefs']);
    const orb = page.getByRole('img', { name: /^Personal agent:/ });
    const shows = async (state, label = state) => {
      await page.locator(`.agent-orb[data-state="${state}"]`).waitFor();
      await shot(page, label);
    };
    await shows('off');

    await page.getByRole('button', { name: 'Start Personal agent' }).click();
    await shows('idle');
    assert.deepEqual(launched, [{ promptProfile: 'personal-agent', mcpProfile: 'dueno', displayName: 'Personal agent' }]);
    for (const [status, state] of [['working', 'working'], ['blocked', 'blocked'], ['unknown', 'unknown']]) {
      setStatus(status);
      await shows(state);
    }
    setStatus('ready');

    await page.getByRole('button', { name: 'Voice mode' }).click();
    await page.locator('.voice-mode').getByText('Listening', { exact: true }).waitFor();
    await shows('listening');
    await fits(page);
    await page.waitForTimeout(3000); // A just-launched Chrome drops audio for its first seconds.
    await page.evaluate(() => window.say());
    await page.locator('.voice-mode').getByText('Hearing you…').waitFor();
    assert.equal(await orb.getAttribute('data-state'), 'listening');
    while (!inputs.length) await page.waitForTimeout(25); // Transcribing looks like working too.
    await shows('working', 'voice-working'); // The spoken message reached the session, which is now busy.
    assert.deepEqual(inputs, [{ text: 'what needs me\n\n(Voice mode: answer briefly before using tools; hand long work to subagents or background tasks.)', enter: true, source: 'ui', queue: true }]);
    messages.push({ role: 'assistant', text: 'One decision is waiting.', timestamp: Date.now() });
    setStatus('ready');
    await shows('speaking');
    const end = await page.getByRole('button', { name: 'End voice' }).boundingBox();
    assert.ok(end.x + end.width <= view.viewport.width, 'the voice controls stay on screen');
    // Reordering the panels must not end the conversation.
    await page.getByRole('button', { name: 'Customize' }).click();
    await page.getByRole('button', { name: 'Move Personal agent down' }).click();
    await page.waitForFunction(() => document.querySelector('[data-panel]').dataset.panel === 'attention');
    await page.getByRole('button', { name: 'End voice' }).click();
    await shows('idle', 'idle-moved');
    await page.getByRole('checkbox', { name: 'Scheduled reports' }).click();
    await page.getByRole('checkbox', { name: 'Scheduled reports', checked: false }).waitFor();
    await shot(page, 'customize');
    await fits(page);
    await page.getByRole('button', { name: 'Done' }).click();
    assert.deepEqual(await panelsOf(page), ['attention', 'agent']);

    // A newer session (created in tmux's seconds, not milliseconds) takes over with voice off, and its end does not reopen the microphone for the earlier one.
    await page.getByRole('button', { name: 'Voice mode' }).click();
    await page.locator('.voice-mode').getByText('Listening', { exact: true }).waitFor();
    sessions.push({ id: 'p2', sessionName: 'claude-p2', promptProfile: 'personal-agent', created: 1700000010, state: { status: 'working' } });
    push();
    await page.locator('.agent-orb[data-state="working"]').waitFor();
    await page.locator('.voice-mode').waitFor({ state: 'detached' });
    sessions.pop();
    push();
    await page.locator('.agent-orb[data-state="idle"]').waitFor();
    assert.equal(await page.locator('.voice-mode').count(), 0);
    assert.equal(await page.evaluate(() => window.microphones), 2);

    const other = await openDevice();
    await other.waitForFunction(() => document.querySelector('[data-panel]')?.dataset.panel === 'attention');
    assert.deepEqual(await panelsOf(other), ['attention', 'agent']);
    await shot(other, 'other-device');
    // A save of another setting keeps the layout; a malformed layout is refused.
    const put = (body) => app.inject({ method: 'PUT', url: '/api/agent-provider-preferences', payload: body });
    assert.deepEqual((await put({ claudeCodeMode: true })).json().commandCenter, { order: ['attention', 'agent', 'briefs'], hidden: ['briefs'] });
    assert.equal((await put({ commandCenter: { order: 'agent' } })).statusCode, 400);

    // Ids that are not panels are dropped, even ones every object answers to.
    assert.equal((await put({ commandCenter: { order: ['__proto__', 'constructor', 'briefs'], hidden: [] } })).statusCode, 200);
    await other.reload();
    await other.waitForFunction(() => document.querySelector('[data-panel]')?.dataset.panel === 'briefs');
    assert.deepEqual(await panelsOf(other), ['briefs', 'agent', 'attention']);

    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await page.waitForURL(`${origin}/claude/p1`);

    // A restarted server drops the grant and lists the same session.
    await page.goto(origin);
    await page.locator('.agent-orb[data-state="idle"]').waitFor();
    grants = [];
    await page.locator('.agent-orb[data-state="off"]').waitFor();
    assert.deepEqual(errors, []);
  });
}
