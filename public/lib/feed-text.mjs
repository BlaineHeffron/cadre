// What a transcript says once its wrappers are gone; shared by the server's Task and Latest lines and the browser's feeds.

// Provider-injected context (Codex <environment_context>, <user_instructions>, ...) is not conversation.
export const INJECTED_CONTEXT = /^(?:<[a-z_-]+>|# AGENTS\.md instructions\b)/i;
// Claude Code wraps pasted text, which includes everything Cadre injects, in these tags; some logs escape them.
const PASTE_TAG = /<[\\/]*pasted_content\b[^>]*>/gi;
// Rules, fences and the stock reply to a turn that needed none.
const NON_CONTENT = /^(?:[^\p{L}\p{N}]*|no response (?:requested|needed)\.?)$/iu;
// A room message or DM as Cadre injects it (modules/agent-bus/envelope.mjs), without its reply-to and type lines.
const ENVELOPE = /\[(DM|ROOM_MESSAGE) id=\S+ room=(\S+) from=([^\s:\]]+):([^\s\]]+)\]\n(?:In reply to .*\n)?(?:Type: .*\n)?(?:Summary: )?([\s\S]*?)\n\[\/\1\](?:\nReply: room_send\(.*)?/g;

const contentLine = (text) => text.split('\n').find((line) => !NON_CONTENT.test(line.trim()));

export function feedText(text) {
  const clean = String(text || '').replace(PASTE_TAG, '').trim();
  return contentLine(clean) ? clean : '';
}

export const firstLine = (text) => (contentLine(feedText(text)) || '').replace(/^\s*#+\s*/, '').trim();

export function feedMessages(messages = []) {
  return messages.map((message) => ({ ...message, text: feedText(message.text) }))
    .filter(({ role, text }) => text && !(role === 'user' && INJECTED_CONTEXT.test(text)));
}

// Splits the room messages and DMs out of the user turns that delivered them: { from, room, text, timestamp }.
export function splitDeliveries(messages) {
  return messages.flatMap((message) => {
    if (message.role !== 'user') return [message];
    const deliveries = [...message.text.matchAll(ENVELOPE)].map(([, , room, kind, sessionId, text]) => ({ ...message, room, from: { kind, sessionId }, text }));
    const typed = message.text.replace(ENVELOPE, '').trim();
    return typed ? [...deliveries, { ...message, text: typed }] : deliveries;
  });
}
