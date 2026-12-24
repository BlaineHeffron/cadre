import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { coordinatorsPlugin } from '../../modules/agent/coordinators.mjs';

const MIN = 60_000;
const now = Date.now();
const TASKS = [
  ['Implement cursor pagination for the notes list and cover the empty, single-page and expired-cursor cases', 'Added the cursor codec; 14 of 16 tests pass and I am fixing the expired-cursor branch now.'],
  ['Review the retry policy change against the incident write-up', 'Two blocking findings: retries are unbounded on 429 and the jitter is applied before the cap, so every worker still wakes at once.'],
  ['Migrate the settings table to the versioned schema without locking writes for more than one second', 'Backfill dry run finished in 41s on the staging copy with no lock wait over 200ms. Writing the rollback script next.'],
  ['Find why the nightly export drops rows when a customer renames a workspace mid-run', 'Reproduced: the export joins on the workspace slug, which changes under it. src/export/really/long/path/without/any/breaks/WorkspaceSlugResolutionStrategyFactory.test.ts now fails as expected.'],
  ['Update the onboarding guide', 'Rewrote the install section and checked each command in a clean container.'],
  ['Profile the dashboard first load on a throttled phone connection and remove the slowest blocking request', 'The font stylesheet blocks render for 1.8s. Preloading it brings first paint to 900ms.'],
];
const ROOMS = [
  ['Bounded retries for sync workers (implement and review)', 'Two blocking findings: 429 responses still retry without a limit, and the jitter is applied before the cap.'],
  ['Settings schema migration: rollout plan, rollback and on-call hand-off notes', 'The rollback section now covers a half-finished backfill. Waiting for the on-call rota before I approve.'],
  ['QA', 'Checked the offline banner on both phones; the only failure left is landscape on the smaller one.'],
  ['Release notes for the winter update', 'Cut the list to nine entries and linked each to its help page.'],
  ['Signed installer for ARM laptops', 'The signature verifies on a clean machine; the auto-update path is still untested.'],
  ['Rollback rehearsal on the staging ledger', 'Rehearsal finished in 6m 40s, inside the ten-minute window. Writing up the two manual steps.'],
  ['Dual-write consistency check for ledger entries', 'Compared 1.2M rows: 14 differ, all from refunds posted during the deploy. src/ledger/reconcile/RefundPostingWindowConsistencyCheckerFactory.test.ts reproduces it.'],
];

// [kind, name, project, model, status, { live, rooms, done, queue, brief, blocked, silent }]
// blocked: the last live child, or else the last room's reviewer, waits on a dialog. silent: one more child has no transcript.
const COORDINATORS = [
  ['codex', 'Docs refresh', 'handbook', 'gpt-6', 'ready', { done: 3 }],
  ['claude', 'Notes API', 'acme-notes', 'claude-opus-5-6', 'working', { live: 5, rooms: 2, done: 9, blocked: true, queue: ['Ship pagination behind a flag first?'], brief: 'Pagination and bounded retries are both in review.\nNext: the settings migration, once staging is free.' }],
  ['pi', 'Mobile sync', 'field-app', 'grok-5', 'ready', { live: 2, rooms: 1, done: 2, queue: ['Should offline edits win over server edits when both changed the same note since the last successful sync?'] }],
  ['claude', 'Billing cleanup', 'ledger', 'claude-sonnet-5-6', 'thinking', { live: 2, done: 1, silent: true }],
  ['deepseek', 'Benchmark sweep', 'inference-lab', 'deepseek-v4', 'ready', {}],
  ['codex', 'Payments migration to the versioned ledger schema, including the dual-write period and the rollback rehearsal', 'payments-platform-with-a-long-directory-name', 'gpt-6', 'working', { live: 4, rooms: 2, done: 6, queue: ['Approve the production migration window', 'Rotate the sandbox key?', 'Keep dual writes for one or two weeks?'] }],
  ['claude', 'Release train', 'desktop-client', 'claude-opus-5-6', 'ready', { rooms: 1, done: 4, queue: ['Publish 4.2.0 to the stable channel'] }],
  ['agy', 'Design tokens', 'ui-kit', 'gemini-3-pro', 'working', { done: 2 }],
  ['claude', 'Incident follow-ups', 'infra', 'claude-opus-5-6', 'blocked', { live: 1, done: 1 }],
  ['codex', 'Search relevance', 'catalog', 'gpt-6', 'awaiting_response', { rooms: 1, blocked: true }],
  ['pi', 'Dependency updates', 'monorepo', 'grok-5', 'ready', { done: 1 }],
  ['claude', 'Support triage', 'helpdesk', 'claude-haiku-5-5', 'ready', {}],
  ['claude', 'Autumn campaign site', 'marketing', 'claude-sonnet-5-6', 'ended', { done: 2 }],
  ['codex', 'Spike: vector index', 'catalog', 'gpt-6', 'ended', {}],
];

