import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStateTracker } from '../modules/session-state/tracker.mjs';
import { projectCompatibility } from '../modules/session-state/contract.mjs';
import { observeTranscriptFile } from '../modules/session-state/providers/transcript.mjs';

globalThis.localStorage ||= { getItem() { return null; }, setItem() {}, removeItem() {} };
const { sessionActivityAt, sortAgentSessions } = await import('../public/app/agent-session-nav.mjs');

const HOUR = 3_600_000;
const CREATED = Date.parse('2026-12-13T00:00:00Z');
const TURN_END = CREATED + 10 * HOUR;
const row = (at, type, content, extra = {}) => ({ type, timestamp: new Date(at).toISOString(), message: { role: type, content }, ...extra });
const turn = [row(TURN_END - 5_000, 'user', 'Do it'), row(TURN_END, 'assistant', [{ type: 'text', text: 'Done.' }])];
const reconnect = (at) => [
  row(at, 'user', '<local-command-caveat>Not a request</local-command-caveat>', { isMeta: true }),
  row(at, 'user', '<command-name>/mcp</command-name>'),
  row(at, 'user', '<local-command-stdout>Reconnected to dueno.</local-command-stdout>'),
];
const compaction = (at) => [
  row(at, 'user', 'This session is being continued from a previous conversation.', { isCompactSummary: true }),
  { type: 'attachment', timestamp: new Date(at).toISOString(), attachment: 'x'.repeat(100_000) },
];

// A Claude session read as Cadre reads it: the real transcript reader, tracker and projection, beside a scripted pane and hook.
async function claudeSession(t) {
  const dir = await mkdtemp(join(tmpdir(), 'latest-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session.jsonl');
  let now = CREATED;
  let tracker = createSessionStateTracker({ now: () => now });
  const observation = (source, kind, value, ttl) => ({ source, kind, value, observedAt: now, expiresAt: now + ttl, fingerprint: `${source}:${JSON.stringify(value)}` });
  return {
    restart() { tracker = createSessionStateTracker({ now: () => now }); },
    async write(rows, at) {
      await writeFile(path, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
      await this.touch(at);
    },
    touch: (at) => utimes(path, new Date(at), new Date(at)),
    async read(at, { pane = 'idle', hook } = {}) {
      now = at;
      const state = tracker.observe('claude:one', [
        observation('process', 'lifecycle', { lifecycle: 'running' }, 25_000),
        observation('pane', 'execution', { execution: pane }, 45_000),
        observation('pane', 'interaction', { kind: pane === 'idle' ? 'free_text' : 'none', stable: true }, 45_000),
        ...(hook ? [observation('hook', 'execution', hook, 90_000)] : []),
        ...await observeTranscriptFile(path, { provider: 'claude', now }),
      ]);
      return { id: 'one', created: CREATED, state: projectCompatibility(state) };
    },
  };
}

for (const [tail, rows] of [
  ['a finished reply', turn],
  ['an /mcp reconnect', [...turn, ...reconnect(TURN_END + HOUR)]],
  ['an idle compaction', [...turn, ...compaction(TURN_END + HOUR)]],
]) {
  test(`hourly transcript touches after ${tail} are not activity, before or after a restart`, async (t) => {
    const session = await claudeSession(t);
    await session.write(rows, TURN_END + HOUR);
    const busier = { id: 'busier', created: CREATED, state: { completedTurnAt: TURN_END + 60_000 } };
    for (let hour = 2; hour < 6; hour += 1) {
      const touched = TURN_END + hour * HOUR;
      await session.touch(touched);
      if (hour === 4) session.restart();
      // Inside the reader's 5s working window, then past it.
      for (const at of [touched + 1_000, touched + 16_000]) {
        const read = await session.read(at);
        assert.equal(read.state.execution, 'idle');
        assert.equal(sessionActivityAt(read), TURN_END);
        assert.deepEqual(sortAgentSessions([read, busier]).map((item) => item.id), ['busier', 'one']);
      }
    }
  });
}

test('a reconnect or compaction seen live starts no turn', async (t) => {
  const session = await claudeSession(t);
  await session.write(turn, TURN_END);
  await session.read(TURN_END + 1_000);
  const at = TURN_END + HOUR;
  await session.write([...turn, ...reconnect(at)], at);
  await session.read(at + 500);
  await session.write([...turn, ...compaction(at + 60_000)], at + 60_000);
  assert.equal((await session.read(at + 60_500, { hook: { execution: 'working', activity: 'starting' } })).state.execution, 'working');
  assert.equal(sessionActivityAt(await session.read(at + 200_000)), TURN_END);
});

test('a compaction spinner after an /mcp reconnect starts no turn, but the next prompt does', async (t) => {
  const session = await claudeSession(t);
  const at = TURN_END + HOUR;
  const rows = [...turn, ...reconnect(at)];
  await session.write(rows, at);
  await session.read(at + 10_000);
  const spinning = await session.read(at + 60_000, { pane: 'thinking' });
  assert.equal(spinning.state.execution, 'thinking');
  assert.equal(sessionActivityAt(spinning), TURN_END);
  rows.push(...compaction(at + 120_000));
  await session.write(rows, at + 120_000);
  assert.equal(sessionActivityAt(await session.read(at + 130_000)), TURN_END);
  const prompt = at + 200_000;
  await session.write([...rows, row(prompt, 'user', 'Next')], prompt);
  assert.equal((await session.read(prompt + 10_000, { pane: 'working' })).state.turnStartedAt, prompt + 10_000);
});

test('text written ahead of its tool call neither ends nor restarts the turn', async (t) => {
  const session = await claudeSession(t);
  const start = TURN_END + HOUR;
  const block = (at, content) => {
    const item = row(at, 'assistant', [content]);
    item.message.stop_reason = 'tool_use';
    return item;
  };
  const rows = [...turn, row(start, 'user', 'Next')];
  for (const next of [null, block(start + 60_000, { type: 'text', text: 'Checking.' }), block(start + 75_000, { type: 'tool_use', name: 'Bash' })]) {
    if (next) rows.push(next);
    const at = Date.parse(rows.at(-1).timestamp);
    await session.write(rows, at);
    for (const wait of [500, 10_000]) {
      const { state } = await session.read(at + wait, { pane: 'working' });
      assert.deepEqual([state.execution, state.turnStartedAt, state.completedTurnAt], ['working', start, 0]);
    }
  }
});

test('a running turn ranks by its start, holds through flicker, and completes once', async (t) => {
  const session = await claudeSession(t);
  await session.write(turn, TURN_END);
  await session.read(TURN_END + 1_000);
  const start = TURN_END + HOUR;
  await session.write([...turn, row(start, 'user', 'Next')], start);
  const first = await session.read(start + 500, { pane: 'working' });
  assert.equal(sessionActivityAt(first), start);
  const other = { id: 'other', created: CREATED, state: { completedTurnAt: start - 1 } };
  assert.deepEqual(sortAgentSessions([other, first]).map((item) => item.id), ['one', 'other']);
  for (const [index, pane] of ['thinking', 'unknown', 'working', 'unknown'].entries()) {
    const read = await session.read(start + (index + 1) * 60_000, { pane });
    assert.equal(read.state.execution, pane);
    assert.equal(sessionActivityAt(read), start);
  }
  // The turn ends straight from an unknown screen, which used to lose the completion.
  const end = start + 10 * 60_000;
  assert.equal((await session.read(end)).state.completedTurnAt, end);
  assert.equal((await session.read(end + 60_000)).state.completedTurnAt, end);
});
