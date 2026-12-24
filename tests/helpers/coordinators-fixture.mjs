import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { coordinatorsPlugin } from '../../modules/agent/coordinators.mjs';
import { renderBusEnvelope } from '../../modules/agent-bus/envelope.mjs';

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

// A turn as Claude Code logs it: what Cadre pastes arrives wrapped, some logs with the tags escaped.
const pasted = (text) => `<\\pasted_content id="4412">\n${text}\n<\\/pasted_content id="4412">`;
const REPORT = `Both reviews are back, and **pagination is ready to merge**.

| Work | State | Next |
| --- | --- | --- |
| Cursor pagination | 16 of 16 tests pass | merge behind the flag |
| Bounded retries | 1 finding left | cap before jitter |
| Settings migration | rehearsed in 41s | wait for staging |

- The expired-cursor branch now returns \`410\` with a fresh first page.
- \`src/sync/retry/ExponentialBackoffWithFullJitterStrategyFactory.test.ts\` reproduces the herd.

I need one decision from you: should pagination ship behind a flag first?`;
const BRIEFING = `Coordinate the notes API work for this week.\n\n${'Keep each change small, review every one before it merges, and report blockers as soon as you see them rather than at the end of the day. '.repeat(8)}`;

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

const CAPABILITIES = { canQueueMessage: true, canSendNow: true, sendMessage: true };
const PERMISSION = {
  kind: 'permission', detail: 'Allow Bash(terraform plan)?', fingerprint: 'terraform-plan',
  options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'Yes, and don’t ask again for terraform plan' }, { key: '3', label: 'No, and tell Claude what to do differently' }],
};

const sessions = {};
const threads = [];
const items = [];
const transcripts = {};
const messages = {};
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
  const at = (extra.endedAt || now) - (serial % 50 + 1) * MIN;
  const stamp = (minutes) => new Date(at - minutes * MIN).toISOString();
  transcripts[id] = [{ role: 'user', text: pasted(task), timestamp: stamp(30) },
    { role: 'assistant', text: 'Reading the code and the tests that cover it before I change anything.', timestamp: stamp(28) },
    { role: 'assistant', text: reply, timestamp: stamp(0) }, { role: 'assistant', text: 'No response requested.', timestamp: stamp(0) }];
  return { kind, sessionId: id };
}
function addRoom(owner, status, minutes, reviewer = {}) {
  const topic = ROOMS[threads.length % ROOMS.length];
  const over = status === 'closed' ? { state: { status: 'ended' }, endedAt: now - minutes * MIN } : {};
  const participants = [addChild(owner, { displayName: 'Implementer', ...over }, topic), addChild(owner, { displayName: 'Reviewer', ...over, ...reviewer }, topic)];
  const id = `room-${serial}`;
  threads.push({ id, title: topic[0], status, createdBy: owner, participants, updatedAt: now - minutes * MIN,
    latestActivity: { text: topic[1], from: participants[1], updatedAt: now - minutes * MIN } });
  const message = (index, from, body, type = 'message') => ({ id: `${id}-m${index}`, threadId: id, from, type, body, createdAt: now - (minutes + (4 - index) * 6) * MIN });
  messages[id] = [
    message(0, owner, `Work together on: ${topic[0]}. Review every change before it is reported.`),
    message(1, participants[0], `First version pushed.\n\n1. Handles the empty case\n2. Covers the failure path\n3. Leaves \`main\` untouched\n\n${'The change stays inside one module so it can be reverted on its own. '.repeat(6)}`),
    message(2, participants[1], 'Reading the diff now; the tests come next.'),
    message(3, participants[0], 'Fixed both points from the last pass and re-ran the suite: **all green**.'),
    message(4, participants[1], topic[1], 'result'),
  ];
}
COORDINATORS.forEach(([kind, displayName, project, model, status, { live = 0, rooms = 0, done = 0, queue = [], brief, blocked, silent }], index) => {
  const id = `c${index}`;
  const owner = { kind, sessionId: id };
  addSession(kind, id, { displayName, model, promptProfile: 'coordinator', workDir: `/home/dev/projects/${project}`,
    state: { status, revision: 7, capabilities: { ...CAPABILITIES, canAnswerInteraction: status === 'blocked' }, ...(status === 'blocked' ? { interaction: PERMISSION } : {}) } });
  const stuck = { state: { status: 'blocked' } };
  for (let i = 0; i < live; i++) addChild(owner, blocked && i === live - 1 ? stuck : {});
  for (let i = 0; i < rooms; i++) addRoom(owner, 'open', 4 + i * 9, blocked && !live && i === rooms - 1 ? stuck : {});
  if (silent) transcripts[addChild(owner, { displayName: 'Audit invoice rounding' }).sessionId] = [];
  for (let i = 0; i < done; i++) {
    if (i % 4 === 3) addRoom(owner, 'closed', 60 * (i + 1));
    else addChild(owner, { state: { status: 'ended' }, endedAt: now - 45 * (i + 1) * MIN });
  }
  queue.forEach((title, i) => items.push({ id: `q${index}-${i}`, sessionKind: kind, sessionId: id, title, question: title, status: 'open', updatedAt: now - (i + 2) * 7 * MIN,
    ...(i === 1 ? { options: [], allowFreeform: true } : { options: [{ id: 'yes', label: 'Yes, go ahead' }, { id: 'no', label: 'Not yet' }], allowFreeform: false, details: i ? '' : 'Both checks passed on staging this morning.' }) }));
  if (status === 'blocked') items.push({ id: `q${index}-prompt`, sessionKind: kind, sessionId: id, title: PERMISSION.detail, question: PERMISSION.detail, status: 'open', updatedAt: now - MIN,
    options: PERMISSION.options.map(({ key, label }) => ({ id: key, label })), sessionInteraction: { fingerprint: PERMISSION.fingerprint } });
  const stamp = (minutes) => new Date(now - minutes * MIN).toISOString();
  const rounds = threads.filter((room) => room.createdBy === owner).map((room, i) => ({ role: 'user', timestamp: stamp(12 + i * 5),
    text: pasted(renderBusEnvelope({ ...messages[room.id].at(-1), metadata: {} })) })).reverse();
  transcripts[id] = [
    { role: 'user', text: '<environment_context>injected by the harness</environment_context>', timestamp: stamp(200) },
    { role: 'user', text: BRIEFING, timestamp: stamp(180) },
    { role: 'assistant', text: `Coordinating ${displayName}. I split it into small changes, each with an implementer and a reviewer.`, timestamp: stamp(170) },
    ...rounds,
    { role: 'assistant', text: 'No response requested.', timestamp: stamp(11) },
    { role: 'user', text: 'Where are we on this?', timestamp: stamp(10) },
    { role: 'assistant', text: live || rooms ? REPORT : `Nothing is in flight for ${displayName}. The last change is merged and its checks pass.`, timestamp: stamp(9) },
  ];
  if (brief) briefs[`${kind}:${id}`] = { brief: { text: brief, updatedAt: now - 12 * MIN } };
});

