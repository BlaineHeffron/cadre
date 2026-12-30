import { html } from 'htm/preact';
import { useRef } from 'preact/hooks';
import { providerDescriptor } from '../app/providers.mjs';
import { closeMenuOnChoice } from './session-card.mjs';
import { useSignal } from '../app/use-signal.mjs';
import { openSkillWriterWithDraft } from '../app/skill-drafts.mjs';
import { LaunchSkillSelector } from './launch-skill-selector.mjs';
import { SkillPromptComposer } from './skill-prompt-composer.mjs';
import { appendTranscript, VoiceInput } from './voice-input.mjs';
import { VoiceMode } from './voice-mode.mjs';

function haptic(ms = 50) {
  if (navigator.vibrate) navigator.vibrate(ms);
}

const SLASH_COMMANDS = [
  { cmd: '/compact', label: 'Compact' },
  { cmd: '/clear', label: 'Clear' },
  { cmd: '/cost', label: 'Cost' },
  { cmd: '/help', label: 'Help' },
  { cmd: '/quit', label: 'Quit' },
];

const DELAY_OPTIONS = [
  { label: 'Now', value: 0 },
  { label: '30s', value: 30000 },
  { label: '1m', value: 60000 },
  { label: '2m', value: 120000 },
  { label: '5m', value: 300000 },
  { label: '10m', value: 600000 },
  { label: '30m', value: 1800000 },
  { label: '1h', value: 3600000 },
];

const DELAY_UNITS = [
  { label: 'sec', value: 1000 },
  { label: 'min', value: 60000 },
  { label: 'hr', value: 3600000 },
  { label: 'day', value: 86400000 },
];

// Only the first allow is primary; refusals read as danger, other allows stay neutral.
export function optionClass(option, index) {
  const label = typeof option === 'string' ? option : String(option?.label || '');
  if (String(option?.kind || '').startsWith('reject') || /^no\b/i.test(label)) return 'ctrl-reject';
  return index === 0 ? 'ctrl-approve' : 'ctrl-default';
}

// A picked skill or quick insert closes the tools menu.
function closeAfterPick(event) {
  if (event.target.tagName === 'SELECT') event.currentTarget.open = false;
}

