import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { buildHookSessionPaths, CODEX_NOTIFY_ARGS, recordHookPayload, registerHookSessionRegistry } from '../modules/agent/hook-events.mjs';
import { spawnerMetadata } from '../modules/agent-bus/coordinator-policy.mjs';
import { buildSessionDeliveryAuditStore } from '../modules/sessions/delivery-audit.mjs';
import { withCadreEnv } from '../modules/platform/cadre-env.mjs';
import { readHookDerivedState, readHookSessionMetadata } from '../modules/session-state/providers/hook.mjs';
import { createAgentBusHarness } from './helpers/agent-bus-test-harness.mjs';

const spawner = { kind: 'codex', sessionId: 'codex-1' };
const settle = async (done) => { for (let i = 0; i < 200 && !done(); i++) await delay(20); return done(); };

async function setup(t, metadata, stateDir = null, sessionDeliveryAuditStore = null) {
  const h = await createAgentBusHarness({ pollMs: 20, stateDir, sessionDeliveryAuditStore });
  // Hook files live under the nearest git root, so pin it to this test's directory.
  await mkdir(join(h.stateDir, '.git'), { recursive: true });
  h.sessionCatalog.claude.add('claude-2');
  const sessions = new Map([['claude-2', { workDir: h.stateDir, metadata }]]);
  const unregister = registerHookSessionRegistry('claude', () => sessions);
  let closed = false;
  t.after(async () => { unregister(); if (!closed) await h.cleanup(); });
  const restart = async () => { closed = true; unregister(); await h.app.close(); return setup(t, metadata, h.stateDir); };
  const hook = (payload, sessionId = 'claude-2') => recordHookPayload({ session_id: sessionId, cwd: h.stateDir, ...payload },
    { provider: 'claude', duenoSessionId: sessionId, workDir: h.stateDir });
  const turn = async (answer) => {
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
    await hook({ hook_event_name: 'Stop', last_assistant_message: answer });
  };
  const results = () => h.store.listMessages().filter((message) => message.type === 'result');
  const delivered = (text) => h.injected.codex.filter((item) => item.includes(text)).length;
  return { h, hook, turn, results, delivered, restart, sessions };
}

