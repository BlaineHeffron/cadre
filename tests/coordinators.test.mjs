import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { aggregateCoordinators, coordinatorsPlugin, summarizeTranscript } from '../modules/agent/coordinators.mjs';

const now = Date.now();
const parent = { kind: 'codex', id: 'owner' };
const session = { ...parent, promptProfile: 'coordinator', state: { status: 'working' }, content: 'do not ship transcript' };
const child = (id, extra = {}) => ({ kind: 'pi', id, spawner: { kind: 'codex', sessionId: 'owner' }, state: { status: 'idle' }, ...extra });
const room = (id, extra = {}) => ({ id, title: id, createdBy: { kind: 'codex', sessionId: 'owner' }, status: 'open', ...extra });

test('aggregates real session, room and queue records with identity and 48h boundaries', () => {
  const result = aggregateCoordinators({ now, sessions: [session, child('active'), child('room-child'), child('done', { endedAt: now - 10, sessionEnded: true }), child('old', { endedAt: now - 49 * 3600_000 }), child('resumed', { endedAt: now - 20, resumedAt: now - 10 }), { kind: 'claude', id: 'owner' }, { kind: 'codex', id: 'dm-only' }],
    threads: [room('open', { participants: [{ kind: 'pi', sessionId: 'room-child' }] }), room('closed', { status: 'closed', updatedAt: now - 1 }), room('stale', { status: 'closed', updatedAt: now - 49 * 3600_000 }), room('dm', { metadata: { dm: true }, createdBy: { kind: 'codex', sessionId: 'dm-only' } })],
    items: [{ id: 'open-q', sessionKind: 'codex', sessionId: 'owner', status: 'open' }, { id: 'wrong-kind', sessionKind: 'claude', sessionId: 'owner', status: 'open' }, { id: 'answer', sessionKind: 'codex', sessionId: 'owner', status: 'delivery_failed', answer: { answeredAt: new Date(now).toISOString() } }, { id: 'dismiss', sessionKind: 'codex', sessionId: 'owner', status: 'dismissed', updatedAt: now }] });
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].now.map((x) => x.id), ['open', 'active', 'resumed']);
  assert.deepEqual(result[0].done.map((x) => x.id), ['closed', 'done', 'answer']);
  assert.deepEqual(result[0].waiting.map((x) => x.id), ['open-q']);
  assert.equal(result[0].content, undefined);
  assert.equal(result[0].now[0].href, '/collab/open');
  assert.equal(result[0].waiting[0].href, '/queue?item=open-q');
});

