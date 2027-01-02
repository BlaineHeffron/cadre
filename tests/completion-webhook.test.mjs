import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promptIdentity } from '../modules/session-state/attention-edge.mjs';
import { notifyAgentSessionDeleted } from '../modules/agent/session-delete-events.mjs';
import { emitCompletion, startCompletionWebhook } from '../modules/platform/completion-webhook.mjs';
import { notifyPush } from '../modules/platform/push.mjs';
import { createAgentBusHarness } from './helpers/agent-bus-test-harness.mjs';

const SECRET = 'test-webhook-secret';
const settle = async (done) => { for (let i = 0; i < 200 && !(await done()); i++) await delay(10); };
const codex = { id: 'codex', displayName: 'Codex' };

async function setup(t, { watches = {}, statuses = [], configured = true, prefix = 'CADRE', onPost, ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cadre-webhook-test-'));
  const watchDir = join(dir, 'watches');
  const received = [];
  const logs = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      await onPost?.(watchDir);
      received.push({ headers: req.headers, body, payload: JSON.parse(body) });
      res.statusCode = statuses.shift() || 200;
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(dir, 'secret'), `${SECRET}\n`);
  await writeFile(join(dir, 'url'), `http://127.0.0.1:${server.address().port}/hook\n`);
  const env = Object.fromEntries(Object.entries({
    ...(configured ? { URL_FILE: join(dir, 'url'), SECRET_FILE: join(dir, 'secret'), SIGNATURE_HEADER: 'X-Test-Signature' } : {}),
    WATCH_DIR: watchDir,
  }).map(([name, value]) => [`${prefix}_COMPLETION_WEBHOOK_${name}`, value]));
  Object.assign(process.env, env);
  await mkdir(watchDir);
  for (const [id, watch] of Object.entries(watches)) {
    await writeFile(join(watchDir, `${id}.json`), JSON.stringify({ id, createdMs: Date.now() - 1000, ...watch }));
  }
  const log = { warn: (...args) => logs.push(args) };
  const stop = startCompletionWebhook({ log, retryDelaysMs: [5, 5], ...options });
  t.after(async () => {
    stop();
    for (const name of Object.keys(env)) delete process.env[name];
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const files = async (sub = '') => (await readdir(join(watchDir, sub)).catch(() => [])).filter((name) => name.endsWith('.json'));
  return { dir, received, logs, files };
}

const ready = (session, completedTurnAt = Date.now()) => emitCompletion({ event: 'ready', session, completedTurnAt });

test('a finished turn is posted signed and the watch moves to done/', async (t) => {
  const h = await setup(t, { watches: { w1: { session: 'codex:s1', waiting: 'Reid', askId: 'ask-1' } } });
  await notifyPush(codex, { sessionId: 's1', sessionName: 'build', status: 'ready', snippet: 'x'.repeat(900), completedTurnAt: Date.now() });
  await settle(async () => (await h.files('done')).length);

  assert.equal(h.received.length, 1);
  const [{ headers, body, payload }] = h.received;
  const [, time, signature] = headers['x-test-signature'].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  assert.equal(signature, createHmac('sha256', SECRET).update(`${time}.${body}`).digest('hex'));
  assert.ok(Math.abs(Number(time) - Date.now() / 1000) < 60);
  assert.deepEqual([payload.watchId, payload.event, payload.session, payload.sessionName, payload.waiting, payload.askId, payload.snippet.length],
    ['w1', 'ready', 'codex:s1', 'build', 'Reid', 'ask-1', 300]);
  assert.deepEqual(await h.files(), []);
  await ready('codex:s1');
  assert.equal(h.received.length, 1);
});

test('unwatched sessions and idle time before the first turn are not posted', async (t) => {
  const h = await setup(t, { watches: { w1: { session: 'codex:s1' } } });
  await ready('codex:other');
  await emitCompletion({ event: 'session_ended', session: 'claude:s1' });
  await emitCompletion({ event: 'thread_ended', thread: 'thr_other' });
  await ready('codex:s1', 0);
  await ready('codex:s1', Date.now() - 60_000);
  assert.equal(h.received.length, 0);
  assert.deepEqual(await h.files(), ['w1.json']);
});

test('a JSON file naming neither session nor thread is not a watch', async (t) => {
  const h = await setup(t, { tickMs: 10, watches: { other: { createdMs: 1 } } });
  await delay(60);
  assert.equal(h.received.length, 0);
  assert.deepEqual(await h.files(), ['other.json']);
});

for (const [name, change] of [['another session', { session: 'codex:s2' }], ['a new ask', { askId: 'ask-2' }]]) {
  test(`a watch replaced during delivery for ${name} is kept`, async (t) => {
    const watch = { session: 'codex:s1', askId: 'ask-1', createdMs: Date.now() - 1000 };
    const h = await setup(t, {
      watches: { w1: watch },
      onPost: (watchDir) => writeFile(join(watchDir, 'w1.json'), JSON.stringify({ id: 'w1', ...watch, ...change })),
    });
    await ready('codex:s1');
    assert.equal(h.received.length, 1);
    assert.deepEqual([await h.files(), await h.files('done')], [['w1.json'], []]);
  });
}

for (const [name, statuses, expected] of [
  ['is sent after the first exhausts its retries', [500, 500, 500], ['ready', 'ready', 'ready', 'session_ended']],
  ['is dropped once the first is delivered', [500], ['ready', 'ready']],
]) {
  test(`a second terminal event ${name}`, async (t) => {
    const firstPost = Promise.withResolvers();
    const h = await setup(t, { statuses, retryDelaysMs: [50, 50], onPost: firstPost.resolve, watches: { w1: { session: 'codex:s1' } } });
    const first = ready('codex:s1');
    await firstPost.promise;
    await Promise.all([first, emitCompletion({ event: 'session_ended', session: 'codex:s1' })]);
    assert.deepEqual(h.received.map((item) => item.payload.event), expected);
    assert.deepEqual(await h.files('done'), ['w1.json']);
  });
}

test('a prompt whose snapshot keeps changing is posted once, and a later prompt again', async (t) => {
  const h = await setup(t, { watches: { w1: { session: 'codex:s1' } } });
  const interaction = { kind: 'permission', fingerprint: 'hook-interaction:permission:Notification' };
  let attention = null;
  const observe = async (status, revision) => {
    const state = { status, revision, interaction: status === 'blocked' ? interaction : { kind: 'none' } };
    attention = promptIdentity(attention, state);
    if (status === 'blocked') await notifyPush(codex, { sessionId: 's1', status, revision, interaction, ...attention });
  };
  await observe('blocked', 1);
  await observe('blocked', 2);
  await observe('working', 3);
  await observe('blocked', 4);
  await observe('blocked', 5);
  await settle(() => h.received.length === 2);
  await delay(30);
  assert.equal(h.received.length, 2);
});

for (const [name, restore, posts] of [['is retried until it returns', true, 1], ['stays missing', false, 0]]) {
  test(`a configured secret file that is briefly empty ${name}`, async (t) => {
    const h = await setup(t, { retryDelaysMs: [100, 100], watches: { w1: { session: 'codex:s1' } } });
    const secretFile = join(h.dir, 'secret');
    await writeFile(secretFile, '');
    const sending = ready('codex:s1');
    if (restore) await delay(30).then(() => writeFile(secretFile, SECRET));
    await sending;
    assert.equal(h.received.length, posts);
    assert.equal(h.logs.length, restore ? 0 : 1);
    assert.ok(!JSON.stringify(h.logs).includes(h.dir));
    assert.deepEqual(await h.files(), restore ? [] : ['w1.json']);
  });
}

test('the legacy DUENO_ settings work', async (t) => {
  const h = await setup(t, { prefix: 'DUENO', watches: { w1: { session: 'codex:s1' } } });
  await ready('codex:s1');
  assert.ok(h.received[0].headers['x-test-signature']);
});

test('a blocked prompt is posted once per prompt and keeps the watch for completion', async (t) => {
  const h = await setup(t, { watches: { w1: { session: 'codex:s1' } } });
  const alert = { sessionId: 's1', sessionName: 'x', status: 'blocked', interaction: { kind: 'permission', fingerprint: 'p1', detail: 'Approve?' } };
  await notifyPush(codex, alert);
  await notifyPush(codex, alert);
  await notifyPush(codex, { ...alert, revision: 2 });
  await notifyPush(codex, { ...alert, revision: 3 });
  await notifyPush(codex, { ...alert, revision: 3 });
  await notifyPush(codex, { ...alert, interaction: { kind: 'unknown_blocking', fingerprint: 'p2' } });
  await settle(() => h.received.length === 4);
  await delay(30);
  assert.deepEqual(h.received.map((item) => item.payload.event).sort(), ['blocked', 'needs_input', 'needs_input', 'needs_input']);
  assert.deepEqual(await h.files(), ['w1.json']);
});

test('ending a watched room or deleting a watched session posts once', async (t) => {
  const bus = await createAgentBusHarness();
  t.after(() => bus.cleanup());
  const room = await bus.store.createThread({ title: 'Watched', participants: [] });
  const h = await setup(t, { watches: { room: { thread: room.id }, session: { session: 'codex:s1' } } });
  const end = () => bus.app.inject({ method: 'POST', url: `/api/agent-bus/threads/${room.id}/end`, headers: bus.authHeaders, payload: {} });
  assert.equal((await end()).statusCode, 200);
  await end();
  await notifyAgentSessionDeleted({ kind: 'codex', sessionId: 's1' });
  await emitCompletion({ event: 'session_ended', session: 'codex:s1' });
  await settle(async () => (await h.files('done')).length === 2);
  await delay(30);
  assert.deepEqual(h.received.map((item) => item.payload.event).sort(), ['session_ended', 'thread_ended']);
});

test('the deadline timer posts timeout for an overdue watch only', async (t) => {
  const h = await setup(t, { tickMs: 10, watches: {
    late: { session: 'codex:s1', createdMs: Date.now() - 7_200_000, deadlineHours: 1 },
    fresh: { session: 'codex:s2' },
  } });
  await settle(async () => (await h.files('done')).length);
  await delay(50);
  assert.deepEqual(h.received.map(({ payload }) => [payload.watchId, payload.event]), [['late', 'timeout']]);
});

test('failed deliveries are retried, keep the watch, and never log the secret', async (t) => {
  const h = await setup(t, { statuses: [500, 500, 500], watches: { w1: { session: 'codex:s1' } } });
  await ready('codex:s1');
  assert.equal(h.received.length, 3);
  assert.deepEqual(await h.files(), ['w1.json']);
  assert.equal(h.logs.length, 1);
  assert.doesNotMatch(JSON.stringify(h.logs), new RegExp(SECRET));
  await ready('codex:s1');
  assert.equal(h.received.length, 4);
  assert.deepEqual(await h.files('done'), ['w1.json']);
});

for (const [name, options] of [['without a URL and secret', { configured: false }], ['with side effects disabled', { enabled: false }]]) {
  test(`nothing is posted ${name}`, async (t) => {
    const h = await setup(t, { ...options, watches: { w1: { session: 'codex:s1' } } });
    await ready('codex:s1');
    assert.equal(h.received.length, 0);
  });
}
