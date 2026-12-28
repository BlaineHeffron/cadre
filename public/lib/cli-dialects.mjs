// Codex, Antigravity and Pi panes rewritten in Claude Code's layout (❯ prompt, ● reply, ● Tool(args) with a ⎿ result,
// ✶ / ✻ status, the ruled ❯ input box), so ansi-to-html.mjs renders every CLI one way.

const plainOf = (line) => line.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
const unpaint = (line) => line.replace(/\x1b\[(?:48;5;\d+|48;2;\d+;\d+;\d+|49)m/g, '');
const dedent = (line, width) => line.replace(new RegExp('^((?:\\x1b\\[[0-9;]*m)*) {' + width + '}'), '$1');
const RULE = '─'.repeat(40);
const isRule = (plain) => /^─{20,}$/.test(plain ?? '');
const PROMPT_PAINT = '\x1b[48;5;238m';
const working = (text) => `\x1b[36m✶ ${text.trim()}\x1b[0m`;
const quiet = (text) => `\x1b[90m✻ ${text.trim()}\x1b[0m`;
const call = (name, args, bullet = 32) => `\x1b[${bullet}m●\x1b[0m \x1b[1m${name}\x1b[0m(${args})`;
const prompt = (lines) => '\x1b[0m' + lines.map((line, i) => `${PROMPT_PAINT}${i ? '  ' : '❯ '}\x1b[39m${line}`).join('\n') + '\x1b[0m';

// An input box row holding nothing the operator typed: bare, or only the CLI's own grey placeholder.
const EMPTY_BOX = {
  codex: /^(?:\x1b\[[0-9;]*m)*›(?:\x1b\[[0-9;]*m| )*(?:\x1b\[2m[^\x1b]*(?:\x1b\[0?m)?)?$/,
  agy: /^(?:\x1b\[[0-9;]*m)*>(?:\x1b\[[0-9;]*m|\s)*(?:\S+ mode: [^\x1b]*(?:\x1b\[39m)?)?$/,
  pi: /^(?:\x1b\[[0-9;]*m|\s)*$/,
};
// Key hints and counters the page has no use for, and Codex's cut-off session title.
const FOOTER_NOISE = /^(?:← for agents · )?(?:\? for shortcuts|esc to (?:interrupt|cancel))(?: · |$)|^(?:[↑↓RW][\d.]+[kM]? |CH[\d.]+% )+| · (?:f2 to view|[^·]*…)$/g;

const footer = (line) => line.split(/ {3,}/).map((part) => plainOf(part).trim().replace(FOOTER_NOISE, '')).filter(Boolean).map((part) => `  ${part}`);

// Splits off the live input box, in Claude's form with its status rows below it, and drops the boxes the CLI left
// behind in the scrollback.
function splitBox(kind, lines) {
  const plain = lines.map(plainOf);
  const body = [];
  for (let i = 0; i < lines.length; i++) {
    const busy = kind === 'pi' && /^── [⠀-⣿] (.+?) ─+$/.exec(plain[i]);
    if (!(isRule(plain[i]) || busy) || !isRule(plain[i + 2])) { body.push(lines[i]); continue; }
    let end = i + 3;
    while (end < lines.length && plain[end].trim() && end < i + 7) end++;
    const live = !plain.slice(end).some((line) => line.trim());
    const empty = EMPTY_BOX[kind].test(lines[i + 1]);
    if (!live && !(empty || kind === 'codex')) { body.push(lines[i]); continue; }
    // agy opens its pickers below the box; they stay as drawn.
    if (!live && kind === 'agy') return { body, box: lines.slice(i + 3) };
    if (busy) body.push(`\x1b[49m ⠿ ${busy[1]}... (esc to interrupt)`, '');
    if (live) return { body, box: [RULE, empty ? '❯ ' : lines[i + 1].replace(/[›>]/, '❯'), RULE, ...lines.slice(i + 3, end).flatMap(footer)] };
    i = end - 1;
  }
  return { body, box: [] };
}

function codex(lines) {
  const plain = lines.map(plainOf);
  const out = [];
  let header = -1;
  lines.forEach((line, i) => {
    const text = plain[i];
    const busy = /^[•◦] (.+ \((?:\d+[hms] ?)+ • esc to interrupt\))$/.exec(text);
    if (/^ {2}>_ OpenAI Codex/.test(text)) {
      // Startup redraws its banner a few times before anything is said.
      if (header >= 0 && out.slice(header).every((row) => !/^\S/.test(plainOf(row)))) out.length = header;
      header = out.length;
    }
    if (busy) out.push(working(busy[1].replaceAll(' • ', ' · ')));
    else if (/^ {2}Worked for /.test(text)) out.push(quiet(text.replace(' • ', ' · ')));
    else if (/^› (?!\d+\. )/.test(text)) out.push(line.replace('›', '❯'));
    else if (/^• Running \S/.test(text) && line.includes('\x1b[1mRunning') && !/^ {2}[└│]/.test(plain[i + 1])) out.push(call('Running', text.slice(10), 90));
    // A call has its output or diff under it; every other bullet in column 0 is a reply.
    else if (/^• /.test(text) && !/^ {2}[└│]|^ {4,}\d/.test(plain[i + 1])) out.push(line.replace('•', '●'));
    // Highlighted code sits at the reply's own indent; a step further in it reads as code.
    else if (/^ {2,}\S/.test(text) && !line.replace(/\x1b\[38;2;[\d;]+m[^\x1b]*/g, '').replace(/\x1b\[[0-9;]*m/g, '').trim()) out.push(`  ${line}`);
    // The prompt's paint runs on past its last line.
    else if (!text.trim() && !/^ {2}\S/.test(plain[i + 1])) out.push('\x1b[49m');
    else out.push(line);
  });
  return out;
}

function agy(lines) {
  const plain = lines.map(plainOf);
  const out = [];
  let reply = false;
  let item = false;
  for (let i = 0; i < lines.length; i++) {
    const text = plain[i].trimEnd();
    // Inline code comes as a coloured chip; in backticks it reads as Claude's (in a table they would shift the columns).
    const line = text.includes('│') ? unpaint(lines[i]) : lines[i].replace(/\x1b\[38;5;\d+m\x1b\[48;5;\d+m([^\x1b]*)(\x1b\[[0-9;]*m)\x1b\[49m/g, '`$1`$2');
    const tool = /^● (\w+)(?: (\d+ \w+))? \((.*?)\)(?: \(ctrl\+o to expand\))?$/.exec(text);
    const said = (row) => /^\x1b\[1m\x1b\[38;5;\d+m(?:> | {2})/.test(lines[row] ?? '');
    if (/^\S/.test(text)) reply = false;
    if (!text || /^ {2}•/.test(text)) item = Boolean(text);
    if (/[▀▄█]/.test(text)) {
      const label = text.replace(/^[\s▀▄█]+/, '');
      if (label) out.push(`  \x1b[90m${label}\x1b[0m`);
    } else if (isRule(text) && said(i + 1)) continue;
    else if (/^> /.test(text) && said(i)) {
      const start = i;
      while (said(i + 1) || (!plain[i + 1]?.trim() && said(i + 2))) i++;
      out.push(prompt(plain.slice(start, i + 1).map((row) => row.slice(2))));
    } else if (tool) out.push(call(tool[1], [tool[2], tool[3]].filter(Boolean).join(': ')));
    else if (/^[○▸] Thought for /.test(text)) out.push(quiet(text.slice(2).replace(' (ctrl+o to expand)', '')));
    else if (/^[⠁-⣿] /.test(text)) {
      if (plainOf(out.at(-1) ?? '')) out.push('');
      out.push(working(text.slice(2)));
      if (/^└ Tip:/.test(plain[i + 1])) i++;
    } else if (/^ {2}(?!\d+\. |↑)[^\s•\u2500-\u257F]/.test(text) && !reply) {
      out.push(`● ${dedent(line, 2)}`);
      reply = true;
    } else out.push(item && /^ {2}[^\s•]/.test(text) ? `  ${line}` : line);
  }
  return out;
}

// Pi paints prompts and tool calls as blocks of one background, a tool's title in bold.
function pi(lines) {
  const out = [];
  let paint = '';
  let block = [];
  // No reply comes before the first prompt under Pi's banner.
  let reply = lines.some((line) => /[▀▄█]/.test(line));
  const flush = () => {
    const rows = block.filter((row) => plainOf(row.line).trim());
    const bg = block[0]?.paint;
    block = [];
    if (!rows.length) return;
    reply = false;
    const text = rows.map((row) => unpaint(dedent(row.line, 1)));
    if (!rows[0].bold) return void out.push(prompt(text), '');
    const body = rows.findIndex((row) => !row.bold);
    const title = text.slice(0, body < 0 ? undefined : body).map((row) => plainOf(row).trim());
    const [, name, args] = /^(\S+) ?(.*)$/s.exec(title.join(/^\$/.test(title[0]) ? ' ' : ''));
    out.push(call(name === '$' ? 'Bash' : name[0].toUpperCase() + name.slice(1), args, /^(?:52|53|88|89|95)$/.test(bg) ? 31 : 32));
    if (body > 0) out.push(...text.slice(body).map((row, i) => `\x1b[0m  ${i ? ' ' : '⎿'}  ${row}`));
    out.push('\x1b[0m');
  };
  for (const line of lines) {
    const before = paint;
    for (const [, on, off] of line.matchAll(/\x1b\[(?:48;[25];([\d;]+)|(0?|49))m/g)) paint = on ?? (off === undefined ? paint : '');
    const text = plainOf(line).trimEnd();
    if (paint && (text || before)) {
      const bold = /^(?:\x1b\[[0-9;]*m|\s)*\x1b\[1m/.test(line);
      if (bold && block.slice(-2).length === 2 && block.slice(-2).every((row) => !plainOf(row.line).trim())) flush();
      block.push({ line, paint, bold });
      continue;
    }
    if (paint) { block.push({ line, paint }); continue; }
    if (block.length) flush();
    const busy = /^ [⠁-⣿] (.+)$/.exec(text);
    if (busy) out.push(working(busy[1].replace(/\.\.\./, '…')));
    else if (/^ ```/.test(text)) continue;
    else if (/^ \S/.test(text) && /^(?:\x1b\[[0-9;]*m|\s)*\x1b\[3m/.test(line)) {
      // Thinking: each paragraph is one quiet line, which reflows.
      if (plainOf(out.at(-1) ?? '').startsWith('✻')) out.push(out.pop().replace(/\x1b\[0m$/, ` ${text.trim()}\x1b[0m`));
      else out.push(quiet(text));
      reply = false;
    } else if (/[▀▄█]/.test(text)) out.push(`  \x1b[90m${text.replace(/[▀▄█]+/g, '').trim()}\x1b[0m`);
    else if (/^ [^\s\u2500-\u257F-]/.test(text) && !reply) {
      out.push(`● ${unpaint(dedent(line, 1))}`);
      reply = true;
    } else {
      out.push(/^ /.test(text) ? ` ${line}` : line);
    }
  }
  flush();
  return out;
}

const DIALECTS = { codex, agy, pi };

export function claudeLayout(kind, content) {
  if (!DIALECTS[kind]) return content;
  // Their near-white body text is the page's own text colour, in either theme.
  const { body, box } = splitBox(kind, content.replace(/\x1b\[38;5;25[45]m/g, '\x1b[39m').split('\n'));
  // One blank line parts blocks; these CLIs leave two or three.
  const rows = DIALECTS[kind](body).join('\n').split('\n');
  return [...rows.filter((row, i) => plainOf(row).trim() || (i && plainOf(rows[i - 1]).trim())), ...box].join('\n');
}