// Serves the real app over 14 coordinators (two of them ended) and about 75 children and rooms.
// `inputs` records what the page sent to a session; say() adds a message to a session's log and streams the change.
export async function startCoordinatorsFixture({ model, onDm } = {}) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const app = Fastify();
  const inputs = [];
  const sockets = new Set();
  const find = ({ kind, id }) => sessions[kind]?.find((session) => session.id === id);
  let revision = 0;
  const pane = (session) => ({ id: session.id, content: `pane ${revision}`, sessionName: session.id, displayName: session.displayName, model: session.model, state: session.state });
  function push(kind, id) {
    revision++;
    for (const socket of sockets) socket.send(JSON.stringify({ channel: `${kind}:session:${id}`, type: 'content', data: pane(find({ kind, id })) }));
  }
  function say(kind, id, role, text) {
    transcripts[id].push({ role, text, timestamp: new Date().toISOString() });
    push(kind, id);
  }
  await app.register(fastifyWebsocket);
  app.get('/ws', { websocket: true }, (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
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
  app.get('/api/agent-provider-preferences', () => ({ claudeEnabled: true, codexEnabled: true }));
  app.get('/api/agent-bus/model-catalog', () => ({ providers: [], models: {} }));
  app.get('/api/agent-bus/mcp-health', () => ({ ok: true, listening: true, reachable: true }));
  app.get('/api/agent-bus/threads/:id', (req) => ({ thread: threads.find((room) => room.id === req.params.id), messages: messages[req.params.id].slice(-(req.query.messageLimit || 0)), deliveries: [] }));
  app.get('/api/command-center/work-queue', () => ({ items, openCount: items.length }));
  app.post('/api/command-center/work-queue/:id/answer', (req) => {
    inputs.push({ item: req.params.id, ...req.body });
    return Object.assign(items.find((item) => item.id === req.params.id), { status: 'answered', answer: { ...req.body, answeredAt: new Date().toISOString() } });
  });
  app.get('/api/:kind/sessions', (req) => ({ sessions: sessions[req.params.kind] || [] }));
  app.get('/api/:kind/sessions/:id', (req) => pane(find(req.params)));
  app.get('/api/:kind/sessions/:id/transcript', (req) => {
    const all = transcripts[req.params.id] || [];
    const page = all.slice(-(req.query.limit || 100));
    return { messages: page, text: page.map((message) => message.text).join('\n'), start: all.length - page.length };
  });
  for (const action of ['input', 'keys']) app.post(`/api/:kind/sessions/:id/${action}`, (req) => {
    inputs.push({ session: `${req.params.kind}:${req.params.id}`, action, ...req.body });
    if (req.body.source === 'ui') say(req.params.kind, req.params.id, 'user', req.body.text);
    else {
      Object.assign(find(req.params), { state: { status: 'working', revision: 8, capabilities: CAPABILITIES } });
      for (const item of items) if (item.sessionInteraction && item.sessionId === req.params.id) item.status = 'answered';
    }
    push(req.params.kind, req.params.id);
    return { ok: true };
  });
  app.post('/api/agent-bus/dm', (req, reply) => onDm(req, reply, app));
  await app.register(coordinatorsPlugin, { backingStore: { load: async () => structuredClone(briefs), save: async () => {} }, model });
  return { app, items, inputs, say, find, origin: await app.listen({ host: '127.0.0.1', port: 0 }) };
}
