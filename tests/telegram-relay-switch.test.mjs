import { it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSentStore, TelegramRelayLoop } from '../modules/telegram/relay.mjs';
import { buildBindingStore, piTranscriptDir } from '../modules/telegram/binding.mjs';
import { recordHookPayload } from '../modules/agent/hook-events.mjs';

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const line = (record) => `${JSON.stringify(record)}\n`;
const providers = {
  codex: {
    path: (dir, id) => join(dir, `rollout-${id}.jsonl`),
    header: (id, workDir) => ({ type: 'session_meta', timestamp: at(0), payload: { id, session_id: id, cwd: workDir, originator: 'dueno-moved' } }),
    reply: (text, second) => ({ type: 'response_item', timestamp: at(second), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }),
  },
  pi: {
    path: (dir, id) => join(dir, `2026_${id}.jsonl`),
    header: (id, workDir) => ({ type: 'session', timestamp: at(0), id, cwd: workDir }),
    reply: (text, second) => ({ type: 'message', timestamp: at(second), message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  },
};

// Runs the relay over real transcripts; `run` drives the session through its conversations.
async function relaying(runtime, run) {
  const provider = providers[runtime];
  const root = await mkdtemp(join(tmpdir(), 'cadre-relay-switch-'));
  try {
    const workDir = join(root, 'work');
    const dir = runtime === 'pi' ? piTranscriptDir(join(root, 'agent'), workDir) : join(root, 'codex');
    await mkdir(dir, { recursive: true });
    const session = { id: 'moved', tmuxSession: `${runtime}-moved`, workDir, runtime };
    const sent = [];
    const relay = () => new TelegramRelayLoop({
      sender: { async deliver({ text }) { sent.push(text); return { msgId: sent.length }; } },
      sentStore: buildSentStore({ stateDir: root }),
      bindingStore: buildBindingStore({ stateDir: root }),
      listSessions: async () => [session],
      bindingDeps: { codexSessionsDir: join(root, 'codex'), piAgentDir: join(root, 'agent') },
      agentBusStatePaths: [],
    });
    let loop = relay();
    const path = (id) => provider.path(dir, id);
    // Appends a record and dates the file then, as a live transcript is.
    const write = async (id, record, second) => {
      await appendFile(path(id), line(record));
      await utimes(path(id), new Date(at(second)), new Date(at(second)));
    };
    await run({
      path,
      write,
      session,
      workDir,
      start: (id) => writeFile(path(id), line(provider.header(id, workDir))),
      say: (id, text, second) => write(id, provider.reply(text, second), second),
      restart: () => { loop = relay(); },
      async expect(id, ...texts) {
        session.cliSessionId = id;
        sent.length = 0;
        await loop.step();
        await loop.step();
        assert.deepEqual(sent, texts);
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('follows a Codex session across conversations, sending each reply once', async () => {
  await relaying('codex', async ({ start, say, write, restart, expect }) => {
    await start('first');
    await say('first', 'first reply', 10);
    await expect('first', 'first reply');

    await start('cleared');
    await say('cleared', 'after clear', 20);
    // The old rollout gets a late write and is the newest again.
    await write('first', { type: 'event_msg', timestamp: at(25), payload: { type: 'token_count' } }, 25);
    await expect('cleared', 'after clear');

    restart();
    await say('first', 'after resume', 30);
    await expect('first', 'after resume');
    await say('cleared', 'back again', 40);
    await expect('cleared', 'back again');
  });
});

it('follows a Pi session across conversations without replaying resumed history', async () => {
  await relaying('pi', async ({ path, start, say, workDir, expect }) => {
    // What the Pi extension reports before each turn.
    const prompt = (id) => recordHookPayload({ session_id: id, transcript_path: path(id), cwd: workDir, hook_event_name: 'UserPromptSubmit' },
      { provider: 'pi', duenoSessionId: 'moved', workDir, logOnly: true });
    // Written after this session's first conversation, so no timestamp marks it as history.
    await start('resumed');
    await say('resumed', 'old history', 25);
    await start('first');
    await prompt('first');
    await say('first', 'first reply', 10);
    await expect('first', 'first reply');

    await start('cleared');
    await prompt('cleared');
    await say('cleared', 'after new', 20);
    await expect('cleared', 'after new');

    await prompt('resumed');
    await say('resumed', 'after resume', 30);
    await prompt('resumed');
    await expect('resumed', 'after resume');

    await prompt('first');
    await say('first', 'back again', 40);
    await expect('first', 'back again');
  });
});