const sessions = {};
const threads = [];
const items = [];
const transcripts = {};
const briefs = {};
let serial = 0;

function addSession(kind, id, fields) {
  (sessions[kind] ||= []).push({ id, name: id, provider: kind, created: (now - 300 * MIN) / 1000, ...fields });
}
function addChild(owner, extra = {}, topic) {
  const id = `child-${++serial}`;
  const [task, reply] = topic || TASKS[serial % TASKS.length];
  const kind = ['claude', 'codex', 'pi'][serial % 3];
  addSession(kind, id, { displayName: task.split(' ').slice(0, 4).join(' '), model: { claude: 'claude-sonnet-5-6', codex: 'gpt-6', pi: 'grok-5' }[kind], spawner: owner, state: { status: ['working', 'ready', 'thinking', 'working'][serial % 4] }, ...extra });
  transcripts[id] = [{ role: 'user', text: task }, { role: 'assistant', text: reply, timestamp: new Date((extra.endedAt || now) - (serial % 50 + 1) * MIN).toISOString() }];
  return { kind, sessionId: id };
}
function addRoom(owner, status, minutes, reviewer = {}) {
  const topic = ROOMS[threads.length % ROOMS.length];
  const over = status === 'closed' ? { state: { status: 'ended' }, endedAt: now - minutes * MIN } : {};
  const participants = [addChild(owner, { displayName: 'Implementer', ...over }, topic), addChild(owner, { displayName: 'Reviewer', ...over, ...reviewer }, topic)];
  threads.push({ id: `room-${serial}`, title: topic[0], status, createdBy: owner, participants, updatedAt: now - minutes * MIN,
    latestActivity: { text: topic[1], from: participants[1], updatedAt: now - minutes * MIN } });
}
COORDINATORS.forEach(([kind, displayName, project, model, status, { live = 0, rooms = 0, done = 0, queue = [], brief, blocked, silent }], index) => {
  const id = `c${index}`;
  const owner = { kind, sessionId: id };
  addSession(kind, id, { displayName, model, promptProfile: 'coordinator', workDir: `/home/dev/projects/${project}`,
    state: { status, ...(status === 'blocked' ? { interaction: { detail: 'Allow Bash(terraform plan)?' } } : {}) } });
  transcripts[id] = [{ role: 'assistant', text: `Coordinating ${displayName}.` }];
  const stuck = { state: { status: 'blocked' } };
  for (let i = 0; i < live; i++) addChild(owner, blocked && i === live - 1 ? stuck : {});
  for (let i = 0; i < rooms; i++) addRoom(owner, 'open', 4 + i * 9, blocked && !live && i === rooms - 1 ? stuck : {});
  if (silent) transcripts[addChild(owner, { displayName: 'Audit invoice rounding' }).sessionId] = [];
  for (let i = 0; i < done; i++) {
    if (i % 4 === 3) addRoom(owner, 'closed', 60 * (i + 1));
    else addChild(owner, { state: { status: 'ended' }, endedAt: now - 45 * (i + 1) * MIN });
  }
  queue.forEach((title, i) => items.push({ id: `q${index}-${i}`, sessionKind: kind, sessionId: id, title, status: 'open', updatedAt: now - (i + 2) * 7 * MIN }));
  if (brief) briefs[`${kind}:${id}`] = { brief: { text: brief, updatedAt: now - 12 * MIN } };
});

// Serves the real app over 14 coordinators (two of them ended) and about 75 children and rooms.
export async function startCoordinatorsFixture({ model, onDm } = {}) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const app = Fastify();
  const index = await readFile(`${root}public/index.html`, 'utf8');
  await app.register(fastifyStatic, { root: `${root}public`, prefix: '/' });
  await app.register(fastifyStatic, { root: `${root}node_modules`, prefix: '/vendor/npm/', decorateReply: false });
  app.setNotFoundHandler((req, reply) => req.url.startsWith('/api/') ? reply.code(404).send({ error: 'Not found' }) : reply.type('text/html').send(index));
  app.addHook('onRequest', async (req) => {
    if (req.headers['test-agent']) req.duenoAuth = { authenticated: true, principal: { type: 'agent', ...JSON.parse(req.headers['test-agent']) } };
  });
  app.get('/api/auth/status', () => ({ authenticated: true }));
  app.get('/api/agent-bus/participants', () => ({ sessions }));
  app.get('/api/agent-bus/threads', () => ({ threads }));
  app.get('/api/command-center/work-queue', () => ({ items, openCount: items.length }));
  app.get('/api/:kind/sessions/:id/transcript', (req) => ({ messages: transcripts[req.params.id] || [] }));
  app.post('/api/agent-bus/dm', (req, reply) => onDm(req, reply, app));
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => structuredClone(briefs), save: async () => {} }, model });
  return { app, items, origin: await app.listen({ host: '127.0.0.1', port: 0 }) };
}
