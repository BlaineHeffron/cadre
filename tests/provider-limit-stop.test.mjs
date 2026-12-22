import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readHookEventsSince, recordHookPayload, registerHookSessionRegistry } from '../modules/agent/hook-events.mjs';
import { readHookDerivedState } from '../modules/session-state/providers/hook.mjs';
import { MODEL_CATALOG } from '../modules/sessions/models.mjs';
import { createAgentBusHarness } from './helpers/agent-bus-test-harness.mjs';

// Captured: agy's CLI log (~/.gemini/antigravity-cli/log, 2026-12-01, session 660f9043) logged this error when the
// turn stopped; the pane showed the same text. Inferred: agy hands it to the Stop hook as `error` with
// terminationReason ERROR, per the Stop hook contract in the agy binary ("error": Present if stopped due to error).
const AGY_QUOTA = 'generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. '
  + 'Please upgrade your subscription to increase your limits. Resets in 37m47s.: RESOURCE_EXHAUSTED (code 429): '
  + 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 37m47s.';
// Captured from the same session's transcript: a 503 agy retried, the kind of error that is not a limit.
const AGY_UNAVAILABLE = 'transport error (Unavailable, HTTP 503): The service is currently unavailable.';
// Claude Code 2.1.334's StopFailure hook input: error is one of its API error types, last_assistant_message the error shown.
const CLAUDE_LIMIT = { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your limit · resets 3pm (America/New_York)" };

const settle = async (done) => { for (let i = 0; i < 200 && !done(); i++) await delay(20); return done(); };
const logEvent = resolve('scripts/agent-hooks/log-event.mjs');

async function setup(t, beforeReady) {
  const h = await createAgentBusHarness({ pollMs: 20, beforeReady });
  await mkdir(join(h.stateDir, '.git'), { recursive: true });
  const sessions = { agy: new Map(), claude: new Map() };
  const unregister = Object.entries(sessions).map(([kind, map]) => registerHookSessionRegistry(kind, () => map));
  t.after(async () => { unregister.forEach((fn) => fn()); await h.cleanup(); });
  const transcriptPath = join(h.stateDir, 'transcript_full.jsonl');
  // The real agy path: the workspace hook runs log-event.mjs with agy's camelCase payload on stdin.
  const agy = (sessionId, payload) => new Promise((done, fail) => {
    const child = execFile(process.execPath, [logEvent, '--provider', 'agy'], { env: { PATH: process.env.PATH,
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}), DUENO_SESSION_ID: sessionId, DUENO_SESSION_WORK_DIR: h.stateDir } }, (error) => (error ? fail(error) : done()));
    child.stdin.end(JSON.stringify({ conversationId: `conv-${sessionId}`, transcriptPath, cwd: h.stateDir, modelName: 'gemini-4-neon-high',
      hookEventName: 'Stop', lastUserInput: 'room message', fullyIdle: true, ...payload }));
  });
  const add = (kind, id, metadata = {}, model = '') => { h.sessionCatalog[kind].add(id); sessions[kind].set(id, { workDir: h.stateDir, metadata, model }); };
  const notices = (sessionId) => h.store.listMessages().filter((message) => message.from.sessionId === sessionId && message.metadata.providerLimit);
  return { h, agy, add, notices, transcriptPath, sessions };
}

