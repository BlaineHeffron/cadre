import { h } from 'preact';
import { html } from 'htm/preact';
import { signal } from '@preact/signals';
import { useMemo, useEffect, useRef, useState } from 'preact/hooks';
import { loginWithToken, logoutBrowserSession, isAuthenticated, addToast } from '../app/state.mjs';
import { api } from '../app/api.mjs';
import { connectWs, disconnectWs } from '../app/ws-client.mjs';
import { DEFAULT_PATIENCE_S, PATIENCE_KEY } from '../components/voice-mode.mjs';
import { isLowDataModeEnabled, setLowDataModeEnabled, connectionPrefersLowData } from '../app/network-profile.mjs';
import {
  requestPermission,
  isNotificationPermitted,
  isSoundEnabled,
  setSoundEnabled,
  isPushSubscribed,
  setPushEnabled,
} from '../app/notifications.mjs';
import {
  isApprovalOnlyEnabled,
  setApprovalOnlyEnabled,
  isBrowserNotificationsEnabled,
  setBrowserNotificationsEnabled,
} from '../app/notification-prefs.mjs';
import { encodeQr, qrSvgPath } from '../lib/qrcodegen.mjs';
import { ModelSelect, loadModelCatalog } from '../components/provider-model-picker.mjs';
import { MachinesCard } from '../components/machines.mjs';
import { SPEECH_VOICES } from '../lib/speech-voices.mjs';
import { MAX_SHORT_LIST, NAV_ITEMS, navShortList, saveNavShortList } from '../components/nav.mjs';

function makeSaveToken(inputToken) {
  return async function saveToken() {
    if (!inputToken.value.trim()) {
      addToast('Enter a token', 'warning');
      return;
    }
    try {
      await loginWithToken(inputToken.value.trim());
      inputToken.value = '';
      addToast('Signed in', 'success');
      connectWs();
    } catch (error) {
      addToast(error.message, 'error');
    }
  };
}

async function logout() {
  // Stop pushing private alerts to this device once it is signed out.
  await setPushEnabled(false).catch((error) => addToast(`Phone notifications still on: ${error.message}`, 'error'));
  disconnectWs();
  await logoutBrowserSession();
  addToast('Logged out', 'info');
}

// One on/off row: the label says what it controls, the switch shows its state.
function SettingSwitch({ label, hint = '', checked, disabled = false, onChange }) {
  return html`
    <label class="setting-switch">
      <span class="setting-switch-text">
        <span>${label}</span>
        ${hint ? html`<span class="setting-switch-hint">${hint}</span>` : null}
      </span>
      <input type="checkbox" role="switch" class="switch" checked=${checked} disabled=${disabled} onInput=${async (e) => {
        // Flips at once; a change that reports failure (false) flips back.
        const input = e.currentTarget;
        if (await onChange(input.checked) === false) input.checked = !input.checked;
      }} />
    </label>
  `;
}

// The theme choice lives in this browser; index.html applies it before first paint.
function ThemeSelect() {
  let choice = 'system';
  try { choice = localStorage.getItem('cadre_theme') || 'system'; } catch { /* storage may be blocked */ }
  function save(event) {
    try {
      if (event.currentTarget.value === 'system') localStorage.removeItem('cadre_theme');
      else localStorage.setItem('cadre_theme', event.currentTarget.value);
    } catch (error) {
      addToast(`Theme not saved: ${error.message}`, 'error');
    }
    window.applyCadreTheme();
  }
  return html`
    <label class="setting-switch">
      <span class="setting-switch-text">
        <span>Theme</span>
        <span class="setting-switch-hint">System follows this device's light or dark setting.</span>
      </span>
      <select class="input" style="width:auto" value=${choice} onChange=${save}>
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  `;
}

