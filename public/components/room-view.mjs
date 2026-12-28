import { html } from 'htm/preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isKnownAgentProvider } from '../app/providers.mjs';
import { sessionStoreForKind } from '../app/state.mjs';
import { age, agentLabel, agentRefKey, fmtTime } from '../pages/agent-collab/format.mjs';
import { MarkdownMath } from './markdown-math.mjs';
import { StatusBadge } from './session-card.mjs';
import { holdPlace } from '../lib/hold-place.mjs';
import { isFollowing, readScrollSnapshot } from './terminal.mjs';

// The session as the live list streams it, once that list has arrived.
export function liveSession({ kind, sessionId }) {
  return isKnownAgentProvider(kind) ? sessionStoreForKind(kind).value.find((session) => session.id === sessionId) : undefined;
}

// Keeps a scrolling feed on its newest message, but only while the reader is already at the bottom.
// With `hold`, any scroll up counts as leaving the bottom, and the text being read then keeps its place.
export function useFollowScroll(resetKey, changes, { hold = false } = {}) {
  const ref = useRef(null);
  const stick = useRef(true);
  const snapshot = useRef({ atBottom: true, scrollTop: 0, scrollHeight: 0 });
  const restorePlace = useMemo(() => {
    if (!hold || !ref.current) return null;
    stick.current = isFollowing(snapshot.current, ref.current);
    return stick.current ? null : holdPlace(ref.current);
  }, [resetKey, ...changes]);
  // Layout effects scroll before the scroll event or the next commit can measure taller content
  // and wrongly drop following.
  useLayoutEffect(() => { stick.current = true; }, [resetKey]);
  useLayoutEffect(() => {
    if (!ref.current) return;
    if (stick.current) ref.current.scrollTop = ref.current.scrollHeight;
    else restorePlace?.();
    snapshot.current = readScrollSnapshot(ref.current);
  }, [resetKey, ...changes]);
  return { ref, onScroll: ({ currentTarget: el }) => {
    snapshot.current = readScrollSnapshot(el);
    stick.current = hold ? snapshot.current.atBottom : snapshot.current.distanceFromBottom < 48;
  } };
}

function Participant({ participant }) {
  const live = liveSession(participant) || {};
  const status = live.state?.status || participant.state?.status;
  const content = html`<span class="room-participant-name">${live.displayName || participant.displayName || agentLabel(participant)}</span>
    <span class="fleet-meta">${live.model || participant.model || participant.kind}</span>
    ${status ? html`<${StatusBadge} status=${status} />` : null}`;
  return isKnownAgentProvider(participant.kind)
    ? html`<a class="room-participant" href=${`/${participant.kind}/${encodeURIComponent(participant.sessionId)}`}>${content}</a>`
    : html`<span class="room-participant">${content}</span>`;
}

function Message({ message, name, clipped }) {
  const [raw, setRaw] = useState(false);
  return html`
    <div class="collab-message-card">
      <div class="room-message-head">
        ${name ? html`<strong>${name}</strong>` : null}
        ${message.type && message.type !== 'message' ? html`<span class="fleet-meta">${message.type}</span>` : null}
        <span class="fleet-meta room-message-time">${clipped ? age(message.createdAt) : fmtTime(message.createdAt)}</span>
        ${clipped ? null : html`<button type="button" class="btn collab-message-view-toggle" aria-pressed=${raw} onclick=${() => setRaw(!raw)}>${raw ? 'Rendered' : 'Raw'}</button>`}
      </div>
      ${raw
        ? html`<div class="collab-message-body collab-message-raw" aria-label="Raw source collaboration message">${message.body}</div>`
        : html`<${MarkdownMath} content=${message.body} className="collab-message-body" ariaLabel="Rendered source collaboration message" />`}
      ${message.replyTo && !clipped ? html`<div class="fleet-meta">reply to ${message.replyTo}</div>` : null}
    </div>`;
}

// A room, or a lone session, as a title, its linked participants and their messages. The Rooms page fills
// it with `back`, `controls`, `notes` and a composer (children); a `clipped` one is a tile showing its last messages.
export function RoomView({ id, title, href, participants, messages, back, controls, notes, clipped = false, children }) {
  const follow = useFollowScroll(id, [messages]);
  const names = new Map(participants.map((participant) => [agentRefKey(participant), liveSession(participant)?.displayName || participant.displayName]));
  return html`
    <section class="collab-detail ${clipped ? 'room-tile' : ''}" aria-label=${clipped ? title : 'Room feed'}>
      <header class="collab-room-header">
        ${back}
        <div class="collab-room-title">
          <${clipped ? 'h3' : 'h2'} class="card-title" title=${title}>${href ? html`<a href=${href}>${title}</a>` : title}<//>
        </div>
        ${controls}
        <div class="room-participants">${participants.map((participant) => html`<${Participant} key=${agentRefKey(participant)} participant=${participant} />`)}</div>
      </header>
      ${notes}
      <div class="collab-feed" ...${clipped ? {} : follow}>
        ${messages?.length
          ? messages.map((message) => html`<${Message} key=${message.id} message=${message} name=${clipped && participants.length === 1 ? '' : names.get(agentRefKey(message.from)) || agentLabel(message.from)} clipped=${clipped} />`)
          : html`<p class="note">${messages ? 'No messages yet.' : 'Loading…'}</p>`}
      </div>
      ${children}
    </section>`;
}
