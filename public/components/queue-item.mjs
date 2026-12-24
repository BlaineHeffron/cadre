import { html } from 'htm/preact';
import { useState } from 'preact/hooks';
import { api } from '../app/api.mjs';
import { addToast } from '../app/state.mjs';

export function QueueQuestion({ item }) {
  return html`
    ${item.question && item.question !== item.title ? html`<div class="dashboard-action-detail">${item.question}</div>` : null}
    ${item.details ? html`<div class="dashboard-action-detail">${item.details}</div>` : null}
    ${item.operatorAction ? html`
      <pre class="dashboard-action-detail" style="white-space:pre-wrap">${item.operatorAction.method} ${item.operatorAction.path}${item.operatorAction.body !== undefined ? `\n${JSON.stringify(item.operatorAction.body, null, 2)}` : ''}</pre>
    ` : null}`;
}

export function QueueAnswer({ item, onAnswered }) {
  const [sending, setSending] = useState(false);
  async function answer(payload, form) {
    if (sending) return;
    setSending(true);
    try {
      const answered = await api.post(`/command-center/work-queue/${encodeURIComponent(item.id)}/answer`, payload);
      onAnswered(answered);
      form?.reset();
      if (answered.status === 'delivery_failed') {
        addToast(`Delivery failed: ${answered.deliveryError || answered.answer?.delivery?.error || 'route failed'}`, 'error');
      } else {
        addToast('Decision sent', 'success');
      }
    } catch (error) {
      addToast(`Decision failed: ${error.message}`, 'error');
    } finally {
      setSending(false);
    }
  }
  return html`
    ${item.options?.length ? html`
      <div class="dashboard-row-actions" style="margin-top:8px">
        ${item.options.map((option) => html`
          <button class="btn" disabled=${sending} onclick=${() => answer({ optionId: option.id })}>${option.label}</button>
        `)}
      </div>
    ` : null}
    ${item.allowFreeform ? html`
      <form
        class="dashboard-row-actions"
        style="margin-top:8px"
        onsubmit=${(event) => {
          event.preventDefault();
          const text = String(new FormData(event.currentTarget).get('answer') || '').trim();
          if (text) answer({ answer: text }, event.currentTarget);
        }}
      >
        <input class="input" name="answer" aria-label="Reply" placeholder="Reply..." style="flex:1 1 200px; min-width:0" />
        <button class="btn btn-primary" type="submit" disabled=${sending}>Send</button>
      </form>
    ` : null}`;
}