test('overview routes call model only on request, coalesce concurrent requests and persist cache/brief', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let saved = {}, calls = 0, sends = 0, fail = false, dmFail = false, empty = false, unblock;
  app.addHook('onRequest', async (req) => { if (req.headers['test-agent']) req.duenoAuth = { authenticated: true, principal: { type: 'agent', kind: 'codex', sessionId: 'owner' } }; });
  app.get('/api/agent-bus/participants', async () => ({ sessions: { codex: [session] } }));
  app.get('/api/agent-bus/threads', async () => ({ threads: [] }));
  app.get('/api/command-center/work-queue', async () => ({ items: [] }));
  app.get('/api/codex/sessions/owner/transcript', async () => ({ messages: empty ? [] : [{ role: 'assistant', text: 'Implementing the overview' }] }));
  app.post('/api/agent-bus/dm', async (req, reply) => { sends++; assert.deepEqual(req.body.from, { kind: 'user', sessionId: 'dashboard' }); assert.deepEqual(req.body.target, { kind: 'codex', sessionId: 'owner' }); assert.match(req.body.body, /set_brief/); return dmFail ? reply.code(409).send({ error: 'Room is ending' }) : { deliveries: [{ status: 'injected' }] }; });
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => saved, save: async (value) => { saved = structuredClone(value); } },
    model: async (prompt) => { calls++; assert.match(prompt, /Implementing the overview/); if (fail) throw new Error('Model unavailable'); await new Promise((resolve) => { unblock = resolve; }); return 'Overview in progress'; } });
  const get = () => app.inject('/api/coordinators');
  assert.equal((await get()).json().coordinators.length, 1);
  assert.equal(calls, 0);
  const first = app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' });
  const second = app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' });
  const promises = Promise.all([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1); unblock();
  assert.ok((await promises).every((response) => response.statusCode === 200));
  assert.equal((await get()).json().coordinators[0].summary.text, 'Overview in progress');
  assert.ok(saved['codex:owner'].summary.updatedAt);
  fail = true;
  const failure = await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' });
  assert.equal(failure.statusCode, 500); assert.equal(failure.json().error, 'Model unavailable');
  empty = true;
  const noTranscript = await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' });
  assert.equal(noTranscript.statusCode, 422); assert.equal(noTranscript.json().error, 'No transcript text available to summarize');
  assert.equal((await get()).json().coordinators[0].summary.text, 'Overview in progress');
  assert.equal((await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/ask-update' })).statusCode, 200);
  assert.equal(sends, 1);
  dmFail = true;
  const dmError = await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/ask-update' });
  assert.equal(dmError.statusCode, 409); assert.equal(dmError.json().error, 'Room is ending');
  const postBrief = (payload, headers = {}) => app.inject({ method: 'POST', url: '/api/coordinators/brief', payload, headers });
  assert.equal((await postBrief({ text: 'forged' })).statusCode, 403);
  assert.equal((await postBrief({ text: 'Working on UI', sessionId: 'other' }, { 'test-agent': '1' })).statusCode, 200);
  assert.equal((await postBrief({ text: 'Working on UI' }, { 'test-agent': '1' })).statusCode, 200);
  assert.equal((await get()).json().coordinators[0].brief.text, 'Working on UI');
  assert.equal((await postBrief({ text: ' '.repeat(2) }, { 'test-agent': '1' })).statusCode, 400);
});

test('tool-less summary boundary uses stdin and reports clean failures', async () => {
  assert.equal(await summarizeTranscript('transcript', async (cmd, args, opts) => {
    assert.equal(cmd, 'claude'); assert.ok(args.includes('--safe-mode')); assert.equal(args[args.indexOf('--tools') + 1], ''); assert.equal(opts.input, 'transcript');
    return { code: 0, stdout: JSON.stringify({ result: 'summary' }) };
  }), 'summary');
  for (const result of [{ code: 1, stdout: 'secret diagnostics' }, { code: 0, stdout: '{"is_error":true}' }]) await assert.rejects(summarizeTranscript('x', async () => result), /Unable to generate summary/);
});


test('DeepSeek text transcript summarizes and update requests use the provider-independent DM path', async (t) => {
  const app = Fastify(); t.after(() => app.close()); let calls = 0, sends = 0;
  app.get('/api/agent-bus/participants', async () => ({ sessions: { deepseek: [{ id: 'ds', promptProfile: 'coordinator' }] } }));
  app.get('/api/agent-bus/threads', async () => ({ threads: [] }));
  app.get('/api/command-center/work-queue', async () => ({ items: [] }));
  app.get('/api/deepseek/sessions/ds/transcript', async () => ({ text: 'DeepSeek work in flight', entries: [] }));
  app.post('/api/agent-bus/dm', async (req) => { sends++; assert.deepEqual(req.body.target, { kind: 'deepseek', sessionId: 'ds' }); return { deliveries: [{ status: 'injected' }] }; });
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => ({}), save: async () => {} }, model: async (prompt) => { calls++; assert.match(prompt, /DeepSeek work in flight/); return 'DeepSeek brief'; } });
  const response = await app.inject({ method: 'POST', url: '/api/coordinators/deepseek/ds/summarize' });
  assert.equal(response.statusCode, 200); assert.equal(response.json().summary.text, 'DeepSeek brief'); assert.equal(calls, 1);
  assert.equal((await app.inject({ method: 'POST', url: '/api/coordinators/deepseek/ds/ask-update' })).statusCode, 200); assert.equal(sends, 1);
});

test('child work and closed-room tasks, participant state and room activity use stored evidence', () => {
  const active = child('active', { displayName: 'Implementer', provider: 'xai', model: 'grok' });
  const closedChild = child('closed-child', { endedAt: now - 100 });
  const activity = { text: 'Finished the route', updatedAt: now - 1000 };
  const cards = aggregateCoordinators({ now, sessions: [session, active, closedChild],
    threads: [room('live', { participants: [{ kind: 'pi', sessionId: 'active' }], latestActivity: { text: 'Review in progress', from: { kind: 'pi', sessionId: 'active' }, updatedAt: now - 2000 } }), room('closed', { status: 'closed', updatedAt: now - 500, title: 'Closed room task', participants: [{ kind: 'pi', sessionId: 'closed-child' }] })],
    activities: { 'pi:closed-child': { task: 'You are participating in a collaboration room', latestActivity: activity } } });
  assert.equal(cards[0].now.some((row) => row.id === 'active'), false);
  const live = cards[0].now.find((row) => row.id === 'live');
  assert.deepEqual(live.participants[0], { kind: 'pi', id: 'active', name: 'Implementer', provider: 'xai', model: 'grok', state: 'idle' });
  assert.equal(live.latestActivity.text, 'Review in progress');
  const done = cards[0].done.find((row) => row.id === 'closed-child');
  assert.equal(done.task, 'Closed room task'); assert.deepEqual(done.latestActivity, activity);
  assert.equal(done.href, '/pi/closed-child');
});

