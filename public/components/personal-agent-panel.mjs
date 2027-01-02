import { html } from 'htm/preact';
import { useEffect, useState } from 'preact/hooks';
import { route } from 'preact-router';
import { api } from '../app/api.mjs';
import { addToast, sessionStoreForKind } from '../app/state.mjs';
import { providerDescriptor } from '../app/providers.mjs';
import { loadUnifiedAgentSessions, sessionCreatedAt } from '../app/agent-session-nav.mjs';
import { launchPersonalAgent } from '../pages/agents.mjs';
import { BUSY, sessionVoice, VoiceMode } from './voice-mode.mjs';

const GRANT_POLL_MS = 5000;

const LABELS = {
  off: 'Not running',
  idle: 'Idle',
  listening: 'Listening',
  speaking: 'Speaking',
  working: 'Working',
  blocked: 'Needs your answer',
  problem: 'Microphone problem',
  unknown: 'State unknown',
};

// The newest live Personal agent session, from the pushed session lists. Any launch may name the profile, so only one
// the server granted counts.
function usePersonalAgentSession() {
  const candidates = ['claude', 'codex', 'pi', 'agy']
    .flatMap((kind) => sessionStoreForKind(kind).value.map((session) => ({ ...session, kind })))
    .filter((session) => session.promptProfile === 'personal-agent' && !session.sessionEnded)
    .sort((a, b) => sessionCreatedAt(b) - sessionCreatedAt(a));
  const [granted, setGranted] = useState('');
  const ids = candidates.map((session) => `${session.kind}:${session.id}`).join();
  useEffect(() => {
    if (!ids) return undefined;
    // A grant can follow the listing, and a server restart drops it, with no change to the list: keep asking. A failed
    // request leaves the last answer until the next one.
    const load = () => api.get('/agents/personal')
      .then((data) => setGranted((data.sessions || []).map((entry) => `${entry.kind}:${entry.sessionId}`).join()), () => {});
    load();
    const timer = setInterval(load, GRANT_POLL_MS);
    return () => clearInterval(timer);
  }, [ids]);
  return candidates.find((session) => granted.split(',').includes(`${session.kind}:${session.id}`));
}

// Voice mode, while on, knows more than the session status does.
function phaseOf(session, voice) {
  if (!session) return 'off';
  const status = session.state?.status;
  if (voice?.problem) return 'problem';
  if (voice?.speaking) return 'speaking';
  if (voice?.hearing || voice?.waiting) return 'listening';
  if (status === 'blocked') return 'blocked';
  if (voice?.starting || voice?.transcribing || status === 'starting' || BUSY.includes(status)) return 'working';
  if (voice) return voice.silent ? 'problem' : 'listening';
  return status === 'ready' ? 'idle' : 'unknown';
}

export function PersonalAgentPanel() {
  const session = usePersonalAgentSession();
  // Keyed, so voice mode chosen for one session never carries to another.
  return html`<${SessionPanel} key=${session?.id || ''} session=${session} />`;
}

function SessionPanel({ session }) {
  const [starting, setStarting] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [activity, setActivity] = useState({});
  const phase = phaseOf(session, voiceOn ? activity : null);
  const apiBase = session ? providerDescriptor(session.kind).apiBase : '';

  async function start() {
    setStarting(true);
    try {
      await launchPersonalAgent();
      await loadUnifiedAgentSessions();
    } catch (error) {
      addToast(`Personal agent did not start: ${error.message}`, 'error');
    } finally {
      setStarting(false);
    }
  }

  async function send(text) {
    try {
      // Queued, so speech never answers a question on screen.
      await api.post(`${apiBase}/sessions/${session.id}/input`, { text, enter: true, source: 'ui', queue: true });
    } catch (error) {
      addToast(`Failed: ${error.message}`, 'error');
    }
  }

  return html`
    <div class="personal-agent">
      <div class="agent-orb" data-state=${phase} role="img" aria-label=${`Personal agent: ${LABELS[phase]}`}>
        <i></i><i></i><i></i>
        <span class="agent-orb-core"><b></b><b></b><b></b><b></b><b></b></span>
      </div>
      <div class="personal-agent-body">
        <div class="personal-agent-state">${LABELS[phase]}</div>
        <div class="dashboard-row-actions">
          ${session ? html`
            <button class="btn btn-primary" onclick=${() => route(`/${session.kind}/${session.id}`)}>Open</button>
            ${voiceOn || !navigator.mediaDevices ? null : html`
              <button class="btn" disabled=${session.state?.capabilities?.canQueueMessage !== true}
                onclick=${() => { setActivity({ starting: true }); setVoiceOn(true); }}>Voice mode</button>
            `}
          ` : null}
          <button class=${session ? 'btn btn-subtle' : 'btn btn-primary'} disabled=${starting} onclick=${start}>
            ${starting ? 'Starting…' : session ? 'New conversation' : 'Start Personal agent'}
          </button>
        </div>
        ${voiceOn ? html`
          <${VoiceMode} status=${session.state?.status} ...${sessionVoice(apiBase, session.id)}
            onText=${send} onActivity=${setActivity} onEnd=${() => setVoiceOn(false)} />
        ` : null}
      </div>
    </div>
  `;
}
