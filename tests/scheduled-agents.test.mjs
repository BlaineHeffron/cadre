import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createAgentSessionWorktree, removeAgentSessionWorktree } from '../modules/fleet/git-worktree.mjs';
import { updateAgentProviderPreferences } from '../modules/agent/provider-preferences.mjs';
import { buildMonitorMcpServer } from '../modules/platform/monitor-mcp.mjs';
import { defaultModelForProvider } from '../modules/sessions/models.mjs';
import { shouldSuppressSideEffectLoops } from '../modules/platform/side-effect-loops.mjs';
import { defaultSkillsUpstreamRepoPath, scheduledAgentsPlugin } from '../modules/integrations/scheduled-agents-plugin.mjs';
import {
  buildScheduledAgentStore,
  closeSessionVia,
  lookupSessionStateVia,
  SchedulerLoop,
  stepDue,
} from '../modules/integrations/scheduled-agents.mjs';
import {
  COORDINATOR_POLICY_METADATA_KEY,
  operatorLoopRegistrationPolicy,
} from '../modules/agent-bus/coordinator-policy.mjs';

describe('scheduled agents', () => {
  for (const failure of [
    { code: 'mcp_invalid_arguments' },
    { statusCode: 400 },
  ]) {
    it(`defers deterministic spawn failures until the next scheduled slot (${JSON.stringify(failure)})`, async () => {
      let saved = null;
      const stateStore = {
        load: async () => saved,
        save: async (data) => { saved = structuredClone(data); },
      };
      const store = buildScheduledAgentStore({ stateStore, now: () => 1000 });
      await store.register(baseTask({ id: 'sched_invalid', intervalSeconds: 15, nextRunAtEpochMs: 1000 }));
      let launches = 0;
      const warnings = [];
      const deps = {
        store,
        sessionLauncher: async () => {
          launches += 1;
          throw Object.assign(new Error('spawn_session: argument "parentThreadId" must be string'), failure);
        },
        logger: { warn: (...args) => warnings.push(args) },
      };

      const result = await stepDue(32000, deps);
      assert.equal(result.tasks[0].action, 'failed');
      assert.equal(result.spawned, 0);
      const reloaded = buildScheduledAgentStore({ stateStore, now: () => 32000 });
      const task = await reloaded.get('sched_invalid');
      assert.equal(task.nextRunAtEpochMs, 46000);
      assert.equal(task.currentIteration, 0);
      assert.equal(task.metadata.runClaim, undefined);
      assert.equal(task.metadata.lastError.message, 'spawn_session: argument "parentThreadId" must be string');
      assert.equal(warnings[0][0].message, task.metadata.lastError.message);
      assert.equal(warnings[0][0].taskId, task.id);
      deps.store = reloaded;
      assert.equal((await stepDue(37000, deps)).checked, 0);
      assert.equal(launches, 1);
      assert.equal(warnings.length, 1);
      await stepDue(46000, deps);
      assert.equal(launches, 2);
    });
  }

  it('releases a failed spawn claim for retry after a transient error', async () => {
    const store = memoryStore({ now: () => 1000 });
    await store.register(baseTask({ id: 'sched_transient', nextRunAtEpochMs: 1000 }));
    const error = Object.assign(new Error('service unavailable'), { statusCode: 503 });
    await assert.rejects(stepDue(1000, { store, sessionLauncher: async () => { throw error; } }), error);
    const task = await store.get('sched_transient');
    assert.equal(task.nextRunAtEpochMs, 1000);
    assert.equal(task.metadata.runClaim, undefined);
    const result = await stepDue(6000, { store, sessionLauncher: async () => ({ id: 'recovered' }) });
    assert.equal(result.spawned, 1);
  });

  it('validates inject tasks and preserves them across store reload', async () => {
    let saved = null;
    const stateStore = {
      loadSync: () => saved,
      load: async () => saved,
      save: async (data) => { saved = structuredClone(data); },
    };
    const first = buildScheduledAgentStore({ stateStore, now: () => 1000 });
    const created = await first.register({
      id: 'sched_inject_reload',
      type: 'inject',
      targetSession: { kind: 'codex', sessionId: 'session-1' },
      prompt: 'continue',
      intervalSeconds: 15,
      maxIterations: 3,
    });
    assert.equal(created.workDir, undefined);
    assert.equal(created.provider, undefined);

    const reloaded = buildScheduledAgentStore({ stateStore, now: () => 2000 });
    assert.deepEqual(await reloaded.get(created.id), created);
    await assert.rejects(() => first.register({
      type: 'inject', prompt: 'missing target', intervalSeconds: 15, maxIterations: 1,
    }), { code: 'scheduled_agent_target_required' });
    await assert.rejects(() => first.register({
      type: 'inject', targetSession: { kind: 'codex', sessionId: 'session-1' }, prompt: 'missing cap', intervalSeconds: 15,
    }), { code: 'scheduled_agent_max_iterations_invalid' });
    await assert.rejects(() => first.register({
      type: 'inject', targetSession: { kind: 'tmux', sessionId: 'session-1' }, prompt: 'bad kind', intervalSeconds: 15, maxIterations: 1,
    }), { code: 'scheduled_agent_target_kind_invalid' });
    const agyLoop = await first.register({
      type: 'inject', targetSession: { kind: 'agy', sessionId: 'agy-1' }, prompt: 'agy tick', intervalSeconds: 15, maxIterations: 1,
    });
    assert.deepEqual(agyLoop.targetSession, { kind: 'agy', sessionId: 'agy-1' });
  });

  it('defers a busy inject target and advances nextRun without forcing send', async () => {
    const store = memoryStore({ now: () => 1000 });
    await store.register({
      id: 'sched_inject_busy',
      type: 'inject',
      targetSession: { kind: 'codex', sessionId: 'session-busy' },
      prompt: 'continue',
      intervalSeconds: 15,
      maxIterations: 2,
      nextRunAtEpochMs: 1000,
    });
    const launches = [];
    const deps = {
      store,
      lookupSessionState: async () => ({
        lifecycle: 'running',
        capabilities: { canSendNow: false },
      }),
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'ignored-launcher-id' };
      },
      maxConsecutiveSkips: 1,
    };

    assert.equal((await stepDue(1000, deps)).tasks[0].action, 'skipped_busy');
    assert.equal((await stepDue(15999, deps)).tasks.length, 0);
    const result = await stepDue(16000, deps);
    const updated = await store.get('sched_inject_busy');

    assert.equal(result.injected, 0);
    assert.equal(result.tasks[0].action, 'skipped_busy');
    assert.equal(updated.currentIteration, 0);
    assert.equal(updated.nextRunAtEpochMs, 31000);
    assert.deepEqual(updated.tickLog.map((entry) => entry.action), ['skipped_busy', 'skipped_busy']);
    assert.equal(launches.length, 0);
  });

  it('uses the canonical canSendNow capability for an inject target', async () => {
    const store = memoryStore({ now: () => 2000 });
    await store.register({
      id: 'sched_inject_ready', type: 'inject',
      targetSession: { kind: 'claude', sessionId: 'session-ready' },
      prompt: 'continue', intervalSeconds: 15, maxIterations: 1,
      nextRunAtEpochMs: 2000,
    });
    const result = await stepDue(2000, {
      store,
      lookupSessionState: async () => ({
        lifecycle: 'running', execution: 'working',
        capabilities: { canSendNow: true },
      }),
      sessionLauncher: async () => ({ id: 'session-ready' }),
    });
    const updated = await store.get('sched_inject_ready');
    assert.equal(result.injected, 1);
    assert.equal(updated.status, 'completed');
    assert.equal(updated.currentIteration, 1);
  });

  it('completes a confirmed-missing inject target but retries transient lookup failures', async () => {
    const store = memoryStore({ now: () => 3000 });
    const input = {
      type: 'inject', targetSession: { kind: 'codex', sessionId: 'gone' },
      prompt: 'continue', intervalSeconds: 15, maxIterations: 2,
      nextRunAtEpochMs: 3000,
    };
    await store.register({ id: 'sched_inject_transient', ...input });
    const transient = await stepDue(3000, {
      store,
      lookupSessionState: async () => { throw new Error('adapter unavailable'); },
      sessionLauncher: async () => { throw new Error('must not inject'); },
    });
    assert.equal(transient.tasks[0].action, 'failed');
    assert.equal((await store.get('sched_inject_transient')).status, 'active');
    await store.cancel('sched_inject_transient');

    await store.register({ id: 'sched_inject_missing', ...input });
    const missing = await stepDue(3000, {
      store,
      lookupSessionState: async () => ({ lifecycle: 'missing', error: 'gone' }),
      sessionLauncher: async () => { throw new Error('must not inject'); },
    });
    const stopped = await store.get('sched_inject_missing');
    assert.equal(missing.completed, 1);
    assert.equal(stopped.status, 'completed');
    assert.equal(stopped.stopReason, 'target_missing');
    assert.equal(stopped.tickLog.at(-1).error, 'gone');
  });

  it('claims concurrent inject ticks once and bounds their tick log at 50', async () => {
    const store = memoryStore({ now: () => 4000 });
    await store.register({
      id: 'sched_inject_claim', type: 'inject',
      targetSession: { kind: 'codex', sessionId: 'session-claim' },
      prompt: 'continue', intervalSeconds: 15, maxIterations: 100,
      nextRunAtEpochMs: 4000,
    });
    let launches = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const deps = {
      store,
      lookupSessionState: async () => ({ capabilities: { canSendNow: true } }),
      sessionLauncher: async () => { launches += 1; await gate; return { id: 'session-claim' }; },
    };
    const steps = [stepDue(4000, deps), stepDue(4000, deps)];
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all(steps);
    assert.equal(launches, 1);

    for (let index = 0; index < 55; index += 1) {
      await store.update('sched_inject_claim', { nextRunAtEpochMs: 5000 });
      await stepDue(5000, {
        store,
        lookupSessionState: async () => ({ capabilities: { canSendNow: false } }),
        sessionLauncher: async () => { throw new Error('must not inject'); },
      });
    }
    const updated = await store.get('sched_inject_claim');
    assert.equal(updated.tickLog.length, 50);
    assert.equal(updated.tickLog.every((entry) => entry.action === 'skipped_busy'), true);
    assert.equal((await store.cancel(updated.id)).status, 'canceled');
  });

  it('spawns a due task once, advances nextRun, and increments iteration', async () => {
    const store = memoryStore({ now: () => 1000 });
    const task = await store.register(baseTask({ id: 'sched_due', intervalSeconds: 15 }));
    const launches = [];

    const result = await stepDue(1000, {
      store,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_1' };
      },
      lookupSessionState: async () => null,
    });

    const updated = await store.get(task.id);
    assert.equal(result.checked, 1);
    assert.equal(result.spawned, 1);
    assert.equal(result.skippedRunning, 0);
    assert.equal(updated.currentIteration, 1);
    assert.equal(updated.lastSessionId, 'sess_1');
    assert.equal(updated.nextRunAtEpochMs, 16000);
    assert.equal(updated.status, 'active');
    assert.deepEqual(launches, [{
      prompt: 'run report',
      workDir: '/tmp/work',
      provider: 'codex',
      model: null,
      displayName: 'Scheduled sched_due #1',
      parentThreadId: null,
      taskId: 'sched_due',
    }]);
  });

  it('records the spawn_session participant id and skips the next tick while it is working', async () => {
    const store = memoryStore({ now: () => 1000 });
    await store.register(baseTask({ id: 'sched_spawn_result', provider: 'xai' }));
    let launches = 0;
    const lookups = [];
    const deps = {
      store,
      sessionLauncher: async () => {
        launches += 1;
        return {
          thread_id: null,
          participants: [{ kind: 'pi', session_id: 'sess_xai', display_name: 'Scheduled xai' }],
        };
      },
      lookupSessionState: async (sessionId) => {
        lookups.push(sessionId);
        return { status: 'working', capabilities: { autoClose: false } };
      },
    };

    const launched = await stepDue(1000, deps);
    assert.equal(launched.spawned, 1);
    assert.equal(launched.tasks[0].sessionId, 'sess_xai');
    assert.equal((await store.get('sched_spawn_result')).lastSessionId, 'sess_xai');
    const next = await stepDue(16000, deps);
    assert.equal(next.skippedRunning, 1);
    assert.equal(next.spawned, 0);
    assert.deepEqual(lookups, ['sess_xai']);
    assert.equal(launches, 1);
  });

  it('marks maxIterations-reached tasks completed without spawning', async () => {
    const store = memoryStore({ now: () => 2000 });
    await store.register(baseTask({
      id: 'sched_done',
      maxIterations: 2,
      currentIteration: 2,
      nextRunAtEpochMs: 2000,
    }));
    const launches = [];

    const result = await stepDue(2000, {
      store,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_unwanted' };
      },
      lookupSessionState: async () => null,
    });

    assert.equal(result.checked, 1);
    assert.equal(result.spawned, 0);
    assert.equal(result.completed, 1);
    assert.equal(launches.length, 0);
    assert.equal((await store.get('sched_done')).status, 'completed');
  });

  it('skips while the last session is non-terminal and still advances nextRun', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_running',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_running',
    }));

    const result = await stepDue(3000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      lookupSessionState: async () => ({
        status: 'working',
        capabilities: { autoClose: false },
      }),
    });

    const updated = await store.get('sched_running');
    assert.equal(result.spawned, 0);
    assert.equal(result.skippedRunning, 1);
    assert.equal(updated.currentIteration, 0);
    assert.equal(updated.nextRunAtEpochMs, 18000);
    assert.equal(updated.lastSessionId, 'sess_running');
  });

  it('skips rather than respawns when the last session kind lists stale', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({ id: 'sched_stale', nextRunAtEpochMs: 3000, lastSessionId: 'sess_hidden' }));
    let stale = true;
    const request = async (url) => (url === '/api/agents/providers'
      ? { providers: [{ backendType: 'claude' }, { backendType: 'codex' }] }
      : { sessions: [], ...(stale && url === '/api/codex/sessions' ? { stale: true } : {}) });
    const lookupSessionState = (id) => lookupSessionStateVia(request, id);
    const launches = [];
    const sessionLauncher = async (input) => { launches.push(input); return { id: 'sess_next' }; };

    for (let tick = 0; tick < 5; tick += 1) {
      const { nextRunAtEpochMs } = await store.get('sched_stale');
      const skipped = await stepDue(nextRunAtEpochMs, { store, sessionLauncher, lookupSessionState });
      assert.equal(skipped.skippedRunning, 1);
    }
    assert.equal(launches.length, 0);
    assert.equal((await store.get('sched_stale')).consecutiveSkips, 0);

    stale = false;
    assert.equal(await lookupSessionState('sess_hidden'), null);
    await assert.rejects(lookupSessionStateVia(async () => ({ sessions: [], stale: true }), 'sess_hidden', 'codex'), /stale/);
  });

  it('claims a due run before launch so concurrent steps spawn once', async () => {
    const store = memoryStore({ now: () => 3600 });
    await store.register(baseTask({
      id: 'sched_concurrent',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3600,
    }));
    const launches = [];
    let releaseLaunch;
    const launchGate = new Promise((resolve) => { releaseLaunch = resolve; });

    const steps = Array.from({ length: 5 }, () => stepDue(3600, {
      store,
      sessionLauncher: async (input) => {
        launches.push(input);
        await launchGate;
        return { id: `sess_${launches.length}` };
      },
      lookupSessionState: async () => null,
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseLaunch();
    const results = await Promise.all(steps);

    const updated = await store.get('sched_concurrent');
    assert.equal(launches.length, 1);
    assert.equal(results.reduce((total, result) => total + result.spawned, 0), 1);
    assert.equal(results.reduce((total, result) => total + result.tasks.filter((task) => task.action === 'claimSkipped').length, 0), 4);
    assert.equal(updated.currentIteration, 1);
    assert.equal(updated.lastSessionId, 'sess_1');
    assert.equal(updated.metadata.runClaim, undefined);
  });

  it('claims a due run once across independent file-backed stores', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dueno-scheduled-agents-'));
    try {
      const storeA = buildScheduledAgentStore({
        storeFile: join(dir, 'scheduled_agents.json'),
        env: { APP_STATE_STORAGE: 'file' },
        now: () => 3800,
      });
      const storeB = buildScheduledAgentStore({
        storeFile: join(dir, 'scheduled_agents.json'),
        env: { APP_STATE_STORAGE: 'file' },
        now: () => 3800,
      });
      await storeA.register(baseTask({
        id: 'sched_file_concurrent',
        intervalSeconds: 15,
        nextRunAtEpochMs: 3800,
      }));
      const launches = [];
      let releaseLaunch;
      const launchGate = new Promise((resolve) => { releaseLaunch = resolve; });

      const steps = [storeA, storeB].map((store) => stepDue(3800, {
        store,
        sessionLauncher: async (input) => {
          launches.push(input);
          await launchGate;
          return { id: `sess_file_${launches.length}` };
        },
        lookupSessionState: async () => null,
      }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseLaunch();
      const results = await Promise.all(steps);

      assert.equal(launches.length, 1);
      assert.equal(results.reduce((total, result) => total + result.spawned, 0), 1);
      assert.equal(results.reduce((total, result) => total + result.tasks.filter((task) => task.action === 'claimSkipped').length, 0), 1);
      assert.equal((await storeA.get('sched_file_concurrent')).metadata.runClaim, undefined);
      await storeA.close();
      await storeB.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retries a due run after an expired claim lease', async () => {
    const store = memoryStore({ now: () => 3900 });
    await store.register(baseTask({
      id: 'sched_expired_claim',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3900,
    }));
    const claim = await store.claimRun('sched_expired_claim', {
      expectedNextRunAtEpochMs: 3900,
      nowMs: 3900,
      leaseMs: 1000,
    });
    assert.ok(claim);
    assert.equal((await store.get('sched_expired_claim')).nextRunAtEpochMs, 3900);

    const launches = [];
    const result = await stepDue(5000, {
      store,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_after_expired_claim' };
      },
      lookupSessionState: async () => null,
    });

    const updated = await store.get('sched_expired_claim');
    assert.equal(result.spawned, 1);
    assert.equal(launches.length, 1);
    assert.equal(updated.lastSessionId, 'sess_after_expired_claim');
    assert.equal(updated.metadata.runClaim, undefined);
  });

  it('does not run overlapping SchedulerLoop ticks', async () => {
    const store = memoryStore({ now: () => 3700 });
    await store.register(baseTask({
      id: 'sched_loop_overlap',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3700,
    }));
    const launches = [];
    let releaseLaunch;
    const launchGate = new Promise((resolve) => { releaseLaunch = resolve; });
    const loop = new SchedulerLoop({
      config: { enabled: true, tickIntervalSec: 1 },
      store,
      now: () => 3700,
      sessionLauncher: async (input) => {
        launches.push(input);
        await launchGate;
        return { id: 'sess_loop' };
      },
      lookupSessionState: async () => null,
      logger: { warn() {} },
    });

    const first = loop.step();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await loop.step();
    releaseLaunch();
    const firstResult = await first;

    assert.equal(second.skippedOverlap, 1);
    assert.equal(firstResult.spawned, 1);
    assert.equal(launches.length, 1);
  });

  it('ends a scheduled run once transcript- or protocol-idle for the dwell and keeps working, blocked, hook-idle, held, failed and room runs open', async () => {
    const store = memoryStore({ now: () => 1000 });
    const runs = ['done', 'protocol', 'working', 'blocked', 'hookidle', 'held', 'failed', 'refused', 'room'];
    for (const id of runs) {
      await store.register(baseTask({ id: `sched_${id}`, intervalSeconds: 3600, nextRunAtEpochMs: 1000, ...(id === 'room' ? { parentThreadId: 'thr_1' } : {}) }));
    }
    const idle = { status: 'ready', lifecycle: 'running', execution: 'idle', executionSource: 'transcript', interaction: { kind: 'free_text' }, capabilities: {} };
    const states = {
      sess_working: { ...idle, status: 'working', execution: 'working' },
      sess_blocked: { ...idle, status: 'blocked', interaction: { kind: 'permission' }, capabilities: { needsAttention: true } },
      sess_hookidle: { ...idle, executionSource: 'hook' },
      sess_protocol: { ...idle, executionSource: 'protocol' },
    };
    const terminate = { sess_held: 'held', sess_failed: 'failed', sess_refused: 'refused', sess_done: 'terminated', sess_protocol: 'terminated' };
    const lookups = [];
    const closed = [];
    const warnings = [];
    const deps = {
      store,
      idleSessionGraceMs: 60_000,
      logger: { warn: (fields, message) => warnings.push(message) },
      sessionLauncher: async (input) => ({ participants: [{ kind: 'claude', session_id: `sess_${input.taskId.slice(6)}` }] }),
      lookupSessionState: async (id, kind) => { lookups.push([id, kind]); return states[id] || idle; },
      closeSession: async ({ id }) => { closed.push(id); return terminate[id]; },
    };
    const open = async (id) => (await store.get(`sched_${id}`)).metadata.openSessions?.map((entry) => entry.id);

    assert.equal((await stepDue(1000, deps)).spawned, runs.length);
    assert.deepEqual((await store.get('sched_done')).metadata.openSessions, [{ id: 'sess_done', kind: 'claude' }]);
    assert.equal(await open('room'), undefined, 'a run that joins a room is not tracked');

    await stepDue(2000, deps);
    assert.equal((await store.get('sched_done')).metadata.openSessions[0].idleSince, 2000);
    await stepDue(50_000, deps);
    assert.deepEqual(closed, [], 'idle is held for the dwell before closing');

    await stepDue(70_000, deps);
    assert.deepEqual(closed.sort(), ['sess_done', 'sess_failed', 'sess_held', 'sess_protocol', 'sess_refused']);
    assert.ok(lookups.every(([, kind]) => kind === 'claude'));
    assert.deepEqual(await open('done'), []);
    assert.deepEqual(await open('protocol'), [], 'a structured run idle by protocol is closed');
    assert.deepEqual(await open('refused'), [], 'a refused close is not retried');
    for (const id of ['working', 'blocked', 'hookidle', 'held', 'failed']) assert.deepEqual(await open(id), [`sess_${id}`]);
    assert.ok(warnings.includes('Scheduled agent session close failed'));
    assert.ok(warnings.includes('Scheduled agent session close refused; no longer tracked'));
  });

  it('keeps a session named by an open queue item and maps the terminate result', async () => {
    const terminated = [];
    const close = (items, status = 'terminated') => closeSessionVia(
      async (url) => { assert.equal(url, '/api/command-center/work-queue?status=open'); return { items }; },
      async (id) => { terminated.push(id); return { session_id: id, status }; },
      { id: 'sess_run' },
    );
    assert.equal(await close([{ sessionId: 'sess_run' }]), 'held');
    assert.equal(await close([{ sessionId: '', requestedBy: { sessionId: 'sess_run' } }]), 'held');
    assert.deepEqual(terminated, []);
    assert.equal(await close([{ sessionId: 'sess_other', requestedBy: { sessionId: 'sess_other' } }]), 'terminated');
    assert.equal(await close([], 'failed'), 'failed');
    assert.deepEqual(terminated, ['sess_run', 'sess_run']);
  });

  it('launches the next tick when the prior session is idle at a free-text prompt', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_idle',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_idle',
      lastSpawnAtEpochMs: 1000,
    }));

    const result = await stepDue(3000, {
      store,
      sessionLauncher: async () => ({ id: 'sess_next' }),
      idleSessionGraceMs: 1000,
      lookupSessionState: async () => ({
        state: 'waiting_for_input',
        status: 'ready',
        lifecycle: 'running',
        execution: 'idle',
        interaction: { kind: 'free_text' },
        updatedAt: 1500,
        capabilities: { canSendNow: true, autoClose: true },
      }),
    });

    const updated = await store.get('sched_idle');
    assert.equal(result.spawned, 1);
    assert.equal(result.skippedRunning, 0);
    assert.equal(result.tasks[0].launchedOverLiveSession, 'idle');
    assert.equal(updated.currentIteration, 1);
    assert.equal(updated.lastSessionId, 'sess_next');
    assert.equal(updated.lastSpawnAtEpochMs, 3000);
  });

  it("treats an unstable idle prompt (status 'unknown') as a finished tick", async () => {
    // A slow poller never lands two pane captures inside the 5s freshness window, so the
    // canonical snapshot of an idle pane is status 'unknown', not 'ready'.
    const store = memoryStore({ now: () => 300000 });
    await store.register(baseTask({
      id: 'sched_unstable',
      intervalSeconds: 15,
      nextRunAtEpochMs: 300000,
      lastSessionId: 'sess_unstable',
      lastSpawnAtEpochMs: 1000,
    }));

    const result = await stepDue(300000, {
      store,
      sessionLauncher: async () => ({ id: 'sess_next' }),
      lookupSessionState: async () => ({
        state: 'unknown',
        status: 'unknown',
        lifecycle: 'running',
        execution: 'idle',
        interaction: { kind: 'free_text' },
        capabilities: { canSendNow: false },
      }),
    });

    assert.equal(result.spawned, 1);
    assert.equal(result.tasks[0].launchedOverLiveSession, 'idle');
  });

  it('keeps skipping while the prior session is idle inside the grace window', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_idle_fresh',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_idle_fresh',
      lastSpawnAtEpochMs: 2900,
    }));

    const result = await stepDue(3000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      idleSessionGraceMs: 1000,
      lookupSessionState: async () => ({
        status: 'ready',
        lifecycle: 'running',
        execution: 'idle',
        interaction: { kind: 'free_text' },
        updatedAt: 2950,
        capabilities: { canSendNow: true },
      }),
    });

    assert.equal(result.spawned, 0);
    assert.equal(result.skippedRunning, 1);
    assert.equal((await store.get('sched_idle_fresh')).currentIteration, 0);
  });

  it('still skips while the prior session is blocked on a prompt', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_blocked',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_blocked',
    }));

    const result = await stepDue(3000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      lookupSessionState: async () => ({
        status: 'blocked',
        lifecycle: 'running',
        execution: 'idle',
        interaction: { kind: 'approval' },
        updatedAt: 100,
        capabilities: { canSendNow: false },
      }),
    });

    assert.equal(result.spawned, 0);
    assert.equal(result.skippedRunning, 1);
    assert.equal((await store.get('sched_blocked')).consecutiveSkips, 1);
  });

  it('spawns anyway once a live session has suppressed the skip cap of ticks', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_wedged',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_wedged',
      consecutiveSkips: 2,
    }));
    const workingState = {
      status: 'working',
      lifecycle: 'running',
      execution: 'working',
      interaction: { kind: 'none' },
      capabilities: { canSendNow: false },
    };

    const skipped = await stepDue(3000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      maxConsecutiveSkips: 3,
      lookupSessionState: async () => workingState,
    });
    assert.equal(skipped.skippedRunning, 1);
    assert.equal((await store.get('sched_wedged')).consecutiveSkips, 3);

    const forced = await stepDue(18000, {
      store,
      sessionLauncher: async () => ({ id: 'sess_forced' }),
      maxConsecutiveSkips: 3,
      lookupSessionState: async () => workingState,
    });
    const updated = await store.get('sched_wedged');
    assert.equal(forced.spawned, 1);
    assert.equal(forced.tasks[0].launchedOverLiveSession, 'skipCap');
    assert.equal(updated.consecutiveSkips, 0);
    assert.equal(updated.lastSessionId, 'sess_forced');
  });

  it('skips indefinitely when the skip cap is disabled', async () => {
    const store = memoryStore({ now: () => 3000 });
    await store.register(baseTask({
      id: 'sched_uncapped',
      intervalSeconds: 15,
      nextRunAtEpochMs: 3000,
      lastSessionId: 'sess_uncapped',
      consecutiveSkips: 99,
    }));

    const result = await stepDue(3000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      maxConsecutiveSkips: 0,
      lookupSessionState: async () => ({ status: 'working', lifecycle: 'running', execution: 'working' }),
    });

    assert.equal(result.spawned, 0);
    assert.equal(result.skippedRunning, 1);
  });

  it('launches after the canonical snapshot reports the prior session ended', async () => {
    const store = memoryStore({ now: () => 4000 });
    await store.register(baseTask({
      id: 'sched_ended',
      nextRunAtEpochMs: 4000,
      lastSessionId: 'sess_ended',
    }));

    const result = await stepDue(4000, {
      store,
      sessionLauncher: async () => ({ id: 'sess_next' }),
      lookupSessionState: async () => ({
        status: 'ended',
        capabilities: { autoClose: true },
      }),
    });

    assert.equal(result.spawned, 1);
    assert.equal((await store.get('sched_ended')).lastSessionId, 'sess_next');
  });

  it('ignores not-yet-due tasks', async () => {
    const store = memoryStore({ now: () => 4000 });
    await store.register(baseTask({
      id: 'sched_later',
      nextRunAtEpochMs: 9000,
    }));

    const result = await stepDue(4000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      lookupSessionState: async () => null,
    });

    assert.equal(result.checked, 0);
    assert.equal(result.spawned, 0);
    assert.equal((await store.get('sched_later')).currentIteration, 0);
  });

  it('cancels tasks and stepDue ignores them', async () => {
    const store = memoryStore({ now: () => 5000 });
    await store.register(baseTask({
      id: 'sched_cancel',
      nextRunAtEpochMs: 5000,
    }));
    await store.cancel('sched_cancel');

    const result = await stepDue(5000, {
      store,
      sessionLauncher: async () => {
        throw new Error('should not spawn');
      },
      lookupSessionState: async () => null,
    });

    assert.equal(result.checked, 0);
    assert.equal((await store.get('sched_cancel')).status, 'canceled');
  });

  it('catches up missed intervals until nextRun is past now', async () => {
    const store = memoryStore({ now: () => 6000 });
    await store.register(baseTask({
      id: 'sched_catchup',
      intervalSeconds: 15,
      nextRunAtEpochMs: 1000,
    }));

    const result = await stepDue(70000, {
      store,
      sessionLauncher: async () => ({ sessionId: 'sess_catchup' }),
      lookupSessionState: async () => null,
    });

    const updated = await store.get('sched_catchup');
    assert.equal(result.spawned, 1);
    assert.equal(updated.nextRunAtEpochMs, 76000);
    assert.equal(updated.nextRunAtEpochMs > 70000, true);
    assert.equal(updated.lastSessionId, 'sess_catchup');
  });

  it('accepts daily scheduled agent intervals', async () => {
    const store = memoryStore({ now: () => 8000 });
    const task = await store.register(baseTask({
      id: 'sched_daily',
      intervalSeconds: 86400,
      startImmediately: false,
    }));

    assert.equal(task.intervalSeconds, 86400);
    assert.equal(task.nextRunAtEpochMs, 86408000);
  });
});

