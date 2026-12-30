// Every state transition of the agent session detail page, as a pure reduce(state, action).
// The page owns fetches, sockets and toasts and dispatches what happened; nothing here does I/O.

export const INITIAL_LINES = 200;
export const FULL_LINES = 2000;

const UNKNOWN_SESSION_STATE = {
  status: 'unknown',
  reason: 'Awaiting session state',
  revision: 0,
  capabilities: {
    canQueueMessage: false,
    canSendNow: false,
    canAnswerInteraction: false,
    canInterrupt: false,
    sendMessage: false,
  },
  interaction: { kind: 'none', detail: '', options: [], fingerprint: '' },
};
const DEFAULT_TMUX_CAPABILITIES = { canOpenTerminal: false, preferredTerminal: 'terminator' };
const emptySessionInfo = (providerKind) => ({ sessionName: '', displayName: '', source: '', provider: providerKind, runtime: providerKind });

// Fields a session switch resets; the rest (restarting, handoff, ...) carry over. The draft is the new session's own.
const sessionReset = (providerKind) => ({
  content: '',
  sessionState: UNKNOWN_SESSION_STATE,
  sessionInfo: emptySessionInfo(providerKind),
  loadedLines: INITIAL_LINES,
  imageDraft: { imageDataUrl: '' },
  imageSending: false,
  renderedTranscript: false,
  transcriptRaw: { status: 'idle', text: '', error: '' },
});

export function initialState(providerKind) {
  return {
    ...sessionReset(providerKind),
    // Bumped by every content write; an HTTP response captured at an older revision is stale.
    contentRevision: 0,
    loading: false,
    loadingMore: false,
    restarting: false,
    inputText: '',
    tmuxCapabilities: DEFAULT_TMUX_CAPABILITIES,
    participantsState: { sessions: {} },
    siblingSessions: [],
    // Hand off…: the target { provider, model, thinkingLevel } while its dialog is open.
    handoff: null,
    handingOff: false,
    modelCatalog: { providers: [], models: {} },
    modelCatalogLoading: false,
  };
}

function sessionInfoFrom(data, kind) {
  return {
    sessionName: data.sessionName || '',
    displayName: data.displayName || '',
    source: data.source || '',
    provider: data.provider || kind,
    runtime: data.runtime || kind,
    workDir: data.workDir || '',
    model: data.model || '',
    promptProfile: data.promptProfile || '',
    thinkingLevel: data.thinkingLevel || '',
    attachCommand: data.attachCommand || '',
    readOnly: data.readOnly === true,
    externalOwner: data.externalOwner || null,
    canResume: data.canResume === true,
    resumeBlockedReason: data.resumeBlockedReason || '',
    machine: data.machine || null,
    handoffFrom: data.handoffFrom || null,
    handoffTo: data.handoffTo || null,
    spawner: data.spawner || null,
    returnResults: data.returnResults === true,
    launchError: data.launchError || '',
    codeMode: data.codeMode === true,
  };
}

function withContent(state, data) {
  return {
    ...state,
    contentRevision: state.contentRevision + 1,
    content: data.content,
    ...(data.state ? { sessionState: data.state } : {}),
  };
}

export function reduce(state, action) {
  switch (action.type) {
    case 'session_opened':
      return { ...state, ...sessionReset(action.providerKind), inputText: action.inputText ?? '', contentRevision: state.contentRevision + 1 };
    case 'content_requested':
      return { ...state, loading: true };
    case 'content_loaded': {
      // Session info always lands; content only if no newer content arrived while the request was out.
      const fresh = action.requestRevision === state.contentRevision;
      const next = fresh
        ? { ...withContent(state, action.data), loadedLines: action.data.lines || action.lines || INITIAL_LINES }
        : state;
      return { ...next, sessionInfo: sessionInfoFrom(action.data, action.kind), loading: false };
    }
    case 'content_load_failed':
      return { ...state, loading: false };
    case 'content_pushed':
      return withContent(state, action.data);
    case 'history_requested':
      return { ...state, loadingMore: true };
    case 'history_loaded':
      return { ...state, content: action.data.content, loadedLines: FULL_LINES, loadingMore: false };
    case 'history_load_failed':
      return { ...state, loadingMore: false };
    case 'participants_loaded':
      return { ...state, participantsState: action.participants || { sessions: {} } };
    case 'tmux_capabilities_loaded':
      return { ...state, tmuxCapabilities: action.capabilities };
    case 'tmux_capabilities_failed':
      return { ...state, tmuxCapabilities: DEFAULT_TMUX_CAPABILITIES };
    case 'siblings_loaded':
      return { ...state, siblingSessions: action.sessions };
    case 'siblings_failed':
      return { ...state, siblingSessions: [] };
    case 'draft_edited':
      return { ...state, inputText: action.text };
    case 'message_submitted':
      return { ...state, inputText: '' };
    case 'message_send_failed':
      // Put the sent text back in front of anything typed since.
      return { ...state, inputText: state.inputText ? `${action.raw}${state.inputText}` : action.raw };
    case 'image_attached':
      return { ...state, imageDraft: { ...state.imageDraft, imageDataUrl: action.imageDataUrl } };
    case 'image_cleared':
      return { ...state, imageDraft: { imageDataUrl: '' } };
    case 'image_send_started':
      return { ...state, imageSending: true };
    case 'image_sent':
      return { ...state, imageDraft: { imageDataUrl: '' }, inputText: '', imageSending: false };
    case 'image_send_failed':
      return { ...state, imageSending: false };
    case 'restart_requested':
      return { ...state, restarting: true };
    case 'restart_settled':
      return { ...state, restarting: false };
    case 'rendered_view_toggled':
      return { ...state, renderedTranscript: !state.renderedTranscript };
    case 'raw_terminal_selected':
      return { ...state, renderedTranscript: false };
    case 'transcript_requested':
      return { ...state, transcriptRaw: { status: 'loading', text: '', error: '' } };
    case 'transcript_loaded': {
      const text = String(action.data?.text || '');
      return {
        ...state,
        transcriptRaw: text
          ? { status: 'ok', text, error: '', messages: action.data.messages || null, start: action.data.start || 0 }
          : { status: 'error', text: '', error: 'session log held no conversation text' },
      };
    }
    case 'transcript_failed':
      return { ...state, transcriptRaw: { status: 'error', text: '', error: action.error?.message || 'request failed' } };
    case 'earlier_transcript_loaded': {
      // A reload or toggle since the request replaced the transcript the page asked to extend.
      const current = action.transcript;
      if (state.transcriptRaw !== current) return state;
      return { ...state, transcriptRaw: { ...current, messages: [...(action.data.messages || []), ...current.messages], start: action.data.start || 0 } };
    }
    case 'handoff_opened':
    case 'handoff_changed':
      return { ...state, handoff: action.handoff };
    case 'handoff_closed':
      return { ...state, handoff: null };
    case 'handoff_submitted':
      return { ...state, handingOff: true };
    case 'handoff_settled':
      return { ...state, handingOff: false };
    case 'model_catalog_requested':
      return { ...state, modelCatalogLoading: true };
    case 'model_catalog_loaded':
      return { ...state, modelCatalog: action.catalog };
    case 'model_catalog_settled':
      return { ...state, modelCatalogLoading: false };
    default:
      throw new Error(`Unknown agent session detail action: ${action.type}`);
  }
}
