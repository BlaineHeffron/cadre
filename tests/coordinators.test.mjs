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
  let saved = {}, calls = 0, sends = 0, fail = false, unblock;
  app.addHook('onRequest', async (req) => { if (req.headers['test-agent']) req.duenoAuth = { authenticated: true, principal: { type: 'agent', kind: 'codex', sessionId: 'owner' } }; });
  app.get('/api/agent-bus/participants', async () => ({ sessions: { codex: [session] } }));
  app.get('/api/agent-bus/threads', async () => ({ threads: [] }));
  app.get('/api/command-center/work-queue', async () => ({ items: [] }));
  app.get('/api/codex/sessions/owner/transcript', async () => ({ messages: [{ role: 'assistant', text: 'Implementing the overview' }] }));
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => saved, save: async (value) => { saved = structuredClone(value); } },
    model: async (prompt) => { calls++; assert.match(prompt, /Implementing the overview/); if (fail) throw new Error('Model unavailable'); await new Promise((resolve) => { unblock = resolve; }); return 'Overview in progress'; },
    send: async (kind, id, input) => { sends++; assert.equal(kind, 'codex'); assert.equal(id, 'owner'); assert.equal(input.operation, 'message'); assert.match(input.text, /set_brief/); } });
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
  assert.equal((await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/summarize' })).statusCode, 500);
  assert.equal((await get()).json().coordinators[0].summary.text, 'Overview in progress');
  assert.equal((await app.inject({ method: 'POST', url: '/api/coordinators/codex/owner/ask-update' })).statusCode, 200);
  assert.equal(sends, 1);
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
