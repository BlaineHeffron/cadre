import { h } from 'preact';
import { html } from 'htm/preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../app/api.mjs';
import { sessionTitle } from '../app/agent-bus-ui.mjs';
import { StatusBadge, projectLabel, sessionDetail } from '../components/session-card.mjs';
import { EmptyState, ErrorState, LoadingState } from '../components/page-state.mjs';

function age(value) {
  const timestamp = Number(value) || Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'unknown age';
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
}

const keyOf = (coordinator) => `${coordinator.kind}:${coordinator.id}`;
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
  return html`<a id=${key} class="coordinator-row" href=${`/coordinators?open=${encodeURIComponent(key)}#coordinator-detail`} aria-current=${selected ? 'true' : undefined}>
    <span class="coordinator-name">${sessionTitle(coordinator, coordinator.kind)}</span>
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

function ActivityItem({ item }) {
  const { latestActivity: latest, participants = [] } = item;
  const author = latest?.from && (participants.find((ref) => ref.kind === latest.from.kind && ref.id === latest.from.sessionId)?.name || `${latest.from.kind}:${latest.from.sessionId}`);
  return html`<li>
    <div class="coordinator-item-head">
      <a href=${item.href}>${item.title || item.id}</a>
      ${item.type === 'session' || isBlocked(item) ? html`<${StatusBadge} status=${isBlocked(item) ? 'blocked' : item.state} />` : html`<span class="fleet-meta">${item.type} · ${item.state}</span>`}
    </div>
    ${item.task ? html`<p><span class="fleet-meta">Task:</span> ${item.task}</p>` : null}
    ${item.type === 'queue' ? null : html`<p class="note"><span class="fleet-meta">Latest${author ? ` from ${author}` : ''}:</span> ${latest?.text || 'No recent activity'}</p>`}
    <div class="fleet-meta">${[
      [item.provider, item.model].filter(Boolean).join(' / '),
      ...participants.map((ref) => `${ref.name} (${[ref.provider, ref.model, ref.state].filter(Boolean).join(' / ')})`),
      latest?.updatedAt || item.updatedAt ? age(latest?.updatedAt || item.updatedAt) : '',
    ].filter(Boolean).join(' · ')}</div>
  </li>`;
}

function ActivitySection({ title, items, limit = 4 }) {
  if (!items.length) return null;
  const list = (rows) => html`<ul class="coordinator-items">${rows.map((item) => html`<${ActivityItem} key=${`${item.type}:${item.id}`} item=${item} />`)}</ul>`;
  return html`<section>
    <h3>${title} <span class="fleet-meta">${items.length}</span></h3>
    ${list(items.slice(0, limit))}
    ${items.length > limit ? html`<details><summary>Show ${items.length - limit} more</summary>${list(items.slice(limit))}</details>` : null}
  </section>`;
}

function Note({ title, note }) {
  return note ? html`<section><h3>${title} <span class="fleet-meta">${age(note.updatedAt)}</span></h3><p style="white-space:pre-wrap">${note.text}</p></section>` : null;
}

function CoordinatorDetail({ coordinator, refresh }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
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
    } catch (err) {
      setError(err.message || 'Unable to complete request.');
    } finally {
      pending.current = false;
      setBusy('');
    }
  }
  const { waiting, now, done } = coordinator;
  return html`<article class="card coordinator-detail">
    <header>
      <div class="coordinator-item-head"><h2 id="coordinator-detail" tabindex="-1" class="page-title">${sessionTitle(coordinator, coordinator.kind)}</h2><${StatusBadge} status=${coordinator.state?.status} /></div>
      <div class="fleet-meta">${coordinator.workDir || 'No project directory'}</div>
      <div class="fleet-meta">${coordinator.provider || coordinator.kind}${coordinator.model ? ` / ${coordinator.model}` : ''} · started ${age(coordinator.createdAt || (coordinator.created > 1e12 ? coordinator.created : coordinator.created * 1000))}</div>
    </header>
    <div class="fleet-chip-row">
      <a class="btn" href=${`/coordinators#${keyOf(coordinator)}`}>← All coordinators</a>
      <a class="btn btn-primary" href=${coordinator.href}>Open session</a>
      <button class="btn" disabled=${!!busy} onclick=${() => act('summarize')}>${busy === 'summarize' ? 'Summarizing…' : 'Summarize'}</button>
      <button class="btn" disabled=${!!busy || coordinator.state?.status === 'ended'} onclick=${() => act('ask-update')}>${busy === 'ask-update' ? 'Requesting…' : 'Ask for update'}</button>
    </div>
    ${sessionDetail(coordinator) ? html`<p>${sessionDetail(coordinator)}</p>` : null}
    ${notice ? html`<p role="status" class="note">${notice}</p>` : null}
    ${error ? html`<p role="alert" style="color:var(--danger)">${error}</p>` : null}
    <${ActivitySection} title="Waiting on you" items=${waiting} />
    <${Note} title="Brief" note=${coordinator.brief} />
    <${Note} title="Summary" note=${coordinator.summary} />
    <${ActivitySection} title="Now" items=${now.toSorted((a, b) => isBlocked(b) - isBlocked(a))} />
    <${ActivitySection} title="Done (last 48h)" items=${done} />
    ${waiting.length + now.length + done.length ? null : html`<p class="note">No activity in the last 48h.</p>`}
  </article>`;
}

export function CoordinatorsPage({ open }) {
  const [coordinators, setCoordinators] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function refresh() {
    try {
      const result = await api.get('/coordinators');
      setCoordinators(result.coordinators || []);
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
    return () => clearInterval(timer);
  }, []);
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
