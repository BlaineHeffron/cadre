import { h } from 'preact';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { computed } from '@preact/signals';
import { route } from 'preact-router';
import { BROWSER_CHOICES, providerDescriptor } from '../app/providers.mjs';
import { useSignal } from '../app/use-signal.mjs';
import { api } from '../app/api.mjs';
import {
  findSessionNeighbors,
  loadUnifiedAgentSessions,
  navigateToAgentSession,
} from '../app/agent-session-nav.mjs';
import {
  buildQuickInsertOptions,
  buildQuickInsertPrompt,
  copyText,
  linkedThreadsForSession,
} from '../app/agent-bus-ui.mjs';
import { expandQuickTokens, quickTokenLabel } from '../app/skill-tokens.mjs';
import { connectWs, subscribe } from '../app/ws-client.mjs';
import { getAdaptivePollMs, shouldReduceNetworkActivity } from '../app/network-profile.mjs';
import { FULL_LINES, INITIAL_LINES, initialState, reduce } from '../lib/agent-session-detail-state.mjs';
import { addToast, agentThreads, wsOpens, markSessionSeenForKind, markSessionAttentionSeen, markSessionTurnSeen, removeSessionForKind } from '../app/state.mjs';
import { isEditableTarget, mapKeyboardEventToTmux } from '../app/terminal-input.mjs';
import { Terminal, CliStatus, stripAnsi } from '../components/terminal.mjs';
import { claudeLayout } from '../lib/cli-dialects.mjs';
import { foldAnsweredMenu, liveMenu, splitCliFooter, permissionMode } from '../lib/ansi-to-html.mjs';
import { AgentControlBar } from '../components/agent-control-bar.mjs';
import { sessionVoice } from '../components/voice-mode.mjs';
import { TerminalKeys } from '../components/terminal-keys.mjs';
import { RenderedTranscript } from '../components/rendered-transcript.mjs';
import { SessionDecisions } from '../components/queue-item.mjs';
import { useFollowScroll } from '../components/room-view.mjs';
import { MachineChip } from '../components/machines.mjs';
import { closeMenuOnChoice } from '../components/session-card.mjs';
import { ProviderModelFields, defaultThinkingLevelFor, loadModelCatalog } from '../components/provider-model-picker.mjs';

function isActiveThread(thread) {
  if (!thread) return false;
  if (thread.status !== 'open') return false;
  return !(thread.metadata?.missingParticipants?.length);
}

const TRANSCRIPT_PAGE_MESSAGES = 100;

const draftKey = (kind, id) => `cadre_draft:${kind}:${id}`;
function loadDraft(key) {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}
function saveDraft(key, text) {
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch { /* Device storage may be unavailable. */ }
}

async function loadImageDataUrl(file) {
  const original = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Unable to read image'));
    reader.readAsDataURL(file);
  });

  // Phone photos can approach the JSON body limit and look like a dead Send
  // button while their base64 payload uploads. Bound attachment dimensions and
  // encode a much smaller JPEG before it ever reaches the request path.
  if (file.type === 'image/gif' || file.size <= 1024 * 1024) return original;

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const maxDimension = 2048;
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.86);
  } catch {
    return original;
  } finally {
    bitmap?.close?.();
  }
}