// The voice for voice mode and Telegram voice notes, saved on the server.
function SpeechVoiceCard({ prefs, save }) {
  const [loading, setLoading] = useState('');
  const player = useRef(null);
  const stop = () => { player.current?.close(); player.current = null; };
  useEffect(() => stop, []);

  async function preview({ id, label }) {
    stop();
    // Made during the tap: phones refuse audio that starts later.
    const context = new AudioContext();
    player.current = context;
    setLoading(id);
    try {
      const { audio } = await api.post('/audio/speech', { voice: id, text: `Hi, this is ${label}. I will read your replies aloud, like this.` });
      const source = context.createBufferSource();
      source.buffer = await context.decodeAudioData(await (await fetch(audio)).arrayBuffer());
      if (player.current !== context) return; // Another preview was asked for meanwhile.
      source.connect(context.destination);
      source.onended = () => { if (player.current === context) stop(); };
      source.start();
    } catch (error) {
      if (player.current === context) addToast(`Voice preview: ${error.message}`, 'error');
    } finally {
      setLoading((current) => (current === id ? '' : current));
    }
  }

  return html`
    <div class="card">
      <div class="card-header">
        <span class="card-title">Spoken Replies</span>
      </div>
      <p class="note" style="margin-bottom:8px">
        The voice for voice mode and Telegram voice notes. Speech is made on the Cadre machine.
      </p>
      <div role="radiogroup" aria-label="Voice" style="display:grid">
        ${SPEECH_VOICES.map((voice) => html`
          <div class="setting-switch" key=${voice.id}>
            <label class="voice-choice">
              <input type="radio" name="speech-voice" checked=${prefs.speechVoice === voice.id} disabled=${prefs.loading}
                onChange=${() => save({ speechVoice: voice.id })} />
              <span class="setting-switch-text">
                <span>${voice.label}</span>
                <span class="setting-switch-hint">${voice.note}</span>
              </span>
            </label>
            <button type="button" class="btn" aria-label=${`Preview ${voice.label}`} disabled=${loading === voice.id}
              onclick=${() => preview(voice)}>${loading === voice.id ? 'Loading…' : 'Preview'}</button>
          </div>
        `)}
      </div>
    </div>
  `;
}

// How long voice mode waits through a pause that sounds unfinished; kept in this browser.
function VoicePatienceSelect() {
  let choice = DEFAULT_PATIENCE_S;
  try { choice = Number(localStorage.getItem(PATIENCE_KEY)) || choice; } catch { /* storage may be blocked */ }
  function save(event) {
    try {
      localStorage.setItem(PATIENCE_KEY, event.currentTarget.value);
    } catch (error) {
      addToast(`Patience not saved: ${error.message}`, 'error');
    }
  }
  return html`
    <label class="setting-switch">
      <span class="setting-switch-text">
        <span>Patience</span>
        <span class="setting-switch-hint">How long voice mode waits for more. A sentence that sounds finished waits a little over half as long.</span>
      </span>
      <select class="input" style="width:auto" value=${String(choice)} onChange=${save}>
        ${[2, 4, 6, 10].map((seconds) => html`<option value=${String(seconds)}>${seconds} seconds</option>`)}
      </select>
    </label>
  `;
}

const IMPROVER_ID = 'sched_session_improve_daily';
const percent = (rate) => `${Math.round(rate * 100)}%`;

// Per rubric over merge days in the last week: graded count and pass rate.
function weeklyRubrics(trendDays = []) {
  const since = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
  const sums = {};
  for (const { day, rubrics } of trendDays.filter((item) => item.day >= since)) {
    for (const [rubric, { count, passRate }] of Object.entries(rubrics)) {
      const sum = (sums[rubric] ||= { count: 0, passed: 0 });
      sum.count += count;
      sum.passed += passRate * count;
    }
  }
  return Object.entries(sums).map(([rubric, sum]) => ({ rubric, count: sum.count, passRate: sum.passed / sum.count }));
}

// DeepSeek takes no prompt or MCP profile, so it can run neither the Personal agent nor upkeep.
const agentProviders = (catalog) => catalog.providers.filter((entry) => entry.id !== 'deepseek');

// A saved provider and model pair under jobProviders; no saved provider means `unset`.
function ProviderModelRow({ prefs, catalog, save, job, label, hint = '', unset, providers }) {
  const saved = prefs.jobProviders?.[job];
  const store = (entry) => save({ jobProviders: { [job]: entry } });
  const listed = !saved || providers.some((entry) => entry.id === saved.provider) ? providers
    : [...providers, prefs.providerCatalog?.find((entry) => entry.id === saved.provider) || { id: saved.provider, label: saved.provider }];
  return html`
    <div class="setting-switch">
      <span class="setting-switch-text">
        <span>${label}</span>
        ${hint ? html`<span class="setting-switch-hint">${hint}</span>` : null}
      </span>
      <span style="display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end; min-width:0">
        <select class="input" style="width:auto" aria-label=${`${label} provider`} value=${saved?.provider || ''} disabled=${prefs.loading} key=${listed.map((entry) => entry.id).join()}
          onChange=${(e) => store(e.currentTarget.value ? { provider: e.currentTarget.value, model: '' } : null)}>
          <option value="">${unset}</option>
          ${listed.map((entry) => html`<option value=${entry.id}>${entry.label}${entry.enabled === false ? ' (disabled)' : ''}</option>`)}
        </select>
        ${saved ? html`<${ModelSelect} catalog=${catalog} provider=${saved.provider} label=${`${label} model`} unset="Provider default" value=${saved.model}
          disabled=${prefs.loading} onChange=${(model) => store({ provider: saved.provider, model })} />` : null}
      </span>
    </div>
  `;
}

