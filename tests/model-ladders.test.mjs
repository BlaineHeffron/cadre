import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Hermetic: agy may be installed on the host, and the host's Codex rollouts must not be read.
const root = await mkdtemp(join(tmpdir(), 'cadre-ladders-'));
Object.assign(process.env, { AGY_BIN: '/nonexistent/agy', CODEX_HOME: join(root, 'codex'), APP_STATE_STORAGE: 'file' });
after(() => rm(root, { recursive: true, force: true }));

const { providerLimitReset, recordHookPayload, registerHookSessionRegistry } = await import('../modules/agent/hook-events.mjs');
const { claudeUsageWindows, codexUsage, collectProviderQuota, describeModelLadders, pickRung, resolveSpawnLadder } = await import('../modules/agent/model-ladders.mjs');
const { AsyncEventQueue, createBaseCapabilities, createTransportEvent } = await import('../modules/agent/agent-transport.mjs');
const { FileJournalStore } = await import('../modules/sessions/journal-store.mjs');
const { SessionService } = await import('../modules/sessions/session-service.mjs');
const { withCadreEnv } = await import('../modules/platform/cadre-env.mjs');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();
let count = 0;

// A session in the registry, whose reporter writes its hook files under its own repo.
async function session(t, provider, model = '') {
  const id = `${provider}-${count += 1}`;
  const workDir = join(root, id);
  await mkdir(join(workDir, '.git'), { recursive: true });
  const unregister = registerHookSessionRegistry(provider, () => new Map([[id, { workDir, model }]]));
  t.after(unregister);
  const hook = (payload, options = {}) => recordHookPayload({ session_id: `cli-${id}`, cwd: workDir, ...payload }, { provider, duenoSessionId: id, workDir, ...options });
  return { id, workDir, hook, unregister };
}
const rung = async (provider, model, now) => (await describeModelLadders({ modelLadders: { l: { default: [{ provider, model }] } } }, now)).l.default[0];
const spawn = (rungs, input = {}, extra = {}) => resolveSpawnLadder({ ladder: 'l', ...input }, {
  preferences: { deepseekEnabled: true, modelLadders: { l: Array.isArray(rungs) ? { default: rungs } : rungs } }, request: async () => assert.fail('no lookup expected'), ...extra });
// Codex writes this record after each response; captured from a local rollout (codex-tui), with the numbers changed.
const rollout = (primary, extra = {}) => `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null,
  rate_limits: { limit_id: 'codex', limit_name: null, primary, secondary: null, credits: { has_credits: false, unlimited: false, balance: null },
    individual_limit: null, spend_control_reached: null, plan_type: 'free', rate_limit_reached_type: null, ...extra } } })}\n`;
async function writeRollout(text) {
  const dir = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '21');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'rollout-2026-12-21T01-00-00-0197.jsonl'), text);
}