// An embedded panel steps through its host's list (siblings, onNavigate) instead of fetching its own.
// With `feed` (see RenderedTranscript) the panel is only the live rendered conversation, `children` and the
// composer. The unsent draft is kept per session on this device.
export function AgentSessionDetailPage({ id, provider = 'claude', embedded = false, siblings = null, onNavigate = navigateToAgentSession, feed = null, children }) {
  const descriptor = providerDescriptor(provider);
  const providerKind = descriptor.kind;
  const providerApiBase = descriptor.apiBase;
  const providerLabel = descriptor.label;
  const state = useSignal(null);
  state.value ||= { ...initialState(providerKind), inputText: loadDraft(draftKey(providerKind, id)) };
  const dispatch = (action) => {
    const draft = state.value.inputText;
    state.value = reduce(state.value, action);
    if (state.value.inputText !== draft) saveDraft(draftKey(providerKind, id), state.value.inputText);
  };
  const transcriptTimer = useRef(null);
  // Shared components (the composer, loadModelCatalog) read and write signals; these route their writes through reduce.
  const [inputText, modelCatalogSink, modelCatalogLoadingSink] = useMemo(() => [
    { get value() { return state.value.inputText; }, set value(text) { dispatch({ type: 'draft_edited', text }); } },
    { set value(catalog) { dispatch({ type: 'model_catalog_loaded', catalog }); } },
    { set value(loading) { dispatch({ type: loading ? 'model_catalog_requested' : 'model_catalog_settled' }); } },
  ], []);
  const keyQueue = useMemo(() => ({ chain: Promise.resolve() }), []);
  // Render subscribes per field, and never to the draft: a keystroke re-renders only the composer, not the pane.
  const fields = useMemo(() => Object.keys(state.value).filter((key) => key !== 'inputText')
    .map((key) => [key, computed(() => state.value[key])]), []);
  const {
    content, sessionState, sessionInfo, tmuxCapabilities, participantsState, siblingSessions, loadedLines, loadingMore,
    imageDraft, imageSending, restarting, renderedTranscript, transcriptRaw, handoff, handingOff, modelCatalog, modelCatalogLoading,
  } = Object.fromEntries(fields.map(([key, field]) => [key, field.value]));
  const browser = useSignal(null);
  useEffect(() => {
    browser.value = null;
    let cancelled = false;
    api.get(`/agents/browser/${providerKind}/${encodeURIComponent(id)}`)
      .then((data) => { if (!cancelled) browser.value = data.engine || null; }, () => {});
    return () => { cancelled = true; };
  }, [id, providerKind]);
  const handoffDialog = useRef(null);
  useEffect(() => {
    if (handoff && handoffDialog.current && !handoffDialog.current.open) handoffDialog.current.showModal();
  }, [Boolean(handoff)]);

  useEffect(() => {
    let cancelled = false;
    dispatch({ type: 'session_opened', providerKind, inputText: loadDraft(draftKey(providerKind, id)) });
    if (feed) showRenderedTranscript();

    markSessionSeenForKind(providerKind, id);
    const initialLines = feed || shouldReduceNetworkActivity() ? INITIAL_LINES : FULL_LINES;
    loadContent(id, initialLines, descriptor, () => !cancelled);
    const unsub = subscribe(`${providerKind}:session:${id}`, (type, data) => {
      if (cancelled) return;
      if (type === 'content') {
        dispatch({ type: 'content_pushed', data });
        followTranscript();
        if (data.state && document.visibilityState === 'visible') markSessionTurnSeen(providerKind, { id, state: data.state });
        if (data.attention) markSessionAttentionSeen(providerKind, data);
      }
    }, { lines: initialLines });
    // A pane that dies ends its stream, so a startup failure found later arrives on the session list.
    const stopFailureWatch = subscribe(`${providerKind}:sessions`, (type, data) => {
      const failed = data?.sessions?.find((session) => session.id === id)?.launchError;
      if (!cancelled && failed && failed !== state.value.sessionInfo.launchError) {
        loadContent(id, state.value.loadedLines, descriptor, () => !cancelled);
      }
    });
    // The stream pushes only changes, so a reopened socket (low data mode drops it while hidden) refetches what it missed.
    const opensAtMount = wsOpens.value || 1;
    const stopReopenRefetch = wsOpens.subscribe((opens) => {
      if (opens > opensAtMount) loadContent(id, state.value.loadedLines, descriptor, () => !cancelled);
    });

    const markViewed = () => {
      if (document.visibilityState === 'visible') markSessionTurnSeen(providerKind, { id, state: state.value.sessionState });
    };
    document.addEventListener('visibilitychange', markViewed);

    return () => {
      cancelled = true;
      clearTimeout(transcriptTimer.current);
      transcriptTimer.current = null;
      document.removeEventListener('visibilitychange', markViewed);
      unsub();
      stopFailureWatch();
      stopReopenRefetch();
    };
  }, [id, providerKind, providerApiBase]);

  useEffect(() => {
    async function handlePaste(event) {
      const items = [...(event.clipboardData?.items || [])];
      const imageItem = items.find((item) => item.type.startsWith('image/'));
      if (!imageItem) return;
      event.preventDefault();
      const file = imageItem.getAsFile();
      if (!file) return;
      await attachImageFile(file);
      addToast(`Clipboard image ready to send to ${providerLabel}`, 'success');
    }

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [providerLabel]);

  useEffect(() => {
    loadCollabData();
    if (!feed) loadTmuxCapabilities();
    // Embedded panels step through their host's list, so the sibling fetch would
    // only burn requests and overwrite the host page's session signals with a
    // read-only-excluded list.
    if (!embedded) loadSiblingSessions();
  }, [id, providerKind, embedded]);

  function showRenderedTranscript() {
    dispatch({ type: 'rendered_view_toggled' });
    if (!state.value.renderedTranscript) return;
    dispatch({ type: 'transcript_requested' });
    loadRawTranscript(id);
  }

  async function loadRawTranscript(sessionId, activeDescriptor = descriptor) {
    const limit = Math.max(TRANSCRIPT_PAGE_MESSAGES, state.value.transcriptRaw.messages?.length || 0);
    try {
      const data = await api.get(`${activeDescriptor.apiBase}/sessions/${sessionId}/transcript?limit=${limit}`);
      if (sessionId !== id) return;
      dispatch({ type: 'transcript_loaded', data });
    } catch (error) {
      // A failed reread keeps the messages already shown.
      if (sessionId !== id || state.value.transcriptRaw.status === 'ok') return;
      dispatch({ type: 'transcript_failed', error });
    }
  }

  // The session log grows with the pane: a feed rereads it, at most once per interval.
  function followTranscript() {
    if (!feed || transcriptTimer.current) return;
    transcriptTimer.current = setTimeout(() => {
      transcriptTimer.current = null;
      loadRawTranscript(id);
    }, getAdaptivePollMs({ activeMs: 1000, reducedMs: 10000, hiddenMs: 30000 }));
  }

  async function loadEarlierTranscript(sessionId, activeDescriptor = descriptor) {
    const current = state.value.transcriptRaw;
    try {
      const data = await api.get(`${activeDescriptor.apiBase}/sessions/${sessionId}/transcript?limit=${TRANSCRIPT_PAGE_MESSAGES}&before=${current.start}`);
      if (sessionId !== id) return;
      dispatch({ type: 'earlier_transcript_loaded', transcript: current, data });
    } catch (e) {
      addToast(`Failed to load earlier messages: ${e.message}`, 'error');
    }
  }

  async function loadContent(sessionId, lines, activeDescriptor = descriptor, shouldApply = () => true) {
    const requestRevision = state.value.contentRevision;
    dispatch({ type: 'content_requested' });
    try {
      const data = await api.get(`${activeDescriptor.apiBase}/sessions/${sessionId}?lines=${lines || INITIAL_LINES}`);
      if (!shouldApply()) return;
      const fresh = state.value.contentRevision === requestRevision;
      dispatch({ type: 'content_loaded', data, lines, requestRevision, kind: activeDescriptor.kind });
      followTranscript();
      if (fresh && data.state && document.visibilityState === 'visible') markSessionTurnSeen(providerKind, { id, state: data.state });
      if (fresh && data.attention) markSessionAttentionSeen(activeDescriptor.kind, data);
    } catch (e) {
      if (!shouldApply()) return;
      addToast(`Failed to load session: ${e.message}`, 'error');
      dispatch({ type: 'content_load_failed' });
    }
  }

  async function loadMoreHistory() {
    if (state.value.loadingMore || state.value.loadedLines >= FULL_LINES) return;
    dispatch({ type: 'history_requested' });
    try {
      const data = await api.get(`${descriptor.apiBase}/sessions/${id}?lines=${FULL_LINES}`);
      dispatch({ type: 'history_loaded', data });
    } catch (e) {
      addToast(`Failed to load history: ${e.message}`, 'error');
      dispatch({ type: 'history_load_failed' });
    }
  }

  async function loadCollabData() {
    try {
      const [participants, threads] = await Promise.all([
        api.get('/agent-bus/participants').catch(() => ({ sessions: {} })),
        api.get('/agent-bus/threads').catch(() => ({ threads: [] })),
      ]);
      dispatch({ type: 'participants_loaded', participants });
      agentThreads.value = threads?.threads || [];
    } catch {
      // Best effort
    }
  }

  async function loadTmuxCapabilities() {
    try {
      dispatch({ type: 'tmux_capabilities_loaded', capabilities: await api.get('/tmux/capabilities') });
    } catch {
      dispatch({ type: 'tmux_capabilities_failed' });
    }
  }

  async function loadSiblingSessions() {
    try {
      dispatch({ type: 'siblings_loaded', sessions: await loadUnifiedAgentSessions() });
    } catch {
      dispatch({ type: 'siblings_failed' });
    }
  }

  async function sendShiftTab() {
    if (!descriptor.hasShiftTab) return;
    try {
      await api.post(`${descriptor.apiBase}/sessions/${id}/shift-tab`);
    } catch (e) {
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  async function sendEscape() {
    try {
      await api.post(`${descriptor.apiBase}/sessions/${id}/escape`);
    } catch (e) {
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  // Sends the composer's draft, or `spoken` text from voice mode, which leaves the draft alone.
  async function sendInput(spoken = '') {
    // One composer serves both plain text and image messages: an attached
    // image turns the same draft into the image caption.
    if (!spoken && state.value.imageDraft.imageDataUrl) {
      await sendImageToSession();
      return;
    }
    const raw = spoken || state.value.inputText;
    const text = resolveQuickInserts(raw);
    if (text === null) return;
    const { status, capabilities } = state.value.sessionState;
    if (!text) {
      try {
        await api.post(`${descriptor.apiBase}/sessions/${id}/enter`);
      } catch (e) {
        addToast(`Failed: ${e.message}`, 'error');
      }
      return;
    }
    if (!spoken) dispatch({ type: 'message_submitted' });
    try {
      const result = await api.post(`${descriptor.apiBase}/sessions/${id}/input`, {
        text, enter: true, source: 'ui',
        // Answers the question on screen; with none, it is a message and never answers one that opens meanwhile.
        // Speech never answers: a misheard word must not approve anything.
        ...(!spoken && status === 'blocked' && capabilities?.canAnswerInteraction ? interactionGuards() : { queue: true }),
      });
      if (result?.state === 'queued') addToast('Message queued for delivery', 'success');
      // A socket waiting out a reconnect backoff would leave the reply unseen; its reopen refetches the view.
      connectWs();
    } catch (e) {
      if (!spoken) dispatch({ type: 'message_send_failed', raw });
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  // Returns false when the draft must survive in the composer: the control bar
  // only clears it on a confirmed schedule.
  async function scheduledSend(rawText, delayMs) {
    const text = resolveQuickInserts(rawText);
    if (text === null) return false;
    if (!text) {
      addToast('Nothing to schedule', 'error');
      return false;
    }
    try {
      const result = await api.post(`${descriptor.apiBase}/sessions/${id}/scheduled-send`, { text, delayMs, source: 'ui' });
      const label = delayMs >= 60000 ? `${Math.round(delayMs / 60000)}m` : `${Math.round(delayMs / 1000)}s`;
      addToast(`Scheduled in ${label} (${new Date(result.sendAt).toLocaleTimeString()})`, 'success');
      return true;
    } catch (e) {
      addToast(`Schedule failed: ${e.message}`, 'error');
      return false;
    }
  }

  const interactionGuards = () => ({
    expectedRevision: state.value.sessionState.revision,
    expectedFingerprint: state.value.sessionState.interaction?.fingerprint || '',
    expectedInteractionKind: state.value.sessionState.interaction?.kind || '',
  });

  // The server reads a Codex approval as an unknown screen, and an agy one as a permission without choices or a
  // selection with its wrapped choices cut, so the page takes both from the pane.
  const pageMenu = (interaction, pane) => (
    (descriptor.kind === 'codex' && interaction?.kind === 'unknown_blocking') || (descriptor.kind === 'agy' && ['permission', 'selection'].includes(interaction?.kind))
      ? liveMenu(pane) : null);

  async function sendDialogAnswer(option) {
    let text = typeof option === 'string'
      ? option
      : String(option?.key ?? option?.value ?? option?.index ?? option?.label ?? '');
    if (!text) return;
    try {
      const path = `${descriptor.apiBase}/sessions/${id}`;
      const guards = interactionGuards();
      const menu = pageMenu(state.value.sessionState.interaction, state.value.content);
      // The server's fingerprint does not tell these dialogs apart, so the one on screen must still be the one answered.
      if (menu) {
        const data = await api.get(`${path}?fresh=1`);
        if (liveMenu(data.content)?.text !== menu.text) {
          dispatch({ type: 'content_pushed', data });
          throw new Error('The prompt changed; nothing was sent');
        }
      }
      if (/^[a-z0-9]$/i.test(text)) {
        // The server counts a selection's digit from the first row, so move from the highlighted one instead.
        if (menu && descriptor.kind === 'agy') {
          const steps = Number(text) - 1 - menu.cursor;
          text = [...Array(Math.abs(steps)).fill(steps < 0 ? 'Up' : 'Down'), 'Enter'].join(' ');
        }
        await api.post(`${path}/keys`, { keys: text, ...guards });
      } else {
        await api.post(`${path}/input`, {
          text,
          enter: true,
          source: 'ui_dialog_answer',
          ...guards,
        });
      }
    } catch (e) {
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  async function sendSlashCommand(cmd) {
    if (!descriptor.hasSlash) return;
    try {
      await api.post(`${descriptor.apiBase}/sessions/${id}/input`, { text: cmd, enter: true, source: 'ui' });
    } catch (e) {
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  function enqueueKeyAction(task) {
    keyQueue.chain = keyQueue.chain
      .then(task)
      .catch((e) => {
        addToast(`Keyboard send failed: ${e.message}`, 'error');
      });
  }

  function handleTerminalKeyDown(event) {
    if (state.value.sessionInfo.readOnly === true && state.value.sessionInfo.externalOwner === 'rust-monitor') return;
    if (isEditableTarget(event.target)) return;

    const mapped = mapKeyboardEventToTmux(event);
    if (!mapped) return;

    event.preventDefault();
    event.stopPropagation();

    if (descriptor.enterSubmits && mapped.type === 'tmuxKey' && mapped.value === 'Enter') {
      enqueueKeyAction(() => api.post(`${descriptor.apiBase}/sessions/${id}/enter`));
      return;
    }

    if (mapped.type === 'tmuxKey') {
      enqueueKeyAction(() => api.post(`${descriptor.apiBase}/sessions/${id}/keys`, { keys: mapped.value }));
      return;
    }

    enqueueKeyAction(() => api.post(`${descriptor.apiBase}/sessions/${id}/input`, { text: mapped.value, enter: false, source: 'ui' }));
  }

  function sendTerminalKey(keyName) {
    if (isRustManagedReadOnly) return;
    enqueueKeyAction(() => api.post(`${descriptor.apiBase}/sessions/${id}/keys`, { keys: keyName }));
  }

  async function killSession() {
    if (state.value.sessionInfo.readOnly === true && state.value.sessionInfo.externalOwner === 'rust-monitor') return;
    if (!window.confirm(`Kill ${descriptor.label} session ${descriptor.kind}-${id}?`)) return;
    try {
      await api.delete(`${descriptor.apiBase}/sessions/${encodeURIComponent(id)}`);
      removeSessionForKind(descriptor.kind, id);
      addToast('Session killed', 'success');
      if (!embedded) window.history.back();
    } catch (e) {
      addToast(`Failed: ${e.message}`, 'error');
    }
  }

  async function startFreshSession(freshSession = null) {
    const body = {
      provider: descriptor.kind,
      workDir: freshSession?.workDir || state.value.sessionInfo.workDir || '',
      displayName: freshSession?.displayName || state.value.sessionInfo.displayName || '',
      model: freshSession?.model || state.value.sessionInfo.model || '',
      thinkingLevel: freshSession?.thinkingLevel || state.value.sessionInfo.thinkingLevel || '',
      machine: state.value.sessionInfo.machine?.id,
    };
    try {
      const data = await api.post('/agents/sessions', body);
      addToast(`Started fresh session ${data.sessionName || data.id}`, 'success');
      route(`${descriptor.routeBase}/${data.id}`);
    } catch (e) {
      addToast(`Fresh session failed: ${e.message}`, 'error');
    }
  }

  function openHandoff() {
    // Claude and Codex sessions report their runtime's provider (anthropic, openai); a pi session's is its agent provider.
    const provider = descriptor.kind === 'pi' ? state.value.sessionInfo.provider || 'pi' : descriptor.kind;
    const model = state.value.sessionInfo.model || '';
    dispatch({ type: 'handoff_opened', handoff: { provider, model, thinkingLevel: defaultThinkingLevelFor(provider, model, state.value.modelCatalog) } });
    if (!state.value.modelCatalogLoading && !state.value.modelCatalog.providers.length) loadModelCatalog(modelCatalogSink, modelCatalogLoadingSink);
  }

  async function submitHandoff(event) {
    event.preventDefault();
    if (state.value.handingOff) return;
    dispatch({ type: 'handoff_submitted' });
    try {
      const data = await api.post(`/agents/sessions/${encodeURIComponent(id)}/handoff`, state.value.handoff);
      addToast(`Handed off to ${data.sessionName || data.id}${data.dropped?.length ? ' (without the selections the new provider refused)' : ''}`, 'success');
      handoffDialog.current?.close();
      route(`/${data.backendType}/${data.id}`);
    } catch (e) {
      addToast(`Hand off failed: ${e.message}`, 'error');
    } finally {
      dispatch({ type: 'handoff_settled' });
    }
  }

  // Remote Control: the Claude app (Code tab) chats with this session while it keeps running here.
  async function makeChattable() {
    try {
      const data = await api.post(`/agents/sessions/${encodeURIComponent(id)}/remote-control`);
      addToast(`Chattable. ${data.instructions}`, 'success');
    } catch (e) {
      addToast(`Make chattable failed: ${e.message}`, 'error');
    }
    await loadContent(id, state.value.loadedLines);
  }

  async function toggleReturnResults() {
    const { spawner, returnResults } = state.value.sessionInfo;
    if (!returnResults && !window.confirm(`Forward results to ${spawner.kind} ${spawner.sessionId}? The final message of each finished turn is added to its context, using extra context and tokens every turn.`)) return;
    try {
      await api.put(`${descriptor.apiBase}/sessions/${encodeURIComponent(id)}`, { returnResults: !returnResults });
      addToast(`Result forwarding ${returnResults ? 'off' : 'on'}`, 'success');
    } catch (e) {
      addToast(`Result forwarding not changed: ${e.message}`, 'error');
    }
    await loadContent(id, state.value.loadedLines);
  }

  // null engine: off. Any session here can have one; a remote machine's cannot.
  async function setBrowser(engine) {
    const path = `/agents/browser/${descriptor.kind}/${encodeURIComponent(id)}`;
    try {
      browser.value = (await (engine ? api.put(path, { engine }) : api.delete(path))).engine;
      addToast(engine ? 'Browser enabled; the session was told how to use it' : 'Browser stopped', 'success');
    } catch (e) {
      addToast(`Browser not changed: ${e.message}`, 'error');
    }
  }

  async function resumeSession() {
    try {
      const data = await api.post(`${descriptor.apiBase}/sessions/${id}/resume`);
      addToast(`Resumed ${data.sessionName || id}`, 'success');
      await loadContent(id, state.value.loadedLines);
    } catch (e) {
      if (e.freshSession && window.confirm(`${e.message}\n\nStart a fresh ${descriptor.label} session in the same workdir?`)) {
        await startFreshSession(e.freshSession);
        return;
      }
      addToast(`Resume failed: ${e.message}`, 'error');
    }
  }

  // Kills the CLI and resumes the same conversation in place (say, to pick up a CLI update).
  // An idle session restarts at once; one mid-turn or waiting on a question asks first.
  async function restartSession() {
    if (state.value.restarting) return;
    if (state.value.sessionState.status !== 'ready' && !window.confirm(`Restart ${descriptor.label} session ${descriptor.kind}-${id}? It is not idle, so the current turn will be interrupted.`)) return;
    dispatch({ type: 'restart_requested' });
    try {
      await api.post(`${descriptor.apiBase}/sessions/${id}/restart`);
      addToast('Session restarted', 'success');
    } catch (e) {
      addToast(e.stopped ? `The session was stopped but did not start again (${e.message}). Resume it to continue.` : `Restart failed: ${e.message}`, 'error');
    } finally {
      dispatch({ type: 'restart_settled' });
    }
    await loadContent(id, state.value.loadedLines);
  }

  async function openInTerminal() {
    const sessionName = state.value.sessionInfo.sessionName;
    if (state.value.sessionInfo.readOnly === true && state.value.sessionInfo.externalOwner === 'rust-monitor') return;
    const command = state.value.sessionInfo.attachCommand;
    if (!sessionName || !command || state.value.sessionInfo.source === 'bare-process') return;
    try {
      await api.post(`/tmux/sessions/${encodeURIComponent(sessionName)}/open`);
      addToast(`Opened Terminator for ${sessionName}`, 'success');
    } catch (e) {
      try {
        await copyText(command);
        addToast(`Could not launch terminal. Copied: ${command}`, 'warning');
      } catch {
        addToast(`Failed to open terminal: ${e.message}`, 'error');
      }
    }
  }

  async function copyAttachCommand() {
    const sessionName = state.value.sessionInfo.sessionName;
    const command = state.value.sessionInfo.attachCommand;
    if (!sessionName || !command || state.value.sessionInfo.source === 'bare-process') return;
    try {
      await copyText(command);
      addToast(`Copied: ${command}`, 'success');
    } catch (e) {
      addToast(`Failed to copy attach command: ${e.message}`, 'error');
    }
  }

  async function copySessionId() {
    try {
      await copyText(id);
      addToast(`Copied session ID ${id}`, 'success');
    } catch (e) {
      addToast(`Failed to copy session ID: ${e.message}`, 'error');
    }
  }

  async function attachImageFile(file) {
    if (!file?.type?.startsWith('image/')) return;
    dispatch({ type: 'image_attached', imageDataUrl: await loadImageDataUrl(file) });
  }

  async function handleImageFile(event) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    event.currentTarget.value = '';
    await attachImageFile(file);
  }

  async function handleDroppedFiles(files) {
    const file = (files || []).find((item) => item?.type?.startsWith('image/'));
    if (!file) return;
    await attachImageFile(file);
    addToast(`Dropped image ready to send to ${providerLabel}`, 'success');
  }

  async function sendImageToSession() {
    if (state.value.imageSending) return;
    if (!state.value.imageDraft.imageDataUrl) {
      addToast('Choose or paste an image first', 'error');
      return;
    }
    const raw = state.value.inputText;
    const caption = resolveQuickInserts(raw);
    if (caption === null) return;
    dispatch({ type: 'image_send_started' });
    try {
      const result = await api.post(`${descriptor.apiBase}/sessions/${id}/image`, {
        imageDataUrl: state.value.imageDraft.imageDataUrl,
        caption,
        source: 'ui',
        allowCompatibilityDowngrade: true,
      });
      dispatch({ type: 'image_sent' });
      addToast(`Sent image to ${descriptor.label} at ${result.imagePath}`, 'success');
    } catch (e) {
      addToast(`Failed to send image: ${e.message}`, 'error');
      dispatch({ type: 'image_send_failed' });
    }
  }

  function clearImageDraft() {
    dispatch({ type: 'image_cleared' });
  }

  const isRustManagedReadOnly = sessionInfo.readOnly === true && sessionInfo.externalOwner === 'rust-monitor';
  // The CLI's empty input box gives way to the composer below; its status lines become a strip.
  const pane = useMemo(() => claudeLayout(descriptor.kind, content || ''), [descriptor.kind, content]);
  const footer = isRustManagedReadOnly ? { text: pane, status: [] } : splitCliFooter(pane);
  const answering = !isRustManagedReadOnly && sessionState.status === 'blocked' && sessionState.capabilities?.canAnswerInteraction;
  const menu = answering ? pageMenu(sessionState.interaction, content) : null;
  const shownState = menu ? { ...sessionState, interaction: { ...sessionState.interaction, ...menu } } : sessionState;
  const activeThreads = agentThreads.value.filter(isActiveThread);
  const linkedThreads = linkedThreadsForSession(descriptor.kind, id, activeThreads);
  const quickInsertOptions = buildQuickInsertOptions({
    threads: activeThreads,
    linkedThreads,
    sessionsByKind: participantsState.sessions || {},
    currentSession: { kind: descriptor.kind, sessionId: id },
  });

  // Quick-insert chips hold only the target key; the watch prompt is built
  // from current thread state at send time, the way skills resolve on the
  // server just before the harness sees them. A chip whose thread or session
  // is gone blocks the send rather than silently shrinking the message.
  function resolveQuickInserts(text) {
    const { text: resolved, missing } = expandQuickTokens(text, (key) => {
      const option = quickInsertOptions.find((item) => item.key === key);
      if (!option) return '';
      return buildQuickInsertPrompt({
        option,
        activeThreads,
        currentThreadId: linkedThreads[0]?.id || '',
      });
    });
    if (missing.length) {
      addToast(`Quick insert no longer available: ${missing.map(quickTokenLabel).join(', ')}`, 'error');
      return null;
    }
    return resolved;
  }

  const follow = useFollowScroll(id, [transcriptRaw, transcriptRaw.status === 'ok' ? '' : content, sessionState.status], { hold: true });
  const displayName = sessionInfo.displayName || null;
  const threadTitle = linkedThreads.filter((thread) => !thread.metadata?.dm).map((thread) => thread.title).join(', ') || null;
  const fallbackTitle = sessionInfo.sessionName || `${descriptor.kind}-${id}`;
  const headerParts = [displayName, threadTitle].filter(Boolean);
  const headerTitle = headerParts.length ? headerParts.join(' / ') : fallbackTitle;
  const { previous, next } = findSessionNeighbors(siblings || siblingSessions, descriptor.kind, id);
  const { machine } = sessionInfo;
  // Only a tmux session here (one with an attach command) restarts; structured and remote ones do not.
  const canRestart = sessionState.status !== 'ended' && !isRustManagedReadOnly && !machine
    && Boolean(sessionInfo.attachCommand) && sessionInfo.source !== 'bare-process';
  const startLoop = () => route(`/loop-sessions?kind=${encodeURIComponent(descriptor.kind)}&session_id=${encodeURIComponent(id)}`);

  return h('div', { class: `claude-session-page${embedded ? ' agent-session-page-embedded' : ''}` },
    feed ? null : h('div', { class: 'claude-session-header' },
      h('div', { class: 'session-header-primary' },
        !embedded ? h('a', { href: '/agents', class: 'btn btn-icon', 'aria-label': 'Back to agents' }, '\u2190') : null,
        h('button', {
          class: 'btn btn-icon',
          type: 'button',
          disabled: !previous,
          onClick: () => onNavigate(previous),
          'aria-label': 'Previous agent',
          title: previous ? `Previous agent: ${previous.displayName || previous.name || previous.id}` : 'No previous agent',
        }, '\u2039'),
        h('button', {
          class: 'btn btn-icon',
          type: 'button',
          disabled: !next,
          onClick: () => onNavigate(next),
          'aria-label': 'Next agent',
          title: next ? `Next agent: ${next.displayName || next.name || next.id}` : 'No next agent',
        }, '\u203a'),
        h('span', { class: 'session-title', title: id }, headerTitle),
        isRustManagedReadOnly ? h('span', { class: 'badge badge-low' }, 'rust-managed / read-only') : null,
        h(MachineChip, { machine: sessionInfo.machine }),
        sessionInfo.codeMode ? h('span', { class: 'badge', title: 'Claude Code Mode (no Remote Control)' }, 'Code mode') : null,
        browser.value ? h('span', { class: 'badge' }, `Browser: ${browser.value}`) : null,
        sessionInfo.returnResults
          ? h('a', { class: 'badge', href: `/${sessionInfo.spawner.kind}/${sessionInfo.spawner.sessionId}` }, `Forwarding results to ${sessionInfo.spawner.sessionId}`)
          : null,
        sessionInfo.handoffFrom
          ? h('a', { class: 'badge', href: `/${sessionInfo.handoffFrom.kind}/${sessionInfo.handoffFrom.sessionId}` }, `Continued from ${sessionInfo.handoffFrom.sessionId}`)
          : null,
        sessionInfo.handoffTo
          ? h('a', { class: 'badge', href: `/${sessionInfo.handoffTo.kind}/${sessionInfo.handoffTo.sessionId}` }, `Handed off to ${sessionInfo.handoffTo.sessionId}`)
          : null,
      ),
      h('div', { class: 'session-header-actions' },
        // A remote session's pane lives on its worker; its own UI (and AUTH_TOKEN) attaches there.
        machine?.url
          ? h('a', { class: 'btn', href: `${machine.url}/${descriptor.kind}/${id}`, target: '_blank', rel: 'noopener noreferrer' }, `Open on ${machine.id}`)
          : null,
        sessionState.status === 'ended' && !isRustManagedReadOnly
          ? h('button', { class: 'btn btn-primary', onClick: resumeSession }, 'Resume')
          : null,
        // While the rendered view is on, its way back stays in view.
        renderedTranscript
          ? h('button', { class: 'btn btn-subtle', onClick: () => dispatch({ type: 'raw_terminal_selected' }) }, 'Raw Terminal')
          : null,
        // Session actions live behind one labelled menu, so the header is the title and one control.
        h('details', { class: 'more-menu' },
          // The visible label is the control's name (no aria-label), so "Actions" is what people and
          // voice control both find.
          h('summary', { class: 'btn' }, 'Actions \u25BE'),
          h('div', { class: 'more-menu-list', onClickCapture: closeMenuOnChoice },
            sessionState.status !== 'ended'
              ? h('button', { class: 'btn', onClick: startLoop }, 'Start loop')
              : null,
            h('button', {
              class: 'btn',
              'aria-pressed': String(renderedTranscript),
              onClick: showRenderedTranscript,
              title: 'Toggle a rendered Markdown and math view built from the model session log. Raw terminal content remains unchanged.',
            }, 'Rendered transcript'),
            !isRustManagedReadOnly && ['claude', 'codex', 'pi', 'agy'].includes(descriptor.kind)
              ? h('button', { class: 'btn', onClick: openHandoff, title: 'Start a new session on another provider or model from a brief of this one; this session stays as it is' }, 'Hand off…')
              : null,
            descriptor.kind === 'claude' && !isRustManagedReadOnly && !machine && sessionInfo.attachCommand
              ? h('button', { class: 'btn', onClick: makeChattable, title: 'Chat with this session from the Claude app (Code tab) via Remote Control; it keeps running here' }, 'Make chattable')
              : null,
            sessionInfo.spawner && !isRustManagedReadOnly && ['claude', 'codex', 'pi', 'agy'].includes(descriptor.kind)
              ? h('button', { class: 'btn', onClick: toggleReturnResults, title: 'Send the final message of each finished turn to the session that spawned this one; on uses extra context and tokens there' },
                sessionInfo.returnResults ? 'Stop forwarding' : 'Forward results…')
              : null,
            browser.value
              ? h('button', { class: 'btn', onClick: () => setBrowser(null) }, 'Stop browser')
              : sessionState.status !== 'ended' && !isRustManagedReadOnly && !machine
                ? BROWSER_CHOICES.map(([engine, label]) => h('button', { class: 'btn', onClick: () => setBrowser(engine), title: 'Let this session drive a browser; it is sent the command' }, `Enable ${label}`))
                : null,
            h('button', { class: 'btn', onClick: copySessionId }, 'Copy ID'),
            (!machine && sessionInfo.sessionName && sessionInfo.attachCommand && sessionInfo.source !== 'bare-process')
              ? h('button', { class: 'btn mobile-hidden', onClick: copyAttachCommand }, 'Copy Attach')
              : null,
            (!machine && sessionInfo.sessionName && sessionInfo.attachCommand && sessionInfo.source !== 'bare-process' && !isRustManagedReadOnly && tmuxCapabilities.canOpenTerminal)
              ? h('button', { class: 'btn mobile-hidden', onClick: openInTerminal }, 'Open In Terminator')
              : null,
            sessionState.status === 'ended' && !sessionInfo.canResume && !isRustManagedReadOnly
              ? h('button', { class: 'btn', onClick: () => startFreshSession() }, 'Start Fresh')
              : null,
            h('button', { class: 'btn', onClick: () => loadContent(id, state.value.loadedLines) }, 'Refresh'),
            canRestart
              ? h('button', { class: 'btn', onClick: restartSession, disabled: restarting, title: 'Kill the CLI and resume this conversation in place' }, restarting ? 'Restarting…' : 'Restart session')
              : null,
            !isRustManagedReadOnly ? h('button', { class: 'btn btn-danger', onClick: killSession }, 'Kill') : null,
          ),
        ),
      ),
    ),
    handoff ? h('dialog', {
      ref: handoffDialog, class: 'new-agent-dialog', 'aria-labelledby': 'handoff-title',
      onClose: () => dispatch({ type: 'handoff_closed' }),
    }, h('form', { class: 'card new-agent-form', onSubmit: submitHandoff },
      h('div', { class: 'card-header' },
        h('span', { class: 'card-title', id: 'handoff-title' }, 'Hand off to another model'),
        h('button', { class: 'btn', type: 'button', onClick: () => handoffDialog.current?.close() }, 'Cancel')),
      h('p', { class: 'new-agent-hint' }, `A new session starts in ${sessionInfo.workDir || 'the same workdir'} with a text-only brief of this one (first task, recent messages, git status). This session is left as it is.`),
      h('div', { class: 'new-agent-setup-grid' },
        h(ProviderModelFields, { catalog: modelCatalog, promptProfile: sessionInfo.promptProfile, value: handoff, onChange: (next) => dispatch({ type: 'handoff_changed', handoff: next }) })),
      h('div', { class: 'new-agent-footer' },
        h('button', { class: 'btn btn-primary', type: 'submit', disabled: handingOff }, handingOff ? 'Handing off…' : 'Hand off'),
        modelCatalogLoading ? h('span', { class: 'new-agent-hint' }, 'Loading models...') : null))) : null,
    sessionInfo.launchError
      ? h('div', { class: 'card', role: 'alert' },
        h('span', { class: 'badge badge-critical' }, 'Failed'),
        h('pre', { style: 'margin:6px 0 0; white-space:pre-wrap; max-height:30vh; overflow:auto' }, sessionInfo.launchError))
      : null,
    h('div', { class: 'session-body' },
      h('div', { class: 'session-pane' },
        renderedTranscript
          ? h('div', { class: 'rendered-transcript-wrap', style: 'flex:1; min-height:0; overflow:auto; overflow-anchor:none', ...follow },
            transcriptRaw.status === 'loading'
              ? h('div', { style: 'padding:12px; color:var(--text-muted); font-size:var(--fs-xs)' }, 'Loading session log...')
              : null,
            transcriptRaw.status === 'error'
              ? h('div', { style: 'padding:8px 12px; color:var(--text-muted); font-size:var(--fs-xs); border-bottom:1px solid rgba(255,255,255,0.08)' },
                `Session log unavailable (${transcriptRaw.error}).${feed ? '' : ' Falling back to terminal capture — the CLI strips LaTeX delimiters, so math may not render.'}`)
              : null,
            feed && transcriptRaw.status !== 'ok' ? null : h(RenderedTranscript, {
              content: transcriptRaw.status === 'ok'
                ? transcriptRaw.text
                : stripAnsi(footer.text).replace(/\r/g, ''),
              messages: transcriptRaw.status === 'ok' ? transcriptRaw.messages : null,
              start: transcriptRaw.start,
              feed,
              provider: descriptor.kind,
              onLoadEarlier: () => loadEarlierTranscript(id),
            }))
          : h(Terminal, {
            // Fold the menu only when the control bar below is showing these choices; otherwise drop the
            // CLI's empty input box, which the composer below stands in for.
            content: answering ? foldAnsweredMenu(pane, shownState.interaction) : footer.text,
            fullHeight: true,
            ansiColors: true,
            captureKeyboard: !isRustManagedReadOnly,
            // Embedded in the agents rail, stealing focus on every selection would
            // route the next keystroke into a live session. Click to type instead.
            autoFocusKeyboard: !isRustManagedReadOnly && !embedded,
            onTerminalKeyDown: handleTerminalKeyDown,
            hasMore: loadedLines < FULL_LINES,
            loadingMore: loadingMore,
            onLoadMore: loadMoreHistory,
            resetKey: id,
          }),
      ),
      // The coordinator panel that hosts a feed lists these itself.
      feed ? null : h(SessionDecisions, { kind: providerKind, id, promptShown: answering }),
    ),
    children,
    renderedTranscript || answering ? null : h(CliStatus, { lines: footer.status, onRestart: canRestart ? restartSession : null, restarting: restarting }),
    isRustManagedReadOnly
      ? h('div', { class: 'claude-control-bar', style: 'border-top:1px solid rgba(255,255,255,0.08); color:var(--text-muted); font-size:var(--fs-xs)' }, 'Rust-managed session. View only from Cadre.')
      : null,
    // The terminal shows what a choice approves; without it, the choices carry it.
    renderedTranscript && menu?.context ? h('pre', { class: 'approval-context' }, menu.context) : null,
    !isRustManagedReadOnly ? h(AgentControlBar, {
      provider: descriptor.kind,
      state: shownState,
      mode: descriptor.hasShiftTab ? permissionMode(content) : '',
      onApprove: descriptor.hasShiftTab ? sendShiftTab : undefined,
      onReject: sendEscape,
      onEscape: sendEscape,
      onDialogAnswer: sendDialogAnswer,
      onSendInput: sendInput,
      onScheduledSend: scheduledSend,
      onSlashCommand: descriptor.hasSlash ? sendSlashCommand : undefined,
      quickInsertOptions,
      onAttachImage: handleImageFile,
      onDropFiles: handleDroppedFiles,
      onClearImage: clearImageDraft,
      imageAttached: Boolean(imageDraft.imageDataUrl),
      imageSending: imageSending,
      // The preview rides inside the control bar so it stays pinned with the
      // composer instead of scrolling away from the message it belongs to.
      imagePreviewUrl: imageDraft.imageDataUrl,
      imageNote: `Attached. This compatibility transport will visibly disclose that it wrote a safe workspace reference for ${descriptor.label}.`,
      inputText,
      keys: feed ? null : h(TerminalKeys, { onKey: sendTerminalKey, tray: true }),
      answersOnly: Boolean(feed),
      voice: feed || machine ? null : { id: `${providerKind}:${id}`, ...sessionVoice(descriptor.apiBase, id), onText: sendInput },
    }) : null,
  );
}