test('a spawned coordinator waits for its owned room result and for renewed room work', async (t) => {
  const { h, turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  const owner = { kind: 'claude', sessionId: 'claude-2' };
  const worker = { kind: 'claude', sessionId: 'claude-1' };
  const room = await h.store.createThread({ title: 'Collaboration', participants: [worker], createdBy: owner });
  for (const round of [1, 2]) {
    if (round === 2) await h.store.createMessage({ threadId: room.id, from: owner, body: 'Please do more work' });
    await h.store.createMessage({ threadId: room.id, from: worker, body: 'Working' });
    await turn(`Waiting for room ${round}`);
    await delay(150);
    assert.equal(delivered(`Waiting for room ${round}`), 0);
    const response = await h.app.inject({ method: 'POST', url: '/api/agent-bus/messages', headers: h.authHeaders,
      payload: { threadId: room.id, from: worker, body: `Room answer ${round}`, type: 'result' } });
    assert.equal(response.statusCode, 200);
    assert.ok(await settle(() => h.injected.claude.some((text) => text.includes(`Room answer ${round}`))));
    // A participant's ordinary message after its result does not renew the owner's work.
    await h.store.createMessage({ threadId: room.id, from: worker, body: 'Worker signing off' });
    await turn(`Coordinator room answer ${round}`);
    assert.ok(await settle(() => delivered(`Coordinator room answer ${round}`) === 1));
  }
  assert.deepEqual(results().filter((message) => message.metadata.dm).map((message) => message.body),
    ['Coordinator room answer 1', 'Coordinator room answer 2']);
});

for (const name of ['closed', 'ended', 'already has a result', 'DM', 'owned by someone else', 'created after the Stop']) {
  test(`a room ${name} does not hold a spawned result`, async (t) => {
    const { h, turn, delivered } = await setup(t, { spawnedBy: spawner });
    const owner = { kind: 'claude', sessionId: 'claude-2' };
    const room = await h.store.createThread({ title: 'Irrelevant room', participants: [],
      createdBy: name === 'owned by someone else' ? spawner : owner, metadata: { dm: name === 'DM' } });
    if (name === 'closed') await h.store.closeThread(room.id);
    if (name === 'ended') {
      const response = await h.app.inject({ method: 'POST', url: `/api/agent-bus/threads/${room.id}/end`, headers: h.authHeaders, payload: {} });
      assert.equal(response.statusCode, 200);
    }
    if (name === 'already has a result') await h.store.createMessage({ threadId: room.id, from: spawner, type: 'result', body: 'Done' });
    if (name === 'created after the Stop') {
      t.mock.method(Date, 'now', () => room.createdAt - 1000);
      try { await turn('Coordinator finished'); } finally { Date.now.mock.restore(); }
    } else await turn('Coordinator finished');
    assert.ok(await settle(() => delivered('Coordinator finished') === 1));
  });
}

test('replay does not return an earlier room-waiting Stop after its result arrives', async (t) => {
  const first = await setup(t, { spawnedBy: spawner });
  const room = await first.h.store.createThread({ title: 'Collaboration', participants: [],
    createdBy: { kind: 'claude', sessionId: 'claude-2' } });
  await first.turn('Waiting for room before restart');
  await delay(150);
  assert.equal(first.results().length, 0);
  await first.h.store.createMessage({ threadId: room.id, from: spawner, type: 'result', body: 'Room finished' });
  const second = await first.restart();
  await second.turn('Coordinator finished after room restart');
  assert.ok(await settle(() => second.delivered('Coordinator finished after room restart') === 1));
  assert.deepEqual(second.results().filter((message) => message.metadata.dm).map((message) => message.body),
    ['Coordinator finished after room restart']);
});

test('a spawned coordinator waits for its own worker result, including after a new worker prompt', async (t) => {
  const { h, hook, turn, results, delivered, sessions } = await setup(t, { spawnedBy: spawner });
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  await turn('Waiting before worker hooks exist');
  await delay(150);
  assert.equal(results().length, 0);
  for (const round of [1, 2]) {
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: `work ${round}` }, 'worker');
    await turn(`Waiting for worker ${round}`);
    await delay(150);
    assert.equal(delivered(`Waiting for worker ${round}`), 0);
    assert.equal(results().filter((message) => message.from.sessionId === 'claude-2').length, round - 1);
    await hook({ hook_event_name: 'Stop', last_assistant_message: `Worker answer ${round}` }, 'worker');
    assert.ok(await settle(() => results().some((message) => message.body === `Worker answer ${round}`)));
    await turn(`Coordinator answer ${round}`);
    assert.ok(await settle(() => delivered(`Coordinator answer ${round}`) === 1));
  }
  assert.deepEqual(results().filter((message) => message.from.sessionId === 'claude-2').map((message) => message.body),
    ['Coordinator answer 1', 'Coordinator answer 2']);
});

for (const [name, worker] of [
  ['not opted in', { metadata: {} }],
  ['ended', { endedAt: Date.now() }],
  ['ended lifecycle', { lifecycle: 'ended' }],
  ['created after the Stop', { created: Date.now() + 60_000 }],
  ['created after the Stop with an ISO timestamp', { createdAt: new Date(Date.now() + 60_000).toISOString() }],
  ['spawned by someone else', { metadata: { spawnedBy: spawner } }],
]) {
  test(`a worker ${name} does not hold a coordinator result`, async (t) => {
    const { h, turn, delivered, sessions } = await setup(t, { spawnedBy: spawner });
    h.sessionCatalog.claude.add('worker');
    sessions.set('worker', { workDir: h.stateDir,
      metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } }, ...worker });
    await turn('Coordinator finished');
    assert.ok(await settle(() => delivered('Coordinator finished') === 1));
  });
}

test('a restart does not return an earlier waiting Stop after the worker result arrives', async (t) => {
  const first = await setup(t, { spawnedBy: spawner });
  const worker = { workDir: first.h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } };
  first.h.sessionCatalog.claude.add('worker');
  first.sessions.set('worker', worker);
  await first.hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
  await first.turn('Waiting before restart');
  await delay(150);
  assert.equal(first.results().length, 0);
  await first.hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker finished' }, 'worker');
  assert.ok(await settle(() => first.results().some((message) => message.body === 'Worker finished')));
  const second = await first.restart();
  second.h.sessionCatalog.claude.add('worker');
  second.sessions.set('worker', worker);
  await second.turn('Coordinator finished after restart');
  assert.ok(await settle(() => second.delivered('Coordinator finished after restart') === 1));
  assert.deepEqual(second.results().map((message) => message.body), ['Worker finished', 'Coordinator finished after restart']);
});

