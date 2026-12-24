import { html } from 'htm/preact';

export function PromptProfileSelector({ profiles = [], value = 'none', onChange }) {
  const description = profiles.find((entry) => entry.id === value)?.description;
  return html`
    <section class="collab-field" aria-label="Style prompt">
      <span>Style prompt</span>
      <select class="input" value=${value} onInput=${(event) => onChange(event.target.value)}>
        ${profiles.map((profile) => html`
          <option value=${profile.id}>${profile.label || profile.id}</option>
        `)}
      </select>
      ${description ? html`<small style="color:var(--text-muted)">${description}</small>` : null}
    </section>
  `;
}