// Grading settings live in the provider preferences; the improver is the scheduled task the setup route registers.
function SessionGradingCard({ prefs, catalog, save }) {
  const improver = useMemo(() => signal(null), []);
  const rubrics = useMemo(() => signal([]), []);
  const recent = useMemo(() => signal([]), []);
  async function load() {
    try {
      const [scheduled, trend, ledger] = await Promise.all([
        api.get('/agents/scheduled'), api.get('/agents/github/ledger/trend'), api.get('/agents/github/ledger?limit=50'),
      ]);
      improver.value = scheduled.tasks?.find((task) => task.id === IMPROVER_ID) || null;
      rubrics.value = weeklyRubrics(trend.days);
      recent.value = (ledger.entries || []).filter((entry) => entry.gradedAt).slice(0, 5);
    } catch (error) {
      addToast(`Session grading error: ${error.message}`, 'error');
    }
  }
  useEffect(() => { load(); }, []);

  async function toggleImprover(on) {
    try {
      improver.value = on ? await api.post('/fleet/session-improve/setup') : await api.post(`/agents/scheduled/${IMPROVER_ID}/cancel`);
      addToast(on ? 'Daily improver on' : 'Daily improver off', 'success');
    } catch (error) {
      addToast(`Improver error: ${error.message}`, 'error');
      return false;
    }
  }
  async function runNow() {
    try {
      const { task, step } = await api.post('/fleet/session-improve/run-now');
      improver.value = task;
      addToast(step?.spawned ? 'Improver started' : 'No failing grades in the last 24 hours', 'info');
    } catch (error) {
      addToast(`Improver error: ${error.message}`, 'error');
    }
  }

  const defaults = prefs.graderDefaults || {};
  const improverOn = improver.value?.status === 'active';
  return html`
    <div class="card">
      <div class="card-header">
        <span class="card-title">Session Grading</span>
        <span class="badge ${(prefs.graderSampleRate ?? defaults.sampleRate) > 0 ? 'badge-success' : 'badge-low'}">
          ${percent(prefs.graderSampleRate ?? defaults.sampleRate ?? 0)} graded
        </span>
      </div>
      <p class="note" style="margin-bottom:8px">
        Grades a share of merged sessions. Saved values override the server's env defaults and apply from the next merge. Clear a field to use the env default.
      </p>
      <label class="setting-switch">
        <span class="setting-switch-text">
          <span>Sample rate</span>
          <span class="setting-switch-hint">0 to 1. Env default: ${defaults.sampleRate ?? 'unknown'}.</span>
        </span>
        <input type="number" class="input" style="width:96px" min="0" max="1" step="0.05" placeholder=${defaults.sampleRate ?? ''}
          value=${prefs.graderSampleRate ?? ''} disabled=${prefs.loading}
          onChange=${(e) => save({ graderSampleRate: e.currentTarget.value === '' ? null : Number(e.currentTarget.value) })} />
      </label>
      <label class="setting-switch">
        <span class="setting-switch-text">
          <span>Grader model</span>
          <span class="setting-switch-hint">Env default: ${defaults.model || 'unknown'}.</span>
        </span>
        <${ModelSelect} catalog=${catalog} provider="claude" label="Grader model" unset="Env default" value=${prefs.graderModel || ''} disabled=${prefs.loading}
          onChange=${(model) => save({ graderModel: model || null })} />
      </label>
      <${SettingSwitch} label="Daily improver"
        hint=${improverOn ? `Next run ${new Date(improver.value.nextRunAtEpochMs).toLocaleString()}.` : 'Turns each day\'s failing grades into fix PRs.'}
        checked=${improverOn} onChange=${toggleImprover} />
      ${improverOn ? html`<button class="btn" style="margin-bottom:8px" onclick=${runNow}>Run now</button>` : null}
      <div class="note" style="border-top:1px solid var(--border); padding-top:8px">
        <div style="margin-bottom:4px">Last 7 days</div>
        ${rubrics.value.length ? html`
          <table class="loop-table">
            <thead><tr><th>Rubric</th><th>Pass rate</th><th>Graded</th></tr></thead>
            <tbody>${rubrics.value.map((row) => html`<tr><td>${row.rubric}</td><td>${percent(row.passRate)}</td><td>${row.count}</td></tr>`)}</tbody>
          </table>
        ` : html`<div>No graded sessions.</div>`}
        ${recent.value.length ? html`
          <div style="margin:8px 0 4px">Recent grades</div>
          <table class="loop-table">
            <thead><tr><th>PR</th><th>Failing rubrics</th></tr></thead>
            <tbody>${recent.value.map((entry) => {
              const failing = Object.entries(entry.grade?.scores || {}).filter(([, item]) => item.pass === false).map(([rubric]) => rubric);
              return html`<tr><td>${entry.repo}#${entry.number}</td><td>${entry.grade ? (failing.join(', ') || 'none') : `grade error: ${entry.gradeError || 'unknown'}`}</td></tr>`;
            })}</tbody>
          </table>
        ` : null}
      </div>
    </div>
  `;
}