describe('scheduled agents MCP tools', () => {
  it('creates loop sessions and enforces iteration caps at the MCP boundary', async () => {
    const bodies = [];
    const server = buildMonitorMcpServer({
      async requestImpl(path, opts = {}) {
        assert.equal(path, '/api/agents/scheduled');
        bodies.push(opts.body);
        return { id: 'sched_loop_mcp', ...opts.body };
      },
    });
    const created = await server.handleToolCall('spawn_loop_session', {
      kind: 'codex', session_id: 'session-1', prompt: 'continue',
      interval_seconds: 15, max_iterations: 100, title: 'Review loop',
    });
    assert.equal(created.id, 'sched_loop_mcp');
    assert.equal(created.prompt, undefined);
    assert.deepEqual(bodies[0].targetSession, { kind: 'codex', sessionId: 'session-1' });
    await assert.rejects(() => server.handleToolCall('spawn_loop_session', {
      kind: 'codex', session_id: 'session-1', prompt: 'continue', interval_seconds: 15,
    }), /max_iterations/);
    await assert.rejects(() => server.handleToolCall('spawn_loop_session', {
      kind: 'codex', session_id: 'session-1', prompt: 'continue',
      interval_seconds: 15, max_iterations: 101,
    }), /max_iterations/);
    assert.equal(bodies.length, 1);
  });

  it('registers, lists, and cancels scheduled agents through monitor MCP', async () => {
    const requests = [];
    const server = buildMonitorMcpServer({
      async requestImpl(path, opts = {}) {
        requests.push({ path, opts });
        if (path === '/api/agents/scheduled' && opts.method === 'POST') {
          return {
            id: 'sched_mcp',
            workDir: opts.body.workDir,
            prompt: opts.body.prompt,
            provider: opts.body.provider || 'codex',
            model: null,
            intervalSeconds: opts.body.intervalSeconds,
            maxIterations: opts.body.maxIterations,
            parentThreadId: null,
            status: 'active',
            currentIteration: 0,
            nextRunAtEpochMs: 1000,
            lastSessionId: null,
            createdAt: 1000,
            updatedAt: 1000,
          };
        }
        if (path === '/api/agents/scheduled' && !opts.method) {
          return { taskCount: 1, tasks: [{ id: 'sched_mcp', status: 'active' }] };
        }
        if (path === '/api/agents/scheduled/sched_mcp/cancel' && opts.method === 'POST') {
          return { id: 'sched_mcp', status: 'canceled' };
        }
        throw new Error(`Unexpected request: ${path}`);
      },
    });

    const registered = await server.handleToolCall('register_scheduled_agent', {
      workDir: '/tmp/work',
      prompt: 'run',
      intervalSeconds: 30,
      maxIterations: 2,
    });
    const listed = await server.handleToolCall('list_scheduled_agents', {});
    const canceled = await server.handleToolCall('cancel_scheduled_agent', { id: 'sched_mcp' });

    assert.equal(registered.id, 'sched_mcp');
    assert.equal(registered.workDir, undefined);
    assert.equal(listed.total, 1);
    assert.equal(canceled.status, 'canceled');
    assert.deepEqual(requests.map((entry) => [entry.path, entry.opts.method || 'GET']), [
      ['/api/agents/scheduled', 'POST'],
      ['/api/agents/scheduled', 'GET'],
      ['/api/agents/scheduled/sched_mcp/cancel', 'POST'],
    ]);
  });

  it('accepts snake_case and camelCase scheduled-agent inputs', async () => {
    const bodies = [];
    const server = buildMonitorMcpServer({
      async requestImpl(path, opts = {}) {
        if (path !== '/api/agents/scheduled' || opts.method !== 'POST') throw new Error('unexpected request');
        bodies.push(opts.body);
        return {
          id: `sched_${bodies.length}`,
          workDir: opts.body.workDir || opts.body.work_dir,
          prompt: opts.body.prompt,
          provider: 'codex',
          model: null,
          intervalSeconds: opts.body.intervalSeconds ?? opts.body.interval_seconds,
          maxIterations: opts.body.maxIterations ?? opts.body.max_iterations,
          parentThreadId: opts.body.parentThreadId ?? opts.body.parent_thread_id ?? null,
          status: 'active',
          currentIteration: 0,
          nextRunAtEpochMs: 1000,
          lastSessionId: null,
          createdAt: 1000,
          updatedAt: 1000,
        };
      },
    });

    const camel = await server.handleToolCall('register_scheduled_agent', {
      workDir: '/tmp/camel',
      prompt: 'camel',
      intervalSeconds: 60,
      parentThreadId: 'thr_camel',
    });
    const snake = await server.handleToolCall('register_scheduled_agent', {
      work_dir: '/tmp/snake',
      prompt: 'snake',
      interval_seconds: 45,
      parent_thread_id: 'thr_snake',
    });

    assert.equal(bodies[0].intervalSeconds, 60);
    assert.equal(bodies[0].parentThreadId, 'thr_camel');
    assert.equal(bodies[1].interval_seconds, 45);
    assert.equal(bodies[1].parent_thread_id, 'thr_snake');
    assert.equal(bodies[0].workDir, '/tmp/camel');
    assert.equal(bodies[1].work_dir, '/tmp/snake');
  });

  it('steps scheduled agents through MCP and returns summary keys', async () => {
    const server = buildMonitorMcpServer({
      async requestImpl(path, opts = {}) {
        assert.equal(path, '/api/agents/scheduled/step-now');
        assert.equal(opts.method, 'POST');
        return { checked: 1, spawned: 1, skippedRunning: 0, completed: 0, tasks: [{ id: 'sched_step', action: 'spawned' }] };
      },
    });

    const result = await server.handleToolCall('monitor_step_scheduled_agents', {});
    assert.deepEqual(result, { results: [{ id: 'sched_step', session_id: undefined, status: 'spawned' }] });
  });
});

