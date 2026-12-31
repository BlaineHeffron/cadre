import { it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSentStore, TelegramRelayLoop } from '../modules/telegram/relay.mjs';
import { buildBindingStore, piTranscriptDir } from '../modules/telegram/binding.mjs';
import { recordHookPayload } from '../modules/agent/hook-events.mjs';

const at = (second) => new Date(Date.UTC(2026, 0, 1) + second * 1000).toISOString();
const line = (records) => [records].flat().map((record) => `${JSON.stringify(record)}\n`).join('');
const providers = {
  codex: {
    path: (dir, id) => join(dir, `rollout-${id}.jsonl`),
    header: (id, workDir, timestamp) => ({ type: 'session_meta', timestamp, payload: { timestamp, id, session_id: id, cwd: workDir, originator: 'dueno-moved' } }),
    // A turn: its start, then the reply.
    reply: (text, second) => [
      { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: `turn-${text}`, started_at: Math.floor(Date.parse(at(second)) / 1000) } },
      { type: 'response_item', timestamp: at(second), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } },
    ],
  },
  pi: {
    path: (dir, id) => join(dir, `2026_${id}.jsonl`),
    header: (id, workDir, timestamp) => ({ type: 'session', timestamp, id, cwd: workDir }),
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
    let clock = Date.parse(at(0));
    // The newest write so far, which dates a conversation started now.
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
      clock = Math.max(clock, Date.parse(at(second)));
      await appendFile(path(id), line(record));
      await utimes(path(id), new Date(at(second)), new Date(at(second)));
    };
    await run({
      path,
      write,
      workDir,
      start: (id) => writeFile(path(id), line(provider.header(id, workDir, new Date(clock).toISOString()))),
      say: (id, text, second) => write(id, provider.reply(text, second), second),
      restart: () => { loop = relay(); },
      // A binding an earlier relay left.
      async bind(id, cliSessionId) {
        const store = buildBindingStore({ stateDir: root });
        await store.load();
        await store.bind(session.id, { path: path(id), anchor: 'hook', cliSessionId });
      },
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
  await relaying('codex', async ({ path, workDir, start, say, write, restart, expect }) => {
    // Never bound: an earlier conversation of this session, and one the registry names before it can be read.
    await start('older');
    await say('older', 'older history', 5);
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

    await say('cleared', 'stale', 45);
    await expect('missing');
    await expect('cleared', 'stale');

    await say('older', 'resumed older', 50);
    await expect('older', 'resumed older');

    // A fork copies earlier turns into the new rollout, keeping their start times.
    const fork = providers.codex.header('forked', workDir, at(60));
    fork.payload.forked_from_id = 'first';
    await writeFile(path('forked'), line([fork, ...providers.codex.reply('first reply', 10), ...providers.codex.reply('older history', 55)]));
    await say('forked', 'after fork', 61);
    await expect('forked', 'after fork');
  });
});

const lateWrite = (second) => [{ type: 'event_msg', timestamp: at(second), payload: { type: 'token_count' } }, second];

it('keeps the first reply of a Codex conversation the relay reaches late', async () => {
  await relaying('codex', async ({ start, say, write, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    await say('b', 'B', 20);
    await start('c');
    await say('c', 'C', 22);
    await write('b', ...lateWrite(25));
    await expect('b', 'B');
    await expect('c', 'C');
  });
});

it('keeps a Codex turn started in the same second as the last one left', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('b');
    await say('b', 'B', 20);
    await expect('b', 'B');
    await start('c');
    await say('c', 'C', 20.9);
    await expect('c', 'C');
  });
});