test('a coordinator waits for a follow-up its worker has not started, but not for a failed one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-bus-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audit = buildSessionDeliveryAuditStore({ storeFile: join(dir, 'audit.json') });
  const { h, hook, turn, results, delivered, sessions } = await setup(t, { spawnedBy: spawner }, null, audit);
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  const send = (transactionId, status) => audit.record({ source: 'monitor_send_to_session', kind: 'claude',
    sessionId: 'worker', text: 'Follow up', enter: true, status, metadata: { transactionId, operation: 'message' } });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker answer 1' }, 'worker');
  assert.ok(await settle(() => results().some((message) => message.body === 'Worker answer 1')));
  for (const status of ['queued', 'sent']) {
    await send('tx-1', status);
    await turn(`Waiting on ${status} follow-up`);
    await delay(150);
    assert.equal(delivered(`Waiting on ${status} follow-up`), 0);
  }
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Follow up' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker answer 2' }, 'worker');
  assert.ok(await settle(() => results().some((message) => message.body === 'Worker answer 2')));
  await turn('Coordinator answer');
  assert.ok(await settle(() => delivered('Coordinator answer') === 1));
  await send('tx-2', 'queued');
  await send('tx-2', 'failed');
  await turn('Coordinator after failed follow-up');
  assert.ok(await settle(() => delivered('Coordinator after failed follow-up') === 1));
  assert.equal(delivered('Waiting on'), 0);
});

test('a structured worker prompt holds the coordinator result until the worker starts it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-bus-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audit = buildSessionDeliveryAuditStore({ storeFile: join(dir, 'audit.json') });
  const { h, hook, turn, results, delivered, sessions } = await setup(t, { spawnedBy: spawner }, null, audit);
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, lifecycle: 'ready', createdAt: Date.now() - 1000,
    metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker answer 1' }, 'worker');
  assert.ok(await settle(() => results().some((message) => message.body === 'Worker answer 1')));
  // The structured runtime admits a prompt as sent before the CLI's UserPromptSubmit hook runs.
  await audit.record({ source: 'agent_bus', kind: 'claude', sessionId: 'worker', text: 'Follow up', enter: true,
    status: 'sent', metadata: { transactionId: 'turn-2', attemptId: 'attempt-1', operation: 'prompt' } });
  await turn('Waiting on structured prompt');
  await delay(150);
  assert.equal(delivered('Waiting on structured prompt'), 0);
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Follow up' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker answer 2' }, 'worker');
  assert.ok(await settle(() => results().some((message) => message.body === 'Worker answer 2')));
  await turn('Coordinator answer');
  assert.ok(await settle(() => delivered('Coordinator answer') === 1));
});

test('a stale sent follow-up does not hold the coordinator result', async (t) => {
  const createdAt = new Date(Date.now() - 3 * 60_000).toISOString();
  const entries = [{ id: 'sdel_stale', source: 'monitor_send_to_session', target: { kind: 'claude', sessionId: 'worker' },
    status: 'sent', enter: true, createdAt, completedAt: createdAt, metadata: { transactionId: 'tx-lost', operation: 'message' } }];
  const audit = buildSessionDeliveryAuditStore({ stateStore: { load: async () => ({ entries }), save: async () => {} } });
  await audit.init();
  const { h, hook, turn, delivered, sessions } = await setup(t, { spawnedBy: spawner }, null, audit);
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  // The worker finished its last turn before the follow-up was sent, and never started the follow-up.
  const finishedAt = Date.now() - 4 * 60_000;
  t.mock.method(Date, 'now', () => finishedAt);
  try {
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
    await hook({ hook_event_name: 'Stop', last_assistant_message: '' }, 'worker');
  } finally { Date.now.mock.restore(); }
  await turn('Coordinator after lost follow-up');
  assert.ok(await settle(() => delivered('Coordinator after lost follow-up') === 1));
});

test('a worker that finishes with an empty answer does not hold the coordinator result', async (t) => {
  const { h, hook, turn, results, delivered, sessions } = await setup(t, { spawnedBy: spawner });
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: '' }, 'worker');
  await turn('Coordinator answer without worker result');
  assert.ok(await settle(() => delivered('Coordinator answer without worker result') === 1));
  assert.deepEqual(results().map((message) => message.body), ['Coordinator answer without worker result']);
});

