import { html } from 'htm/preact';
import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { api } from '../app/api.mjs';

export function FolderPicker({ onSelect, onCancel }) {
  const currentPath = useMemo(() => signal(''), []);
  const items = useMemo(() => signal([]), []);
  const root = useMemo(() => signal(''), []);
  const loading = useMemo(() => signal(false), []);
  const error = useMemo(() => signal(''), []);
  const query = useMemo(() => signal(''), []);
  const matches = useMemo(() => signal(null), []); // { term, folders } of the last finished search
  const searchInput = useRef(null);

  async function browse(relPath) {
    loading.value = true;
    error.value = '';
    try {
      const query = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
      const data = await api.get(`/files/browse${query}`);
      currentPath.value = data.path || '';
      root.value = data.root;
      items.value = data.items.filter(i => i.type === 'dir');
    } catch (e) {
      error.value = e.message;
    } finally {
      loading.value = false;
    }
  }

  useEffect(() => { browse(''); }, []);
  useLayoutEffect(() => { searchInput.current?.focus(); }, []);

  const term = query.value.trim();
  useEffect(() => {
    matches.value = null;
    error.value = '';
    if (!term) return undefined;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const data = await api.get(`/files/folders?q=${encodeURIComponent(term)}`);
        if (!active) return;
        root.value = data.root;
        error.value = '';
        matches.value = { term, folders: data.folders };
      } catch (e) {
        if (active) error.value = e.message;
      }
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [term]);

  // Input can be ahead of the last render and effect, so only results for the text as typed count.
  const currentMatches = () => (matches.value?.term === query.value.trim() ? matches.value.folders : null);
  const folders = currentMatches();

  function openDir(name) {
    const next = currentPath.value ? `${currentPath.value}/${name}` : name;
    browse(next);
  }

  function goUp() {
    const parts = currentPath.value.split('/').filter(Boolean);
    parts.pop();
    browse(parts.join('/'));
  }

  function selectPath(relPath) {
    const abs = relPath
      ? `${root.value}/${relPath}`
      : root.value;
    onSelect(abs);
  }

  const pathParts = currentPath.value ? currentPath.value.split('/') : [];

  return html`
    <div style="border:1px solid var(--border); border-radius:var(--radius); background:var(--bg-card); overflow:hidden">
      <!-- Header -->
      <div style="display:flex; align-items:center; justify-content:space-between; padding:8px 12px; border-bottom:1px solid var(--border); background:var(--bg-surface)">
        <span style="font-size:var(--fs-xs); font-weight:600; color:var(--text-primary)">Select Folder</span>
        <button class="btn" type="button" style="padding:2px 8px; font-size:var(--fs-xs)" onclick=${onCancel}>Cancel</button>
      </div>

      <div style="padding:8px 12px; border-bottom:1px solid var(--border)">
        <input
          ref=${searchInput}
          class="input"
          type="search"
          style="width:100%"
          aria-label="Search folders"
          placeholder="Type to search folders, Enter picks the first"
          autocomplete="off"
          value=${query.value}
          onInput=${e => { query.value = e.target.value; }}
          onKeyDown=${e => {
            if (e.key !== 'Enter') return;
            e.preventDefault(); // never submit the form around the picker
            const first = currentMatches()?.[0];
            if (first) selectPath(first);
          }} />
      </div>

      <!-- Breadcrumb; like the footer, it acts on the browsed folder, which a search hides -->
      ${term ? null : html`
      <div style="display:flex; align-items:center; gap:4px; padding:6px 12px; border-bottom:1px solid var(--border); font-size:var(--fs-xs); flex-wrap:wrap; min-height:32px">
        <button
          type="button"
          onclick=${() => browse('')}
          style="cursor:pointer; color:var(--accent); font-family:var(--font-mono); background:transparent; border:0; padding:0"
        >${root.value || '...'}</button>
        ${pathParts.map((part, i) => {
          const subPath = pathParts.slice(0, i + 1).join('/');
          return html`
            <span style="color:var(--text-muted)">/</span>
            <button
              type="button"
              onclick=${() => browse(subPath)}
              style="cursor:pointer; color:var(--accent); font-family:var(--font-mono); background:transparent; border:0; padding:0"
            >${part}</button>
          `;
        })}
      </div>
      `}

      <!-- Directory list -->
      <div style="max-height:240px; overflow-y:auto">
        ${currentPath.value && !term ? html`
          <button
            type="button"
            onclick=${goUp}
            style="display:flex; align-items:center; gap:8px; padding:6px 12px; cursor:pointer; border-bottom:1px solid var(--border); font-size:var(--fs-sm); color:var(--text-muted); width:100%; background:transparent; text-align:left"
            onMouseOver=${e => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
            onMouseOut=${e => { e.currentTarget.style.background = 'transparent'; }}
          >
            <span style="font-size:var(--fs-base)">↑</span>
            <span>..</span>
          </button>
        ` : null}

        ${!error.value && (term ? !folders : loading.value) ? html`
          <div style="padding:16px 12px; text-align:center; color:var(--text-muted); font-size:var(--fs-xs)">Loading...</div>
        ` : error.value ? html`
          <div style="padding:16px 12px; text-align:center; color:var(--danger); font-size:var(--fs-xs)">${error.value}</div>
        ` : term ? (folders.length ? folders.map((path) => html`
          <button
            key=${path}
            class="btn"
            type="button"
            style="display:block; width:100%; padding:6px 12px; border:none; border-bottom:1px solid var(--border); border-radius:0; background:transparent; color:var(--text-primary); font-family:var(--font-mono); font-size:var(--fs-sm); text-align:left; white-space:normal; overflow-wrap:anywhere"
            onclick=${() => selectPath(path)}
          >${path}</button>
        `) : html`
          <div style="padding:16px 12px; text-align:center; color:var(--text-muted); font-size:var(--fs-xs)">No matching folders</div>
        `) : items.value.length === 0 ? html`
          <div style="padding:16px 12px; text-align:center; color:var(--text-muted); font-size:var(--fs-xs)">No subdirectories</div>
        ` : items.value.map(item => html`
          <div
            style="display:flex; align-items:center; gap:8px; padding:6px 12px; border-bottom:1px solid var(--border); font-size:var(--fs-sm)"
            onMouseOver=${e => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
            onMouseOut=${e => { e.currentTarget.style.background = 'transparent'; }}
          >
            <span style="font-size:var(--fs-base); color:var(--accent)">📁</span>
            <button
              class="btn"
              type="button"
              style="padding:0; border:none; background:transparent; color:var(--text-primary); font-family:var(--font-mono); font-size:var(--fs-sm); cursor:pointer"
              onclick=${() => {
                const next = currentPath.value ? `${currentPath.value}/${item.name}` : item.name;
                selectPath(next);
              }}
            >${item.name}</button>
            <button
              class="btn"
              type="button"
              style="margin-left:auto; padding:2px 8px; font-size:var(--fs-xs)"
              onclick=${() => openDir(item.name)}
            >Open</button>
          </div>
        `)}
      </div>

      ${term ? null : html`
      <div style="display:flex; align-items:center; justify-content:space-between; padding:8px 12px; border-top:1px solid var(--border); background:var(--bg-surface)">
        <span style="font-size:var(--fs-xs); color:var(--text-muted); font-family:var(--font-mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:70%">
          Click a folder name to select it. Use Open to browse deeper.
        </span>
        <button class="btn" type="button" style="padding:4px 10px; font-size:var(--fs-xs)" onclick=${() => selectPath(currentPath.value)}>
          Use Current
        </button>
      </div>
      `}
    </div>
  `;
}
