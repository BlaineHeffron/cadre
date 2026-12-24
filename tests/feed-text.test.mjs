import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feedMessages, feedText, firstLine, splitDeliveries } from '../public/lib/feed-text.mjs';
import { renderBusEnvelope } from '../modules/agent-bus/envelope.mjs';

test('strips paste wrappers and skips lines that say nothing', () => {
  for (const tag of [['<pasted_content id="7">', '</pasted_content id="7">'], ['<\\pasted_content id="7">', '<\\/pasted_content>']]) {
    assert.equal(feedText(`${tag[0]}\nFix the export\n${tag[1]}`), 'Fix the export');
  }
  assert.equal(firstLine('<pasted_content id="7">\n---\n\n## Fix the export\nDetails\n</pasted_content>'), 'Fix the export');
  for (const empty of ['No response requested.', 'no response needed', '---', '', null, '<pasted_content id="7"></pasted_content>']) assert.equal(feedText(empty), '');
  assert.equal(feedText('No response requested by the client yet.'), 'No response requested by the client yet.');
  assert.equal(firstLine('修复导出'), '修复导出');
  assert.deepEqual(feedMessages([
    { role: 'user', text: '<environment_context>cwd</environment_context>' }, { role: 'assistant', text: 'No response requested.' }, { role: 'assistant', text: 'Done' },
  ]), [{ role: 'assistant', text: 'Done' }]);
});

test('splits the messages Cadre delivered out of the turn that carried them', () => {
  const from = { kind: 'codex', sessionId: 'x1' };
  const room = renderBusEnvelope({ id: 'm1', threadId: 'r1', from, body: 'Two findings.\n\n1. Cap' }, { id: 'm0', from, body: 'Please review' });
  const dm = renderBusEnvelope({ id: 'm2', threadId: 'd1', from, body: 'long '.repeat(2000), type: 'message', metadata: { dm: true, summary: 'Audit done' } });
  const [first, second, typed, reply] = splitDeliveries([
    { role: 'user', text: `${room}\n\n${dm}\n\nAlso check the docs`, timestamp: 5 }, { role: 'assistant', text: 'On it' },
  ]);
  assert.deepEqual(first, { role: 'user', text: 'Two findings.\n\n1. Cap', timestamp: 5, room: 'r1', from });
  assert.equal(second.room, 'd1');
  assert.equal(firstLine(second.text), 'Audit done');
  assert.deepEqual(typed, { role: 'user', text: 'Also check the docs', timestamp: 5 });
  assert.deepEqual(reply, { role: 'assistant', text: 'On it' });
});
