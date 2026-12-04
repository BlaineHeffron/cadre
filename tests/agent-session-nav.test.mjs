import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = {
  getItem() { return null; },
  setItem() {},
  removeItem() {},
};

describe('agent session nav', () => {
  it('preserves Codex as a Codex-backed session provider', async () => {
    const { buildUnifiedAgentSessions, normalizeProvider } = await import('../public/app/agent-session-nav.mjs');

    const sessions = buildUnifiedAgentSessions({
      codexSessions: [
        {
          id: 'codex-1',
          provider: 'codex',
          runtime: 'codex',
          source: 'dashboard',
          created: 1,
        },
      ],
    });

    assert.equal(sessions[0]._kind, 'codex');
    assert.equal(sessions[0]._provider, 'codex');
    assert.equal(normalizeProvider('openai'), 'openai');
    assert.equal(normalizeProvider('chatgpt'), 'codex');
  });

  it('keeps Pi session kind separate from its model provider', async () => {
    const { buildUnifiedAgentSessions } = await import('../public/app/agent-session-nav.mjs');
    const sessions = buildUnifiedAgentSessions({
      piSessions: [{
        id: 'pi-1',
        provider: 'openai',
        runtime: 'pi',
        model: 'gpt-5.5',
        source: 'dashboard',
        created: 2,
      }],
    });

    assert.equal(sessions[0]._kind, 'pi');
    assert.equal(sessions[0]._provider, 'openai');
    assert.equal(sessions[0].model, 'gpt-5.5');
  });

  it('sorts by latest activity: newest completed turn, else creation time', async () => {
    const { buildUnifiedAgentSessions, sortAgentSessions, sessionActivityAt } = await import('../public/app/agent-session-nav.mjs');
    const sessions = buildUnifiedAgentSessions({ claudeSessions: [
      // created is seconds or ms; completedTurnAt is ms. state.updatedAt is ignored (it moves every state change).
      { id: 'new-idle', created: 3000, state: { completedTurnAt: 0, updatedAt: 9e12 } },
      { id: 'old-active', created: 1000, state: { completedTurnAt: 5_000_000 } },
      { id: 'mid', created: 2_000_000_000_000, state: {} },
    ] });
    assert.deepEqual(sessions.map((s) => s.id), ['mid', 'new-idle', 'old-active']);
    assert.equal(sessionActivityAt(sessions[1]), 3_000_000);
    assert.deepEqual(sortAgentSessions(sessions).map((s) => s.id), ['mid', 'old-active', 'new-idle']);
    assert.deepEqual(sortAgentSessions(sessions, 'created').map((s) => s.id), ['mid', 'new-idle', 'old-active']);
  });

  it('omits process-only sessions from the unified agent list', async () => {
    const { buildUnifiedAgentSessions } = await import('../public/app/agent-session-nav.mjs');
    const codexSessions = [
      { id: 'tmux-1', source: 'dashboard', provider: 'codex', created: 3 },
      { id: 'orphan-1', source: 'orphan-process', provider: 'codex', created: 2 },
      { id: 'bare-1', source: 'bare-process', provider: 'codex', created: 1 },
    ];

    assert.deepEqual(
      buildUnifiedAgentSessions({ codexSessions }).map((session) => session.id),
      ['tmux-1'],
    );
  });
});
