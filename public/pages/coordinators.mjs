import { h } from 'preact';
import { html } from 'htm/preact';
import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { route } from 'preact-router';
import { api } from '../app/api.mjs';
import { sessionTitle } from '../app/agent-bus-ui.mjs';
import { isKnownAgentProvider } from '../app/providers.mjs';
import { isEditableTarget } from '../app/terminal-input.mjs';
import { QueueAnswer, QueueQuestion } from '../components/queue-item.mjs';
import { RoomView } from '../components/room-view.mjs';
import { StatusBadge, projectLabel, sessionDetail } from '../components/session-card.mjs';
import { EmptyState, ErrorState, LoadingState } from '../components/page-state.mjs';
import { feedMessages, feedText } from '../lib/feed-text.mjs';
import { age, agentLabel } from './agent-collab/format.mjs';
import { AgentSessionDetailPage } from './agent-session-detail.mjs';

const keyOf = (coordinator) => `${coordinator.kind}:${coordinator.id}`;
const rowHref = (key) => `/coordinators?open=${encodeURIComponent(key)}#coordinator-detail`;
const GROUPS = ['Needs you', 'Active', 'Idle', 'Ended'];
const BUSY = ['starting', 'thinking', 'working', 'awaiting_response'];
// A room is as blocked or busy as the sessions in it; an open room or child can also sit idle.
const hasStatus = ({ state, participants = [] }, statuses) => [state, ...participants.map((ref) => ref.state)].some((status) => statuses.includes(status));
const isBusy = (item) => hasStatus(item, BUSY);
const isBlocked = (item) => hasStatus(item, ['blocked']);

function groupOf({ state, waiting, now }) {
  const work = [{ state: state?.status }, ...now];
  if (waiting.length || work.some(isBlocked)) return 'Needs you';
  if (work.some(isBusy)) return 'Active';
  return state?.status === 'ended' && !now.length ? 'Ended' : 'Idle';
}

// When this browser last showed each coordinator's feed; one it has never listed starts out read.
const SEEN_KEY = 'cadre_coordinators_seen';
function loadSeen() {
  try { return JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch { return {}; }
}
const seen = signal(loadSeen());
function markSeen(times) {
  seen.value = { ...seen.value, ...times };
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen.value)); } catch { /* Device storage may be unavailable. */ }
}
const feedTime = ({ feedUpdatedAt }) => Number(feedUpdatedAt) || Date.parse(feedUpdatedAt) || 0;

// One line on what the coordinator needs or is doing, from the most to the least urgent record.
function headline(coordinator) {
  const { state, waiting, now, done, brief } = coordinator;
  const blocked = now.find(isBlocked);
  const current = now.find(isBusy) || now[0];
  return waiting[0]?.title || sessionDetail(coordinator) || (blocked && `Blocked: ${blocked.task || blocked.title}`)
    || current?.task || current?.title || brief?.text
    || (BUSY.includes(state?.status) ? 'Working without child sessions or rooms' : '')
    || (done[0] ? `Recently finished: ${done[0].task || done[0].title}` : 'Nothing in the last 48h');
}

function CoordinatorRow({ coordinator, selected }) {
  const { waiting, now, done } = coordinator;
  const blocked = now.filter(isBlocked).length;
  const key = keyOf(coordinator);
  return html`<a id=${key} class="coordinator-row" href=${rowHref(key)} aria-current=${selected ? 'true' : undefined}>
    <span class="coordinator-name">${!selected && feedTime(coordinator) > seen.value[key] ? html`<span class="unread-dot" role="img" aria-label="New activity" title="New activity"></span>` : null}${sessionTitle(coordinator, coordinator.kind)}</span>
    <${StatusBadge} status=${coordinator.state?.status} />
    <span class="coordinator-headline">${headline(coordinator)}</span>
    <span class="coordinator-project fleet-meta">${projectLabel(coordinator.workDir) || 'No project'} · ${coordinator.model || coordinator.provider || coordinator.kind}</span>
    <span class="coordinator-counts fleet-meta">
      ${waiting.length ? html`<strong>${waiting.length} waiting</strong>` : null}
      ${blocked ? html`<strong>${blocked} blocked</strong>` : null}
      ${now.length ? html`<span>${now.length} open</span>` : null}
      ${done.length ? html`<span>${done.length} done</span>` : null}
    </span>
  </a>`;
}

const TILE_MESSAGES = 3;