it('looks again for the Codex conversation when the binding does not name one', async () => {
  await relaying('codex', async ({ start, say, bind, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await bind('a', '');
    await start('b');
    await say('b', 'B', 20);
    await expect('b', 'B');
  });
});

it('binds the current Codex conversation first even when an older rollout is newer', async () => {
  await relaying('codex', async ({ start, say, write, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await start('b');
    await say('b', 'B', 20);
    await write('a', ...lateWrite(25));
    await expect('b', 'B');
  });
});

it('skips what a left Codex conversation gained before the session returned to it', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    await say('b', 'B', 20);
    await expect('b', 'B');
    await say('a', 'away', 25);
    await say('b', 'B2', 30);
    await expect('b', 'B2');
    await say('a', 'new', 40);
    await expect('a', 'new');
  });
});

it('skips the history of a resumed Codex conversation, however little the one left has said', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('b');
    await say('b', 'history', 5);
    // Bound before it has said anything.
    await start('a');
    await expect('a');
    await expect('b');
    await say('b', 'new', 20);
    await expect('b', 'new');
  });
});

it('skips history a Codex conversation gained before the last reply sent from another', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    await say('b', 'history', 20);
    await say('a', 'A2', 30);
    await expect('a', 'A2');
    await say('b', 'new', 40);
    await expect('b', 'new');
  });
});

// With one writer assumed, nothing marks what the conversation gained while away as history.
it('sends every unread turn of a Codex conversation the session returned to', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    await say('b', 'B', 20);
    await expect('b', 'B');
    await say('a', 'A25', 25);
    await say('a', 'A40', 40);
    await expect('a', 'A25\n\nA40');
  });
});

it('sends a turn a Codex fork took in the second it was made', async () => {
  await relaying('codex', async ({ path, workDir, start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    const fork = providers.codex.header('forked', workDir, at(15.1));
    fork.payload.forked_from_id = 'a';
    await writeFile(path('forked'), line([fork, ...providers.codex.reply('A', 10)]));
    await say('forked', 'new1', 15.9);
    await say('forked', 'new2', 30);
    await expect('forked', 'new1\n\nnew2');
  });
});

for (const way of ['resume', 'return', 'fork']) {
  it(`sends every turn a Codex ${way} took before the relay saw it`, async () => {
    await relaying('codex', async ({ path, workDir, start, say, expect }) => {
      await start('b');
      await say('b', 'history', 5);
      if (way === 'return') await expect('b', 'history');
      await start('a');
      await say('a', 'A', 10);
      await expect('a', 'A');
      const id = way === 'fork' ? 'forked' : 'b';
      if (way === 'fork') {
        const fork = providers.codex.header(id, workDir, at(15));
        fork.payload.forked_from_id = 'b';
        await writeFile(path(id), line([fork, ...providers.codex.reply('history', 5)]));
      }
      await say(id, 'new1', 20);
      await say(id, 'new2', 30);
      await expect(id, 'new1\n\nnew2');
    });
  });
}

it('keeps a new Codex conversation when the old one is written before the relay reads it', async () => {
  await relaying('codex', async ({ start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    await say('b', 'B', 20);
    await say('a', 'outside', 25);
    await expect('b', 'B');
  });
});

it('sends every turn of a new Codex conversation that records no turn times or ids', async () => {
  await relaying('codex', async ({ start, say, write, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    await start('b');
    for (const [text, second] of [['B', 20], ['B2', 21]]) {
      const [, reply] = providers.codex.reply(text, second);
      await write('b', [{ type: 'event_msg', payload: { type: 'task_started' } }, reply], second);
    }
    await expect('b', 'B\n\nB2');
  });
});

it('skips a turn a Codex fork copied from the second it was made in', async () => {
  await relaying('codex', async ({ path, workDir, start, say, expect }) => {
    await start('a');
    await say('a', 'A', 10);
    await expect('a', 'A');
    const fork = providers.codex.header('forked', workDir, at(15.9));
    fork.payload.forked_from_id = 'unseen';
    await writeFile(path('forked'), line([fork, ...providers.codex.reply('copied', 15.1)]));
    await say('forked', 'new', 20);
    await expect('forked', 'new');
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