test('Task and Latest skip paste wrappers, injected context and empty replies', async (t) => {
  const app = Fastify(); t.after(() => app.close());
  const pasted = '<\\pasted_content id="9">\n## Build the overview\nMore\n<\\/pasted_content id="9">';
  app.get('/api/agent-bus/participants', () => ({ sessions: { codex: [session], pi: [child('worker')] } }));
  app.get('/api/agent-bus/threads', () => ({ threads: [] }));
  app.get('/api/command-center/work-queue', () => ({ items: [{ id: 'q', sessionKind: 'codex', sessionId: 'owner', status: 'open', question: 'Ship it?', options: [{ id: 'yes', label: 'Yes' }] }] }));
  app.get('/api/:kind/sessions/:id/transcript', () => ({ messages: [
    { role: 'user', text: '<environment_context>cwd</environment_context>' }, { role: 'user', text: pasted },
    { role: 'assistant', text: 'Overview is built', timestamp: now - 5000 }, { role: 'assistant', text: 'No response requested.', timestamp: now - 10 },
  ] }));
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => ({}), save: async () => {} } });
  const [card] = (await app.inject('/api/coordinators')).json().coordinators;
  assert.equal(card.now[0].task, 'Build the overview');
  assert.deepEqual(card.now[0].latestActivity, { text: 'Overview is built', updatedAt: now - 5000 });
  assert.equal(card.feedUpdatedAt, now - 5000);
  assert.deepEqual(card.waiting[0].options, [{ id: 'yes', label: 'Yes' }]);
});

test('GET enriches only visible children, caches tasks and ended activity, tolerates missing transcripts', async (t) => {
  const app = Fastify(); t.after(() => app.close());
  const children = [child('visible'), child('missing'), child('finished', { endedAt: now - 50 }), child('room-child')];
  const calls = []; let modelCalls = 0, failFinished = true;
  app.get('/api/agent-bus/participants', () => ({ sessions: { codex: [session], pi: children } }));
  app.get('/api/agent-bus/threads', () => ({ threads: [room('open', { participants: [{ kind: 'pi', sessionId: 'room-child' }] })] }));
  app.get('/api/command-center/work-queue', () => ({ items: [] }));
  app.post('/api/agent-bus/dm', () => ({ deliveries: [] }));
  app.get('/api/codex/sessions/owner/transcript', () => ({ messages: [{ role: 'assistant', text: 'Summary input' }] }));
  app.get('/api/pi/sessions/:id/transcript', (req, reply) => {
    calls.push(`${req.params.id}:${req.query.limit}`);
    if (req.params.id === 'finished' && failFinished) return reply.code(503).send({ error: 'Read failed once' });
    if (req.params.id === 'missing') return reply.code(404).send({ error: 'No log' });
    if (req.query.before) return { messages: [{ role: 'user', text: '\n## Build the overview\nMore task details' }] };
    return { messages: [{ role: 'assistant', text: 'Latest  \n activity ' + 'x'.repeat(250), timestamp: now - 5000 }] };
  });
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => ({}), save: async () => {} }, model: async () => { modelCalls++; return 'Summary'; } });
  const get = async () => (await app.inject('/api/coordinators')).json().coordinators[0];
  const card = await get(); failFinished = false;
  assert.equal(modelCalls, 0); assert.equal(calls.some((path) => path.startsWith('room-child:')), false);
  const visible = card.now.find((row) => row.id === 'visible');
  assert.equal(visible.task, 'Build the overview'); assert.equal(visible.latestActivity.text.length, 200); assert.ok(!visible.latestActivity.text.includes('\n')); assert.equal(visible.latestActivity.updatedAt, now - 5000);
  assert.equal(card.now.find((row) => row.id === 'missing').latestActivity, null);
  const before = calls.length;
  await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/ask-update' });
  await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' });
  assert.equal(calls.length, before); // Summary reads only the coordinator's own transcript.
  const retried = await get();
  assert.ok(retried.done.find((row) => row.id === 'finished').latestActivity);
  await get();
  assert.equal(calls.filter((path) => path === 'visible:5000').length, 1);
  assert.equal(calls.filter((path) => path.startsWith('finished:')).length, 4);
  children[2].resumedAt = now;
  await get();
  assert.equal(calls.filter((path) => path === 'finished:10').length, 3);
});