describe('scheduled agents routes', () => {
  it('starts no pump timer when disabled while manual step-now still injects', async () => {
    const app = Fastify({ logger: false });
    const store = memoryStore({ now: () => 1000 });
    let injections = 0;
    const lookupSessionState = async () => ({ capabilities: { canSendNow: true } });
    const sessionLauncher = async () => { injections += 1; return { id: 'target-disabled' }; };
    const loop = new SchedulerLoop({
      config: { enabled: false, tickIntervalSec: 1 }, store, now: () => 1000,
      lookupSessionState, sessionLauncher,
    });
    await app.register(scheduledAgentsPlugin, {
      store,
      loop,
      config: { enabled: false, tickIntervalSec: 1 },
      rootConfig: {
        dependencyWatch: { repoPaths: {} }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} },
      },
      now: () => 1000,
      lookupSessionState,
      sessionLauncher,
    });
    assert.equal(loop.timer, null);
    await store.register({
      id: 'sched_disabled_manual', type: 'inject',
      targetSession: { kind: 'codex', sessionId: 'target-disabled' },
      prompt: 'manual tick', intervalSeconds: 15, maxIterations: 1,
      nextRunAtEpochMs: 1000,
    });
    const step = await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
    assert.equal(step.statusCode, 200);
    assert.equal(step.json().injected, 1);
    assert.equal(injections, 1);
    assert.equal(loop.timer, null);
    await app.close();
  });

  it('allows an authenticated agent to register an inject loop with stamped authority', async () => {
    const store = memoryStore({ now: () => 1000 });
    const app = await buildScheduledRoutesApp({
      store,
      authContext: {
        authenticated: true,
        principal: { type: 'agent', kind: 'codex', sessionId: 'loop-owner' },
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/agents/scheduled',
      payload: {
        type: 'inject',
        targetSession: { kind: 'claude', sessionId: 'target-1' },
        prompt: 'continue', intervalSeconds: 15, maxIterations: 4,
        metadata: { title: 'Loop title', forged: true },
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().type, 'inject');
    assert.deepEqual(response.json().targetSession, { kind: 'claude', sessionId: 'target-1' });
    assert.equal(response.json().metadata.title, 'Loop title');
    assert.equal(response.json().metadata.forged, undefined);
    assert.equal(response.json().metadata.loopRegistration.parentSessionId, 'loop-owner');
    assert.deepEqual(response.json().tickLog, []);
    await app.close();
  });

  it('registers an ordinary Dueno child loop only inside the parent work directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-child-loop-'));
    const workDir = join(root, 'worktree');
    const outside = await mkdtemp(join(tmpdir(), 'dueno-child-loop-outside-'));
    await mkdir(workDir);
    const store = memoryStore({ now: () => 1000 });
    const launches = [];
    const app = await buildScheduledRoutesApp({
      store,
      sessionLauncher: async (input) => { launches.push(input); return { id: 'sess_child' }; },
      authContext: {
        authenticated: true,
        legacyUntrusted: false,
        principal: { type: 'agent', kind: 'codex', sessionId: 'ordinary-dueno' },
      },
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/agents/scheduled',
        payload: {
          workDir,
          prompt: 'bounded child loop',
          mcpProfile: 'dueno',
          mcpServers: { add: ['seodata', 'fetch'], remove: [] },
          promptProfile: 'coordinator',
        },
      });
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.json().workDir, workDir);
      assert.equal(created.json().metadata.loopRegistration.issuedBy, 'fleet-session-launch');
      assert.equal((await store.get(created.json().id)).mcpProfile, 'dueno');
      assert.deepEqual((await store.get(created.json().id)).mcpServers, {
        add: ['seodata', 'fetch'],
        remove: [],
      });
      await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
      assert.deepEqual(launches.map((launch) => [launch.promptProfile, launch.model]), [['coordinator', null]]);

      const other = await app.inject({
        method: 'POST',
        url: '/api/agents/scheduled',
        payload: { workDir: outside, prompt: 'escape' },
      });
      assert.equal(other.statusCode, 200, other.body);
    } finally {
      await app.close();
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ]);
    }
  });

  it('server-stamps a fenced coordinator profile for an operator-delegated agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dueno-delegated-loop-'));
    const workDir = join(root, 'worktree');
    await mkdir(workDir);
    const authContext = {
      authenticated: true,
      legacyUntrusted: false,
      principal: { type: 'agent', kind: 'codex', sessionId: 'operator-directed' },
      loopRegistrationPolicy: operatorLoopRegistrationPolicy({
        type: 'ui', kind: 'dashboard', sessionId: 'browser',
      }),
    };
    const launches = [];
    const app = await buildScheduledRoutesApp({
      authContext,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_delegated' };
      },
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/agents/scheduled',
        payload: {
          workDir,
          prompt: 'coordinate',
          promptProfile: 'coordinator',
          intervalSeconds: 30,
          controlProfile: 'coordinator-v1',
          coordinator: {
            policyId: 'protocol-first-v1',
            repositories: ['octocat/dueno-fleet', 'octocat/BusinessOS'],
            projectRoots: [root],
            protectedSessionIds: ['e0275de9'],
          },
          id: 'sched_forged',
          status: 'paused',
          currentIteration: 9,
          lastSessionId: 'sess_hijack',
          metadata: { coordinatorControlPolicy: { policyId: 'forged' } },
        },
      });
      assert.equal(created.statusCode, 200, created.body);
      const task = created.json();
      assert.equal(task.metadata[COORDINATOR_POLICY_METADATA_KEY].policyId, 'protocol-first-v1');
      assert.deepEqual(task.metadata[COORDINATOR_POLICY_METADATA_KEY].repositories, [
        'octocat/dueno-fleet', 'octocat/businessos',
      ]);
      assert.equal(task.metadata.loopRegistration.issuedBy, 'authenticated-operator');
      assert.equal(task.id.startsWith('sched_'), true);
      assert.notEqual(task.id, 'sched_forged');
      assert.equal(task.status, 'active');
      assert.equal(task.currentIteration, 0);
      assert.equal(task.lastSessionId, null);

      const step = await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
      assert.equal(step.statusCode, 200);
      assert.equal(launches.length, 1);
      assert.equal(launches[0].promptProfile, 'coordinator');
      assert.deepEqual(
        launches[0].trustedCoordinatorMetadata[COORDINATOR_POLICY_METADATA_KEY],
        task.metadata[COORDINATOR_POLICY_METADATA_KEY],
      );
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects scheduled-loop registration from an agent without operator delegation', async () => {
    const app = await buildScheduledRoutesApp({
      authContext: {
        authenticated: true,
        principal: { type: 'agent', kind: 'codex', sessionId: 'ordinary' },
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/agents/scheduled',
      payload: { ...baseTask(), controlProfile: 'coordinator-v1' },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().reason, 'loop_registration_delegation_missing');
    await app.close();
  });

  it('registers, lists, cancels, and steps scheduled agents with injected deps', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 1000,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_route' };
      },
      lookupSessionState: async () => null,
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/agents/scheduled',
      payload: {
        work_dir: '/tmp/route',
        prompt: 'route prompt',
        interval_seconds: 15,
        max_iterations: 1,
      },
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.json().workDir, '/tmp/route');

    const list = await app.inject({ method: 'GET', url: '/api/agents/scheduled' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().taskCount, 1);

    const step = await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
    assert.equal(step.statusCode, 200);
    assert.equal(step.json().spawned, 1);
    assert.equal(step.json().completed, 1);
    assert.equal(launches[0].prompt, 'route prompt');

    const canceled = await app.inject({
      method: 'POST',
      url: `/api/agents/scheduled/${created.json().id}/cancel`,
    });
    assert.equal(canceled.statusCode, 200);
    assert.equal(canceled.json().status, 'canceled');
    await app.close();
  });

  it('returns 404 for missing scheduled-agent cancel ids', async () => {
    const app = await buildScheduledRoutesApp();
    const res = await app.inject({ method: 'POST', url: '/api/agents/scheduled/missing/cancel' });

    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, 'scheduled_agent_not_found');
    await app.close();
  });

  it('sets up and runs the fleet hygiene audit scheduled agent', async () => {
    const launches = [];
    let nowMs = 10_000;
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: {
        fleet: {
          repoPaths: {
            app: { primary: '/repo/app', companions: ['/repo/shared'] },
          },
        },
        githubAgents: {
          repoPaths: { 'octo/demo': '/repo/github-demo' },
          provider: 'codex',
          model: 'gpt-5.5',
        },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_hygiene' };
      },
      lookupSessionState: async () => null,
    });

    const initial = await app.inject({ method: 'GET', url: '/api/fleet/hygiene-audit' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().configured, false);
    assert.equal(initial.json().repoCount, 3);

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().configured, true);
    assert.equal(setup.json().task.id, 'sched_fleet_hygiene_biweekly');
    assert.equal(setup.json().task.intervalSeconds, 1209600);
    assert.equal(setup.json().task.workDir, '/repo/app');
    assert.match(setup.json().task.prompt, /\/repo\/shared/);

    nowMs = 20_000;
    const run = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().step.spawned, 1);
    assert.equal(run.json().task.lastSessionId, 'sess_hygiene');
    assert.equal(launches[0].workDir, '/repo/app');
    assert.equal(launches[0].model, 'gpt-5.5');
    assert.match(launches[0].prompt, /Biweekly fleet hygiene audit/);
    assert.match(launches[0].prompt, /fetch and check origin\/main/);
    assert.match(launches[0].prompt, /local-checkout drift/);
    assert.match(launches[0].prompt, /For small findings, fix them yourself, commit, and push to main\/master as relevant/);
    await app.close();
  });

  it('does not inherit an incompatible githubAgents model onto a hygiene provider override', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 10_000,
      rootConfig: {
        fleet: { repoPaths: { app: '/repo/app' } },
        fleetHygiene: { provider: 'codex' },
        githubAgents: {
          repoPaths: {},
          provider: 'xai',
          model: 'grok-4.6',
        },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_hygiene_pair' };
      },
      lookupSessionState: async () => null,
    });

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().task.provider, 'codex');
    assert.equal(setup.json().task.model, null, 'left to the provider default at launch');

    const run = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(launches[0].provider, 'codex');
    assert.equal(launches[0].model, '');
    await app.close();
  });

  it('inherits githubAgents.provider onto a hygiene model-only override', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 10_000,
      rootConfig: {
        fleet: { repoPaths: { app: '/repo/app' } },
        fleetHygiene: { model: 'grok-4.6' },
        githubAgents: {
          repoPaths: {},
          provider: 'xai',
          model: 'grok-4.3',
        },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_hygiene_model_only' };
      },
      lookupSessionState: async () => null,
    });

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().task.provider, 'xai');
    assert.equal(setup.json().task.model, 'grok-4.6');

    const run = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(launches[0].provider, 'xai');
    assert.equal(launches[0].model, 'grok-4.6');
    await app.close();
  });

  it('migrates legacy daily fleet hygiene state to the biweekly task', async () => {
    const nowMs = 50_000;
    const store = memoryStore({ now: () => nowMs });
    await store.register(baseTask({
      id: 'sched_fleet_hygiene_daily',
      intervalSeconds: 86400,
      currentIteration: 7,
      nextRunAtEpochMs: 123_456,
      lastSessionId: 'sess_legacy_hygiene',
      metadata: { branchHeads: { '/repo/app#origin/main': 'abc123' } },
    }));
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      store,
      rootConfig: {
        fleet: { repoPaths: { app: '/repo/app' } },
        githubAgents: { repoPaths: {} },
      },
    });

    const before = await app.inject({ method: 'GET', url: '/api/fleet/hygiene-audit' });
    assert.equal(before.json().task.id, 'sched_fleet_hygiene_daily');

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/setup' });
    assert.equal(setup.json().task.id, 'sched_fleet_hygiene_biweekly');
    assert.equal(setup.json().task.intervalSeconds, 1209600);
    assert.equal(setup.json().task.currentIteration, 7);
    assert.equal(setup.json().task.nextRunAtEpochMs, 123_456);
    assert.equal(setup.json().task.lastSessionId, 'sess_legacy_hygiene');
    assert.deepEqual(setup.json().task.metadata.branchHeads, { '/repo/app#origin/main': 'abc123' });
    assert.equal((await store.get('sched_fleet_hygiene_daily')).status, 'canceled');
    await app.close();
  });

  it('skips the fleet hygiene audit when origin main and master heads are unchanged', async () => {
    const launches = [];
    let nowMs = 10_000;
    const gitCalls = [];
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: {
        fleet: { repoPaths: { app: '/repo/app' } },
        githubAgents: { repoPaths: {} },
      },
      gitRunner: async (cwd, args) => {
        gitCalls.push([cwd, args]);
        if (args.join(' ') === 'rev-parse --show-toplevel') return '/repo/app';
        if (args.join(' ') === 'fetch --quiet origin') return '';
        if (args.join(' ') === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        if (args.join(' ') === 'rev-parse --verify refs/remotes/origin/master') return '';
        return '';
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_hygiene_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/setup' });
    const first = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/run-now' });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().step.spawned, 1);
    assert.equal(launches.length, 1);
    assert.equal(first.json().task.metadata.branchHeads['/repo/app#origin/main'], 'abc123');

    nowMs = 20_000;
    const second = await app.inject({ method: 'POST', url: '/api/fleet/hygiene-audit/run-now' });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().step.spawned, 0);
    assert.equal(second.json().step.tasks[0].action, 'skippedNoMainChanges');
    assert.equal(launches.length, 1);
    assert.equal(gitCalls.some(([, args]) => args.join(' ') === 'fetch --quiet origin'), true);
    await app.close();
  });

  it('sets up and runs the dependency watch scheduled agent', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 30_000,
      rootConfig: {
        dependencyWatch: {
          repoPaths: {
            BusinessOS: '/repo/businessos',
            'example-app': '/repo/example-app',
          },
          provider: 'codex',
          model: 'gpt-5.5',
          intervalSeconds: 1296000,
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_deps' };
      },
      lookupSessionState: async () => null,
    });

    const initial = await app.inject({ method: 'GET', url: '/api/fleet/dependency-watch' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().configured, false);
    assert.equal(initial.json().repoCount, 2);

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/dependency-watch/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().configured, true);
    assert.equal(setup.json().task.workDir, '/repo/businessos');
    assert.equal(setup.json().task.model, 'gpt-5.5');
    assert.equal(setup.json().task.intervalSeconds, 1296000);
    assert.match(setup.json().task.prompt, /patch notes/);
    assert.match(setup.json().task.prompt, /API changelogs/);

    const run = await app.inject({ method: 'POST', url: '/api/fleet/dependency-watch/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().step.spawned, 1);
    assert.equal(run.json().task.lastSessionId, 'sess_deps');
    assert.equal(launches[0].workDir, '/repo/businessos');
    assert.match(launches[0].prompt, /15-day dependency and API watch/);
    await app.close();
  });

  it('inherits a hygiene provider override as a pair instead of mixing in githubAgents.model', async () => {
    const app = await buildScheduledRoutesApp({
      now: () => 30_000,
      rootConfig: {
        dependencyWatch: {
          repoPaths: { BusinessOS: '/repo/businessos' },
        },
        fleetHygiene: { provider: 'codex' },
        fleet: { repoPaths: {} },
        githubAgents: {
          repoPaths: {},
          provider: 'xai',
          model: 'grok-4.6',
        },
      },
    });

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/dependency-watch/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().task.provider, 'codex');
    assert.equal(setup.json().task.model, null, 'left to the provider default at launch');
    await app.close();
  });

  it('sets up and runs the daily job opportunities scheduled agent', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 40_000,
      rootConfig: {
        jobOpportunities: {
          scraperPath: '/repo/startup-scraper',
          scraperConfigPath: '/repo/fleet/config/jobs.yaml',
          profilePath: '/repo/fleet/config/profile.md',
          outputDir: '/repo/fleet/.dueno/job-opportunities',
          provider: 'codex',
          model: 'gpt-5.5',
          intervalSeconds: 86400,
        },
        dependencyWatch: { repoPaths: {} },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_jobs' };
      },
      lookupSessionState: async () => null,
    });

    const initial = await app.inject({ method: 'GET', url: '/api/fleet/job-opportunities' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().configured, false);
    assert.equal(initial.json().scraperPath, '/repo/startup-scraper');

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/job-opportunities/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().configured, true);
    assert.equal(setup.json().task.workDir, '/repo/startup-scraper');
    assert.equal(setup.json().task.model, 'gpt-5.5');
    assert.equal(setup.json().task.intervalSeconds, 86400);
    assert.match(setup.json().task.prompt, /Daily interesting job opportunities check/);
    assert.match(setup.json().task.prompt, /\/repo\/fleet\/config\/profile\.md/);
    assert.match(setup.json().task.prompt, /\/repo\/fleet\/config\/jobs\.yaml/);
    assert.match(setup.json().task.prompt, /temporary copy of the StartupScraper config/);
    assert.match(setup.json().task.prompt, /set output\.markdown_dir to \/repo\/fleet\/\.dueno\/job-opportunities\/startup-scraper-output/);
    assert.match(setup.json().task.prompt, /interests and qualifications in the configured profile/);

    const run = await app.inject({ method: 'POST', url: '/api/fleet/job-opportunities/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().step.spawned, 1);
    assert.equal(run.json().task.lastSessionId, 'sess_jobs');
    assert.equal(launches[0].workDir, '/repo/startup-scraper');
    assert.match(launches[0].prompt, /StartupScraper repo/);
    await app.close();
  });

  it('explains missing job scraper configuration before registering a task', async () => {
    const app = await buildScheduledRoutesApp({ rootConfig: { jobOpportunities: { scraperPath: '' } } });
    const result = await app.inject({ method: 'POST', url: '/api/fleet/job-opportunities/setup' });
    assert.equal(result.statusCode, 400);
    assert.match(result.json().message, /DM_JOB_OPPORTUNITIES_SCRAPER_PATH/);
    await app.close();
  });

  it('sets up and runs the skills upstream watch, launching isolated agents per upstream path', async () => {
    const launches = [];
    const worktrees = [];
    let nowMs = 10_000;
    const manifest = [
      '# header',
      'grilling\tmattpocock/skills\tskills/productivity/grilling/SKILL.md\t885e2ca',
      'debug\tobra/superpowers\tskills/systematic-debugging/SKILL.md\tb36e082',
    ].join('\n');
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: {
        skillsUpstream: { repoPath: '/repo/fleet', provider: 'xai', model: 'grok-4.6', intervalSeconds: 604800 },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      lsRemoteRunner: async (repo) => (repo === 'mattpocock/skills' ? 'sha_matt_1' : 'sha_super_1'),
      readUpstreamManifest: async () => manifest,
      detectSkillsUpstream: async () => ({
        changed: [
          { local: 'grilling', repo: 'mattpocock/skills', path: 'skills/productivity/grilling/SKILL.md', headSha: 'aaa' },
          { local: 'debug', repo: 'obra/superpowers', path: 'skills/systematic-debugging/SKILL.md', headSha: 'bbb' },
        ],
      }),
      createSkillsUpstreamWorktree: async (input) => {
        worktrees.push(input);
        return { worktreePath: `/wt/${input.displayName}` };
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_skills_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    const initial = await app.inject({ method: 'GET', url: '/api/fleet/skills-upstream' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().configured, false);
    assert.equal(initial.json().usable, true);
    assert.equal(initial.json().repoPath, '/repo/fleet');

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().configured, true);
    assert.equal(setup.json().task.id, 'sched_skills_upstream_watch');
    assert.equal(setup.json().task.intervalSeconds, 604800);
    assert.equal(setup.json().task.workDir, '/repo/fleet');
    assert.equal(setup.json().task.prompt.includes('fans out one isolated worktree'), true);

    nowMs = 20_000;
    const run = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().step.spawned, 1);
    assert.equal(run.json().task.lastSessionId, 'sess_skills_1');
    assert.equal(launches.length, 2);
    assert.equal(launches[0].workDir, '/wt/skill-sync-grilling');
    assert.equal(launches[0].model, 'grok-4.6');
    assert.equal(launches[0].provider, 'xai');
    assert.equal(launches[0].mcpProfile, undefined);
    assert.match(launches[0].prompt, /Integrate upstream changes for fleet skill\(s\): grilling/);
    assert.match(launches[0].prompt, /docs\/skills-upstream-integration\.md/);
    assert.match(launches[0].prompt, /Work only in this worktree/);
    assert.match(launches[1].prompt, /Integrate upstream changes for fleet skill\(s\): debug/);
    assert.equal(worktrees.length, 2);
    assert.deepEqual(run.json().task.metadata.upstreamHeads, {
      'mattpocock/skills': 'sha_matt_1',
      'obra/superpowers': 'sha_super_1',
    });
    await app.close();
  });

  it('skips the skills upstream watch when no upstream head changed, relaunches when one does', async () => {
    const launches = [];
    let nowMs = 10_000;
    let superSha = 'sha_super_1';
    const manifest = [
      'grilling\tmattpocock/skills\tskills/productivity/grilling/SKILL.md\t885e2ca',
      'debug\tobra/superpowers\tskills/systematic-debugging/SKILL.md\tb36e082',
    ].join('\n');
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: {
        skillsUpstream: { repoPath: '/repo/fleet' },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      lsRemoteRunner: async (repo) => (repo === 'mattpocock/skills' ? 'sha_matt_1' : superSha),
      readUpstreamManifest: async () => manifest,
      detectSkillsUpstream: async () => ({
        changed: [
          { local: 'debug', repo: 'obra/superpowers', path: 'skills/systematic-debugging/SKILL.md', headSha: superSha },
        ],
      }),
      createSkillsUpstreamWorktree: async () => ({ worktreePath: '/wt/debug' }),
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_skills_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/setup' });
    const first = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    assert.equal(first.json().step.spawned, 1);
    assert.equal(launches.length, 1);

    nowMs = 20_000;
    const second = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    assert.equal(second.json().step.spawned, 0);
    assert.equal(second.json().step.tasks[0].action, 'skippedNoUpstreamChanges');
    assert.equal(launches.length, 1);

    superSha = 'sha_super_2';
    nowMs = 30_000;
    const third = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    assert.equal(third.json().step.spawned, 1);
    assert.equal(launches.length, 2);
    assert.equal(third.json().task.metadata.upstreamHeads['obra/superpowers'], 'sha_super_2');
    await app.close();
  });

  it('groups shared upstream paths, caps fan-out, and refuses the live checkout', async () => {
    const launches = [];
    const changed = [
      { local: 'technote', repo: 'hameefy/claude-latex-skill', path: 'SKILL.md', headSha: 'c1' },
      { local: 'latex-math', repo: 'hameefy/claude-latex-skill', path: 'SKILL.md', headSha: 'c1' },
      { local: 'grilling', repo: 'mattpocock/skills', path: 'skills/productivity/grilling/SKILL.md', headSha: 'c2' },
      { local: 'tdd', repo: 'mattpocock/skills', path: 'skills/engineering/tdd/SKILL.md', headSha: 'c3' },
      { local: 'debug', repo: 'obra/superpowers', path: 'skills/systematic-debugging/SKILL.md', headSha: 'c4' },
    ];
    const app = await buildScheduledRoutesApp({
      now: () => 20_000,
      rootConfig: {
        skillsUpstream: { repoPath: '/repo/fleet', maxFanout: 3 },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      lsRemoteRunner: async () => 'sha_1',
      readUpstreamManifest: async () => 'grilling\tmattpocock/skills\tskills/productivity/grilling/SKILL.md\t885e2ca',
      detectSkillsUpstream: async () => ({ changed }),
      createSkillsUpstreamWorktree: async (input) => ({ worktreePath: `/wt/${input.displayName}` }),
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/setup' });
    const run = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(launches.length, 3);
    assert.match(launches[0].prompt, /technote, latex-math/);
    assert.match(launches[0].prompt, /1 additional upstream path/);
    assert.match(launches[1].prompt, /grilling/);
    assert.doesNotMatch(launches[1].prompt, /additional upstream path/);
    await app.close();

    const live = await buildScheduledRoutesApp({
      rootConfig: {
        skillsUpstream: { repoPath: '/home/dev/projects/dueno-fleet-live' },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
    });
    const refused = await live.inject({ method: 'POST', url: '/api/fleet/skills-upstream/setup' });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.json().error.code, 'skills_upstream_live_checkout');
    await live.close();

    const fallback = await buildScheduledRoutesApp({
      rootConfig: {
        skillsUpstream: { repoPath: '' },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: { 'octo/fleet': '/repo/from-github' } },
      },
    });
    const status = await fallback.inject({ method: 'GET', url: '/api/fleet/skills-upstream' });
    assert.equal(status.json().repoPath, defaultSkillsUpstreamRepoPath());
    assert.equal(status.json().usable, true);
    await fallback.close();
  });

  it('defaults the skills upstream repo to the dev clone behind a -live checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-upstream-default-'));
    try {
      assert.equal(defaultSkillsUpstreamRepoPath(join(root, 'cadre-live')), '');
      await mkdir(join(root, 'cadre/config/skills'), { recursive: true });
      await writeFile(join(root, 'cadre/config/skills/UPSTREAM.tsv'), '');
      assert.equal(defaultSkillsUpstreamRepoPath(join(root, 'cadre-live')), join(root, 'cadre'));
      assert.equal(defaultSkillsUpstreamRepoPath(join(root, 'cadre')), join(root, 'cadre'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('self-enables the skills upstream watch only on a side-effect server with a usable repo', async () => {
    const start = async ({ enabled = true, repoPath = '/repo/fleet', store = memoryStore({ now: () => 1000 }) } = {}) => {
      const app = Fastify({ logger: false });
      await app.register(scheduledAgentsPlugin, {
        store,
        config: { enabled },
        now: () => 1000,
        rootConfig: { skillsUpstream: { repoPath }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} } },
        loop: { start() {}, stop() {} },
      });
      const status = (await app.inject({ method: 'GET', url: '/api/fleet/skills-upstream' })).json();
      await app.close();
      return { status, store };
    };

    const { status, store } = await start();
    assert.equal(status.configured, true);
    assert.equal(status.task.workDir, '/repo/fleet');

    // Restart keeps the recorded heads and schedule.
    await store.update('sched_skills_upstream_watch', { metadata: { upstreamHeads: { 'a/b': 'sha1' } }, nextRunAtEpochMs: 5000 });
    const restarted = (await start({ store })).status;
    assert.deepEqual(restarted.task.metadata.upstreamHeads, { 'a/b': 'sha1' });
    assert.equal(restarted.task.nextRunAtEpochMs, 5000);

    await store.cancel('sched_skills_upstream_watch');
    assert.equal((await start({ store })).status.configured, false);

    assert.equal((await start({ repoPath: '/home/dev/projects/cadre-live' })).status.task, null);
    assert.equal((await start({ enabled: false })).status.task, null);
  });

  it('keeps fan-out leftovers pending, reruns a day later, and skips groups with an open PR', async () => {
    const launches = [];
    let nowMs = 10_000;
    let openBranches = [];
    const changed = [
      { local: 'a1', repo: 'acme/a', path: 'a1.md', headSha: 'ha' },
      { local: 'a2', repo: 'acme/a', path: 'a2.md', headSha: 'ha' },
      { local: 'b1', repo: 'acme/b', path: 'b1.md', headSha: 'hb' },
    ];
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: { skillsUpstream: { repoPath: '/repo/fleet', maxFanout: 1 }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} } },
      lsRemoteRunner: async (repo) => (repo === 'acme/a' ? 'ha' : 'hb'),
      readUpstreamManifest: async () => 'a1\tacme/a\ta1.md\t1\nb1\tacme/b\tb1.md\t1',
      detectSkillsUpstream: async () => ({ changed }),
      listOpenPrBranches: async () => openBranches,
      createSkillsUpstreamWorktree: async (input) => ({ worktreePath: `/wt/${input.displayName}` }),
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_${launches.length}` };
      },
    });
    const DAY = 86_400_000;
    const first = (await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' })).json();
    assert.deepEqual(launches.map((launch) => launch.displayName), ['skill-sync a1']);
    assert.deepEqual(first.task.metadata.pendingUpstreamRepos, ['acme/a', 'acme/b']);
    assert.equal(first.task.nextRunAtEpochMs, nowMs + DAY);

    // Heads unchanged, but leftovers are pending; a1's PR is still open, so a2 goes next.
    openBranches = ['dueno-fleet/skill-sync/skill-sync-a1-abc'];
    nowMs += DAY;
    const second = (await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' })).json();
    assert.equal(second.step.spawned, 1);
    assert.equal(launches[1].displayName, 'skill-sync a2');
    assert.deepEqual(second.task.metadata.pendingUpstreamRepos, ['acme/b']);

    openBranches.push('dueno-fleet/skill-sync/skill-sync-a2-abd');
    nowMs += DAY;
    const third = (await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' })).json();
    assert.equal(launches[2].displayName, 'skill-sync b1');
    assert.deepEqual(third.task.metadata.pendingUpstreamRepos, []);
    assert.equal(third.task.nextRunAtEpochMs > nowMs + DAY, true);

    // Nothing pending and no head moved: the gate skips.
    nowMs += DAY;
    const fourth = (await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' })).json();
    assert.equal(fourth.step.tasks[0].action, 'skippedNoUpstreamChanges');
    assert.equal(launches.length, 3);
    await app.close();
  });

  it('asks only the first rea group in a tick to bump rea-agents', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 20_000,
      rootConfig: { skillsUpstream: { repoPath: '/repo/fleet' }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} } },
      lsRemoteRunner: async () => 'sha_1',
      readUpstreamManifest: async () => 'rea\tmorluto/rea\tSKILL.md\tabc',
      detectSkillsUpstream: async () => ({
        changed: [
          { local: 'grilling', repo: 'mattpocock/skills', path: 'grilling/SKILL.md', headSha: 'c1' },
          { local: 'rea', repo: 'morluto/rea', path: 'SKILL.md', headSha: 'c2' },
          { local: 'rea-js', repo: 'morluto/rea', path: 'references/js.md', headSha: 'c2' },
        ],
      }),
      createSkillsUpstreamWorktree: async (input) => ({ worktreePath: `/wt/${input.displayName}` }),
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_${launches.length}` };
      },
    });
    await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
    await app.close();
    assert.deepEqual(launches.map((launch) => /rea-agents/.test(launch.prompt)), [false, true, false]);
  });

  it('does not self-register repo quality watch and reports unconfigured status', async () => {
    const store = memoryStore({ now: () => 10_000 });
    const app = await buildScheduledRoutesApp({
      now: () => 10_000,
      store,
      rootConfig: {
        repoQuality: {
          repoPaths: { fleet: '/repo/fleet' },
          provider: 'codex',
          model: 'gpt-5.5',
          intervalSeconds: 604800,
          maxFanout: 2,
          topN: 10,
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
    });

    const listed = await app.inject({ method: 'GET', url: '/api/agents/scheduled' });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().tasks.some((task) => task.id === 'sched_repo_quality_watch'), false);

    const initial = await app.inject({ method: 'GET', url: '/api/fleet/repo-quality' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().configured, false);
    assert.equal(initial.json().task, null);
    assert.equal(initial.json().intervalSeconds, 604800);
    assert.equal(initial.json().maxFanout, 2);
    assert.equal(initial.json().topN, 10);
    assert.deepEqual(initial.json().repoPaths, ['/repo/fleet']);
    await app.close();
  });

  it('reports legacy repo paths and named section targets without duplicating physical repos', async () => {
    const app = await buildScheduledRoutesApp({
      rootConfig: {
        repoQuality: {
          repoPaths: {
            fleet: '/repo/fleet',
            BusinessOS: {
              path: '/repo/businessos',
              sections: ['Default', 'default', ' rust ', 'rust'],
            },
          },
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
    });

    const status = await app.inject({ method: 'GET', url: '/api/fleet/repo-quality' });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().repoCount, 2);
    assert.equal(status.json().targetCount, 3);
    assert.deepEqual(status.json().repoPaths, ['/repo/fleet', '/repo/businessos']);
    assert.deepEqual(status.json().targets, [
      { repoName: 'fleet', repoPath: '/repo/fleet', section: 'default' },
      { repoName: 'BusinessOS', repoPath: '/repo/businessos', section: 'default' },
      { repoName: 'BusinessOS', repoPath: '/repo/businessos', section: 'rust' },
    ]);
    await app.close();
  });

  it('keeps legacy primary and companion repo quality entries as default targets', async () => {
    const app = await buildScheduledRoutesApp({
      rootConfig: {
        repoQuality: {
          repoPaths: {
            portfolio: {
              primary: '/repo/primary',
              companions: ['/repo/companion'],
            },
          },
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
    });

    const status = await app.inject({ method: 'GET', url: '/api/fleet/repo-quality' });
    assert.equal(status.statusCode, 200);
    assert.deepEqual(status.json().repoPaths, ['/repo/primary', '/repo/companion']);
    assert.deepEqual(status.json().targets.map(({ repoPath, section }) => ({ repoPath, section })), [
      { repoPath: '/repo/primary', section: 'default' },
      { repoPath: '/repo/companion', section: 'default' },
    ]);
    await app.close();
  });

  it('sets up the repo quality watch without launching until run-now', async () => {
    const launches = [];
    const app = await buildScheduledRoutesApp({
      now: () => 10_000,
      rootConfig: {
        repoQuality: {
          repoPaths: { fleet: '/repo/fleet', 'example-app': '/repo/example-app' },
          provider: 'codex',
          model: 'gpt-5.5',
          intervalSeconds: 604800,
          maxFanout: 2,
          topN: 10,
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: 'sess_quality' };
      },
      lookupSessionState: async () => null,
    });

    const setup = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/setup' });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.json().configured, true);
    assert.equal(setup.json().task.id, 'sched_repo_quality_watch');
    assert.equal(setup.json().task.intervalSeconds, 604800);
    assert.equal(setup.json().task.provider, 'codex');
    assert.equal(setup.json().task.model, 'gpt-5.5');
    assert.equal(setup.json().task.workDir, '/repo/fleet');
    assert.equal(setup.json().maxFanout, 2);
    assert.equal(setup.json().topN, 10);
    assert.equal(launches.length, 0);
    await app.close();
  });

  it('refuses repo quality watch setup against the live fleet checkout', async () => {
    const live = await buildScheduledRoutesApp({
      rootConfig: {
        repoQuality: {
          repoPaths: { fleet: '/home/dev/projects/dueno-fleet-live' },
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
    });
    const refused = await live.inject({ method: 'POST', url: '/api/fleet/repo-quality/setup' });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.json().error.code, 'repo_quality_live_checkout');
    await live.close();
  });

  it('runs repo quality in isolated worktrees and fans out at most maxFanout fix agents', async () => {
    const launches = [];
    const worktrees = [];
    const removed = [];
    const checks = [];
    const saved = [];
    const reports = {
      '/wt/quality-fleet': {
        code: 1,
        report: {
          repo: 'fleet',
          sha: 'sha_fleet_1',
          totals: { crapFail: 30, crapAboveFail: 2, crapSumAboveFail: 90 },
          functions: [
            { file: 'hot.mjs', line: 4, name: 'explode', crap: 50, cc: 10, coverage: 0 },
            { file: 'warm.mjs', line: 8, name: 'simmer', crap: 40, cc: 8, coverage: 0.2 },
          ],
          mutation: {
            survivors: [{ file: 'hot.mjs', line: 5, mutator: 'BooleanLiteral', replacement: 'false' }],
          },
        },
      },
      '/wt/quality-example-app': {
        code: 1,
        report: {
          repo: 'example-app',
          sha: 'sha_inv_1',
          totals: { crapFail: 30, crapAboveFail: 1, crapSumAboveFail: 35 },
          functions: [
            { file: 'x.ts', line: 9, name: 'messy', crap: 35, cc: 9, coverage: 0 },
          ],
        },
      },
      '/wt/quality-businessos': {
        code: 1,
        report: {
          repo: 'businessos',
          sha: 'sha_bos_1',
          totals: { crapFail: 30, crapAboveFail: 9, crapSumAboveFail: 400 },
          functions: [
            { file: 'debt.ts', line: 1, name: 'worst', crap: 90, cc: 12, coverage: 0 },
          ],
        },
      },
    };
    const app = await buildScheduledRoutesApp({
      now: () => 20_000,
      rootConfig: {
        repoQuality: {
          repoPaths: {
            fleet: '/repo/fleet',
            'example-app': '/repo/example-app',
            businessos: '/repo/businessos',
          },
          provider: 'codex',
          model: 'gpt-5.5',
          intervalSeconds: 604800,
          maxFanout: 2,
          topN: 10,
          worktreeBaseDir: '/wt-base',
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      gitRunner: async (cwd, args) => {
        if (args.join(' ') === 'rev-parse --show-toplevel') return cwd;
        if (args.join(' ') === 'fetch --quiet origin') return '';
        if (args.join(' ') === 'rev-parse --verify refs/remotes/origin/main') return `main-${cwd}`;
        return '';
      },
      createRepoQualityWorktree: async (input) => {
        worktrees.push(input);
        return { worktreePath: `/wt/${input.displayName}`, branch: `dueno-fleet/quality/${input.displayName}` };
      },
      removeRepoQualityWorktree: async (input) => {
        removed.push(input);
        return { removed: true };
      },
      runRepoQualityCheck: async (worktreePath) => {
        checks.push(worktreePath);
        return reports[worktreePath];
      },
      saveRepoQualityReport: async (record) => {
        saved.push(record);
      },
      loadPreviousRepoQualityReport: async (repoPath) => {
        if (repoPath !== '/repo/fleet') return null;
        return {
          sha: 'sha_fleet_0',
          totals: { crapFail: 30, crapAboveFail: 1, crapSumAboveFail: 50 },
          mutation: { totals: { survived: 0 } },
        };
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_quality_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/setup' });
    const run = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/run-now' });
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().step.spawned, 1);
    assert.equal(run.json().task.lastSessionId, 'sess_quality_1');
    assert.equal(launches.length, 2);
    assert.deepEqual(worktrees.map((item) => item.branchPrefix), ['dueno-fleet/quality', 'dueno-fleet/quality', 'dueno-fleet/quality']);
    assert.deepEqual(worktrees.map((item) => item.baseDir), ['/wt-base', '/wt-base', '/wt-base']);
    assert.deepEqual(worktrees.map((item) => item.repoPath), ['/repo/fleet', '/repo/example-app', '/repo/businessos']);
    assert.deepEqual(checks, ['/wt/quality-fleet', '/wt/quality-example-app', '/wt/quality-businessos']);
    assert.equal(checks.includes('/repo/fleet'), false);
    assert.equal(launches[0].workDir, '/wt/quality-businessos');
    assert.equal(launches[0].provider, 'codex');
    assert.equal(launches[0].model, 'gpt-5.5');
    assert.match(launches[0].prompt, /debt\.ts:1/);
    assert.match(launches[0].prompt, /Never weaken a test/);
    assert.match(launches[0].prompt, /do not merge/i);
    assert.equal(launches[1].workDir, '/wt/quality-fleet');
    assert.match(launches[1].prompt, /hot\.mjs:4/);
    assert.match(launches[1].prompt, /hot\.mjs:5/);
    assert.deepEqual(removed.map((item) => item.workDir || item.worktreePath), ['/wt/quality-example-app']);
    assert.equal(saved.length, 3);
    assert.notEqual(saved[0].slug, saved[1].slug);
    assert.deepEqual(saved[0].delta, {
      previousSha: 'sha_fleet_0',
      currentSha: 'sha_fleet_1',
      crapAboveFail: { previous: 1, current: 2, delta: 1 },
      crapSumAboveFail: { previous: 50, current: 90, delta: 40 },
      survivors: { previous: 0, current: 1, delta: 1 },
    });
    await app.close();
  });

  it('isolates repo sections while ranking and limiting fanout globally', async () => {
    const worktrees = [];
    const checks = [];
    const loaded = [];
    const saved = [];
    const removed = [];
    const launches = [];
    const reports = {
      '/wt/quality-fleet': {
        code: 1,
        report: {
          repo: 'fleet', sha: 'sha_fleet',
          totals: { crapFail: 30, crapAboveFail: 5, crapSumAboveFail: 200 },
          functions: [{ file: 'fleet.mjs', line: 4, name: 'fleetDebt', crap: 80 }],
        },
      },
      '/wt/quality-businessos': {
        code: 1,
        report: {
          repo: 'businessos', sha: 'sha_businessos',
          totals: { crapFail: 30, crapAboveFail: 1, crapSumAboveFail: 35 },
          functions: [{ file: 'frontend.ts', line: 8, name: 'frontendDebt', crap: 35 }],
        },
      },
      '/wt/quality-businessos-rust': {
        code: 1,
        report: {
          repo: 'businessos', sha: 'sha_businessos',
          totals: { crapFail: 30, crapAboveFail: 9, crapSumAboveFail: 500 },
          functions: [{ file: 'rust.rs', line: 12, name: 'rustDebt', crap: 100 }],
        },
      },
    };
    const app = await buildScheduledRoutesApp({
      now: () => 40_000,
      rootConfig: {
        repoQuality: {
          repoPaths: {
            fleet: '/repo/fleet',
            BusinessOS: {
              path: '/repo/businessos',
              sections: ['default', 'rust'],
            },
          },
          provider: 'codex',
          model: 'gpt-5.5',
          maxFanout: 2,
          topN: 10,
          worktreeBaseDir: '/wt-base',
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      gitRunner: async (cwd, args) => {
        if (args.join(' ') === 'rev-parse --show-toplevel') return cwd;
        if (args.join(' ') === 'fetch --quiet origin') return '';
        if (args.join(' ') === 'rev-parse --verify refs/remotes/origin/main') return `main-${cwd}`;
        return '';
      },
      createRepoQualityWorktree: async (input) => {
        worktrees.push(input);
        return {
          worktreePath: `/wt/${input.displayName}`,
          branch: `dueno-fleet/quality/${input.displayName}`,
        };
      },
      runRepoQualityCheck: async (worktreePath, target) => {
        checks.push({ worktreePath, target });
        return reports[worktreePath];
      },
      loadPreviousRepoQualityReport: async (repoPath, section) => {
        loaded.push({ repoPath, section });
        return {
          sha: `previous_${section}`,
          totals: {
            crapFail: 30,
            crapAboveFail: section === 'rust' ? 8 : 0,
            crapSumAboveFail: section === 'rust' ? 450 : 0,
          },
        };
      },
      saveRepoQualityReport: async (record) => {
        saved.push(record);
      },
      removeRepoQualityWorktree: async (input) => {
        removed.push(input);
        return { removed: true };
      },
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_quality_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/setup' });
    const run = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/run-now' });

    assert.equal(run.statusCode, 200);
    assert.equal(launches.length, 2);
    assert.deepEqual(worktrees.map(({ repoPath, displayName }) => ({ repoPath, displayName })), [
      { repoPath: '/repo/fleet', displayName: 'quality-fleet' },
      { repoPath: '/repo/businessos', displayName: 'quality-businessos' },
      { repoPath: '/repo/businessos', displayName: 'quality-businessos-rust' },
    ]);
    assert.deepEqual(checks.map(({ worktreePath, target }) => ({
      worktreePath,
      repoName: target.repoName,
      section: target.section,
    })), [
      { worktreePath: '/wt/quality-fleet', repoName: 'fleet', section: 'default' },
      { worktreePath: '/wt/quality-businessos', repoName: 'BusinessOS', section: 'default' },
      { worktreePath: '/wt/quality-businessos-rust', repoName: 'BusinessOS', section: 'rust' },
    ]);
    assert.deepEqual(loaded, [
      { repoPath: '/repo/fleet', section: 'default' },
      { repoPath: '/repo/businessos', section: 'default' },
      { repoPath: '/repo/businessos', section: 'rust' },
    ]);
    assert.deepEqual(saved.map(({ repoPath, section }) => ({ repoPath, section })), loaded);
    assert.notEqual(saved[1].slug, saved[2].slug);
    assert.deepEqual(launches.map(({ workDir }) => workDir), [
      '/wt/quality-businessos-rust',
      '/wt/quality-fleet',
    ]);
    assert.match(launches[0].prompt, /Section: rust/);
    assert.match(launches[0].prompt, /rust\.rs:12/);
    assert.deepEqual(removed.map(({ worktreePath }) => worktreePath), [
      '/wt/quality-businessos',
    ]);
    await app.close();
  });

  it('skips repo quality watch when origin/main did not move and does not dispatch on CLI exit 2', async () => {
    const launches = [];
    const saved = [];
    let nowMs = 10_000;
    let checkCode = 2;
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: {
        repoQuality: {
          repoPaths: { fleet: '/repo/fleet' },
          provider: 'codex',
          model: 'gpt-5.5',
          worktreeBaseDir: '/wt-base',
        },
        fleet: { repoPaths: {} },
        githubAgents: { repoPaths: {} },
      },
      gitRunner: async (cwd, args) => {
        if (args.join(' ') === 'rev-parse --show-toplevel') return '/repo/fleet';
        if (args.join(' ') === 'fetch --quiet origin') return '';
        if (args.join(' ') === 'rev-parse --verify refs/remotes/origin/main') return 'abc123';
        return '';
      },
      createRepoQualityWorktree: async () => ({ worktreePath: '/wt/quality-fleet' }),
      runRepoQualityCheck: async () => {
        if (checkCode === 2) return { code: 2, report: null, error: 'missing config' };
        return {
          code: 1,
          report: {
            repo: 'fleet',
            sha: 'sha_2',
            totals: { crapFail: 30, crapAboveFail: 1, crapSumAboveFail: 40 },
            functions: [{ file: 'hot.mjs', line: 4, name: 'explode', crap: 40, cc: 8, coverage: 0 }],
          },
        };
      },
      saveRepoQualityReport: async (record) => {
        saved.push(record);
      },
      loadPreviousRepoQualityReport: async () => null,
      sessionLauncher: async (input) => {
        launches.push(input);
        return { id: `sess_quality_${launches.length}` };
      },
      lookupSessionState: async () => null,
    });

    await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/setup' });
    const failed = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/run-now' });
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.json().step.spawned, 0);
    assert.equal(failed.json().step.tasks[0].action, 'checkFailed');
    assert.equal(launches.length, 0);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].code, 2);
    assert.equal(saved[0].error, 'missing config');
    assert.equal(saved[0].report, null);

    nowMs = 20_000;
    checkCode = 1;
    const retried = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/run-now' });
    assert.equal(retried.json().step.spawned, 1);
    assert.equal(launches.length, 1);

    nowMs = 30_000;
    const skipped = await app.inject({ method: 'POST', url: '/api/fleet/repo-quality/run-now' });
    assert.equal(skipped.json().step.spawned, 0);
    assert.equal(skipped.json().step.tasks[0].action, 'skippedNoMainChanges');
    assert.equal(launches.length, 1);
    await app.close();
  });

  it('runs the daily session improver once over failing grades from the last 24h, and skips when none fail', async () => {
    const day = 86_400_000;
    let nowMs = 10 * day;
    const launches = [];
    const worktrees = [];
    const failing = { session: 's1', pr: 1, scores: { verbosity: { score: 0.4, pass: false, reason: 'restated diff', evidence: ['PR body'] } } };
    const passing = { session: 's2', pr: 2, scores: { verbosity: { score: 1, pass: true, reason: 'ok', evidence: [] } } };
    let ledger = [
      { repo: 'o/r', number: 1, mergeSha: 'm1', grade: failing, gradedAt: new Date(nowMs - day / 2).toISOString() },
      { repo: 'o/r', number: 2, grade: passing, gradedAt: new Date(nowMs - day / 2).toISOString() },
      { repo: 'o/r', number: 3, grade: { ...failing, pr: 3 }, gradedAt: new Date(nowMs - 2 * day).toISOString() },
      { repo: 'o/r', number: 4, grade: null, gradeError: 'malformed grade', gradedAt: new Date(nowMs - day / 2).toISOString() },
    ];
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: { skillsUpstream: { repoPath: '/repo/fleet' }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} } },
      listLedger: async () => ledger,
      createSessionImproveWorktree: async (input) => { worktrees.push(input); return { worktreePath: '/wt/session-improve' }; },
      sessionLauncher: async (input) => { launches.push(input); return { id: `sess_improve_${launches.length}` }; },
    });

    const unregistered = await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
    assert.equal(unregistered.json().spawned, 0, 'the improver is off until setup');
    assert.equal(launches.length, 0);
    const setup = await app.inject({ method: 'POST', url: '/api/fleet/session-improve/setup' });
    assert.equal(setup.json().id, 'sched_session_improve_daily');
    assert.equal(setup.json().intervalSeconds, 86400);
    const run = await app.inject({ method: 'POST', url: '/api/fleet/session-improve/run-now' });
    assert.equal(run.json().step.spawned, 1);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].workDir, '/wt/session-improve');
    assert.equal(worktrees[0].repoPath, '/repo/fleet');
    assert.match(launches[0].prompt, /# Session Improve/);
    assert.ok(launches[0].prompt.includes(JSON.stringify({ repo: 'o/r', pr: 1, mergeSha: 'm1', grade: failing })));
    assert.ok(!launches[0].prompt.includes(JSON.stringify(passing)));
    assert.ok(!launches[0].prompt.includes('"pr":3'));

    ledger = ledger.filter((entry) => entry.number !== 1);
    nowMs += day;
    const idle = await app.inject({ method: 'POST', url: '/api/fleet/session-improve/run-now' });
    assert.equal(idle.json().step.spawned, 0);
    assert.equal(idle.json().step.tasks[0].action, 'skippedNoFailures');
    assert.equal(launches.length, 1);

    // Settings turns it off through the generic cancel and back on through setup.
    const cancelled = await app.inject({ method: 'POST', url: '/api/agents/scheduled/sched_session_improve_daily/cancel' });
    assert.equal(cancelled.json().status, 'canceled');
    ledger = [{ repo: 'o/r', number: 5, grade: failing, gradedAt: new Date(nowMs).toISOString() }];
    nowMs += 2 * day;
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 0, 'a cancelled improver never runs');
    const enabled = (await app.inject({ method: 'POST', url: '/api/fleet/session-improve/setup' })).json();
    assert.equal(enabled.status, 'active');
    assert.equal(enabled.nextRunAtEpochMs, nowMs + day, 're-enabling schedules a day out instead of running at once');
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 0);
    const listed = (await app.inject({ method: 'GET', url: '/api/agents/scheduled' })).json().tasks.find((task) => task.id === 'sched_session_improve_daily');
    assert.equal(listed.nextRunAtEpochMs, nowMs + day);
    await app.close();
  });
});

