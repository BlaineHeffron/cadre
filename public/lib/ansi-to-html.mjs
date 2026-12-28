/**
 * Lightweight ANSI SGR escape code → HTML converter.
 * Maps standard terminal colors to CSS classes for theming.
 */

const COLOR_NAMES = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
];

// Escape HTML entities
function esc(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Convert ANSI-escaped text to HTML with CSS classes.
 * Supports: bold, dim, italic, underline, strikethrough, 8/16/256-color and truecolor fg/bg, reset.
 * @param {string} text - raw text with ANSI escape codes
 * @returns {string} HTML string
 */
export function ansiToHtml(text) {
  if (!text) return '';
  // OSC sequences: an OSC 8 hyperlink is kept (ended by ST) for the loop below; any other is dropped.
  text = text.replace(OSC, (seq, body) => (/^8;[^;]*;/.test(body) ? `\x1b]${body}\x1b\\` : ''));
  // The marks below are non-printing control characters (never Nerd Font icons from the
  // private-use area); any already in the pane are dropped first.
  text = text.replace(/[\x02-\x07\x0e-\x14]/g, '');
  // A whole line of only box-drawing dashes (colour codes aside) is the CLI's divider at its own
  // column count. Its dashes are marked and drawn as a full-width rule in their colour, so it
  // never stops short of the pane edge; the dashes stay in the DOM for copying.
  text = text.replace(/^((?:\x1b\[[0-9;]*m)*)(─{20,})((?:\x1b\[[0-9;]*m)*)$/gm, '$1\x06$2\x07$3');
  // A whole line in one background colour (a diff row the CLI padded to its own width) spans the
  // pane too, so hunk bars never stop mid-panel.
  text = text.replace(/^(?=\x1b\[[0-9;]*48;[0-9;]*m[^\x1b\n]*(?:\x1b\[0?m)?$)/gm, '\x05');
  // The CLI's live spinner line (`✶ Drafting… (52s · esc to interrupt)`) is a working status, so it
  // takes the accent the Working badge uses rather than the CLI's own coral. It needs the timer or
  // the interrupt hint after the verb, so a list item like `* Note… text` keeps its own colours.
  text = text.replace(/^(?:\x1b\[[0-9;]*m)*[✻✶✳✢✽*·](?:\x1b\[[0-9;]*m)* (?:\x1b\[[0-9;]*m)*[A-Z][a-z-]*…(?:\x1b\[[0-9;]*m)* \((?:\d+[sm]\b|esc to interrupt).*$/gm,
    (line) => `\x1b[36m${line.replace(SGR, '')}\x1b[0m`);
  text = markTables(markTools(markProse(text)));

  const parts = [];
  let current = { bold: false, dim: false, italic: false, underline: false, strike: false, fg: null, bg: null };
  let i = 0;
  let buf = '';
  let fullLine = false;
  let inProse = false;
  // The open hyperlink, and one just closed: tmux ends a wrapped link at the line end and opens it
  // again on the next, so a reopen of the same URL after only blanks continues the same <a>.
  let link = null;
  let closed = null;

  function flushBuf() {
    if (!buf) return;
    const line = fullLine && current.bg;
    const classes = [buildClasses(current), line ? 'ansi-line' : ''].filter(Boolean).join(' ');
    fullLine = false;
    // 256-colour and truecolor values have no class; they render inline.
    // Backgrounds are blended toward the terminal so they tint rather than glare. Whole diff rows
    // get a lighter tint and keep the full colour as a gutter bar. Mid-grey text (the CLI's dim
    // hints and rules) is lifted two thirds of the way to the body text so it stays readable.
    // Themes set how much colour each keeps (--ansi-keep, --ansi-bg-keep, --ansi-line-keep).
    const style = [['color', current.fg], ['background', current.bg]]
      .filter(([, value]) => value?.startsWith('rgb('))
      .map(([prop, value]) => (prop === 'color' ? `color:color-mix(in srgb,${liftGrey(value)} var(--ansi-keep),var(--text-primary))`
        : line ? `background:color-mix(in srgb,${value} var(--ansi-line-keep),transparent);box-shadow:inset 3px 0 ${value}`
          : `background:color-mix(in srgb,${value} var(--ansi-bg-keep),transparent)`))
      .join(';');
    const attrs = `${classes ? ` class="${classes}"` : ''}${style ? ` style="${style}"` : ''}`;
    if (closed && /\S/.test(buf)) closed = null;
    let html = esc(buf).replace(/\x06(─+)\x07/g, '<span class="ansi-rule">$1</span>');
    // Inline `code` in a prose reply reads as code; the backticks stay in the DOM (unseen) for copying.
    // A span may wrap across the CLI's hard line breaks; fenced ``` runs are not inline code.
    if (inProse) html = html.replace(/(?<!`)`([^`]+)`(?!`)/g, '<code class="ansi-code"><span class="ansi-tick">`</span>$1<span class="ansi-tick">`</span></code>');
    parts.push(attrs ? `<span${attrs}>${html}</span>` : html);
    buf = '';
  }

  while (i < text.length) {
    if (text[i] === '\x05') {
      flushBuf();
      fullLine = true;
      i++;
      continue;
    }
    // Prose and tool-card blocks open and close at the top level, between the self-contained colour spans.
    if (BLOCK_MARKS[text[i]]) {
      flushBuf();
      if ('\x02\x04\x10\x11\x12'.includes(text[i])) inProse = true;
      else if (text[i] === '\x03') inProse = false;
      // A block edge inside a link closes and reopens it, so the tags stay nested.
      parts.push(...(link ? ['</a>', BLOCK_MARKS[text[i]], anchor(link)] : [BLOCK_MARKS[text[i]]]));
      i++;
      continue;
    }
    // OSC 8 hyperlink: ESC ] 8 ; params ; URL ST. Only http(s) URLs link; the label is the text.
    if (text.startsWith('\x1b]', i)) {
      // One with no terminator before the next escape loses just its `ESC ]`; the rest stays text.
      OSC_LINK.lastIndex = i;
      const osc = OSC_LINK.exec(text);
      if (!osc) {
        i += 2;
        continue;
      }
      flushBuf();
      const href = safeUrl(osc[1]);
      if (href && href === closed?.href) {
        parts[closed.at] = '';
        link = href;
      } else if (href !== link) {
        if (link) {
          closed = { href: link, at: parts.length };
          parts.push('</a>');
        }
        if (href) parts.push(anchor(href));
        link = href;
      }
      closed = href ? null : closed;
      i = OSC_LINK.lastIndex;
      continue;
    }
    // Match ESC[ ... m  (SGR sequence)
    if (text[i] === '\x1b' && text[i + 1] === '[') {
      const end = text.indexOf('m', i + 2);
      if (end !== -1) {
        flushBuf();
        const codes = text.slice(i + 2, end).split(';').map(Number);
        applyGrCodes(current, codes);
        i = end + 1;
        continue;
      }
    }
    // Skip other escape sequences (cursor movement, etc.)
    if (text[i] === '\x1b' && text[i + 1] === '[') {
      const match = text.slice(i).match(/^\x1b\[[0-9;]*[A-Za-z]/);
      if (match) {
        i += match[0].length;
        continue;
      }
    }
    buf += text[i];
    i++;
  }

  flushBuf();
  if (link) parts.push('</a>');
  return parts.join('');
}

// Every OSC sequence ended by BEL or ST, and the OSC 8 links kept from them (the URL is group 1).
const OSC = /\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OSC_LINK = /\x1b\]8;[^;\x1b]*;([^\x1b]*)\x1b\\/y;
const anchor = (href) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">`;

function safeUrl(url) {
  try {
    const { protocol, href } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? href : null;
  } catch {
    return null;
  }
}

function buildClasses(state) {
  const cls = [];
  if (state.bold) cls.push('ansi-bold');
  if (state.dim) cls.push('ansi-dim');
  if (state.italic) cls.push('ansi-italic');
  if (state.underline) cls.push('ansi-underline');
  if (state.strike) cls.push('ansi-strike');
  if (state.fg !== null && !state.fg.startsWith('rgb(')) cls.push(`ansi-fg-${state.fg}`);
  if (state.bg !== null && !state.bg.startsWith('rgb(')) cls.push(`ansi-bg-${state.bg}`);
  return cls.join(' ');
}

// Colour codes, and the hyperlinks kept above: neither is text.
const SGR = /\x1b\[[0-9;]*m|\x1b\]8;[^\x1b]*\x1b\\/g;
const BLOCK_MARKS = {
  '\x02': '<span class="ansi-prose">',
  '\x03': '</span>',
  '\x04': '<span class="ansi-prose ansi-prose-more">',
  '\x10': '<span class="ansi-prose ansi-prompt">',
  '\x11': '<span class="ansi-prose ansi-item">',
  '\x12': '<span class="ansi-prose ansi-item ansi-nested">',
  '\x0e': '<span class="ansi-tool">',
  '\x0f': '</span>',
  '\x13': '<span class="ansi-table">',
  '\x14': '</span>',
};

// The CLI's prose replies are a bullet line that is not a Tool(args) call, plus the lines it
// hard-wrapped with a two-space indent; later paragraphs of the same reply are two-space lines
// after a blank one. Each paragraph is marked (its trailing newline inside) so it can read as
// proportional, reflowing text. The user's own prompt (`❯ text` and its lines) reads in the same
// font but keeps its line breaks, which are the user's; a status line (`✶ Drafting… (52s)`,
// `✻ Worked for 18s`) is a block of its own. In a reply, each list item (with the lines it wrapped
// onto) is a prose block too, under the paragraph text, a nested one a step further in. Box tables, deeper-indented code, ⎿ results,
// numbered menu choices (`❯ 1. Yes`) and a draft in the input box (under a ─ rule) never count,
// so they keep their lines and monospace; the reply goes on past them until a line in column 0.
const STRUCTURED = /^(?:[-*•+] |\d+[.)] |[\u2500-\u257F⎿])/;
const isReplyStart = (plain) => /^[●⏺] \S/.test(plain) && !/^[●⏺] \S+\(/.test(plain) && !STRUCTURED.test(plain.slice(2));
const isPromptStart = (plain, above) => /^❯ \S/.test(plain) && !STRUCTURED.test(plain.slice(2)) && !/^─+$/.test((above ?? '').replace(/[\x06\x07]/g, ''));
const isStatusLine = (plain) => /^[✻✶✳✢✽·] [A-Z]/.test(plain);
const isProseLine = (plain) => /^ {2}\S/.test(plain) && !STRUCTURED.test(plain.slice(2));
const LIST_ITEM = /^( +)(?:[-*•+] |\d+[.)] )\S/;

function markProse(text) {
  const lines = text.split('\n');
  const plain = lines.map((line) => line.replace(SGR, ''));
  let inReply = false;
  for (let i = 0; i < lines.length; i++) {
    const more = inReply && isProseLine(plain[i]);
    if (!plain[i]) continue;
    const item = inReply && LIST_ITEM.exec(plain[i]);
    if (item) {
      let end = i;
      while (end + 1 < lines.length && /^ +\S/.test(plain[end + 1]) && plain[end + 1].search(/\S/) > item[1].length && !LIST_ITEM.test(plain[end + 1])) end++;
      lines[i] = lines[i].replace(/^\x03?/, `$&${item[1].length > 2 ? '\x12' : '\x11'}`);
      if (end + 1 < lines.length) lines[end + 1] = `\x03${lines[end + 1]}`;
      else lines[end] += '\x03';
      i = end;
      continue;
    }
    const prompt = isPromptStart(plain[i], plain[i - 1]);
    const status = isStatusLine(plain[i]);
    if (!isReplyStart(plain[i]) && !prompt && !status && !more) { inReply &&= plain[i].startsWith(' '); continue; }
    let end = i;
    // The CLI paints a prompt on one background until it resets it, blank lines included: the
    // prompt goes on past a blank line while that background is still on where the next line starts.
    const paint = prompt ? withSgr({ bg: null }, lines[i]) : null;
    // Inside that paint a list or an indented line is still the prompt.
    const next = (k) => isProseLine(plain[k]) || (paint?.bg != null && /^ {2,}\S/.test(plain[k])) || (paint?.bg != null && !plain[k] && /^ {2,}\S/.test(plain[k + 1] ?? '')
      && withSgr({ ...paint }, lines[k] + lines[k + 1].match(/^(?:[ \t]|\x1b\[[0-9;]*m)*/)[0]).bg != null);
    while (!status && end + 1 < lines.length && next(end + 1)) {
      end++;
      if (paint) withSgr(paint, lines[end]);
    }
    lines[i] = lines[i].replace(/^\x03?/, `$&${prompt ? '\x10' : more ? '\x04' : '\x02'}`);
    if (end + 1 < lines.length) lines[end + 1] = `\x03${lines[end + 1]}`;
    else lines[end] += '\x03';
    inReply = !prompt && !status;
    i = end;
  }
  return lines.join('\n');
}

// A tool call is its `● Tool(args)` line (Codex: `• Ran cmd`, `• Explored`, `• Edited file`, `• Called`) plus
// the ⎿ / └ result and deeper-indented lines under it (wrapped arguments, output, diff rows). Each
// is marked as one card; the text inside is unchanged.
const isToolStart = (plain) => /^[●⏺] \S+\(|^• /.test(plain);
const isToolLine = (plain) => /^ {2}[⎿└│]|^ {3,}\S/.test(plain);

function markTools(text) {
  const lines = text.split('\n');
  const plain = lines.map((line) => line.replace(SGR, '').replace(/[\x02-\x07\x10-\x14]/g, ''));
  for (let i = 0; i < lines.length; i++) {
    if (!isToolStart(plain[i])) continue;
    let end = i;
    while (end + 1 < lines.length && isToolLine(plain[end + 1])) end++;
    // Codex replies start with `• ` too ("• Ran the suite; all green."); a call always has a result under it.
    if (end === i && plain[i].startsWith('• ')) continue;
    // Open after a prose block's closing mark; close before anything that opens on the next line.
    lines[i] = lines[i].replace(/^[\x03\x0f]*/, '$&\x0e');
    if (end + 1 < lines.length) lines[end + 1] = `\x0f${lines[end + 1]}`;
    else lines[end] += '\x0f';
    i = end;
  }
  return lines.join('\n');
}

// A table is the rows around a ruled line with column joints or gaps (`├───┼───┤`, `━━━  ━━━`). It scrolls sideways
// as one block, since wrapping would break its columns.
const TABLE_RULE = /^\s*[┌├└╞]?[─━═]{3,}(?:(?:[┬┼┴╪]| {1,3})[─━═]{3,})+[┐┤┘╡]?\s*$/;
const isTableRow = (plain) => TABLE_RULE.test(plain) || /^\s+[^\s│].*│|^\s*│.*│\s*$|^\s+│.*│|^ {3}\S.* {2,}\S/.test(plain);

function markTables(text) {
  const lines = text.split('\n');
  const plain = lines.map((line) => line.replace(SGR, '').replace(/[\x02-\x07\x0e-\x14]/g, ''));
  for (let i = 0; i < lines.length; i++) {
    if (!isTableRow(plain[i])) continue;
    let end = i;
    while (end + 1 < lines.length && isTableRow(plain[end + 1])) end++;
    if (plain.slice(i, end + 1).some((line) => TABLE_RULE.test(line))) {
      lines[i] = lines[i].replace(/^[\x03\x0f]*/, '$&\x13');
      if (end + 1 < lines.length) lines[end + 1] = `\x14${lines[end + 1]}`;
      else lines[end] += '\x14';
    }
    i = end;
  }
  return lines.join('\n');
}

function liftGrey(color) {
  return color.replace(/^rgb\((\d+),\1,\1\)$/, (match, v) => {
    if (v < 96 || v >= 224) return match;
    const g = Math.round(+v + ((224 - v) * 2) / 3);
    return `rgb(${g},${g},${g})`;
  });
}

// xterm 256-colour palette entries 16-255: a 6x6x6 cube, then a grey ramp.
function xterm256(n) {
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const level = (v) => (v ? 55 + v * 40 : 0);
  const i = n - 16;
  return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`;
}

// The colour state after every SGR code in the text.
function withSgr(state, text) {
  for (const [, params] of text.matchAll(/\x1b\[([0-9;]*)m/g)) applyGrCodes(state, params.split(';').map(Number));
  return state;
}

function applyGrCodes(state, codes) {
  let j = 0;
  while (j < codes.length) {
    const c = codes[j];
    if (isNaN(c) || c === 0) {
      // Reset
      state.bold = false; state.dim = false; state.italic = false;
      state.underline = false; state.strike = false;
      state.fg = null; state.bg = null;
    } else if (c === 1) {
      state.bold = true;
    } else if (c === 2) {
      state.dim = true;
    } else if (c === 3) {
      state.italic = true;
    } else if (c === 4) {
      state.underline = true;
    } else if (c === 9) {
      state.strike = true;
    } else if (c === 22) {
      state.bold = false; state.dim = false;
    } else if (c === 23) {
      state.italic = false;
    } else if (c === 24) {
      state.underline = false;
    } else if (c === 29) {
      state.strike = false;
    } else if (c >= 30 && c <= 37) {
      state.fg = COLOR_NAMES[c - 30];
    } else if (c === 39) {
      state.fg = null;
    } else if (c >= 40 && c <= 47) {
      state.bg = COLOR_NAMES[c - 40];
    } else if (c === 49) {
      state.bg = null;
    } else if (c >= 90 && c <= 97) {
      state.fg = `bright-${COLOR_NAMES[c - 90]}`;
    } else if (c >= 100 && c <= 107) {
      state.bg = `bright-${COLOR_NAMES[c - 100]}`;
    } else if (c === 38 || c === 48) {
      const key = c === 38 ? 'fg' : 'bg';
      if (codes[j + 1] === 5) {
        // 256-color: 38;5;n
        const n = codes[j + 2] || 0;
        state[key] = n < 8 ? COLOR_NAMES[n] : n < 16 ? `bright-${COLOR_NAMES[n - 8]}` : xterm256(Math.min(n, 255));
        j += 2;
      } else if (codes[j + 1] === 2) {
        // Truecolor: 38;2;r;g;b
        const [r, g, b] = codes.slice(j + 2, j + 5).map((v) => Math.min(255, Math.max(0, v || 0)));
        state[key] = `rgb(${r},${g},${b})`;
        j += 4;
      }
    }
    j++;
  }
}

// Codex's and agy's key hints under a menu; Claude's "Esc to cancel" is kept.
const MENU_HINT = /^\s*(?:Press enter to|↑\/↓|esc to cancel)/;

/**
 * The numbered question a CLI is waiting on: nothing but key hints follows its menu. Wrapped choices keep their
 * line breaks, since the pane does not say whether a break replaced a space. `context` is what is being approved,
 * `cursor` the highlighted choice and `text` the whole dialog.
 */
export function liveMenu(content) {
  const plain = String(content || '').replace(OSC, '').replace(SGR, '').split('\n').map((line) => line.trimEnd());
  const end = plain.findLastIndex((line) => line && !MENU_HINT.test(line));
  let first = end;
  while (first > 0 && plain[first] && !/^\s*(?:[›>❯] )?\s*1\. /.test(plain[first])) first--;
  const options = [];
  let cursor = -1;
  for (const line of plain.slice(first, end + 1)) {
    const choice = /^\s*(?:[›>❯]\s*)?(\d+)\. (.+)$/.exec(line);
    if (choice && Number(choice[1]) === options.length + 1) {
      if (/^\s*[›>❯]/.test(line)) cursor = options.length;
      options.push({ key: choice[1], label: choice[2] });
    }
    else if (options.length) options.at(-1).label += `\n${line.trim()}`;
  }
  const above = plain.slice(0, Math.max(first, 0));
  const start = above.findLastIndex((line) => /^[•◦●›❯]/.test(line)) + 1;
  let ask = above.findLastIndex((line, i) => i >= start && /^\s*(?:Would you like to|Do you want to) .+\?$/.test(line));
  if (ask < 0) ask = above.findLastIndex(Boolean);
  if (options.length < 2 || cursor < 0 || !/\?$/.test(above[ask] ?? '')) return null;
  // agy names the command above its question, under a rule; Codex below it.
  const from = above.findLastIndex((line, i) => i < ask && /^(?:[•◦●›❯]|─{3})/.test(line)) + 1;
  const context = above.filter((_, i) => i >= from && i !== ask).join('\n').trim();
  return { detail: above[ask].trim(), options, cursor, context, text: plain.slice(from, end + 1).join('\n') };
}

/**
 * While the control bar shows an approval's choices, drop the same question and
 * numbered menu from the terminal so the prompt appears once. What the CLI shows
 * between them (a command, its reason) and lines after the menu are kept, bar its
 * key hints; without a matching question and menu the text is unchanged.
 */
export function foldAnsweredMenu(text, interaction) {
  const question = interaction?.detail?.trim();
  if (!question || !interaction.options?.length) return text;
  const lines = text.split('\n');
  const plain = lines.map((line) => line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, ''));
  const start = plain.findLastIndex((line) => line.trim() === question);
  const choice = /^\s*(?:[❯›>]\s*)?\d+\.\s/;
  let first = -1;
  let end = -1;
  for (let i = start + 1; start >= 0 && i < plain.length; i++) {
    // Lines after a choice are its wrapped text (agy wraps to column 0); a blank line ends the menu.
    if (choice.test(plain[i]) || (end >= 0 && (/^\s+\S/.test(plain[i]) || (plain[i].trim() && plain[i - 1].length >= 60)))) {
      end = i;
      if (first < 0) first = i;
    }
    else if (plain[i].trim() ? !/^\s/.test(plain[i]) : end >= 0) break;
  }
  // Only the newest menu is live; if another follows (say its question wrapped and did not match), fold nothing.
  if (end < 0 || plain.slice(end + 1).some((line) => choice.test(line))) return text;
  return [...lines.slice(0, start), ...lines.slice(start + 1, first), ...lines.slice(end + 1).filter((_, i) => !MENU_HINT.test(plain[end + 1 + i]))].join('\n');
}

/**
 * The CLI's own input box (a rule, an empty ❯ line, a rule) at the foot of the pane repeats the
 * composer below it, so while it is empty it is dropped from the text. The status lines under it
 * (indented or right-aligned: `· ← 1 agent`, `✔ Update installed`, the remote-control link) come
 * back as `status`, without their padding, for a strip under the transcript. Anything typed into
 * the box, or output after it, keeps everything in place.
 */
export function splitCliFooter(text) {
  const lines = text.split('\n');
  const plain = lines.map(stripSgr);
  const at = plain.findLastIndex((line) => line.trim() === '❯');
  const rule = (line) => /^─{20,}$/.test(line?.trim() ?? '');
  const foot = plain.slice(at + 2).filter((line) => line.trim());
  if (at < 1 || !rule(plain[at - 1]) || !rule(plain[at + 1]) || foot.length > 4 || foot.some((line) => !/^\s/.test(line) && !MODE.test(line))) return { text, status: [] };
  // The mode moves to the composer's mode button (see permissionMode); a line left empty goes.
  const status = lines.slice(at + 2).map((line) => dropMode(line).replace(/^(?:\x1b\[[0-9;]*m|\s)+/, (lead) => lead.replace(/\s+/g, '')))
    .filter((line) => stripSgr(line).trim());
  return { text: lines.slice(0, at - 1).join('\n'), status };
}

// The CLI's permission mode: `⏵⏵ accept edits on (shift+tab to cycle) · `, `⏸ plan mode on …`.
const MODE = /(?:⏵⏵|⏸) (.+?) on\b(?: \(shift\+tab to cycle\))?(?: ·)? ?/;
const stripSgr = (line) => line.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

// Removes the mode's characters from a raw line, keeping every colour code so the rest keeps its style.
function dropMode(line) {
  const at = [];
  let plain = '';
  for (let i = 0; i < line.length;) {
    const code = /^\x1b\[[0-9;]*[a-zA-Z]/.exec(line.slice(i));
    if (code) { i += code[0].length; continue; }
    at.push(i);
    plain += line[i++];
  }
  const match = MODE.exec(plain);
  if (!match) return line;
  const drop = new Set(at.slice(match.index, match.index + match[0].length));
  return [...line.split('').keys()].filter((i) => !drop.has(i)).map((i) => line[i]).join('');
}

// The mode on the pane's last mode line ('accept edits', 'plan'), or '' in the default mode.
export function permissionMode(text) {
  const match = stripSgr(String(text || '')).split('\n').map((line) => MODE.exec(line)).findLast(Boolean);
  return match ? match[1].replace(/ mode$/, '') : '';
}