test('a worker Stop with background tasks still holds the coordinator result', async (t) => {
  const { h, hook, turn, results, delivered, sessions } = await setup(t, { spawnedBy: spawner });
  h.sessionCatalog.claude.add('worker');
  sessions.set('worker', { workDir: h.stateDir, metadata: { spawnedBy: { kind: 'claude', sessionId: 'claude-2' } } });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, 'worker');
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker waiting',
    background_tasks: [{ task_id: 'task-1', status: 'running' }] }, 'worker');
  await turn('Coordinator waiting on background worker');
  await delay(150);
  assert.equal(results().length, 0);
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Worker background finished', background_tasks: [] }, 'worker');
  await turn('Coordinator finished after background worker');
  assert.ok(await settle(() => delivered('Coordinator finished after background worker') === 1));
  assert.equal(delivered('Coordinator waiting on background worker'), 0);
});

test('replay after a restart skips Stops older than the replay window', async (t) => {
  const { h, turn, delivered, sessions } = await setup(t, {});
  await turn('Ancient answer');
  const { eventsPath } = await buildHookSessionPaths({ workDir: h.stateDir, provider: 'claude', sessionId: 'claude-2' });
  const old = new Date(Date.now() - 31 * 60_000).toISOString();
  await writeFile(eventsPath, (await readFile(eventsPath, 'utf8')).replace(/"loggedAt":"[^"]+"/g, `"loggedAt":"${old}"`));
  sessions.set('claude-2', { workDir: h.stateDir, metadata: { spawnedBy: spawner } });
  await turn('Fresh answer');
  assert.ok(await settle(() => delivered('Fresh answer') === 1));
  await delay(150);
  assert.equal(delivered('Ancient answer'), 0);
});

test('a spawned child returns each finished turn to its spawner once', async (t) => {
  const { turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  await turn('First answer');
  assert.ok(await settle(() => delivered('First answer') === 1));
  await delay(150);
  assert.equal(results().length, 1);
  assert.deepEqual(results()[0].from, { kind: 'claude', sessionId: 'claude-2' });
  assert.equal(results()[0].metadata.dm, true);

  await turn('Second answer');
  assert.ok(await settle(() => delivered('Second answer') === 1));
  await delay(150);
  assert.equal(results().length, 2);
  assert.equal(delivered('First answer'), 1);

  // A repeated answer is a new turn's result, not a duplicate.
  await turn('Second answer');
  assert.ok(await settle(() => delivered('Second answer') === 2));
  assert.equal(results().length, 3);
});

test('a spawned child returns its result after changing into a nested git repo', async (t) => {
  const { h, hook, results, delivered } = await setup(t, { spawnedBy: spawner });
  const cwd = join(h.stateDir, 'repo');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await hook({ cwd, hook_event_name: 'UserPromptSubmit', prompt: 'work' });
  await hook({ cwd, hook_event_name: 'Stop', last_assistant_message: 'Nested repo answer' });
  assert.ok(await settle(() => delivered('Nested repo answer') === 1));
  assert.deepEqual(results().map((message) => message.body), ['Nested repo answer']);
});

test('the benchmark worker returns only its 25:30 answer after background work finishes', async (t) => {
  // Reconstructed hooks: worker f832e1d3's hook log was deleted on termination.
  // Answers, Stop times and task IDs come from the real 7c1d0fdf-4b62-45c4-adbb-32feb9fe44a0
  // exp2/s4 transcript; background_tasks uses Claude 2.1.294's native in-flight snapshot shape.
  const stops = JSON.parse(await readFile(new URL('./fixtures/agent-bus/spawn-background-stops.json', import.meta.url), 'utf8'));
  const first = await setup(t, { spawnedBy: spawner });
  await first.hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
  for (const stop of stops.slice(0, -1)) {
    await first.hook(stop);
    await delay(150);
    assert.equal(first.results().length, 0);
  }
  // Replay must not return the skipped Stops, either.
  const second = await first.restart();
  await second.hook(stops.at(-1));
  assert.ok(await settle(() => second.delivered('All three tasks are done') === 1));
  await delay(150);
  assert.deepEqual(second.results().map((message) => message.body), [stops.at(-1).last_assistant_message]);
});

test('an empty background snapshot still returns every turn', async (t) => {
  const { hook, results, delivered } = await setup(t, { spawnedBy: spawner });
  for (const answer of ['Empty snapshot one', 'Empty snapshot two']) {
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
    await hook({ hook_event_name: 'Stop', last_assistant_message: answer, background_tasks: [] });
  }
  assert.ok(await settle(() => delivered('Empty snapshot one') === 1 && delivered('Empty snapshot two') === 1));
  assert.equal(results().length, 2);
});

test('a Stop followed at once by a new prompt still returns', async (t) => {
  const { hook, turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  await turn('Answer before next prompt');
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'more' });
  await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
  assert.ok(await settle(() => delivered('Answer before next prompt') === 1));
  await delay(150);
  assert.equal(results().length, 1);
});

test('two turns finished between observer passes both return', async (t) => {
  const { turn, delivered } = await setup(t, { spawnedBy: spawner });
  await turn('Turn one');
  await turn('Turn two');
  assert.ok(await settle(() => delivered('Turn one') === 1 && delivered('Turn two') === 1));
});

test('turns recorded within one clock millisecond each return once', async (t) => {
  const { turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  const now = Date.now();
  const sameClock = async (fn) => { t.mock.method(Date, 'now', () => now); try { await fn(); } finally { Date.now.mock.restore(); } };
  await sameClock(async () => { await turn('Same clock one'); await turn('Same clock two'); });
  assert.ok(await settle(() => delivered('Same clock one') === 1 && delivered('Same clock two') === 1));
  // A later turn stamped with the same millisecond still counts as new hook output.
  await sameClock(() => turn('Same clock three'));
  assert.ok(await settle(() => delivered('Same clock three') === 1));
  await delay(150);
  assert.equal(results().length, 3);
});

test('a result waits while the spawner is unreachable and returns once it is back', async (t) => {
  const { h, turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  h.sessionCatalog.codex.delete('codex-1');
  await turn('Held answer');
  await delay(300);
  assert.equal(results().length, 0);
  h.sessionCatalog.codex.add('codex-1');
  assert.ok(await settle(() => delivered('Held answer') === 1));
  await delay(150);
  assert.equal(results().length, 1);
});

test('a restarted agent bus replays hook history without returning a turn twice', async (t) => {
  const first = await setup(t, { spawnedBy: spawner });
  // Two turns, so replaying the first is not caught by the latest-result content dedupe.
  await first.turn('Before restart');
  await first.turn('Also before restart');
  assert.ok(await settle(() => first.delivered('Also before restart') === 1));
  const second = await first.restart();
  await second.turn('After restart');
  assert.ok(await settle(() => second.delivered('After restart') === 1));
  await delay(150);
  assert.equal(second.delivered('Before restart'), 0);
  assert.deepEqual(second.results().map((message) => message.body), ['Before restart', 'Also before restart', 'After restart']);
});

test('a long returned result arrives whole', async (t) => {
  const { turn, delivered, h } = await setup(t, { spawnedBy: spawner });
  await turn(`START ${'x'.repeat(1500)}`);
  assert.ok(await settle(() => delivered('START') === 1));
  assert.doesNotMatch(h.injected.codex.find((item) => item.includes('START')), /Body length:/);
});

test('a manual DM during the turn replaces that turn\'s result but not later ones', async (t) => {
  const { h, hook, turn, results, delivered } = await setup(t, { spawnedBy: spawner });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'work' });
  const dm = await h.app.inject({ method: 'POST', url: '/api/agent-bus/dm', headers: h.authHeaders,
    payload: { from: { kind: 'claude', sessionId: 'claude-2' }, target: spawner, body: 'Manual report' } });
  assert.equal(dm.statusCode, 200);
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Done, reported by DM' });
  await delay(200);
  assert.equal(delivered('Done, reported by DM'), 0);
  assert.equal(results().length, 0);

  await turn('Follow-up answer');
  assert.ok(await settle(() => delivered('Follow-up answer') === 1));
});

test('a structured returnResults child returns its Stop to the spawner once', async (t) => {
  const { h, results, delivered } = await setup(t, {});
  const previousHome = process.env.HOME;
  // Structured creates seed Claude workspace trust under HOME.
  process.env.HOME = h.stateDir;
  t.after(() => { process.env.HOME = previousHome; });
  // Imported late, like monitor-mcp below.
  const { default: Fastify } = await import('fastify');
  const { AsyncEventQueue, createBaseCapabilities, createTransportEvent } = await import('../modules/agent/agent-transport.mjs');
  const { AgentBusCredentialStore } = await import('../modules/agent-bus/mcp-auth.mjs');
  const { claudeStreamJsonSessionsPlugin } = await import('../modules/sessions/claude-stream-json-sessions.mjs');
  const queue = new AsyncEventQueue();
  const transport = {
    async start(spec) {
      queue.push(createTransportEvent('attempt.started', { protocolSessionId: spec.sessionId }, { attemptId: spec.attemptId, provider: 'claude', transport: 'structured' }));
      return { attemptId: spec.attemptId, protocolSessionId: spec.sessionId, negotiated: createBaseCapabilities({ protocol: { name: 'claude-stream-json', version: '1' } }) };
    },
    attach: () => { throw new Error('unused'); }, prompt: () => new Promise(() => {}),
    cancel: async () => ({ mode: 'best_effort' }), answerInteraction: async () => ({ ok: true }),
    events: () => queue, snapshot: () => ({ lifecycle: 'ready' }), capabilities: () => createBaseCapabilities({}),
    async terminate() { queue.close(); return { ok: true, status: 'terminated', residual: [] }; },
  };
  let credentialState = null;
  const runtime = Fastify({ logger: false });
  runtime.addHook('onRequest', async (req) => { req.duenoAuth = { authenticated: true, principal: { type: 'agent', ...spawner } }; });
  await runtime.register(claudeStreamJsonSessionsPlugin, {
    sessionRoot: join(h.stateDir, 'structured'), transportFactory: () => transport,
    credentialStore: new AgentBusCredentialStore({ mode: 'issue_only', store: { mode: 'memory',
      async load() { return credentialState; }, async save(next) { credentialState = structuredClone(next); }, async close() {} } }),
    sourceConfig: { agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' } },
    mcpDiscovery: async () => ({ authenticated: true }), e2eEvidence: { proven: true, expectedVersion: 'test' },
  });
  // Close before the harness removes its directory, which holds the session journal.
  try {
    const created = await runtime.inject({ method: 'POST', url: '/api/claude/sessions',
      payload: { structured: true, workDir: h.stateDir, metadata: { returnToSpawner: true } } });
    assert.equal(created.statusCode, 200, created.body);
    const { id, workDir } = created.json();
    h.sessionCatalog.claude.add(id);
    // The fleet hook plugin's log-event records the structured CLI's hooks under the Cadre session id and workDir.
    for (const payload of [{ hook_event_name: 'UserPromptSubmit', prompt: 'work' }, { hook_event_name: 'Stop', last_assistant_message: 'Structured answer' }]) {
      await recordHookPayload({ session_id: 'cli-session', cwd: workDir, ...payload }, { provider: 'claude', duenoSessionId: id, workDir });
    }
    assert.ok(await settle(() => delivered('Structured answer') === 1));
    await delay(200);
    assert.equal(delivered('Structured answer'), 1);
    assert.deepEqual(results().map((message) => [message.from, message.body]), [[{ kind: 'claude', sessionId: id }, 'Structured answer']]);
  } finally { await runtime.close(); }
});

test('sessions without a spawner return nothing', async (t) => {
  const { turn, results, h } = await setup(t, {});
  await turn('Human session answer');
  await delay(200);
  assert.equal(results().length, 0);
  assert.equal(h.store.listThreads().length, 0);
});

test('only an authenticated agent that opts in becomes the spawner', () => {
  const agent = { type: 'agent', kind: 'claude', sessionId: 'parent-1' };
  const parent = { kind: 'claude', sessionId: 'parent-1' };
  assert.deepEqual(spawnerMetadata(agent, { returnToSpawner: true }), { spawnedBy: parent, spawner: parent });
  // Without the opt-in no results return, but the agent is still recorded as the spawner (handoff ownership).
  assert.deepEqual(spawnerMetadata(agent, {}), { spawnedBy: undefined, spawner: parent });
  assert.deepEqual(spawnerMetadata({ type: 'ui', kind: 'dashboard', sessionId: 'browser' }, { returnToSpawner: true }), { spawnedBy: undefined, spawner: undefined });
  // A caller cannot name its own spawner.
  const spoofed = { spawnedBy: { kind: 'claude', sessionId: 'victim' }, spawner: { kind: 'claude', sessionId: 'victim' }, ...spawnerMetadata(null, {}) };
  assert.deepEqual([spoofed.spawnedBy, spoofed.spawner], [undefined, undefined]);
});

for (const [name, args, count] of [['omitted', {}, 0], ['false', { returnResults: false }, 0], ['true', { returnResults: true }, 2]]) {
  test(`spawn_session with returnResults ${name} returns ${count} results`, async (t) => {
    let body;
    // Imported late: a static import changes the harness's auth setup for the earlier tests.
    const { buildMonitorMcpServer } = await import('../modules/platform/monitor-mcp.mjs');
    const mcp = buildMonitorMcpServer({ async requestImpl(path, opts) { body = opts.body; return { id: 'claude-2', provider: 'claude', backendType: 'claude' }; } });
    await mcp.handleToolCall('spawn_session', { provider: 'claude', workDir: '/tmp/project', ...args });
    const metadata = spawnerMetadata({ type: 'agent', kind: 'codex', sessionId: 'codex-1' }, body.metadata);
    assert.equal(Boolean(metadata.spawnedBy), count > 0);
    const { turn, results, delivered } = await setup(t, metadata);
    await turn('first');
    await turn('second');
    if (count) assert.equal(await settle(() => results().length === 2 && delivered('first') === 1 && delivered('second') === 1), true);
    await delay(200);
    assert.equal(results().length, count);
    assert.equal(delivered('first') + delivered('second'), count);
  });
}

test('a returnResults Pi child returns each finished turn through its Cadre extension', async (t) => {
  const h = await createAgentBusHarness({ pollMs: 20 });
  await mkdir(join(h.stateDir, '.git'), { recursive: true });
  h.sessionCatalog.pi.add('pi-2');
  const unregister = registerHookSessionRegistry('pi', () => new Map([['pi-2', { workDir: h.stateDir, metadata: { spawnedBy: spawner } }]]));
  const config = join(h.stateDir, 'pi-mcp.json');
  await writeFile(config, JSON.stringify({ mcpServers: {} }));
  const env = withCadreEnv({ DUENO_PI_MCP_CONFIG: config, DUENO_SESSION_ID: 'pi-2', DUENO_SESSION_WORK_DIR: h.stateDir });
  const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    unregister();
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await h.cleanup();
  });
  // Pi loads the extension with its API; the handlers it registers are the ones Pi calls at each turn.
  const handlers = {};
  await (await import('../modules/integrations/pi-mcp-extension.mjs')).default({ registerTool() {}, on: (name, fn) => { handlers[name] = fn; } });
  let conversation = 'first';
  const ctx = { sessionManager: { getSessionId: () => conversation, getSessionFile: () => join(h.stateDir, `${conversation}.jsonl`) } };
  const turn = async (prompt, ...messages) => {
    await handlers.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt }, ctx);
    await handlers.agent_end({ type: 'agent_end', messages: [{ role: 'user', content: prompt }, ...messages] }, ctx);
  };
  const said = (text, stopReason = 'stop', extra = {}) => ({ role: 'assistant', stopReason, ...extra,
    content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text }] });
  const results = () => h.store.listMessages().filter((message) => message.metadata.dm && message.type === 'result'
    && message.from.kind === 'pi' && message.from.sessionId === 'pi-2').map((message) => message.body);

  // In a room, a limit stop would be reported there if it reached hook state; Pi's turns go to the hook log only.
  await h.store.createThread({ title: 'Collab', createdBy: spawner, participants: [{ kind: 'pi', sessionId: 'pi-2' }] });
  await turn('task', said('calling a tool', 'toolUse'), said('Pi answer'));
  assert.ok(await settle(() => results().length === 1));
  // /new in Pi: the next turn names the conversation that session state now reads.
  conversation = 'second';
  await turn('stop', said('half', 'aborted'));
  const { cliSessionId, transcriptPath } = await readHookSessionMetadata({ workDir: h.stateDir, provider: 'pi', sessionId: 'pi-2' });
  assert.deepEqual({ cliSessionId, transcriptPath }, { cliSessionId: 'second', transcriptPath: join(h.stateDir, 'second.jsonl') });
  await turn('again', said('', 'error', { errorMessage: 'HTTP 429 rate limited' }));
  assert.ok(await settle(() => results().length === 2));
  assert.deepEqual(results(), ['Pi answer', 'pi stopped with an error: HTTP 429 rate limited']);
  await delay(200);
  assert.notEqual((await readHookDerivedState({ workDir: h.stateDir, provider: 'pi', sessionId: 'pi-2' })).activity, 'provider_limit');
  assert.equal(h.store.listMessages().some((message) => message.metadata.providerLimit), false);
  assert.equal(h.injected.codex.filter((text) => text.includes('Pi answer')).length, 1);
});