describe('architecture watch', () => {
  const day = 86_400_000;
  const archConfig = (repoPaths) => ({
    repoQuality: { repoPaths }, architectureWatch: { provider: 'claude', model: 'claude-opus-5-6' }, fleet: { repoPaths: {} }, githubAgents: { repoPaths: {} },
  });

  it('spawns one deepening agent per repo per day in a fresh worktree, skipping repos with an open watch PR', async () => {
    let nowMs = 10 * day;
    const launches = [];
    const worktrees = [];
    const open = { '/repo/a': [], '/repo/b': ['dueno-fleet/architecture/architecture-b-1'], '/repo/c': ['feature/x'] };
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig: archConfig({ a: '/repo/a', b: '/repo/b', c: '/repo/c', gone: '/repo/gh-fails' }),
      listOpenPrBranches: async (repoPath) => {
        if (!open[repoPath]) throw new Error('gh failed');
        return open[repoPath];
      },
      createArchitectureWatchWorktree: async (input) => { worktrees.push(input); return { worktreePath: `/wt/${worktrees.length}` }; },
      sessionLauncher: async (input) => { launches.push(input); return { id: `sess_arch_${launches.length}` }; },
    });

    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 0, 'off until setup');
    const setup = (await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/setup' })).json();
    assert.equal(setup.id, 'sched_architecture_watch_daily');
    assert.equal(setup.intervalSeconds, 86400);
    assert.deepEqual([setup.provider, setup.model], ['claude', 'claude-opus-5-6']);
    assert.equal(launches.length, 0, 'setup does not launch');

    const run = (await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/run-now' })).json();
    assert.equal(run.step.spawned, 1);
    assert.deepEqual(worktrees.map((w) => [w.repoPath, w.branchPrefix]), [['/repo/a', 'dueno-fleet/architecture'], ['/repo/c', 'dueno-fleet/architecture']]);
    assert.deepEqual(launches.map((l) => [l.workDir, l.provider, l.model]), [['/wt/1', 'claude', 'claude-opus-5-6'], ['/wt/2', 'claude', 'claude-opus-5-6']]);
    for (const heading of ['# Codebase Design', '# Deepening', '# Domain Modeling', '## Merge Danger', '# Daily architecture watch: a', 'Work only in this worktree: /wt/1.']) {
      assert.ok(launches[0].prompt.includes(heading), heading);
    }
    assert.ok(!launches[0].prompt.includes('{{skill:'), 'skill tokens are expanded');

    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 0, 'once per interval');
    nowMs += day - 1;
    assert.equal((await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 0);

    open['/repo/a'] = ['dueno-fleet/architecture/architecture-a-1'];
    open['/repo/c'] = ['dueno-fleet/architecture/architecture-c-1'];
    nowMs += 1;
    const next = (await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json();
    assert.equal(next.spawned, 0);
    assert.equal(next.tasks[0].action, 'skippedNoDispatch');
    assert.equal(launches.length, 2, 'an open PR from this job blocks the next one');
    await app.close();
  });

  it('launches on the Settings pair over the current config pair (not the stale task pair), and on claude/opus when that provider is disabled', async () => {
    const storeFile = join(await mkdtemp(join(tmpdir(), 'cadre-job-providers-')), 'prefs.json');
    const launches = [];
    const warnings = [];
    let nowMs = 10 * day;
    const rootConfig = archConfig({ a: '/repo/a' });
    const app = await buildScheduledRoutesApp({
      now: () => nowMs,
      rootConfig,
      listOpenPrBranches: async () => [],
      createArchitectureWatchWorktree: async () => ({ worktreePath: '/wt/a' }),
      sessionLauncher: async (input) => { launches.push([input.provider, input.model]); return { id: `sess_${launches.length}` }; },
      preferences: { storeFile },
      log: { warn: (message) => { if (typeof message === 'string') warnings.push(message); }, info() {}, error() {} },
    });
    const run = async () => { nowMs += day; await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/run-now' }); };
    await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/setup' });
    // The code default changes after registration; the task still stores claude/opus.
    rootConfig.architectureWatch = { provider: 'codex', model: 'gpt-5.5' };

    await run();
    await updateAgentProviderPreferences({ jobProviders: { architectureWatch: { provider: 'claude', model: '' } } }, { storeFile });
    await run();
    await updateAgentProviderPreferences({ codexEnabled: false, jobProviders: { architectureWatch: null } }, { storeFile });
    await run();
    await updateAgentProviderPreferences({ codexEnabled: true }, { storeFile });
    await run();
    assert.deepEqual(launches, [
      ['codex', 'gpt-5.5'],
      ['claude', ''],
      ['claude', defaultModelForProvider('claude')],
      ['codex', 'gpt-5.5'],
    ], 'current config pair, Settings pair, disabled fallback, re-enabled back to the config pair');
    assert.deepEqual(warnings, [`architectureWatch: provider codex is disabled; running on claude/${defaultModelForProvider('claude')}`]);
    await app.close();
  });

  it('removes earlier clean watch worktrees before the next run, keeping unpushed work and repos with an open PR', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cadre-arch-watch-'));
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const makeRepo = async (name) => {
      const repo = join(root, name);
      await mkdir(repo);
      git(root, 'init', '--bare', '-b', 'main', `${name}.git`);
      git(repo, 'init', '-b', 'main');
      git(repo, 'config', 'user.email', 'test@example.invalid');
      git(repo, 'config', 'user.name', 'Test');
      await writeFile(join(repo, 'README.md'), 'root\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-m', 'initial');
      git(repo, 'remote', 'add', 'origin', join(root, `${name}.git`));
      git(repo, 'push', '-q', 'origin', 'main');
      return repo;
    };
    try {
      const [free, busy] = [await makeRepo('free'), await makeRepo('busy')];
      const baseDir = join(root, 'wt');
      const earlier = (repoPath, nowMs) => createAgentSessionWorktree({ repoPath, baseDir, displayName: 'architecture-old', branchPrefix: 'dueno-fleet/architecture', nowMs });
      const clean = await earlier(free, 1);
      const unpushed = await earlier(free, 2);
      await writeFile(join(unpushed.worktreePath, 'work.txt'), 'work\n');
      git(unpushed.worktreePath, 'add', 'work.txt');
      git(unpushed.worktreePath, 'commit', '-m', 'unpushed');
      const busyOld = await earlier(busy, 3);
      const launches = [];
      const app = await buildScheduledRoutesApp({
        now: () => 10 * day,
        rootConfig: { ...archConfig({ free, busy }), repoQuality: { repoPaths: { free, busy }, worktreeBaseDir: baseDir } },
        listOpenPrBranches: async (repoPath) => (repoPath === busy ? ['dueno-fleet/architecture/architecture-busy-x'] : []),
        sessionLauncher: async (input) => { launches.push(input); return { id: 'sess_arch' }; },
      });
      await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/run-now' });
      await app.close();

      assert.equal(existsSync(clean.worktreePath), false);
      assert.equal(git(free, 'branch', '--list', clean.branch), '');
      assert.ok(existsSync(unpushed.worktreePath), 'unpushed commits are kept');
      assert.equal(launches.length, 1);
      assert.ok(existsSync(launches[0].workDir), 'today\'s worktree exists');
      assert.ok(existsSync(busyOld.worktreePath), 'a repo with an open watch PR is not cleaned');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ends finished skill-sync sessions and removes their merged worktrees, keeping unpushed work', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cadre-skill-sync-'));
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    try {
      const repo = join(root, 'fleet');
      await mkdir(repo);
      git(root, 'init', '--bare', '-b', 'main', 'fleet.git');
      git(repo, 'init', '-b', 'main');
      git(repo, 'config', 'user.email', 'test@example.invalid');
      git(repo, 'config', 'user.name', 'Test');
      await writeFile(join(repo, 'README.md'), 'root\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-m', 'initial');
      git(repo, 'remote', 'add', 'origin', join(root, 'fleet.git'));
      git(repo, 'push', '-q', 'origin', 'main');
      let nowMs = 10_000;
      const worktrees = [];
      const closed = [];
      const removals = [];
      const app = await buildScheduledRoutesApp({
        now: () => nowMs,
        rootConfig: {
          skillsUpstream: { repoPath: repo, intervalSeconds: 604800 },
          fleet: { repoPaths: {} },
          githubAgents: { repoPaths: {} },
        },
        lsRemoteRunner: async (upstream) => `${upstream}_sha`,
        readUpstreamManifest: async () => 'merged\ta/skills\tmerged/SKILL.md\t1\nunpushed\tb/skills\tunpushed/SKILL.md\t1',
        detectSkillsUpstream: async () => ({
          changed: [
            { local: 'merged', repo: 'a/skills', path: 'merged/SKILL.md', headSha: 'a' },
            { local: 'unpushed', repo: 'b/skills', path: 'unpushed/SKILL.md', headSha: 'b' },
          ],
        }),
        listOpenPrBranches: async () => [],
        createSkillsUpstreamWorktree: async (input) => {
          const worktree = await createAgentSessionWorktree({ ...input, baseDir: join(root, 'wt'), branchPrefix: 'dueno-fleet/skill-sync' });
          worktrees.push(worktree);
          return worktree;
        },
        sessionLauncher: async (input) => ({ participants: [{ kind: 'claude', session_id: input.displayName.replace(/\W+/g, '_') }] }),
        lookupSessionState: async () => ({ lifecycle: 'running', execution: 'idle', executionSource: 'transcript', interaction: { kind: 'free_text' }, capabilities: {} }),
        closeSession: async ({ id }) => { closed.push(id); return 'terminated'; },
        removeWorktree: async (input) => { removals.push(input); return removeAgentSessionWorktree(input); },
      });
      await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/setup' });
      nowMs = 20_000;
      const run = await app.inject({ method: 'POST', url: '/api/fleet/skills-upstream/run-now' });
      assert.equal(run.json().step.spawned, 1);
      const [merged, unpushed] = worktrees;
      for (const [worktree, name] of [[merged, 'merged'], [unpushed, 'unpushed']]) {
        await writeFile(join(worktree.worktreePath, `${name}.txt`), `${name}\n`);
        git(worktree.worktreePath, 'add', `${name}.txt`);
        git(worktree.worktreePath, 'commit', '-m', name);
      }
      git(merged.worktreePath, 'push', '-q', 'origin', 'HEAD:main');

      for (nowMs of [200_000, 300_000]) await app.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' });
      const task = (await app.inject({ method: 'GET', url: '/api/agents/scheduled' })).json().tasks.find((entry) => entry.id === 'sched_skills_upstream_watch');
      await app.close();

      assert.deepEqual(closed, ['skill_sync_merged', 'skill_sync_unpushed']);
      assert.ok(removals.every((removal) => removal.keepUnpushed === true && removal.repoPath === repo));
      assert.equal(existsSync(merged.worktreePath), false);
      assert.equal(git(repo, 'branch', '--list', merged.branch), '');
      assert.ok(existsSync(unpushed.worktreePath), 'unpushed commits are kept');
      assert.deepEqual(task.metadata.openSessions, []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records every fan-out session of an architecture watch run for closing', async () => {
    const app = await buildScheduledRoutesApp({
      now: () => 10 * day,
      rootConfig: archConfig({ a: '/repo/a', b: '/repo/b' }),
      listOpenPrBranches: async () => [],
      createArchitectureWatchWorktree: async ({ repoPath }) => ({ worktreePath: `${repoPath}-wt` }),
      sessionLauncher: async (input) => ({ participants: [{ kind: 'codex', session_id: `sess_${input.workDir.slice(6, 7)}` }] }),
      closeSession: async () => 'held',
    });
    await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/run-now' });
    const task = (await app.inject({ method: 'GET', url: '/api/agents/scheduled' })).json().tasks.find((entry) => entry.id === 'sched_architecture_watch_daily');
    await app.close();
    assert.equal(task.lastSessionId, 'sess_a');
    assert.deepEqual(task.metadata.openSessions, [{ id: 'sess_a', kind: 'codex' }, { id: 'sess_b', kind: 'codex' }]);
  });

  it('refuses the live checkout at setup and at launch', async () => {
    const store = memoryStore({ now: () => 1000 });
    const launches = [];
    const deps = {
      store,
      now: () => 1000,
      listOpenPrBranches: async () => [],
      createArchitectureWatchWorktree: async ({ repoPath }) => ({ worktreePath: `${repoPath}-wt` }),
      sessionLauncher: async (input) => { launches.push(input); return { id: 'sess_arch' }; },
    };
    const live = await buildScheduledRoutesApp({ ...deps, rootConfig: archConfig({ live: '/home/x/cadre-live' }) });
    const refused = await live.inject({ method: 'POST', url: '/api/fleet/architecture-watch/setup' });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.json().error.code, 'repo_quality_live_checkout');
    await live.close();

    // A task registered earlier keeps running after the config later names the live checkout.
    const before = await buildScheduledRoutesApp({ ...deps, rootConfig: archConfig({ a: '/repo/a' }) });
    await before.inject({ method: 'POST', url: '/api/fleet/architecture-watch/setup' });
    await before.close();
    await store.update('sched_architecture_watch_daily', { nextRunAtEpochMs: 1000 });
    const after = await buildScheduledRoutesApp({ ...deps, rootConfig: archConfig({ live: '/home/x/cadre-live', a: '/repo/a' }) });
    assert.equal((await after.inject({ method: 'POST', url: '/api/agents/scheduled/step-now' })).json().spawned, 1);
    assert.deepEqual(launches.map((l) => l.workDir), ['/repo/a-wt']);
    await after.close();
  });

  it('spawns nothing from the pump when side-effect loops are suppressed', async () => {
    const pump = async (env) => {
      const store = memoryStore({ now: () => 2 * day });
      const launches = [];
      const app = Fastify({ logger: false });
      await app.register(scheduledAgentsPlugin, {
        store,
        config: { enabled: !shouldSuppressSideEffectLoops({ env }), tickIntervalSec: 1 },
        now: () => 2 * day,
        rootConfig: archConfig({ a: '/repo/a' }),
        listOpenPrBranches: async () => [],
        createArchitectureWatchWorktree: async () => ({ worktreePath: '/wt/a' }),
        sessionLauncher: async (input) => { launches.push(input); return { id: 'sess_arch' }; },
      });
      await app.inject({ method: 'POST', url: '/api/fleet/architecture-watch/setup' });
      await store.update('sched_architecture_watch_daily', { nextRunAtEpochMs: 0 });
      await new Promise((done) => setTimeout(done, 1300));
      await app.close();
      return launches.length;
    };
    const [suppressed, allowed] = await Promise.all([
      pump({ PORT: '4311', CADRE_DISABLE_SIDE_EFFECTS: '1' }),
      pump({ PORT: '4310' }),
    ]);
    assert.equal(suppressed, 0);
    assert.equal(allowed, 1);
  });
});