describe('usage parsers', () => {
  it('reads Claude usage windows and drops one with no reset', () => {
    // The shape of SessionRateLimit in Claude Code's plugin types.
    assert.deepEqual(claudeUsageWindows([{ kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-21T12:00:00Z' },
      { kind: 'seven_day', percentUsed: 7, resetsAt: '2026-12-24T12:00:00Z' }, { kind: 'spend_limit', percentUsed: 3 }]), [
      { minutes: 300, usedPercent: 23.5, resetsAt: Date.parse('2026-12-21T12:00:00Z') },
      { minutes: 10_080, usedPercent: 7, resetsAt: Date.parse('2026-12-24T12:00:00Z') }]);
    assert.deepEqual(claudeUsageWindows(undefined), []);
  });

  it('reads the last account-wide Codex snapshot, past other limits and a cut-off line', () => {
    const last = { used_percent: 41, window_minutes: 43200, resets_at: 1796344259 };
    const text = rollout({ ...last, used_percent: 1 }) + rollout(last) + rollout({ ...last, used_percent: 99 }, { limit_id: 'one_model' }) + '{"rate_limits":{"limit_id":"cod';
    assert.deepEqual(codexUsage(text).windows, [{ minutes: 43200, usedPercent: 41, resetsAt: 1796344259000 }]);
    assert.equal(codexUsage('{"type":"session_meta"}\n'), null);
    const reached = codexUsage(rollout(last, { rate_limit_reached_type: 'workspace_owner_credits_depleted' }));
    assert.deepEqual(reached.windows.at(-1), { minutes: 0, usedPercent: 100, resetsAt: reached.at + HOUR });
  });

  it('reads reset times from limit errors', () => {
    const at = Date.parse('2026-12-02T18:00:00Z');
    for (const [message, reset] of [
      ["You've hit your weekly limit · resets 10am (America/New_York) · out of usage credits", '2026-12-03T15:00:00Z'],
      ["You've hit your limit · resets 3:30pm (America/New_York)", '2026-12-02T20:30:00Z'],
      ["You've hit your Fable limit · resets Dec 7, 10am (America/New_York). /model to switch models.", '2026-12-07T15:00:00Z'],
      ["You've hit your limit · resets Jan 2, 12am (America/New_York)", '2027-01-02T05:00:00Z'],
      // Across a daylight-saving change.
      ["You've hit your limit · resets Mar 20, 10am (America/New_York)", '2027-03-20T14:00:00Z'],
      ['Individual quota reached. Resets in 37m47s.', '2026-12-02T18:37:47Z'],
      ['Monthly usage limit reached. Resets in 9 days. Enable usage from your balance', '2026-12-11T18:00:00Z'],
    ]) assert.equal(providerLimitReset(message, at), Date.parse(reset), message);
    const local = new Date(2026, 11, 3, 15, 5).getTime();
    assert.equal(providerLimitReset("You've hit your usage limit. Try again at 3:05 PM.", new Date(2026, 11, 3, 9).getTime()), local);
    assert.equal(providerLimitReset("You've hit your usage limit. Try again at Dec 3rd, 2026 3:05 PM.", new Date(2026, 11, 1).getTime()), local);
    for (const none of ['429 Too Many Requests', 'resets 10am (Not/AZone)', 'Try again later.']) assert.equal(providerLimitReset(none, at), 0, none);
  });
});

describe('a limit failure marks its rung, for each harness', () => {
  const next = { provider: 'claude', model: 'claude-haiku-5-5' };
  const marked = async (provider, model, until) => {
    const state = await rung(provider, model);
    assert.ok(state.exhaustedUntil, `${provider}/${model} is exhausted`);
    assert.ok(Math.abs(Date.parse(state.exhaustedUntil) - until) < 60_000, `${provider}/${model} until ${state.exhaustedUntil}`);
    assert.equal((await rung(provider, model, until + 60_000)).exhaustedUntil, null, 'usable again after the reset');
  };

  it('Claude: only the model whose limit was hit, until the time the error names', async (t) => {
    const { hook } = await session(t, 'claude');
    await hook({ hook_event_name: 'StopFailure', error: 'rate_limit', model: 'claude-fable-5-2', last_assistant_message: "You've hit your Fable limit. Resets in 2h" });
    await marked('claude', 'claude-fable-5-2', Date.now() + 2 * HOUR);
    const { rung: chosen } = await spawn([{ provider: 'claude', model: 'claude-fable-5-2' }, next]);
    assert.deepEqual([chosen.provider, chosen.model], [next.provider, next.model]);
    assert.match(chosen.reason, /skipped claude\/claude-fable-5-2 exhausted until 20/);
  });

  it('agy: the launched model id, since the hook has a display name', async (t) => {
    const { hook } = await session(t, 'agy', 'gemini-4-neon-high');
    await hook({ hook_event_name: 'StopFailure', model: 'Gemini 4 Neon (High)', error: 'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 37m47s.: RESOURCE_EXHAUSTED (code 429)' });
    await marked('agy', 'gemini-4-neon-high', Date.now() + 37 * 60_000 + 47_000);
  });

  it('Pi: the provider and model of the failed reply, through its real extension', async (t) => {
    const { id, workDir } = await session(t, 'pi');
    const config = join(workDir, 'pi-mcp.json');
    await writeFile(config, JSON.stringify({ mcpServers: {} }));
    const env = withCadreEnv({ DUENO_PI_MCP_CONFIG: config, DUENO_SESSION_ID: id, DUENO_SESSION_WORK_DIR: workDir });
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
    const handlers = {};
    await (await import('../modules/integrations/pi-mcp-extension.mjs')).default({ registerTool() {}, on: (name, fn) => { handlers[name] = fn; } });
    // Error texts from local Pi transcripts; the default applies where they give no reset.
    for (const [provider, model, errorMessage, wait] of [
      ['xai', 'grok-4.3', '403 "You have run out of credits or need a Grok subscription."', HOUR],
      ['google', 'gemini-3.5-flash', '429: {"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}', HOUR],
      ['opencode-go', 'glm-5.2', '429: {"type":"GoUsageLimitError","message":"Monthly usage limit reached. Resets in 9 days."}', 9 * DAY],
      ['openrouter', 'openai/gpt-5.5', '402: {"message":"This request requires more credits, or fewer max_tokens."}', HOUR],
    ]) {
      await handlers.agent_end({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', provider, model, errorMessage, content: [] }] });
      await marked(provider, model, Date.now() + wait);
    }
    // A provider Cadre does not know must not stop the others from being read.
    await handlers.agent_end({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', provider: 'mystery', model: 'm', errorMessage: '429', content: [] }] });
    await collectProviderQuota();
  });

  for (const [provider, as, model, message] of [
    ['codex-app-server', 'codex', 'gpt-5.4', "You've hit your usage limit. Try again in 3 hours."],
    ['deepseek', 'deepseek', '', '402 Insufficient Balance']]) {
    it(`${provider}: a failed structured turn`, async (t) => {
      class Limited {
        queue = new AsyncEventQueue();
        emit(type, payload = {}) { this.queue.push(createTransportEvent(type, payload, { attemptId: this.attemptId, provider, transport: 'structured' })); }
        capabilities() { return createBaseCapabilities({ protocol: { name: 'test', version: '1' } }); }
        async start(spec) { this.attemptId = spec.attemptId; this.emit('attempt.started', { protocolSessionId: 'p' }); return { attemptId: spec.attemptId, protocolSessionId: 'p', negotiated: this.capabilities() }; }
        async prompt({ turnId }) {
          this.emit('turn.settled', { turnId, error: { code: 'turn_failed', message }, evidence: { accepted: true, settled: true, quiescent: true } });
          return { stopReason: 'error' };
        }
        events() { return this.queue; }
        async attach() {}
        async cancel() {}
        async answerInteraction() {}
        snapshot() { return { attemptId: this.attemptId, lifecycle: 'ready' }; }
        async terminate() { this.emit('attempt.exited', { code: 0 }); this.queue.close(); return { ok: true, status: 'terminated', residual: [] }; }
      }
      const workDir = join(root, `service-${provider}`);
      await mkdir(join(workDir, '.git'), { recursive: true });
      const service = new SessionService({ provider, journal: new FileJournalStore({ rootDir: join(workDir, 'journal') }), transportFactory: () => new Limited() });
      await service.init();
      t.after(async () => { await service.close(); service.unregisterHookSessions?.(); });
      const { id } = await service.start({ workDir, permissionMode: 'workspace-write', model });
      await service.prompt(id, { blocks: [{ type: 'text', text: 'task' }] });
      for (let i = 0; i < 100 && !(await rung(as, model)).exhaustedUntil; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      await marked(as, model, Date.now() + (as === 'codex' ? 3 : 1) * HOUR);
    });
  }

  it('Codex tmux: a full window in its rollout, for every Codex rung', async (t) => {
    t.after(() => rm(process.env.CODEX_HOME, { recursive: true, force: true }));
    const resets = Math.floor(Date.now() / 1000) + 7200;
    await writeRollout(rollout({ used_percent: 100, window_minutes: 300, resets_at: resets }));
    await marked('codex', 'gpt-5.5', resets * 1000);
  });

  it('keeps the mark when the session that hit it is gone, and ignores failures that are not limits', async (t) => {
    const gone = await session(t, 'claude');
    await gone.hook({ hook_event_name: 'StopFailure', error: 'rate_limit', model: 'claude-sonnet-5-5', last_assistant_message: 'Resets in 5h' });
    await collectProviderQuota();
    gone.unregister();
    await marked('claude', 'claude-sonnet-5-5', Date.now() + 5 * HOUR);
    const other = await session(t, 'claude');
    await other.hook({ hook_event_name: 'StopFailure', error: 'server_error', model: 'claude-haiku-5-5', last_assistant_message: 'API Error: 500' });
    assert.equal((await rung('claude', 'claude-haiku-5-5')).exhaustedUntil, null);
  });
});

describe('rung selection', () => {
  const opus = { provider: 'claude', model: 'claude-opus-5-5' };
  const codex = { provider: 'codex', model: 'gpt-5.5' };
  const kimi = { provider: 'opencode-go', model: 'kimi-k2.6' };
  const claudeUsage = async (t, ...rateLimits) => (await session(t, 'claude')).hook({ hook_event_name: 'Stop', last_assistant_message: 'done', rateLimits });
  const codexResets = (hours, used = 10) => writeRollout(rollout({ used_percent: used, window_minutes: 10_080, resets_at: Math.floor(Date.now() / 1000 + hours * 3600) }));
  const chosen = async (...rungs) => (await spawn(rungs)).rung;

  it('keeps the order while the first rung is unmetered, and skips a disabled one', async () => {
    assert.deepEqual(await chosen(kimi, codex), { ladder: 'l', role: 'default', ...kimi, reason: 'first usable rung; its quota is not metered' });
    const { rung: enabled } = await spawn([kimi, codex], {}, { preferences: { piEnabled: false, modelLadders: { l: { default: [kimi, codex] } } } });
    assert.equal(enabled.provider, 'codex');
    assert.match(enabled.reason, /skipped opencode-go\/kimi-k2\.6 not available/);
  });

  it('prefers the metered rung whose longest window resets soonest, and the order on a tie or a lapsed reading', async (t) => {
    t.after(() => rm(process.env.CODEX_HOME, { recursive: true, force: true }));
    // The five-hour window resets last here, but the weekly quota is what would be lost.
    await claudeUsage(t, { kind: 'five_hour', percentUsed: 60, resetsAt: inHours(4) }, { kind: 'seven_day', percentUsed: 20, resetsAt: inHours(2) });
    await codexResets(3);
    const first = await chosen(codex, opus);
    assert.equal(first.provider, 'claude');
    assert.match(first.reason, /^40% left, soonest reset /);
    await codexResets(1);
    assert.equal((await chosen(opus, codex)).provider, 'codex');
    assert.equal((await chosen(kimi, opus, codex)).provider, 'opencode-go', 'an unmetered first rung keeps its place');

    const reset = Math.floor(Date.now() / 1000) + 9000;
    await writeRollout(rollout({ used_percent: 1, window_minutes: 10_080, resets_at: reset }));
    await claudeUsage(t, { kind: 'seven_day', percentUsed: 90, resetsAt: new Date(reset * 1000).toISOString() });
    assert.equal((await chosen(opus, codex)).provider, 'claude');
    assert.equal((await chosen(codex, opus)).provider, 'codex');

    // A used-up window blocks the provider until it resets; then the reading says nothing.
    await claudeUsage(t, { kind: 'seven_day', percentUsed: 100, resetsAt: inHours(1) });
    assert.equal((await chosen(opus, codex)).provider, 'codex');
    const lapsed = await rung('claude', opus.model, Date.now() + 2 * HOUR);
    assert.deepEqual([lapsed.remainingPercent, lapsed.resetsAt, lapsed.exhaustedUntil], [null, null, null]);
  });

  it('fails with every rung and its reset when none is usable', async (t) => {
    await claudeUsage(t, { kind: 'five_hour', percentUsed: 100, resetsAt: inHours(3) });
    await assert.rejects(chosen(opus, { provider: 'deepseek', model: '' }), (error) => {
      assert.deepEqual([error.statusCode, error.code], [429, 'ladder_exhausted']);
      assert.match(error.message, /claude\/claude-opus-5-5 exhausted until .*deepseek\/\S* exhausted until /);
      return true;
    });
  });

  it('moves past a DeepSeek rung when the request asks for what DeepSeek refuses', async () => {
    const deepseek = { provider: 'deepseek', model: '' };
    // The deepseek limit test above leaves its rung exhausted; what matters here is that it is not refused.
    assert.doesNotMatch((await spawn([deepseek, codex], { mcpProfile: 'dueno', thinkingLevel: 'high' })).rung.reason, /does not support/);
    const { rung: moved } = await spawn([deepseek, codex], { skills: ['review'], promptProfile: 'coordinator' });
    assert.equal(moved.provider, 'codex');
    assert.match(moved.reason, /skipped deepseek\/\S* does not support: promptProfile, skills/);
  });

  it('uses the asked role, else default, else the first listed one', async () => {
    const roles = { reviewer: [kimi], default: [codex] };
    assert.equal((await spawn(roles, { role: 'reviewer' })).rung.role, 'reviewer');
    assert.equal((await spawn(roles, { role: 'research' })).rung.role, 'default');
    assert.equal((await spawn({ reviewer: [kimi] })).rung.role, 'reviewer');
  });

  it('takes the spawner\'s ladder, keeps it beside an explicit model, and rejects an unknown one', async () => {
    const principal = { type: 'agent', kind: 'codex', sessionId: 'parent' };
    const asked = [];
    const inherit = { principal, request: async (path) => { asked.push(path); return { ladder: 'l' }; } };
    assert.equal((await spawn([kimi], { ladder: '' }, inherit)).rung.provider, 'opencode-go');
    assert.deepEqual(asked, ['/api/codex/sessions/parent?lines=1']);
    assert.deepEqual(await spawn([kimi], { ladder: '', provider: 'codex' }, inherit), { name: 'l' });
    assert.deepEqual(await spawn([kimi], { ladder: '' }, { principal, request: async () => ({ ladder: 'removed' }) }), { name: '' });
    await assert.rejects(spawn([kimi], { ladder: '' }, { principal, request: async () => { throw new Error('lookup broke'); } }), /lookup broke/);
    await assert.rejects(spawn([kimi], { ladder: 'nope' }), { code: 'ladder_unknown', statusCode: 400 });
  });

  it('uses only rungs the paired machine offers', async () => {
    const request = async (path) => { assert.equal(path, '/api/machines'); return { machines: [{ id: 'w1', providers: ['codex'] }] }; };
    assert.equal((await spawn([kimi, codex], { machine: 'w1' }, { request })).rung.provider, 'codex');
    await assert.rejects(spawn([kimi], { machine: 'w1' }, { request }), { code: 'ladder_exhausted' });
  });

  it('pickRung reports a lone metered rung', () => {
    const resetsAt = '2026-12-24T12:00:00.000Z';
    assert.deepEqual(pickRung([{ ...opus, enabled: true, remainingPercent: 80, resetsAt, exhaustedUntil: null }]), { ...opus, reason: `80% left, resets ${resetsAt}` });
  });
});
