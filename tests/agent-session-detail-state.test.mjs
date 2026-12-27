import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FULL_LINES, INITIAL_LINES, initialState, reduce } from '../public/lib/agent-session-detail-state.mjs';

const play = (actions, state = initialState('claude')) => actions.reduce(reduce, state);
const ready = { status: 'ready', revision: 3 };

describe('agent session detail reducer', () => {
  it('starts on an unknown session with the provider as its runtime', () => {
    const state = initialState('codex');
    assert.equal(state.content, '');
    assert.equal(state.sessionState.status, 'unknown');
    assert.deepEqual(state.sessionInfo, { sessionName: '', displayName: '', source: '', provider: 'codex', runtime: 'codex' });
    assert.equal(state.loadedLines, INITIAL_LINES);
  });

  it('drops an HTTP snapshot requested before realtime content arrived, but keeps its session info', () => {
    const opened = play([{ type: 'session_opened', providerKind: 'claude' }]);
    const requestRevision = opened.contentRevision;
    const state = play([
      { type: 'content_requested' },
      { type: 'content_pushed', data: { content: 'live', state: ready } },
      { type: 'content_loaded', requestRevision, lines: FULL_LINES, kind: 'claude', data: { content: 'stale', lines: 50, state: { status: 'busy' }, sessionName: 'claude-a1' } },
    ], opened);
    assert.equal(state.content, 'live');
    assert.equal(state.sessionState, ready);
    assert.equal(state.loadedLines, INITIAL_LINES);
    assert.equal(state.sessionInfo.sessionName, 'claude-a1');
    assert.equal(state.loading, false);
  });

  it('applies a current HTTP snapshot and makes older requests stale', () => {
    const start = initialState('claude');
    const loaded = play([
      { type: 'content_requested' },
      { type: 'content_loaded', requestRevision: start.contentRevision, lines: 500, kind: 'pi', data: { content: 'pane', state: ready, readOnly: true, machine: { id: 'm1' } } },
    ], start);
    assert.equal(loaded.content, 'pane');
    assert.equal(loaded.loadedLines, 500);
    assert.equal(loaded.sessionState, ready);
    assert.equal(loaded.sessionInfo.provider, 'pi');
    assert.equal(loaded.sessionInfo.readOnly, true);
    assert.deepEqual(loaded.sessionInfo.machine, { id: 'm1' });
    const again = reduce(loaded, { type: 'content_loaded', requestRevision: start.contentRevision, lines: 10, kind: 'pi', data: { content: 'old' } });
    assert.equal(again.content, 'pane');
    // A response without lines falls back to the request, then to the initial page size; one without state keeps the old one.
    const fallback = reduce(loaded, { type: 'content_loaded', requestRevision: loaded.contentRevision, kind: 'pi', data: { content: 'x' } });
    assert.equal(fallback.loadedLines, INITIAL_LINES);
    assert.equal(fallback.sessionState, ready);
  });

  it('clears loading on a failed load', () => {
    assert.equal(play([{ type: 'content_requested' }, { type: 'content_load_failed' }]).loading, false);
  });

  it('resets the per-session view on a session switch and keeps the draft and dialogs', () => {
    const busy = play([
      { type: 'content_pushed', data: { content: 'x', state: ready } },
      { type: 'draft_edited', text: 'hi' },
      { type: 'image_attached', imageDataUrl: 'data:a' },
      { type: 'image_send_started' },
      { type: 'restart_requested' },
      { type: 'rendered_view_toggled' },
      { type: 'transcript_requested' },
      { type: 'handoff_opened', handoff: { provider: 'claude' } },
      { type: 'history_requested' },
    ]);
    const state = reduce(busy, { type: 'session_opened', providerKind: 'pi', inputText: 'pi draft' });
    assert.equal(state.content, '');
    assert.equal(state.sessionState.status, 'unknown');
    assert.equal(state.sessionInfo.runtime, 'pi');
    assert.equal(state.imageDraft.imageDataUrl, '');
    assert.equal(state.imageSending, false);
    assert.equal(state.renderedTranscript, false);
    assert.equal(state.transcriptRaw.status, 'idle');
    assert.equal(state.contentRevision, busy.contentRevision + 1);
    assert.deepEqual([state.inputText, state.restarting, state.loadingMore, state.handoff], ['pi draft', true, true, { provider: 'claude' }]);
    assert.equal(reduce(busy, { type: 'session_opened', providerKind: 'pi' }).inputText, '');
  });

  it('loads full history, or stops loading on failure', () => {
    const loaded = play([{ type: 'history_requested' }, { type: 'history_loaded', data: { content: 'all' } }]);
    assert.deepEqual([loaded.content, loaded.loadedLines, loaded.loadingMore], ['all', FULL_LINES, false]);
    assert.equal(play([{ type: 'history_requested' }, { type: 'history_load_failed' }]).loadingMore, false);
  });

  it('records participants, tmux capabilities and siblings, with fallbacks on failure', () => {
    assert.deepEqual(play([{ type: 'participants_loaded', participants: null }]).participantsState, { sessions: {} });
    assert.deepEqual(play([{ type: 'participants_loaded', participants: { sessions: { a: 1 } } }]).participantsState, { sessions: { a: 1 } });
    const caps = { canOpenTerminal: true, preferredTerminal: 'kitty' };
    assert.equal(play([{ type: 'tmux_capabilities_loaded', capabilities: caps }]).tmuxCapabilities, caps);
    assert.deepEqual(play([{ type: 'tmux_capabilities_loaded', capabilities: caps }, { type: 'tmux_capabilities_failed' }]).tmuxCapabilities, { canOpenTerminal: false, preferredTerminal: 'terminator' });
    assert.deepEqual(play([{ type: 'siblings_loaded', sessions: [1] }]).siblingSessions, [1]);
    assert.deepEqual(play([{ type: 'siblings_loaded', sessions: [1] }, { type: 'siblings_failed' }]).siblingSessions, []);
  });

  it('restores a failed message ahead of text typed while it was sending', () => {
    const sending = play([{ type: 'draft_edited', text: 'hello ' }, { type: 'message_submitted' }]);
    assert.equal(sending.inputText, '');
    assert.equal(reduce(sending, { type: 'message_send_failed', raw: 'hello ' }).inputText, 'hello ');
    const typed = reduce(sending, { type: 'draft_edited', text: 'world' });
    assert.equal(reduce(typed, { type: 'message_send_failed', raw: 'hello ' }).inputText, 'hello world');
  });

  it('attaches, clears and sends images', () => {
    const attached = play([{ type: 'draft_edited', text: 'caption' }, { type: 'image_attached', imageDataUrl: 'data:a' }]);
    assert.equal(attached.imageDraft.imageDataUrl, 'data:a');
    assert.equal(reduce(attached, { type: 'image_cleared' }).imageDraft.imageDataUrl, '');
    const sending = reduce(attached, { type: 'image_send_started' });
    assert.equal(sending.imageSending, true);
    const sent = reduce(sending, { type: 'image_sent' });
    assert.deepEqual([sent.imageDraft.imageDataUrl, sent.inputText, sent.imageSending], ['', '', false]);
    const failed = reduce(sending, { type: 'image_send_failed' });
    assert.deepEqual([failed.imageDraft.imageDataUrl, failed.inputText, failed.imageSending], ['data:a', 'caption', false]);
  });

  it('tracks a restart until it settles', () => {
    assert.equal(play([{ type: 'restart_requested' }]).restarting, true);
    assert.equal(play([{ type: 'restart_requested' }, { type: 'restart_settled' }]).restarting, false);
  });

  it('toggles the rendered transcript and loads it, falling back on an empty or failed log', () => {
    const on = play([{ type: 'rendered_view_toggled' }]);
    assert.equal(on.renderedTranscript, true);
    assert.equal(reduce(on, { type: 'rendered_view_toggled' }).renderedTranscript, false);
    assert.equal(reduce(on, { type: 'raw_terminal_selected' }).renderedTranscript, false);
    const loading = reduce(on, { type: 'transcript_requested' });
    assert.equal(loading.transcriptRaw.status, 'loading');
    assert.deepEqual(reduce(loading, { type: 'transcript_loaded', data: { text: 'hi', messages: [1], start: 4 } }).transcriptRaw,
      { status: 'ok', text: 'hi', error: '', messages: [1], start: 4 });
    // Streamed deltas are already in the text when the finished reply joins the messages.
    const streamed = reduce(loading, { type: 'transcript_loaded', data: { text: '> HelloWorld', messages: ['Hello'] } });
    assert.deepEqual(reduce(streamed, { type: 'transcript_loaded', data: { text: '> HelloWorld', messages: ['Hello', 'World'] } }).transcriptRaw.messages, ['Hello', 'World']);
    assert.deepEqual(reduce(loading, { type: 'transcript_loaded', data: { text: '' } }).transcriptRaw,
      { status: 'error', text: '', error: 'session log held no conversation text' });
    assert.equal(reduce(loading, { type: 'transcript_failed', error: new Error('boom') }).transcriptRaw.error, 'boom');
    assert.equal(reduce(loading, { type: 'transcript_failed', error: null }).transcriptRaw.error, 'request failed');
  });

  it('prepends earlier messages only to the transcript they were requested for', () => {
    const loaded = play([{ type: 'transcript_loaded', data: { text: 'hi', messages: ['c'], start: 2 } }]);
    const transcript = loaded.transcriptRaw;
    const earlier = reduce(loaded, { type: 'earlier_transcript_loaded', transcript, data: { messages: ['a', 'b'] } });
    assert.deepEqual([earlier.transcriptRaw.messages, earlier.transcriptRaw.start], [['a', 'b', 'c'], 0]);
    const reloaded = reduce(loaded, { type: 'transcript_requested' });
    assert.equal(reduce(reloaded, { type: 'earlier_transcript_loaded', transcript, data: { messages: ['a'] } }), reloaded);
  });

  it('opens, edits, submits and closes a handoff', () => {
    const opened = play([{ type: 'handoff_opened', handoff: { provider: 'claude', model: '' } }]);
    const changed = reduce(opened, { type: 'handoff_changed', handoff: { provider: 'codex', model: 'm' } });
    assert.deepEqual(changed.handoff, { provider: 'codex', model: 'm' });
    const submitting = reduce(changed, { type: 'handoff_submitted' });
    assert.equal(submitting.handingOff, true);
    assert.equal(reduce(submitting, { type: 'handoff_settled' }).handingOff, false);
    assert.equal(reduce(changed, { type: 'handoff_closed' }).handoff, null);
  });

  it('records the model catalog load', () => {
    const catalog = { providers: [{ id: 'claude' }], models: { claude: [] } };
    const loading = play([{ type: 'model_catalog_requested' }]);
    assert.equal(loading.modelCatalogLoading, true);
    const done = play([{ type: 'model_catalog_loaded', catalog }, { type: 'model_catalog_settled' }], loading);
    assert.deepEqual([done.modelCatalog, done.modelCatalogLoading], [catalog, false]);
  });

  it('rejects an unknown action', () => {
    assert.throws(() => reduce(initialState('claude'), { type: 'content_set' }), /Unknown agent session detail action: content_set/);
  });
});