// A child session or room as its shared room tile, reread whenever the page refreshes.
function ActivityTile({ item }) {
  const { type, kind, id, title, task, href, latestActivity: latest } = item;
  const participants = (item.participants || [item]).map((ref) => ({ kind: ref.kind, sessionId: ref.id, displayName: ref.name || ref.title, model: ref.model, state: { status: ref.state } }));
  const [messages, setMessages] = useState(latest ? [{ id: 'latest', from: latest.from || participants[0], body: latest.text, createdAt: latest.updatedAt }] : null);
  useEffect(() => {
    let current = true;
    const load = type === 'room'
      ? api.get(`/agent-bus/threads/${encodeURIComponent(id)}?messageLimit=${TILE_MESSAGES}&deliveryLimit=1`)
        .then((thread) => thread.messages.map((message) => ({ ...message, body: feedText(message.body) })))
      : api.get(`/${kind}/sessions/${encodeURIComponent(id)}/transcript?limit=20`)
        .then((page) => feedMessages(page.messages).filter((message) => message.role === 'assistant')
          .map((message, index) => ({ id: message.timestamp || index, from: participants[0], body: message.text, createdAt: message.timestamp })));
    load.then((next) => next.slice(-TILE_MESSAGES), () => null).then((next) => { if (current) setMessages((shown) => next || shown || []); });
    return () => { current = false; };
  }, [item]);
  return html`<${RoomView} id=${id} title=${task || title} href=${href} participants=${participants} messages=${messages} clipped />`;
}

function DoneItem({ item }) {
  const { latestActivity: latest } = item;
  return html`<li>
    <a href=${item.href}>${item.task || item.title || item.id}</a>
    <span class="coordinator-line note">${latest?.text || item.state}</span>
    <span class="fleet-meta">${age(latest?.updatedAt || item.updatedAt)}</span>
  </li>`;
}

function Note({ title, note }) {
  return note ? html`<section><h3>${title} <span class="fleet-meta">${age(note.updatedAt)}</span></h3><p style="white-space:pre-wrap">${note.text}</p></section>` : null;
}

// Names and links whoever delivered a message into a coordinator's feed.
function senderIn(work, { from, room }) {
  const agent = work.flatMap((item) => [item, ...(item.participants || [])]).find((ref) => ref.kind === from.kind && ref.id === from.sessionId);
  const owner = work.find((item) => item.type === 'room' && item.id === room);
  return {
    label: [agent?.name || agent?.title || agentLabel(from), owner?.title].filter(Boolean).join(' · '),
    href: owner?.href || (isKnownAgentProvider(from.kind) ? `/${from.kind}/${encodeURIComponent(from.sessionId)}` : null),
  };
}