const childResults = (h, kind, sessionId) => h.store.listMessages().filter((message) => message.metadata.dm && message.type === 'result'
  && message.from.kind === kind && message.from.sessionId === sessionId).map((message) => message.body);

test('a returnResults tmux Codex child returns each finished turn through its notify program', async (t) => {
  const h = await createAgentBusHarness({ pollMs: 20 });
  await mkdir(join(h.stateDir, '.git'), { recursive: true });
  h.sessionCatalog.codex.add('codex-2');
  const unregister = registerHookSessionRegistry('codex', () => new Map([['codex-2', { workDir: h.stateDir, metadata: { spawnedBy: spawner } }]]));
  t.after(async () => { unregister(); await h.cleanup(); });
  // Codex runs the notify command from its launch args with the turn's payload appended, in the session's environment.
  const [command, ...args] = JSON.parse(CODEX_NOTIFY_ARGS[1].slice('notify='.length));
  const env = { PATH: process.env.PATH, ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    ...withCadreEnv({ DUENO_SESSION_ID: 'codex-2', DUENO_SESSION_WORK_DIR: h.stateDir }) };
  const notify = (turn, answer) => promisify(execFile)(command, [...args, JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'thread-1',
    'turn-id': turn, cwd: h.stateDir, client: 'codex-tui', 'input-messages': [`task ${turn}`], 'last-assistant-message': answer })], { env });
  await notify('1', 'Codex answer');
  assert.ok(await settle(() => childResults(h, 'codex', 'codex-2').length === 1));
  await notify('2', 'Second answer');
  assert.ok(await settle(() => childResults(h, 'codex', 'codex-2').length === 2));
  assert.deepEqual(childResults(h, 'codex', 'codex-2'), ['Codex answer', 'Second answer']);
});