// One provider/model pair per job in the provider preferences; launches read it, so no restart is needed.
function JobProvidersCard({ prefs, catalog, save }) {
  const defaults = prefs.jobDefaults || {};
  const defaultModel = (provider) => prefs.providerCatalog?.find((entry) => entry.id === provider)?.defaultModel || 'provider default';
  return html`
    <div class="card">
      <div class="card-header"><span class="card-title">Job Providers</span></div>
      <p class="note" style="margin-bottom:8px">
        Provider and model for each scheduled job. A saved value overrides the env default from the next launch; a disabled provider runs on an enabled one, Claude first.
      </p>
      ${Object.keys(defaults).map((job) => {
        const fallback = defaults[job].provider ? `${defaults[job].provider} / ${defaults[job].model || defaultModel(defaults[job].provider)}` : 'inherited';
        return html`<${ProviderModelRow} prefs=${prefs} catalog=${catalog} save=${save} job=${job} label=${job}
          hint=${`Env default: ${fallback}.`} unset="Env default" providers=${catalog.providers} />`;
      })}
    </div>
  `;
}

const NOTES_UPKEEP_ID = 'sched_personal_agent_notes_daily';
const clockTime = (at) => `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;

// The scheduled task holds the switch and the time of day.
function NotesUpkeep({ prefs, catalog, save }) {
  const [task, setTask] = useState(null);
  useEffect(() => {
    api.get('/agents/scheduled').then((data) => setTask(data.tasks?.find((entry) => entry.id === NOTES_UPKEEP_ID) || null),
      (error) => addToast(`Notes upkeep: ${error.message}`, 'error'));
  }, []);
  const on = task?.status === 'active';
  const time = task?.metadata?.time || (task ? clockTime(new Date(task.nextRunAtEpochMs)) : '');
  async function store(enabled, at) {
    try {
      setTask(await api.put('/agents/scheduled/notes-upkeep', { enabled, ...(at ? { time: at } : {}) }));
      addToast('Notes upkeep saved', 'success');
    } catch (error) {
      addToast(`Notes upkeep: ${error.message}`, 'error');
      return false;
    }
  }
  return html`
    <${SettingSwitch} label="Daily notes upkeep"
      hint=${on ? `Next run ${new Date(task.nextRunAtEpochMs).toLocaleString()}.` : 'Folds the log into the notes and prunes stale files.'}
      checked=${on} onChange=${(enabled) => store(enabled, time)} />
    <label class="setting-switch">
      <span class="setting-switch-text"><span>Upkeep time</span></span>
      <input type="time" class="input" style="width:auto" value=${time} onChange=${(e) => e.currentTarget.value && store(on, e.currentTarget.value)} />
    </label>
    <${ProviderModelRow} prefs=${prefs} catalog=${catalog} save=${save} job="notesUpkeep" label="Upkeep" unset="Default" providers=${agentProviders(catalog)} />
  `;
}

function PersonalAgentCard({ prefs, catalog, save }) {
  const [draft, setDraft] = useState(null);
  const builtin = prefs.personalAgentPromptDefault || '';
  const value = draft ?? (prefs.personalAgentPrompt || builtin);
  const store = async (text) => {
    if (await save({ personalAgentPrompt: text.trim() === builtin ? '' : text }) !== false) setDraft(null);
  };
  return html`
    <div class="card">
      <div class="card-header"><span class="card-title">Personal Agent</span></div>
      <p class="note" style="margin-bottom:8px">
        Provider, model and system prompt for new Personal agent sessions. The rule to confirm merges, deploys and deletions is always added.
      </p>
      <${ProviderModelRow} prefs=${prefs} catalog=${catalog} save=${save} job="personalAgent" label="Personal agent" unset="Default" providers=${agentProviders(catalog)} />
      <textarea class="input" rows="12" style="width:100%; resize:vertical" aria-label="Personal agent system prompt"
        value=${value} disabled=${prefs.loading} onInput=${(e) => setDraft(e.currentTarget.value)}></textarea>
      <div style="display:flex; gap:8px; margin-top:8px">
        <button class="btn btn-primary" disabled=${draft === null} onclick=${() => store(draft)}>Save prompt</button>
        <button class="btn" disabled=${!prefs.personalAgentPrompt && draft === null} onclick=${() => store('')}>Reset to built-in</button>
      </div>
      <div style="border-top:1px solid var(--border); margin-top:8px; padding-top:8px">
        <${NotesUpkeep} prefs=${prefs} catalog=${catalog} save=${save} />
      </div>
    </div>
  `;
}

// The model a launch gets when none is named; saved per provider, read on every launch.
function DefaultModelsCard({ prefs, catalog, save }) {
  return html`
    <div class="card">
      <div class="card-header"><span class="card-title">Default Models</span></div>
      <p class="note" style="margin-bottom:8px">
        The model used when a session, task or job names none. Applies from the next launch.
      </p>
      ${catalog.providers.map(({ id: provider, label }) => {
        const entry = prefs.providerCatalog?.find((item) => item.id === provider);
        return html`
          <label class="setting-switch">
            <span class="setting-switch-text">
              <span>${label}</span>
              <span class="setting-switch-hint">In use: ${entry?.defaultModel || 'unknown'}.</span>
            </span>
            <${ModelSelect} catalog=${catalog} provider=${provider} label=${`${provider} default model`} unset="Catalog default"
              value=${prefs.defaultModels?.[provider] || ''} disabled=${prefs.loading} onChange=${(model) => save({ defaultModels: { [provider]: model || null } })} />
          </label>
        `;
      })}
    </div>
  `;
}

export function SettingsPage({ section }) {
  const inputToken = useMemo(() => signal(''), []);
  const pairing = useMemo(() => signal(null), []);
  const saveToken = useMemo(() => makeSaveToken(inputToken), []);
  const notifPermitted = useMemo(() => signal(isNotificationPermitted()), []);
  const browserOn = useMemo(() => signal(isBrowserNotificationsEnabled()), []);
  const soundOn = useMemo(() => signal(isSoundEnabled()), []);
  const pushOn = useMemo(() => signal(false), []);
  const approvalOnly = useMemo(() => signal(isApprovalOnlyEnabled()), []);
  const lowDataMode = useMemo(() => signal(isLowDataModeEnabled()), []);
  const connectionSaver = useMemo(() => signal(connectionPrefersLowData()), []);
  const agentProviders = useMemo(() => signal({
    loading: true,
    claudeEnabled: true,
    codexEnabled: true,
    deepseekEnabled: false,
    piEnabled: true,
    headroomEnabled: true,
    collabEnabled: true,
    availableSpawnTypes: ['claude', 'codex', 'pi', 'collab'],
    preferredSingleAgent: 'codex',
  }), []);
  const modelCatalog = useMemo(() => signal({ providers: [], models: {} }), []);
  const modelCatalogLoading = useMemo(() => signal(false), []);
  async function loadAgentProviderPreferences() {
    if (!isAuthenticated.value) {
      agentProviders.value = { ...agentProviders.value, loading: false };
      return;
    }
    try {
      const prefs = await api.get('/agent-provider-preferences');
      agentProviders.value = {
        loading: false,
        ...prefs,
      };
    } catch (error) {
      agentProviders.value = { ...agentProviders.value, loading: false };
      addToast(`Agent provider settings error: ${error.message}`, 'error');
    }
  }

  async function saveAgentProviderPreferences(next) {
    try {
      const prefs = await api.put('/agent-provider-preferences', next);
      agentProviders.value = {
        loading: false,
        ...prefs,
      };
      addToast('Agent provider settings updated', 'success');
    } catch (error) {
      addToast(`Agent provider settings error: ${error.message}`, 'error');
      return false;
    }
  }

  async function pairPhone() {
    try {
      const { code, expiresAt } = await api.post('/auth/pair');
      const url = `${window.location.origin}/#pair=${code}`;
      const modules = encodeQr(url);
      pairing.value = { url, expiresAt, size: modules.length, path: qrSvgPath(modules) };
    } catch (error) {
      addToast(`Pairing error: ${error.message}`, 'error');
    }
  }

  async function copyPairLink() {
    try {
      await navigator.clipboard.writeText(pairing.value.url);
      addToast('Pairing link copied', 'success');
    } catch {
      addToast('Copy failed; select the link and copy it manually', 'warning');
    }
  }

  async function enableNotifications() {
    const granted = await requestPermission();
    notifPermitted.value = granted;
    if (granted) {
      browserOn.value = true;
      setBrowserNotificationsEnabled(true);
      addToast('Notifications enabled', 'success');
    } else {
      addToast('Notification permission denied', 'warning');
    }
  }

  function toggleBrowser() {
    browserOn.value = !browserOn.value;
    setBrowserNotificationsEnabled(browserOn.value);
    addToast(browserOn.value ? 'Browser notifications enabled' : 'Browser notifications disabled', 'info');
  }

  async function togglePush() {
    try {
      await setPushEnabled(!pushOn.value);
      pushOn.value = !pushOn.value;
      notifPermitted.value = isNotificationPermitted();
      addToast(pushOn.value ? 'Phone notifications enabled' : 'Phone notifications disabled', 'success');
    } catch (error) {
      addToast(`Phone notifications: ${error.message}`, 'error');
      return false;
    }
  }

  function toggleSound() {
    soundOn.value = !soundOn.value;
    setSoundEnabled(soundOn.value);
    addToast(soundOn.value ? 'Sound enabled' : 'Sound disabled', 'info');
  }

  function toggleApprovalOnly() {
    approvalOnly.value = !approvalOnly.value;
    setApprovalOnlyEnabled(approvalOnly.value);
    addToast(approvalOnly.value ? 'Approval-only notifications enabled' : 'All attention notifications enabled', 'info');
  }

  function toggleLowDataMode() {
    lowDataMode.value = !lowDataMode.value;
    setLowDataModeEnabled(lowDataMode.value);
    disconnectWs();
    connectWs();
    addToast(lowDataMode.value ? 'Low data mode enabled' : 'Low data mode disabled', 'info');
  }

  useEffect(() => {
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!connection?.addEventListener) return undefined;
    const update = () => {
      connectionSaver.value = connectionPrefersLowData();
    };
    connection.addEventListener('change', update);
    return () => connection.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    isPushSubscribed().then((subscribed) => { pushOn.value = subscribed; }, () => {});
  }, []);

  useEffect(() => {
    loadAgentProviderPreferences();
  }, [isAuthenticated.value]);

  // Reloaded when a provider is switched on or off.
  useEffect(() => {
    if (isAuthenticated.value && !agentProviders.value.loading) loadModelCatalog(modelCatalog, modelCatalogLoading);
  }, [isAuthenticated.value, agentProviders.value.loading, agentProviders.value.availableProviders?.join()]);

  return html`
    <div class="page">
      <div class="settings-shell">
        <div class="settings-shell-head">
          <div>
            <h1 class="page-title" style="margin-bottom:4px">Settings</h1>
            <p style="color:var(--text-secondary)">System controls, auth, providers, notifications, and network behavior.</p>
          </div>
        </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Authentication</span>
          <span class="badge ${isAuthenticated.value ? 'badge-success' : 'badge-critical'}">
            ${isAuthenticated.value ? 'Authenticated' : 'Not authenticated'}
          </span>
        </div>

        ${isAuthenticated.value ? html`
          <div style="display:flex; gap:8px; flex-wrap:wrap">
            <button class="btn btn-primary" onclick=${pairPhone}>Pair phone</button>
            <button class="btn" onclick=${logout}>Logout</button>
          </div>
          ${pairing.value ? html`
            <div style="display:grid; gap:8px; justify-items:start; margin-top:12px">
              <svg viewBox="-4 -4 ${pairing.value.size + 8} ${pairing.value.size + 8}" width="220" height="220" role="img" aria-label="Pairing QR code" style="background:#fff; border-radius:8px">
                <path d=${pairing.value.path} fill="#000" shape-rendering="crispEdges" />
              </svg>
              <div style="display:flex; gap:8px; width:100%">
                <input readonly value=${pairing.value.url} onFocus=${e => e.target.select()} aria-label="Pairing link"
                  style="flex:1; min-width:0; padding:8px; background:var(--bg-input); border:1px solid var(--border); border-radius:var(--radius); color:var(--text-primary)" />
                <button class="btn" onclick=${copyPairLink}>Copy</button>
              </div>
              <div class="goals-inline-note">
                Scan with your phone camera to sign it in. Single use; expires at ${new Date(pairing.value.expiresAt).toLocaleTimeString()}.
                ${/^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname) ? ' This page is on a loopback address your phone cannot reach; open Cadre at its Tailscale Serve URL and pair from there.' : ''}
              </div>
            </div>
          ` : null}
        ` : html`
          <div style="display:flex; gap:8px">
            <input
              type="password"
              placeholder="Enter bearer token"
              value=${inputToken.value}
              onInput=${e => { inputToken.value = e.target.value; }}
              onKeyDown=${e => { if (e.key === 'Enter') saveToken(); }}
              style="flex:1; padding:8px; background:var(--bg-input); border:1px solid var(--border); border-radius:var(--radius); color:var(--text-primary)"
            />
            <button class="btn btn-primary" onclick=${saveToken}>Save</button>
          </div>
        `}
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Appearance</span>
        </div>
        <${ThemeSelect} />
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Voice mode</span>
        </div>
        <${VoicePatienceSelect} />
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Top Bar</span>
          <button class="btn" onclick=${() => saveNavShortList()}>Reset to default</button>
        </div>
        <p class="note" style="margin-bottom:8px">
          Up to ${MAX_SHORT_LIST} pages shown in the bar, in the order you turn them on; the rest are under More. Phones show only Agents, Queue and Capture in the bar. Saved in this browser.
        </p>
        <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); column-gap:24px">
          ${NAV_ITEMS.map(({ label, path }) => html`
            <${SettingSwitch} label=${label} checked=${navShortList.value.includes(path)}
              disabled=${navShortList.value.length >= MAX_SHORT_LIST && !navShortList.value.includes(path)}
              onChange=${(on) => saveNavShortList(on ? [...navShortList.value, path] : navShortList.value.filter((item) => item !== path))} />
          `)}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Agent Providers</span>
          <span class="badge ${agentProviders.value.collabEnabled ? 'badge-success' : 'badge-warning'}">
            ${agentProviders.value.availableSpawnTypes?.join(', ') || 'none'}
          </span>
        </div>
        <p class="note" style="margin-bottom:8px">
          Toggle which agent backends are available for generated tasks and review workflows. Disabled providers are removed from the UI and the server falls back automatically.
        </p>
        <div style="display:grid">
          <${SettingSwitch} label="Enable Claude-backed workflows" checked=${agentProviders.value.claudeEnabled} disabled=${agentProviders.value.loading} onChange=${(claudeEnabled) => saveAgentProviderPreferences({ claudeEnabled })} />
          <${SettingSwitch} label="Code mode for new Claude terminal sessions" hint="Experimental. Turns off Remote Control for those sessions; a spawn can override it." checked=${agentProviders.value.claudeCodeMode === true} disabled=${agentProviders.value.loading} onChange=${(claudeCodeMode) => saveAgentProviderPreferences({ claudeCodeMode })} />
          <${SettingSwitch} label="Enable Codex-backed workflows" checked=${agentProviders.value.codexEnabled} disabled=${agentProviders.value.loading} onChange=${(codexEnabled) => saveAgentProviderPreferences({ codexEnabled })} />
          <${SettingSwitch} label="Enable DeepSeek Harness (ACP)" checked=${agentProviders.value.deepseekEnabled} disabled=${agentProviders.value.loading} onChange=${(deepseekEnabled) => saveAgentProviderPreferences({ deepseekEnabled })} />
          <${SettingSwitch} label="Enable Pi-backed providers" checked=${agentProviders.value.piEnabled} disabled=${agentProviders.value.loading} onChange=${(piEnabled) => saveAgentProviderPreferences({ piEnabled })} />
          <${SettingSwitch} label="Enable Headroom context compression" checked=${agentProviders.value.headroomEnabled !== false} disabled=${agentProviders.value.loading} onChange=${(headroomEnabled) => saveAgentProviderPreferences({ headroomEnabled })} />
          <div class="note">
            Uses the local Headroom proxy for all providers. Applies to new sessions and resumed processes;
            running sessions keep their current connection. Turn off to connect directly.
          </div>
        </div>
        <div class="note" style="margin-top:10px">
          Preferred single-agent fallback: ${agentProviders.value.preferredSingleAgent || 'unknown'}<br />
          Collaboration available: ${agentProviders.value.collabEnabled ? 'yes' : 'no'}
        </div>
      </div>

      ${isAuthenticated.value ? html`<${MachinesCard} />` : null}
      ${isAuthenticated.value ? html`<${SpeechVoiceCard} prefs=${agentProviders.value} save=${saveAgentProviderPreferences} />` : null}
      ${isAuthenticated.value ? html`<${PersonalAgentCard} catalog=${modelCatalog.value} prefs=${agentProviders.value} save=${saveAgentProviderPreferences} />` : null}
      ${isAuthenticated.value ? html`<${DefaultModelsCard} catalog=${modelCatalog.value} prefs=${agentProviders.value} save=${saveAgentProviderPreferences} />` : null}
      ${isAuthenticated.value ? html`<${SessionGradingCard} catalog=${modelCatalog.value} prefs=${agentProviders.value} save=${saveAgentProviderPreferences} />` : null}
      ${isAuthenticated.value ? html`<${JobProvidersCard} catalog=${modelCatalog.value} prefs=${agentProviders.value} save=${saveAgentProviderPreferences} />` : null}

      <div class="card">
        <div class="card-header">
          <span class="card-title">Notifications</span>
          <span class="badge ${notifPermitted.value && browserOn.value ? 'badge-success' : 'badge-low'}">
            ${notifPermitted.value && browserOn.value ? 'Enabled' : 'Disabled'}
          </span>
        </div>
        <p class="note" style="margin-bottom:8px">
          Get notified when agent sessions need your input.
        </p>
        ${!notifPermitted.value ? html`
          <button class="btn btn-primary" style="margin-bottom:8px" onclick=${enableNotifications}>Enable Notifications</button>
        ` : html`
          <${SettingSwitch} label="Browser notifications" hint="Alert in this browser when a session needs you." checked=${browserOn.value} onChange=${toggleBrowser} />
        `}
        <${SettingSwitch} label="Phone notifications" hint="Push to paired phones." checked=${pushOn.value} onChange=${togglePush} />
        <${SettingSwitch} label="Sound" hint="Play a sound with each alert." checked=${soundOn.value} onChange=${toggleSound} />
        <${SettingSwitch} label="Approval prompts only" hint="Skip alerts for sessions that are just idle." checked=${approvalOnly.value} onChange=${toggleApprovalOnly} />
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Network</span>
          <span class="badge ${lowDataMode.value || connectionSaver.value ? 'badge-warning' : 'badge-low'}">
            ${lowDataMode.value ? 'Low Data On' : (connectionSaver.value ? 'Network Saver' : 'Normal')}
          </span>
        </div>
        <p class="note" style="margin-bottom:8px">
          Low data mode slows background refreshes and pauses live WebSocket updates when the tab is hidden. This is most useful on mobile data.
        </p>
        <${SettingSwitch}
          label="Low data mode"
          hint=${connectionSaver.value ? 'Browser connection saver is also active.' : ''}
          checked=${lowDataMode.value}
          onChange=${toggleLowDataMode} />
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">About</span>
        </div>
        <p style="font-size:var(--fs-sm); color:var(--text-secondary)">
          Cadre — Self-hosted control plane for running, coordinating and monitoring coding-agent sessions.
        </p>
        <p class="note" style="margin-top:4px">
          Preact + HTM • Fastify • WebSocket
        </p>
      </div>
      </div>
    </div>
  `;
}