function CoordinatorDetail({ coordinator, refresh }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [fold, setFold] = useState('');
  // A ref-like guard closes the gap before Preact commits the disabled button.
  const pending = useRef(false);
  async function act(action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      await api.post(`/coordinators/${encodeURIComponent(coordinator.kind)}/${encodeURIComponent(coordinator.id)}/${action}`, {});
      if (action === 'ask-update') setNotice('Update requested. The brief appears here when the coordinator replies.');
      await refresh();
      setFold('Brief');
    } catch (err) {
      setError(err.message || 'Unable to complete request.');
    } finally {
      pending.current = false;
      setBusy('');
    }
  }
  const { now, done, brief, summary } = coordinator;
  // The composer already shows the answers to a prompt the session is stopped on.
  const waiting = coordinator.waiting.filter((item) => !(item.prompt && coordinator.state?.status === 'blocked'));
  const title = sessionTitle(coordinator, coordinator.kind);
  const folds = [
    ['Children and rooms', now.length, () => html`<div class="room-tiles">${now.toSorted((a, b) => isBlocked(b) - isBlocked(a)).map((item) => html`<${ActivityTile} key=${`${item.type}:${item.id}`} item=${item} />`)}</div>`],
    ['Done (48h)', done.length, () => html`<ul class="coordinator-items">${done.map((item) => html`<${DoneItem} key=${`${item.type}:${item.id}`} item=${item} />`)}</ul>`],
    ['Brief', Boolean(brief || summary), () => html`<${Note} title="Brief" note=${brief} /><${Note} title="Summary" note=${summary} />`],
  ];
  const shown = folds.find(([name, count]) => name === fold && count);
  return html`<article class="card coordinator-detail">
    <header>
      <a class="btn btn-icon" href=${`/coordinators#${keyOf(coordinator)}`} aria-label="All coordinators">←</a>
      <h2 id="coordinator-detail" tabindex="-1" class="card-title" title=${coordinator.workDir}>${title}</h2>
      <${StatusBadge} status=${coordinator.state?.status} />
      <div class="coordinator-actions">
        <a class="btn" href=${coordinator.href}>Open session</a>
        <button class="btn" disabled=${!!busy} onclick=${() => act('summarize')}>${busy === 'summarize' ? 'Summarizing…' : 'Summarize'}</button>
        <button class="btn" disabled=${!!busy || coordinator.state?.status === 'ended'} onclick=${() => act('ask-update')}>${busy === 'ask-update' ? 'Requesting…' : 'Ask for update'}</button>
      </div>
    </header>
    ${notice ? html`<p role="status" class="note">${notice}</p>` : null}
    ${error ? html`<p role="alert" style="color:var(--danger)">${error}</p>` : null}
    ${waiting.length ? html`<section class="coordinator-waiting">
      <h3>Waiting on you <span class="fleet-meta">${waiting.length}</span></h3>
      <ul class="coordinator-items">${waiting.map((item) => html`<li key=${item.id}>
        <a href=${item.href}>${item.title}</a>
        <${QueueQuestion} item=${item} />
        <${QueueAnswer} item=${item} onAnswered=${refresh} />
      </li>`)}</ul>
    </section>` : null}
    <${AgentSessionDetailPage} id=${coordinator.id} provider=${coordinator.kind} embedded feed=${{ name: title, sender: (message) => senderIn([...now, ...done], message) }}>
      <div class="coordinator-folds">
        ${folds.map(([name, count]) => count ? html`<button key=${name} class="btn" aria-expanded=${name === fold} onclick=${() => setFold(name === fold ? '' : name)}>${name} <span class="fleet-meta">${count}</span></button>` : null)}
      </div>
      ${shown ? html`<section class="coordinator-fold" aria-label=${shown[0]}>${shown[2]()}</section>` : null}
    <//>
  </article>`;
}

// j/k and the arrow keys open the next or previous listed coordinator.
function moveSelection(event) {
  const step = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[event.key];
  if (!step || event.ctrlKey || event.altKey || event.metaKey || isEditableTarget(event.target)) return;
  // A focused feed scrolls with the arrow keys.
  if (event.key.startsWith('Arrow') && event.target.closest?.('.rendered-transcript-wrap, .coordinator-fold')) return;
  const rows = [...document.querySelectorAll('.coordinator-row')].filter((row) => row.checkVisibility());
  const current = rows.findIndex((row) => row.hasAttribute('aria-current') || row === document.activeElement);
  const next = rows[current < 0 ? 0 : current + step];
  if (!next) return;
  event.preventDefault();
  next.scrollIntoView({ block: 'nearest' });
  route(rowHref(next.id), rows.some((row) => row.hasAttribute('aria-current')));
}

export function CoordinatorsPage({ open }) {
  const [coordinators, setCoordinators] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function refresh() {
    try {
      const result = await api.get('/coordinators');
      setCoordinators(result.coordinators || []);
      markSeen(Object.fromEntries((result.coordinators || []).filter((coordinator) => !(keyOf(coordinator) in seen.value)).map((coordinator) => [keyOf(coordinator), feedTime(coordinator)])));
      setError('');
    } catch (err) {
      setError(err.message || 'Unable to load coordinators.');
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 15000);
    window.addEventListener('keydown', moveSelection);
    return () => { clearInterval(timer); window.removeEventListener('keydown', moveSelection); };
  }, []);
  // An open feed is read as it moves, up to the moment it is left.
  useEffect(() => {
    const mark = () => { if (open && !document.hidden) markSeen({ [open]: Date.now() }); };
    mark();
    return mark;
  }, [open, coordinators]);
  // Links name what to focus: the detail heading when opening, the row it came from when closing.
  useEffect(() => { document.getElementById(location.hash.slice(1))?.focus(); }, [open, loading]);
  const selected = coordinators.find((coordinator) => keyOf(coordinator) === open);
  const groups = Object.groupBy(coordinators, groupOf);
  return html`<div class="page ${selected ? 'coordinators-split' : ''}">
    <div class="coordinators-overview">
      <div class="card-header"><h1 class="page-title">Coordinators</h1><button class="btn" onclick=${refresh}>Refresh</button></div>
      ${loading ? html`<${LoadingState} message="Loading coordinators…" />` : null}
      ${error ? html`<${ErrorState} message=${error} onAction=${refresh} />` : null}
      ${!loading && !error && !coordinators.length ? html`<${EmptyState} message="No coordinator sessions yet." />` : null}
      ${GROUPS.filter((name) => groups[name]).map((name) => {
        const rows = groups[name].map((coordinator) => html`<${CoordinatorRow} key=${keyOf(coordinator)} coordinator=${coordinator} selected=${coordinator === selected} />`);
        return name === 'Ended'
          ? html`<details key=${name}><summary>${name} · ${rows.length}</summary>${rows}</details>`
          : html`<section key=${name} class=${name === 'Needs you' ? 'coordinators-urgent' : ''}><h2>${name} · ${rows.length}</h2>${rows}</section>`;
      })}
    </div>
    ${selected ? html`<${CoordinatorDetail} key=${open} coordinator=${selected} refresh=${refresh} />` : null}
  </div>`;
}