// A minimal ACP agent (DeepSeek's protocol): one reply chunk, then the end of the turn.
const ACP_AGENT = String.raw`
let buffer = '';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  const lines = (buffer += chunk).split('\n');
  buffer = lines.pop();
  for (const { id, method } of lines.filter(Boolean).map((line) => JSON.parse(line))) {
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === 'session/new') send({ id, result: { sessionId: 'acp-1' } });
    if (method === 'session/prompt') {
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DeepSeek answer' } } } });
      send({ id, result: { stopReason: 'end_turn' } });
    }
  }
});`;
const codexAppServer = resolve('tests/fixtures/codex-app-server/provider.mjs');
const codexSchema = async () => ({ source: 'subprocess_fixture', cliVersion: 'fixture/0.153.4', steerExpectedTurnId: true,
  methods: ['initialize', 'thread/start', 'thread/read', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt', 'mcpServerStatus/list'] });
const codexTransport = async () => {
  const { CodexAppServerTransport } = await import('../modules/agent/codex-app-server-transport.mjs');
  return () => new CodexAppServerTransport({ binary: process.execPath, argsPrefix: [codexAppServer, 'normal', ''], env: {}, allowedEnvKeys: [], schemaReader: codexSchema });
};
const acpTransport = async () => {
  const { AcpTransport } = await import('../modules/agent/acp-transport.mjs');
  return () => new AcpTransport({ binary: process.execPath, configPath: '/tmp/fake-acp.yml' });
};
for (const [provider, transportFactory, spec, answer] of [
  ['codex', codexTransport, { model: 'fixture-model' }, 'answer'],
  ['deepseek', acpTransport, { args: ['-e', ACP_AGENT] }, 'DeepSeek answer'],
]) {
  test(`a returnResults structured ${provider} child returns its finished turn through its transport's turn end`, async (t) => {
    const h = await createAgentBusHarness({ pollMs: 20 });
    await mkdir(join(h.stateDir, '.git'), { recursive: true });
    // Imported late, like the structured Claude test above.
    const { FileJournalStore } = await import('../modules/sessions/journal-store.mjs');
    const { SessionService } = await import('../modules/sessions/session-service.mjs');
    const service = new SessionService({ provider, journal: new FileJournalStore({ rootDir: join(h.stateDir, 'journal') }), transportFactory: await transportFactory() });
    t.after(async () => { await service.close(); service.unregisterHookSessions?.(); await h.cleanup(); });
    const { id } = await service.start({ workDir: h.stateDir, permissionMode: 'workspace-write', metadata: { spawnedBy: spawner }, ...spec });
    h.sessionCatalog[provider]?.add(id);
    await service.prompt(id, { blocks: [{ type: 'text', text: 'task' }] });
    assert.ok(await settle(() => childResults(h, provider, id).length === 1), JSON.stringify(h.store.listMessages()));
    assert.deepEqual(childResults(h, provider, id), [answer]);
  });
}