function baseTask(overrides = {}) {
  return {
    id: 'sched_test',
    workDir: '/tmp/work',
    prompt: 'run report',
    provider: 'codex',
    intervalSeconds: 15,
    startImmediately: true,
    ...overrides,
  };
}

function memoryStore({ now }) {
  let saved = null;
  return buildScheduledAgentStore({
    now,
    stateStore: {
      loadSync: () => null,
      load: async () => saved,
      save: async (data) => { saved = data; },
      close: async () => {},
    },
  });
}

async function buildScheduledRoutesApp({
  now = () => 1000,
  store = memoryStore({ now }),
  sessionLauncher = async () => ({ id: 'sess_test' }),
  lookupSessionState = async () => null,
  gitRunner,
  lsRemoteRunner,
  readUpstreamManifest,
  detectSkillsUpstream,
  listOpenPrBranches,
  createSkillsUpstreamWorktree,
  createRepoQualityWorktree,
  removeRepoQualityWorktree,
  runRepoQualityCheck,
  saveRepoQualityReport,
  loadPreviousRepoQualityReport,
  listLedger,
  createSessionImproveWorktree,
  createArchitectureWatchWorktree,
  closeSession,
  removeWorktree,
  rootConfig = {
    dependencyWatch: { repoPaths: {} },
    fleet: { repoPaths: {} },
    githubAgents: { repoPaths: {} },
  },
  authContext = null,
  preferences,
  log,
} = {}) {
  const app = Fastify({ logger: false });
  if (authContext) {
    app.addHook('onRequest', async (request) => {
      request.duenoAuth = structuredClone(authContext);
    });
  }
  await app.register(scheduledAgentsPlugin, {
    store,
    config: { enabled: false, tickIntervalSec: 1 },
    now,
    rootConfig,
    gitRunner,
    lsRemoteRunner,
    readUpstreamManifest,
    detectSkillsUpstream,
    listOpenPrBranches,
    createSkillsUpstreamWorktree,
    createRepoQualityWorktree,
    removeRepoQualityWorktree,
    runRepoQualityCheck,
    saveRepoQualityReport,
    loadPreviousRepoQualityReport,
    listLedger,
    createSessionImproveWorktree,
    createArchitectureWatchWorktree,
    sessionLauncher,
    lookupSessionState,
    closeSession,
    removeWorktree,
    preferences,
    log,
    loop: {
      start() {},
      stop() {},
    },
  });
  return app;
}