test('an agy quota stop reaches its room and owner once per block; ordinary and non-limit stops do not', async (t) => {
  const { h, agy, add, notices, transcriptPath } = await setup(t);
  const owner = { kind: 'codex', sessionId: 'codex-1' };
  const reviewer = { kind: 'claude', sessionId: 'claude-1' };
  add('agy', 'agy-q');
  add('agy', 'agy-ok');
  const room = await h.store.createThread({ title: 'Collab', createdBy: owner, participants: [{ kind: 'agy', sessionId: 'agy-q' }, reviewer] });
  await h.store.createThread({ title: 'Other', createdBy: owner, participants: [{ kind: 'agy', sessionId: 'agy-ok' }, reviewer] });

  // A normal reply that quotes the quota text, and an error that is not a limit, stay ordinary turn ends.
  await writeFile(transcriptPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'x' })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: `agy printed: ${AGY_QUOTA}` })}\n`);
  await agy('agy-ok', { terminationReason: 'NO_TOOL_CALL' });
  await agy('agy-ok', { terminationReason: 'ERROR', error: AGY_UNAVAILABLE });
  const okFile = { workDir: h.stateDir, provider: 'agy', sessionId: 'agy-ok' };
  assert.equal((await readHookDerivedState(okFile)).activity, 'prompt_ready');

  const stoppedAt = Date.now();
  await agy('agy-q', { terminationReason: 'ERROR', error: AGY_QUOTA });
  const hook = await readHookDerivedState({ workDir: h.stateDir, provider: 'agy', sessionId: 'agy-q' });
  assert.equal(hook.activity, 'provider_limit');
  assert.ok(Math.abs(hook.until - (stoppedAt + (37 * 60 + 47) * 1000)) < 5000);
  assert.ok(await settle(() => notices('agy-q').length === 1));
  const [notice] = notices('agy-q');
  const until = new Date(hook.until).toISOString();
  assert.equal(notice.threadId, room.id);
  assert.equal(notice.type, 'result');
  assert.match(notice.body, /^Cadre: agy:agy-q stopped\. Provider limit until /);
  assert.ok(notice.body.includes(until) && notice.body.includes('Individual quota reached'));
  assert.equal(notice.metadata.summary, `blocked · agy:agy-q provider limit until ${until}`);
  // The reviewer and the owner (not on the roster) get it; the blocked session does not.
  const targets = h.store.getThread(room.id).deliveries.filter((item) => item.messageId === notice.id).map((item) => item.target.sessionId);
  assert.deepEqual(targets.sort(), ['claude-1', 'codex-1']);
  assert.ok(await settle(() => h.injected.codex.some((text) => text.includes('Individual quota reached'))));

  // A held delivery that fails on the limit again in the same block posts no second notice.
  await agy('agy-q', { terminationReason: 'ERROR', error: AGY_QUOTA.replaceAll('37m47s', '37m33s') });
  await delay(200);
  assert.equal(notices('agy-q').length, 1);
  // While blocked, a room message to it is held; once the block lapses it is injected and resumes the session.
  h.sessionStates.agy.set('agy-q', { status: 'blocked', lifecycle: 'running', execution: 'idle',
    interaction: { kind: 'provider_limit', detail: hook.detail, options: [], fingerprint: 'limit' }, capabilities: { canSendNow: false } });
  await h.store.createMessage({ threadId: room.id, from: reviewer, targets: [{ kind: 'agy', sessionId: 'agy-q' }], body: 'Held for agy' });
  await delay(200);
  assert.equal(h.injected.agy.some((text) => text.includes('Held for agy')), false);
  h.sessionStates.agy.set('agy-q', { state: 'waiting_for_input', needsInput: true, inputType: 'text' });
  assert.ok(await settle(() => h.injected.agy.some((text) => text.includes('Held for agy'))));
  assert.equal(notices('agy-ok').length, 0);
  assert.equal(h.store.listMessages().filter((message) => message.from.sessionId === 'agy-ok').length, 0);
});

test('a session that resumes after its block and hits the limit again reports the new block', async (t) => {
  const { h, agy, add, notices } = await setup(t);
  add('agy', 'agy-q');
  await h.store.createThread({ title: 'Collab', createdBy: { kind: 'codex', sessionId: 'codex-1' }, participants: [{ kind: 'agy', sessionId: 'agy-q' }] });
  await agy('agy-q', { terminationReason: 'ERROR', error: AGY_QUOTA.replaceAll('37m47s', '1s') });
  assert.ok(await settle(() => notices('agy-q').length === 1));
  await delay(1500);
  await agy('agy-q', { lastUserInput: 'resume', invocationNum: 0, hookEventName: 'PreInvocation' });
  await agy('agy-q', { terminationReason: 'ERROR', error: AGY_QUOTA });
  assert.ok(await settle(() => notices('agy-q').length === 2));
});

test('a Claude usage-limit StopFailure reaches its room, and a returnResults agy child tells its spawner', async (t) => {
  const { h, agy, add, notices } = await setup(t);
  const spawner = { kind: 'codex', sessionId: 'codex-1' };
  add('claude', 'claude-q');
  add('agy', 'agy-child', { spawnedBy: spawner });
  await h.store.createThread({ title: 'Collab', createdBy: spawner, participants: [{ kind: 'claude', sessionId: 'claude-q' }] });

  await recordHookPayload({ session_id: 'cli-q', cwd: h.stateDir, ...CLAUDE_LIMIT }, { provider: 'claude', duenoSessionId: 'claude-q', workDir: h.stateDir });
  const [stop] = (await readHookEventsSince({ workDir: h.stateDir, provider: 'claude', sessionId: 'claude-q' })).events;
  assert.deepEqual([stop.eventName, stop.lastAssistantMessage], ['Stop', CLAUDE_LIMIT.last_assistant_message]);
  assert.ok(await settle(() => notices('claude-q').length === 1));
  assert.match(notices('claude-q')[0].body, /Provider limit: You've hit your limit · resets 3pm/);
  assert.match(notices('claude-q')[0].body, /could not read a reset time; room messages to it are held for 90 s/);

  await agy('agy-child', { lastUserInput: 'task', invocationNum: 0, hookEventName: 'PreInvocation' });
  await agy('agy-child', { terminationReason: 'ERROR', error: AGY_QUOTA });
  assert.ok(await settle(() => h.store.listMessages().some((message) => message.metadata.dm && message.type === 'result'
    && message.from.sessionId === 'agy-child' && message.body.includes('Individual quota reached'))));
});

test('a Fable session stopped by a limit or an unavailable model restarts on the Claude default with its prompt and tells its room; Opus does not', async (t) => {
  // Not the shipped default, so the fallback is seen to follow it.
  const shipped = MODEL_CATALOG.claude.defaultModel;
  MODEL_CATALOG.claude.defaultModel = 'claude-opus-4-8';
  t.after(() => { MODEL_CATALOG.claude.defaultModel = shipped; });
  const restarts = [];
  const { h, add, notices, sessions } = await setup(t, async (app) => app.post('/api/claude/sessions/:id/restart', async (req) => {
    restarts.push([req.params.id, req.body.model]);
    sessions.claude.get(req.params.id).model = req.body.model;
    return { ok: true };
  }));
  // Claude Code's text when the requested model cannot be used.
  const unavailable = { hook_event_name: 'StopFailure', error: 'invalid_request',
    last_assistant_message: "There's an issue with the selected model (claude-fable-5-2). It may not exist or you may not have access to it." };
  // A stop from days ago and a session that has ended are left alone.
  const stops = { 'fable-limit': CLAUDE_LIMIT, 'fable-gone': unavailable, 'opus-limit': CLAUDE_LIMIT, 'fable-old': CLAUDE_LIMIT, 'fable-ended': CLAUDE_LIMIT };
  const room = await h.store.createThread({ title: 'Review', createdBy: { kind: 'codex', sessionId: 'codex-1' },
    participants: Object.keys(stops).map((sessionId) => ({ kind: 'claude', sessionId })) });
  // Each session is in its final state (stop recorded, aged or ended) before the observer can see it.
  const days = (n) => Date.now() - n * 86_400_000;
  for (const [id, stop] of Object.entries(stops)) {
    const options = { provider: 'claude', duenoSessionId: id, workDir: h.stateDir };
    await recordHookPayload({ session_id: `cli-${id}`, cwd: h.stateDir, hook_event_name: 'UserPromptSubmit', prompt: `Review for ${id}` }, options);
    await recordHookPayload({ session_id: `cli-${id}`, cwd: h.stateDir, ...stop }, options);
  }
  const { statePath } = await readHookDerivedState({ workDir: h.stateDir, provider: 'claude', sessionId: 'fable-old' });
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, JSON.stringify({ ...state, hook: { ...state.hook, last_hook_event_at: days(3) } }));
  for (const id of Object.keys(stops)) add('claude', id, {}, id.startsWith('fable') ? 'claude-fable-5-2' : 'claude-opus-5-6');
  sessions.claude.get('fable-ended').endedAt = days(2);
  const fallbacks = (id) => h.store.listMessages().filter((message) => message.from.sessionId === id && message.body.includes('fell back'));
  assert.ok(await settle(() => fallbacks('fable-limit').length && fallbacks('fable-gone').length && notices('opus-limit').length));
  await delay(200);
  assert.deepEqual(restarts.sort(), [['fable-gone', 'claude-opus-4-8'], ['fable-limit', 'claude-opus-4-8']]);
  assert.ok(['fable-limit', 'fable-gone'].every((id) => h.injected.claude.includes(`Review for ${id}`)));
  assert.equal(h.injected.claude.includes('Review for opus-limit'), false);
  assert.equal(fallbacks('fable-limit')[0].threadId, room.id);
  assert.match(fallbacks('fable-limit')[0].body, /^Cadre: claude:fable-limit fell back from claude-fable-5-2 to claude-opus-4-8: Provider limit: You've hit your limit/);
  assert.match(fallbacks('fable-gone')[0].body, /fell back from claude-fable-5-2 to claude-opus-4-8: There's an issue with the selected model/);
  assert.deepEqual(['fable-limit', 'fable-gone', 'opus-limit', 'fable-old', 'fable-ended'].map((id) => fallbacks(id).length), [1, 1, 0, 0, 0]);
  assert.equal(['old', 'ended'].some((id) => h.injected.claude.includes(`Review for fable-${id}`)), false);
  assert.deepEqual([notices('fable-limit').length, notices('fable-gone').length], [0, 0]);
  assert.equal(notices('opus-limit').length, 1);
});
