import { h } from 'preact';
import { feedMessages, firstLine, splitDeliveries } from '../lib/feed-text.mjs';
import { age } from '../pages/agent-collab/format.mjs';
import { MAX_RENDERED_MARKDOWN_CHARS, MarkdownMath } from './markdown-math.mjs';
import { stripAnsi } from './terminal.mjs';

const USER_PROMPT = /^\s*[›❯]\s?(.*)$/u;

export function parseRenderedTranscript(content = '') {
  const lines = stripAnsi(String(content)).replace(/\r/g, '').split('\n');
  const prelude = [];
  const turns = [];
  let turn = null;
  let readingUser = false;

  for (const line of lines) {
    const prompt = line.match(USER_PROMPT);
    if (prompt) {
      if (turn) turns.push(turn);
      turn = { user: [prompt[1]], assistant: [] };
      readingUser = true;
      continue;
    }

    if (!turn) {
      prelude.push(line);
      continue;
    }

    if (readingUser && line.trim() === '') {
      readingUser = false;
      continue;
    }

    if (readingUser) {
      turn.user.push(line.replace(/^\s{2}/, ''));
    } else {
      turn.assistant.push(line);
    }
  }

  if (turn) turns.push(turn);
  const clean = (value) => value.join('\n').trim();
  return {
    prelude: clean(prelude),
    turns: turns.map(({ user, assistant }) => ({
      user: clean(user),
      assistant: clean(assistant),
    })),
  };
}

// Splits text into Markdown documents under the render cap, at paragraph
// breaks where possible, so no part of a long message is truncated.
export function markdownChunks(text = '') {
  const chunks = [];
  let rest = String(text);
  while (rest.length > MAX_RENDERED_MARKDOWN_CHARS) {
    const paragraph = rest.lastIndexOf('\n\n', MAX_RENDERED_MARKDOWN_CHARS);
    const cut = paragraph > 0 ? paragraph : MAX_RENDERED_MARKDOWN_CHARS;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  chunks.push(rest);
  return chunks;
}

const FOLD_USER_CHARS = 600;

// A delivered child or room message, or a long prompt, as one line that opens to the whole text.
function FoldedMessage({ message, label, href }) {
  return h('details', { class: 'transcript-fold' },
    h('summary', null, h('strong', null, label), h('span', { class: 'transcript-fold-line' }, firstLine(message.text)), h('span', { class: 'fleet-meta' }, message.timestamp ? age(message.timestamp) : '')),
    href ? h('a', { class: 'btn', href }, 'Open') : null,
    h(MarkdownMath, { content: message.text }));
}

// A Codex log opens with what Codex itself injected; a user message that only mentions these tags is kept.
const CODEX_CONTEXT = /^(?=[#<])(?:# AGENTS\.md instructions[^\n]*\s+<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>\s*)?(?:<environment_context>[\s\S]*<\/environment_context>\s*)?$/;

// `messages` is a page of the session log whose earliest line is at byte
// offset `start`. Messages render separately, in cap-sized chunks, so the
// per-document Markdown cap cannot cut off a long conversation.
// `feed` ({ name, sender }) shows a conversation to skim: the agent's name and message ages, no injected
// context, and what children and rooms delivered as one-line entries named and linked by sender(delivery).
export function RenderedTranscript({ content = '', messages = null, start = 0, onLoadEarlier, feed = null, provider = '' }) {
  if (messages) {
    const seen = {};
    const shown = feed ? splitDeliveries(feedMessages(messages))
      : messages.filter(({ role, text }) => !(provider === 'codex' && role === 'user' && CODEX_CONTEXT.test(text)));
    return h('div', {
      class: 'rendered-transcript',
      'aria-label': 'Rendered session transcript',
    },
    start > 0
      ? h('button', { class: 'btn', onClick: onLoadEarlier }, 'Load earlier messages')
      : null,
    ...shown.map((message, index) => {
      const speaker = message.role === 'user' ? 'user' : 'ai';
      // A live page slides along its log, so a timestamp names a message better than its position does.
      const id = `${message.timestamp}-${speaker}`;
      seen[id] = (seen[id] || 0) + 1;
      const key = message.timestamp ? `${id}-${seen[id]}` : `message-${start + index}`;
      if (message.from) return h(FoldedMessage, { key, message, ...feed.sender(message) });
      if (feed && speaker === 'user' && message.text.length > FOLD_USER_CHARS) return h(FoldedMessage, { key, message, label: 'You' });
      return h('section', { class: 'transcript-turn', key },
        h('div', { class: `transcript-speaker transcript-${speaker}-label` }, ...(feed
          ? [speaker === 'user' ? 'You' : feed.name, message.timestamp ? h('span', { class: 'fleet-meta' }, age(message.timestamp)) : null]
          : [speaker === 'user' ? 'User' : 'AI'])),
        ...markdownChunks(message.text).map((chunk, part) =>
          h(MarkdownMath, { content: chunk, className: `transcript-${speaker}`, key: part })),
      );
    }));
  }

  const transcript = parseRenderedTranscript(content);

  return h('div', {
    class: 'rendered-transcript',
    'aria-label': 'Rendered session transcript',
  },
  transcript.prelude
    ? h(MarkdownMath, { content: transcript.prelude, className: 'transcript-prelude' })
    : null,
  ...transcript.turns.map((turn, index) =>
    h('section', { class: 'transcript-turn', key: `turn-${index}` },
      h('div', { class: 'transcript-speaker transcript-user-label' }, 'User'),
      h(MarkdownMath, { content: turn.user, className: 'transcript-user' }),
      turn.assistant
        ? h('hr', { class: 'transcript-speaker-divider', 'aria-hidden': 'true' })
        : null,
      turn.assistant
        ? h('div', { class: 'transcript-speaker transcript-ai-label' }, 'AI')
        : null,
      turn.assistant
        ? h(MarkdownMath, { content: turn.assistant, className: 'transcript-ai' })
        : null,
    )
  ));
}
