import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agyHookPayload, readHookEventsSince, recordHookPayload } from '../modules/agent/hook-events.mjs';
import { sessionStateTracker } from '../modules/session-state/tracker.mjs';

// See tests/provider-limit-stop.test.mjs for the provenance of these stop texts.
const AGY_QUOTA = 'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 37m47s.';
// Captured: a Pi transcript record (~/.pi/agent/sessions, 2026-07-25), trimmed to the fields Pi's reader uses.
const PI_QUOTA = { type: 'message', message: { role: 'assistant', provider: 'openai', stopReason: 'error',
  errorMessage: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.' } };

describe('a provider-limit stop blocks the session', () => {
  const dirs = [];
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH };
  let sessions;
  after(async () => {
    Object.assign(process.env, previous);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function setup(provider, pane) {
    const dir = await mkdtemp(join(tmpdir(), 'cadre-provider-limit-'));
    dirs.push(dir);
    if (!sessions) {
      Object.assign(process.env, { HOME: dir, APP_STATE_STORAGE: 'file', DATABASE_URL: '', PI_SESSIONS_STORAGE: 'file' });
      sessions = await import('../modules/sessions/index.mjs');
    }
    const workDir = join(dir, 'repo');
    await mkdir(join(workDir, '.git'), { recursive: true });
    const bin = join(dir, 'bin');
    await mkdir(bin);
    // Fake tmux: the pane shows an idle prompt and its process is this live test process.
    await writeFile(join(bin, 'tmux'), `#!/bin/sh\ncase "$1" in\ncapture-pane) cat '${pane}'; exit 0 ;;\n`
      + `list-panes) if [ "$2" = -a ]; then printf '%s\\t%s\\n' "$5" ${process.pid}; else echo ${process.pid}; fi; exit 0 ;;\nesac\nexit 1\n`);
    await chmod(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}:${previous.PATH}`;
    const id = `${provider}-limited`;
    const meta = { id, tmuxSession: `${provider}-${id}`, workDir };
    const trackerId = sessions.canonicalSessionStateId(provider, id);
    sessionStateTracker.remove(trackerId);
    const instance = sessions.createAgentSessionsProvider(provider);
    const state = async () => (await instance.getSessionState(meta, { forceRefresh: true })).canonicalState;
    const hook = (payload) => recordHookPayload({ session_id: 'cli', cwd: workDir, ...payload }, { provider, duenoSessionId: id, workDir });
    return { id, meta, workDir, state, hook };
  }

  it('blocks an agy session until the reset its stop gives, and its next turn clears it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { state, hook } = await setup('agy', resolve('tests/fixtures/session-state/panes/claude-idle-empty-composer.pane'));
    await hook(await agyHookPayload({ conversationId: 'cli', hookEventName: 'Stop', terminationReason: 'ERROR', error: AGY_QUOTA, fullyIdle: true }));
    const blocked = await state();
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.interaction.kind, 'provider_limit');
    assert.match(blocked.reason, /^Provider limit until \S+Z: agy stopped with an error: transport error \(ResourceExhausted/);
    assert.equal(blocked.capabilities.canSendNow, false);
    t.mock.timers.tick(30 * 60_000);
    assert.equal((await state()).status, 'blocked');
    t.mock.timers.tick(8 * 60_000);
    assert.notEqual((await state()).status, 'blocked');

    await hook(await agyHookPayload({ conversationId: 'cli', hookEventName: 'Stop', terminationReason: 'ERROR', error: AGY_QUOTA, fullyIdle: true }));
    assert.equal((await state()).status, 'blocked');
    await hook(await agyHookPayload({ conversationId: 'cli', hookEventName: 'PreInvocation', lastUserInput: 'resume', invocationNum: 0 }));
    assert.notEqual((await state()).status, 'blocked');
  });

  it('blocks a Claude StopFailure with no reset time only for the hook TTL', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { state, hook } = await setup('claude', resolve('tests/fixtures/session-state/panes/claude-idle-empty-composer.pane'));
    await hook({ hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your limit · resets 3pm (America/New_York)" });
    assert.equal((await state()).status, 'blocked');
    t.mock.timers.tick(91_000);
    assert.notEqual((await state()).status, 'blocked');
    // An API error that is not a limit ends the turn without blocking.
    await hook({ hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: 'API Error: 500' });
    assert.notEqual((await state()).status, 'blocked');
  });

  it('records a new Pi transcript error stop as its turn end and blocks on a quota error', async () => {
    const { id, meta, workDir, state } = await setup('pi', resolve('tests/fixtures/session-state/panes/pi-5427de06-idle.pane'));
    meta.transcriptPath = join(workDir, 'pi.jsonl');
    const record = (value) => appendFile(meta.transcriptPath, `${JSON.stringify(value)}\n`);
    await record({ type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } });
    // The first reads seed the last record seen: an error already there before Cadre looked is not a new stop.
    await state();
    assert.notEqual((await state()).status, 'blocked');
    await record(PI_QUOTA);
    assert.equal((await state()).status, 'blocked');
    const hookFile = { workDir, provider: 'pi', sessionId: id };
    const stops = (await readHookEventsSince(hookFile)).events;
    assert.deepEqual(stops.map((event) => [event.eventName, event.lastAssistantMessage]), [['Stop', PI_QUOTA.message.errorMessage]]);
    await state();
    assert.equal((await readHookEventsSince(hookFile)).events.length, 1);
    assert.ok(JSON.parse(await readFile(join(workDir, '.agent_bus/hooks/state/pi-pi-limited.json'), 'utf8')).hook.detail.includes('exceeded your current quota'));
  });
});
