import { h } from 'preact';
import { html } from 'htm/preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../app/api.mjs';
import { sessionTitle } from '../app/agent-bus-ui.mjs';
import { StatusBadge } from '../components/session-card.mjs';
import { EmptyState, ErrorState, LoadingState } from '../components/page-state.mjs';

function age(value) {
  const timestamp = Number(value) || Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'unknown age';
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
}

function ActivitySection({ title, items = [] }) {
  return html`<section>
    <h3 style="font-size:var(--fs-base);margin-bottom:8px">${title} <span class="badge badge-low">${items.length}</span></h3>
    ${items.length ? html`<ul style="list-style:none;padding:0;display:grid;gap:8px">
      ${items.map((item) => html`<li key=${`${item.type}:${item.id}`} style="overflow-wrap:anywhere">
        <a href=${item.href}>${item.title || item.id}</a>
        <div class="fleet-meta">${item.type} · ${item.state}${item.updatedAt ? ` · ${age(item.updatedAt)}` : ''}</div>
        ${item.provider || item.model ? html`<div class="fleet-meta">${[item.provider, item.model].filter(Boolean).join(' / ')}</div>` : null}
        ${item.type === 'room' && item.participants?.length ? html`<ul style="list-style:none;padding:0;margin-top:4px">
          ${item.participants.map((participant) => html`<li key=${`${participant.kind}:${participant.id || participant.sessionId}`} class="fleet-meta">${participant.title || participant.name || participant.id || participant.sessionId} · ${[participant.provider || participant.kind, participant.model, participant.state].filter(Boolean).join(' / ')}</li>`)}
        </ul>` : null}
        ${item.task ? html`<p style="margin-top:4px;white-space:pre-wrap">Task: ${item.task}</p>` : null}
        ${item.type === 'session' || item.type === 'room' ? html`<p class="note" style="margin-top:4px;white-space:pre-wrap">${item.latestActivity?.text || 'No recent activity'}${item.latestActivity?.text && item.latestActivity.from ? html`<span class="fleet-meta"> · ${item.latestActivity.from.kind}:${item.latestActivity.from.sessionId}</span>` : null}${item.latestActivity?.text && item.latestActivity.updatedAt ? html`<span class="fleet-meta"> · ${age(item.latestActivity.updatedAt)}</span>` : null}</p>` : null}
      </li>`)}
    </ul>` : html`<p class="fleet-meta">None</p>`}
  </section>`;
}

function CoordinatorCard({ coordinator, refresh }) {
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
  const title = sessionTitle(coordinator, coordinator.kind);
  return html`<article class="card" style="min-width:0;overflow-wrap:anywhere">
    <header class="card-header">
      <div style="min-width:0"><h2 class="card-title"><a href=${coordinator.href}>${title}</a></h2>
        <div class="fleet-meta">${coordinator.workDir || 'No project directory'}</div>
        <div class="fleet-meta">${coordinator.provider || coordinator.kind}${coordinator.model ? ` / ${coordinator.model}` : ''} · started ${age(coordinator.createdAt || (coordinator.created > 1e12 ? coordinator.created : coordinator.created * 1000))}</div>
      </div>
      <${StatusBadge} status=${coordinator.state?.status} />
    </header>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));margin-bottom:16px">
      <${ActivitySection} title="Now" items=${coordinator.now} />
      <${ActivitySection} title="Waiting on you" items=${coordinator.waiting} />
      <${ActivitySection} title="Done (last 48h)" items=${coordinator.done} />
    </div>
    ${coordinator.brief ? html`<section style="margin-bottom:12px"><h3 style="font-size:var(--fs-base)">Coordinator brief <span class="fleet-meta">· ${age(coordinator.brief.updatedAt)}</span></h3><p style="white-space:pre-wrap">${coordinator.brief.text}</p></section>` : null}
    ${coordinator.summary ? html`<section style="margin-bottom:12px"><h3 style="font-size:var(--fs-base)">Summary <span class="fleet-meta">· ${age(coordinator.summary.updatedAt)}</span></h3><p style="white-space:pre-wrap">${coordinator.summary.text}</p></section>` : null}
    <div style="display:flex;flex-wrap:wrap;gap:8px">
      <button class="btn" disabled=${!!busy} onclick=${() => act('summarize')}>${busy === 'summarize' ? 'Summarizing…' : 'Summarize'}</button>
      <button class="btn" disabled=${!!busy || coordinator.state?.status === 'ended'} onclick=${() => act('ask-update')}>${busy === 'ask-update' ? 'Requesting…' : 'Ask coordinator for an update'}</button>
    </div>
    ${notice ? html`<p role="status" class="note" style="margin-top:8px">${notice}</p>` : null}
    ${error ? html`<p role="alert" style="color:var(--danger);margin-top:8px">${error}</p>` : null}
  </article>`;
}

export function CoordinatorsPage() {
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
  return html`<div class="page">
    <div class="card-header"><h1 class="page-title">Coordinators</h1><button class="btn" onclick=${refresh}>Refresh</button></div>
    <p class="note" style="margin-bottom:16px">Activity from sessions, rooms, and the Command Queue. Summaries and update requests run only when you ask.</p>
    ${loading ? html`<${LoadingState} message="Loading coordinators…" />` : null}
    ${error ? html`<${ErrorState} message=${error} onAction=${refresh} />` : null}
    ${!loading && !error && !coordinators.length ? html`<${EmptyState} message="No coordinator sessions yet." />` : null}
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,480px),1fr))">
      ${coordinators.map((coordinator) => html`<${CoordinatorCard} key=${`${coordinator.kind}:${coordinator.id}`} coordinator=${coordinator} refresh=${refresh} />`)}
    </div>
  </div>`;
}