export function AgentControlBar({
  provider = 'claude',
  state,
  // The CLI's permission mode ('accept edits'), named on the button that cycles it.
  mode = '',
  onApprove,
  onReject,
  onEscape,
  onDialogAnswer,
  onSendInput,
  onSlashCommand,
  onScheduledSend,
  quickInsertOptions = [],
  onAttachImage,
  onDropFiles,
  onClearImage,
  imageAttached = false,
  imageSending = false,
  imagePreviewUrl = '',
  imageNote = '',
  inputText,
  // The raw terminal keys tray, opened by the Keys button in the composer's tool row.
  keys = null,
  // While the bar offers answers, show only those, not the composer.
  answersOnly = false,
  // Hands-free voice mode: { id, loadReply, loadStatus, onText }. It ends when the page moves to another session.
  voice = null,
}) {
  const descriptor = providerDescriptor(provider);
  const skillInsert = useRef(null);
  const voiceSession = useSignal('');
  const voiceOn = Boolean(voice) && voiceSession.value === voice.id;
  const showSlash = useSignal(false);
  const showKeys = useSignal(false);
  const selectedDelay = useSignal(0);
  const customDelayAmount = useSignal('');
  const customDelayUnit = useSignal(60000);
  const sessionStatus = state?.status || 'unknown';
  const policyControlled = ['guardrail', 'trust'].includes(state?.interaction?.kind);
  const canAnswerInteraction = state?.capabilities?.canAnswerInteraction === true;
  const interactionOptions = canAnswerInteraction && Array.isArray(state?.interaction?.options)
    ? state.interaction.options
    : [];
  // Without options, a permission falls back to Approve / Reject and a confirmation to Yes / No.
  const canApprove = canAnswerInteraction && state.interaction?.kind === 'permission' && Boolean(onApprove);
  const canConfirm = canAnswerInteraction && state.interaction?.kind === 'confirmation';
  // While the bar offers answers, they are the primary actions, so the ⋯ menu drops Mode.
  const answering = sessionStatus === 'blocked' && (interactionOptions.length > 0 || canApprove || canConfirm);
  // Interrupt is for a busy turn; idle or answering, Esc stays one tap away in the keys tray.
  const showInterrupt = ['working', 'thinking', 'awaiting_response'].includes(sessionStatus);

  // A tool opens its panel above the message box and hands it the focus.
  function togglePanel(event, panel, selector) {
    const bar = event.currentTarget.closest('.claude-control-bar');
    panel.value = !panel.value;
    if (panel.value) requestAnimationFrame(() => bar?.querySelector(selector)?.focus());
  }

  function selectedScheduleDelay() {
    if (selectedDelay.value !== 'custom') return Number(selectedDelay.value) || 0;
    const amount = Number(customDelayAmount.value);
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    return Math.round(amount * Number(customDelayUnit.value || 60000));
  }

  const sendLabel = imageSending ? 'Sending…' : (selectedScheduleDelay() > 0 && !imageAttached ? 'Schedule' : 'Send');

  // The quiet mode text opens the same ⋯ menu that changes the mode.
  function openTools(event) {
    const menu = event.currentTarget.closest('form').querySelector('.composer-more');
    menu.open = !menu.open;
  }

  function handleApprove() {
    haptic(30);
    onApprove?.();
  }

  // Not the same as the Escape button in the terminal key row: that one sends a
  // raw key, while this route lets the server promote it to an interrupt when
  // the session reports canInterrupt.
  function handleReject() {
    haptic(30);
    (onReject || onEscape)?.();
  }

  function handleDialogAnswer(option) {
    haptic(30);
    onDialogAnswer?.(option);
  }

  function handleSubmit(e) {
    e.preventDefault();
    const delay = selectedScheduleDelay();
    // An attached image always goes now: the image endpoint writes the file
    // into the session workspace and announces it in the same message, so a
    // half-filled custom delay must not block it either.
    if (imageAttached) {
      onSendInput();
      return;
    }
    if (selectedDelay.value === 'custom' && delay <= 0) return;
    if (delay > 0 && onScheduledSend) {
      const draft = inputText.value;
      Promise.resolve(onScheduledSend(draft, delay)).then((scheduled) => {
        // Keep the draft when the schedule never landed, so a failed send is
        // recoverable instead of silently discarded.
        if (scheduled !== false && inputText.value === draft) inputText.value = '';
      });
    } else {
      onSendInput();
    }
  }

  function handleSlash(cmd) {
    showSlash.value = false;
    onSlashCommand(cmd);
  }

  // Quick insert drops a chip carrying only the target id. The full watch
  // prompt is resolved from live thread state when the message is sent.
  function handleQuickInsert(e) {
    const value = String(e.target.value || '');
    e.target.value = '';
    if (value) skillInsert.current?.(value, 'quick');
  }

  return html`
    <div class="claude-control-bar">
      ${sessionStatus === 'blocked' ? html`
        <div class="approval-prompt-title">
          <span aria-hidden="true">!</span>${state?.interaction?.detail || 'Needs your answer'}
        </div>
        <div class="control-row control-row-primary">
          ${interactionOptions.length > 0 ? interactionOptions.map((option, index) => {
            const label = typeof option === 'string' ? option : option.label || option.text || option.value || option.index;
            return html`
              <button class="ctrl-btn ${optionClass(option, index)}" onclick=${() => handleDialogAnswer(option)}>${label}</button>
            `;
          }) : policyControlled ? html`
            <span style="font-size:var(--fs-xs); color:var(--text-muted)">Applying automatic safety policy…</span>
          ` : canApprove ? html`
            <button class="ctrl-btn ctrl-approve pulse-border" onclick=${handleApprove}>Approve</button>
            <button class="ctrl-btn ctrl-reject" onclick=${handleReject}>Reject</button>
          ` : canConfirm ? html`
            <button class="ctrl-btn ctrl-approve" onclick=${() => handleDialogAnswer('y')}>Yes</button>
            <button class="ctrl-btn ctrl-reject" onclick=${() => handleDialogAnswer('n')}>No</button>
          ` : onEscape ? html`
            <button class="ctrl-btn ctrl-reject" onclick=${handleReject}>Escape</button>
          ` : html`<span style="font-size:var(--fs-xs); color:var(--text-muted)">No canonical response options available.</span>`}
        </div>
      ` : null}

      ${imagePreviewUrl ? html`
        <div class="control-row control-row-attachment">
          <div class="control-attachment-preview">
            <img class="control-attachment-thumb" src=${imagePreviewUrl} alt="Attached image" draggable=${false} ondragstart=${(e) => e.preventDefault()} />
            ${onClearImage && !imageSending ? html`
              <button type="button" class="control-attachment-remove" aria-label="Remove attached image" onclick=${onClearImage}>×</button>
            ` : null}
          </div>
          ${imageNote ? html`<div class="goals-inline-note">${imageNote}</div>` : null}
        </div>
      ` : null}

      ${descriptor.hasSlash && showSlash.value ? html`
        <div class="control-row control-row-slash">
          ${SLASH_COMMANDS.map(({ cmd, label }) => html`
            <button class="ctrl-btn ctrl-slash-cmd" onclick=${() => handleSlash(cmd)}>${label}</button>
          `)}
        </div>
      ` : null}
      ${keys && showKeys.value ? keys : null}

      ${voiceOn ? html`
        <${VoiceMode} status=${sessionStatus} loadReply=${voice.loadReply} loadStatus=${voice.loadStatus} onText=${voice.onText} onEnd=${() => { voiceSession.value = ''; }} />
      ` : null}

      ${answersOnly && answering ? null : html`<form class="control-row-compose" onSubmit=${handleSubmit}>
        <div class="composer-box">
          <${SkillPromptComposer}
            value=${inputText}
            insertRef=${skillInsert}
            placeholder=${imageAttached
              ? 'Message to send with the image...'
              : 'Message the agent...'}
            className="ctrl-input"
            onSubmit=${handleSubmit}
            onDropFiles=${onDropFiles}
            ariaLabel="Session prompt"
          />
          <button
            type="submit"
            class="composer-send"
            aria-label=${sendLabel}
            title=${`${sendLabel} (Enter)`}
            disabled=${imageSending
              || (!imageAttached && selectedDelay.value === 'custom' && selectedScheduleDelay() <= 0)
              || ((imageAttached || selectedScheduleDelay() === 0) && state?.capabilities?.canQueueMessage !== true)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 5v7a3 3 0 0 1-3 3H5M9 11l-4 4 4 4" /></svg>
          </button>
        </div>
        <div class="control-row control-row-tools">
          ${showInterrupt ? html`
            <button type="button" class="ctrl-btn ctrl-default ctrl-btn-compact" onclick=${handleReject} title="Send Escape (interrupt)">
              Interrupt
            </button>
          ` : null}
          <details class="more-menu composer-more" onClickCapture=${closeMenuOnChoice} onChange=${closeAfterPick}>
            <summary class="ctrl-btn ctrl-default ctrl-btn-compact" aria-label="More composer tools" title="More composer tools">
              ⋯${imageAttached ? ' · image' : ''}
            </summary>
            <div class="more-menu-list">
              ${descriptor.hasShiftTab && !answering ? html`
                <button type="button" class="ctrl-btn ctrl-default ctrl-btn-compact" onclick=${handleApprove} title="Send Shift+Tab (cycle permission mode)">
                  ${mode ? `Mode: ${mode}` : 'Cycle mode'}
                </button>
              ` : null}
              ${descriptor.hasSlash ? html`
                <button type="button" class="ctrl-btn ctrl-default ctrl-btn-compact" aria-pressed=${String(showSlash.value)} onclick=${(e) => togglePanel(e, showSlash, '.control-row-slash button')}>Slash commands</button>
              ` : null}
              <${LaunchSkillSelector} compact=${true} onInsert=${(id) => skillInsert.current?.(id)} />
              <button
                type="button"
                class="ctrl-btn ctrl-default ctrl-btn-compact"
                title="Open the skill writer with this prompt text"
                disabled=${!inputText.value.trim()}
                onclick=${() => openSkillWriterWithDraft(inputText.value)}>
                Save as skill
              </button>
              ${quickInsertOptions.length > 0 ? html`
                <select class="ctrl-inline-select ctrl-inline-select-compact" aria-label="Quick insert" onInput=${handleQuickInsert}>
                  <option value="">Quick insert</option>
                  ${quickInsertOptions.map((option) => html`
                    <option value=${option.key} title=${option.label}>${option.label}</option>
                  `)}
                </select>
              ` : null}
              ${onAttachImage ? html`
                <label class="ctrl-btn ctrl-default ctrl-btn-compact session-image-picker" style="cursor:pointer" title="Attach an image to the next message">
                  ${imageAttached ? 'Image ✓' : 'Image'}
                  <input type="file" accept="image/*" capture="environment" style="display:none" onChange=${onAttachImage} />
                </label>
              ` : null}
            </div>
          </details>
          ${keys ? html`
            <button type="button" class="ctrl-btn" aria-pressed=${String(showKeys.value)} title="Terminal keys" onclick=${(e) => togglePanel(e, showKeys, '.terminal-keys-row button')}>Keys</button>
          ` : null}
          ${voiceOn ? null : html`<${VoiceInput} className="ctrl-btn" hotkey onResult=${(text) => { inputText.value = appendTranscript(inputText.value, text); }} />`}
          ${voice && !voiceOn && navigator.mediaDevices ? html`
            <button type="button" class="ctrl-btn" aria-label="Voice mode" title="Voice mode: talk with the session hands-free"
              disabled=${state?.capabilities?.canQueueMessage !== true} onclick=${() => { voiceSession.value = voice.id; }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" /></svg>
            </button>
          ` : null}
          <label class="ctrl-btn composer-delay">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
            ${selectedDelay.value ? html`<span>${selectedDelay.value === 'custom' ? 'Custom' : DELAY_OPTIONS.find((o) => o.value === selectedDelay.value)?.label}</span>` : null}
            <select
              aria-label="Send delay"
              disabled=${imageAttached}
              title=${imageAttached ? 'Images send immediately' : 'Send delay'}
              value=${String(selectedDelay.value)}
              onInput=${e => { selectedDelay.value = e.target.value === 'custom' ? 'custom' : Number(e.target.value); }}
            >
              ${DELAY_OPTIONS.map(o => html`<option value=${String(o.value)}>${o.label}</option>`)}
              <option value="custom">Custom</option>
            </select>
          </label>
          ${selectedDelay.value === 'custom' ? html`
            <input
              type="number"
              class="ctrl-input"
              aria-label="Delay amount"
              min="0"
              step="any"
              inputmode="decimal"
              placeholder="Amount"
              value=${customDelayAmount.value}
              onInput=${e => { customDelayAmount.value = e.target.value; }}
            />
            <select
              class="ctrl-inline-select ctrl-inline-select-tiny"
              aria-label="Delay unit"
              value=${String(customDelayUnit.value)}
              onInput=${e => { customDelayUnit.value = Number(e.target.value); }}
            >
              ${DELAY_UNITS.map(o => html`<option value=${String(o.value)}>${o.label}</option>`)}
            </select>
          ` : null}
          ${descriptor.hasShiftTab && mode && !answering ? html`
            <button type="button" class="composer-context" data-menu-toggle title="Permission mode: open composer tools to change it" onclick=${openTools}>${mode}</button>
          ` : null}
        </div>
      </form>`}

    </div>
  `;
}
