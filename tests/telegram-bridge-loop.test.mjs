import { describe, it, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultSendSessionInput, TelegramBridgeLoop } from '../modules/telegram/bridge-loop.mjs';
import { TelegramSender } from '../modules/telegram/sender.mjs';
import { buildSentStore, TelegramRelayLoop } from '../modules/telegram/relay.mjs';
import { buildBindingStore } from '../modules/telegram/binding.mjs';
import { AgentBusStore } from '../modules/agent-bus/store.mjs';
import { updateAgentProviderPreferences } from '../modules/agent/provider-preferences.mjs';
import { stopSpeechEngine } from '../modules/telegram/tts.mjs';
import { fakeSpeechEngine } from './helpers/fake-speech-engine.mjs';

async function withTempState(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dueno-telegram-bridge-'));
  await writeFile(join(dir, 'config.env'), 'TELEGRAM_BOT_TOKEN="secret-token"\nTELEGRAM_CHAT_ID=-100123\n');
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function session(overrides = {}) {
  return {
    id: 'session-123456',
    tmuxSession: 'codex-session-123456',
    workDir: '/tmp/project',
    runtime: 'codex',
    ...overrides,
  };
}

function selectionState(revision = 3, fingerprint = `selection-${revision}`) {
  return {
    revision,
    status: 'blocked',
    interaction: { kind: 'selection', fingerprint },
  };
}

test('a voice note is Ogg Opus in the voice saved in Settings', async (t) => {
  const previous = { ...process.env };
  await withTempState(async (dir) => {
    t.after(() => {
      for (const key of ['PATH', 'AGENT_PROVIDER_PREFERENCES_FILE']) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    });
    const requests = await fakeSpeechEngine(dir, fileURLToPath(new URL('fixtures/audio/jfk-1961-inaugural.mp3', import.meta.url)));
    Object.assign(process.env, { PATH: `${dir}:${previous.PATH}`, AGENT_PROVIDER_PREFERENCES_FILE: join(dir, 'preferences.json') });
    await updateAgentProviderPreferences({ speechVoice: 'am_fenrir' });
    const voices = [];
    const sender = new TelegramSender({
      stateDir: dir,
      fetchImpl: async (url, options) => {
        if (url.endsWith('/sendVoice')) voices.push(Buffer.from(await options.body.get('voice').arrayBuffer()));
        return response({ ok: true, result: true });
      },
    });
    const loop = new TelegramBridgeLoop({ sender, stateDir: dir, logger: { warn() {} } });
    try {
      await loop.enqueueTtsJob({ text: 'The release is ready.', message: { message_thread_id: 7, message_id: 8 } });
    } finally {
      stopSpeechEngine();
    }
    assert.deepEqual(await requests(), [{ text: 'The release is ready.', voice: 'am_fenrir' }]);
    assert.equal(voices.length, 1);
    assert.ok(voices[0].includes('OpusHead'));
  });
});

function buildLoop({ stateDir, inputs, sessions = [session()], fetchCalls = [], voices = [], speeches = [] }) {
  const sender = new TelegramSender({
    stateDir,
    fetchImpl: async (url, options = {}) => {
      const isJson = typeof options.body === 'string';
      fetchCalls.push({ url, body: isJson ? JSON.parse(options.body) : null, options });
      if (url.endsWith('/sendVoice')) voices.push(options.body);
      return response({ ok: true, result: true });
    },
  });
  return new TelegramBridgeLoop({
    sender,
    stateDir,
    listSessions: async () => sessions,
    sendSessionInput: async (input) => {
      inputs.push(input);
      return { ok: true };
    },
    synthesizeSpeech: async (text) => {
      speeches.push(text);
      return Buffer.from('OGG');
    },
    now: () => 5000,
    logger: { warn() {} },
  });
}

describe('telegram bridge inbound loop', () => {
  it('routes Pi/OpenCode Go free text to the Pi session API', async () => {
    const calls = [];
    await defaultSendSessionInput({
      session: { id: '34845546', runtime: 'pi' },
      text: 'continue',
      requestImpl: async (path, options) => {
        calls.push({ path, options });
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(calls[0].path, '/api/pi/sessions/34845546/input');
    assert.deepEqual(calls[0].options.body, {
      text: 'continue',
      enter: true,
      source: 'telegram_answer',
    });
  });

  it('omits interaction guards for ordinary free-text session input', async () => {
    let request = null;
    await defaultSendSessionInput({
      session: session({
        state: {
          revision: 7,
          interaction: { kind: 'free_text', fingerprint: 'prompt-7' },
        },
      }),
      text: 'Continue',
      requestImpl: async (path, options) => {
        request = { path, options };
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(request.options.body.text, 'Continue');
    assert.equal('expectedFingerprint' in request.options.body, false);
  });

  it('routes Codex selection answers through guarded dialog keys', async () => {
    let request = null;
    await defaultSendSessionInput({
      session: session({
        state: {
          revision: 9,
          interaction: { kind: 'selection', fingerprint: 'selection-9' },
        },
      }),
      text: '2',
      interactionAnswer: true,
      requestImpl: async (path, options) => {
        request = { path, body: options.body };
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(request.path, '/api/codex/sessions/session-123456/keys');
    assert.deepEqual(request.body, {
      keys: '2',
      expectedRevision: 9,
      expectedFingerprint: 'selection-9',
      expectedInteractionKind: 'selection',
    });
  });

  it('keeps Codex non-selection answers as submitted text', async () => {
    let request = null;
    await defaultSendSessionInput({
      session: session({
        state: {
          revision: 10,
          interaction: { kind: 'confirmation', fingerprint: 'confirmation-10' },
        },
      }),
      text: 'y',
      interactionAnswer: true,
      requestImpl: async (path, options) => {
        request = { path, body: options.body };
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(request.path, '/api/codex/sessions/session-123456/input');
    assert.deepEqual(request.body, {
      text: 'y',
      enter: true,
      source: 'telegram_answer',
      expectedRevision: 10,
      expectedFingerprint: 'confirmation-10',
      expectedInteractionKind: 'confirmation',
    });
  });

  it('does not attach interaction guards to plain Telegram text', async () => {
    let body = null;
    await defaultSendSessionInput({
      session: session({
        state: {
          revision: 9,
          interaction: { kind: 'guardrail', fingerprint: 'guardrail-9' },
        },
      }),
      text: 'Continue after verification',
      requestImpl: async (_path, options) => {
        body = options.body;
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(body.expectedRevision, undefined);
    assert.equal(body.expectedFingerprint, undefined);
    assert.equal(body.expectedInteractionKind, undefined);
  });

  it('routes Claude interaction answers through the guarded keys endpoint', async () => {
    let request = null;
    await defaultSendSessionInput({
      session: session({
        runtime: 'claude',
        state: {
          revision: 12,
          interaction: { kind: 'selection', fingerprint: 'selection-12' },
        },
      }),
      text: '2',
      interactionAnswer: true,
      requestImpl: async (path, options) => {
        request = { path, body: options.body };
        return { statusCode: 200, payload: { ok: true } };
      },
    });

    assert.equal(request.path, '/api/claude/sessions/session-123456/keys');
    assert.deepEqual(request.body, {
      keys: '2',
      expectedRevision: 12,
      expectedFingerprint: 'selection-12',
      expectedInteractionKind: 'selection',
    });
  });

  it('loads the legacy update offset when bridge_state.json is absent', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, '.last_update_id'), '123456789\n');
      const inputs = [];
      const loop = buildLoop({ stateDir, inputs });

      assert.equal(await loop.loadOffset(), 123456789);
      assert.equal(loop.status().offset, 123456789);
    });
  });

  it('routes a forum-thread text reply to the mapped session', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': {
          thread_id: 177,
          session_id: 'session-123456',
          cwd: '/tmp/project',
          tmux_session: 'codex-session-123456',
          backend: 'codex',
        },
      }));
      const inputs = [];
      const loop = buildLoop({ stateDir, inputs });

      const handled = await loop.handleUpdate({
        update_id: 10,
        message: {
          message_id: 901,
          chat: { id: -100123 },
          message_thread_id: 177,
          text: 'Use the direct fix',
        },
      });

      assert.equal(handled, true);
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0].session.id, 'session-123456');
      assert.equal(inputs[0].text, 'Use the direct fix');

      const messages = await readJson(join(stateDir, 'messages.json'));
      assert.equal(messages['901'].session_id, 'session-123456');
      assert.equal(messages['901'].text, 'Use the direct fix');
      assert.equal(existsSync(join(stateDir, 'sent.json')), false);
      const processed = await readJson(join(stateDir, 'processed_updates.json'));
      assert.equal(processed['10'].session_id, 'session-123456');
    });
  });

  it('routes callback answer data and clears the inline keyboard', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'session-123456': {
          message_id: 902,
          thread_id: 177,
          interaction_revision: 3,
          interaction_kind: 'selection',
          interaction_fingerprint: 'selection-3',
        },
      }));
      const inputs = [];
      const fetchCalls = [];
      const loop = buildLoop({
        stateDir,
        inputs,
        fetchCalls,
        // Unrelated state evidence can advance the canonical revision while the
        // exact Telegram-rendered interaction remains current.
        sessions: [session({ state: selectionState(4, 'selection-after-restart') })],
      });

      const handled = await loop.handleUpdate({
        update_id: 11,
        callback_query: {
          id: 'cb-1',
          data: 'answer:2',
          message: {
            message_id: 902,
            chat: { id: -100123 },
            message_thread_id: 177,
            text: 'Choose one',
          },
        },
      });

      assert.equal(handled, true);
      assert.equal(inputs[0].text, '2');
      assert.equal(inputs[0].interactionAnswer, true);
      assert.deepEqual(inputs[0].interactionExpectation, {
        revision: 4,
        kind: 'selection',
        fingerprint: 'selection-after-restart',
      });
      assert.equal(fetchCalls[0].url, 'https://api.telegram.org/botsecret-token/answerCallbackQuery');
      assert.equal(fetchCalls[0].body.callback_query_id, 'cb-1');
      assert.equal(fetchCalls[1].url, 'https://api.telegram.org/botsecret-token/editMessageReplyMarkup');
      assert.deepEqual(fetchCalls[1].body.reply_markup, { inline_keyboard: [] });
    });
  });

  it('expires a callback when the prompt has already cleared', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'session-123456': {
          message_id: 902,
          interaction_revision: 3,
          interaction_kind: 'selection',
          interaction_fingerprint: 'selection-3',
        },
      }));
      const inputs = [];
      const loop = buildLoop({
        stateDir,
        inputs,
        sessions: [session({
          state: { revision: 4, status: 'ready', interaction: { kind: 'free_text', fingerprint: 'prompt-4' } },
        })],
      });

      assert.equal(await loop.handleUpdate({
        update_id: 12,
        callback_query: {
          id: 'cb-cleared',
          data: 'answer:2',
          message: { message_id: 902, chat: { id: -100123 }, message_thread_id: 177, text: 'Choose one' },
        },
      }), false);
      assert.equal(inputs.length, 0);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'stale_answer_callback');
    });
  });

  it('expires a callback when a different blocking dialog is current', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'session-123456': {
          message_id: 902,
          interaction_revision: 3,
          interaction_kind: 'selection',
          interaction_fingerprint: 'selection-3',
        },
      }));
      const inputs = [];
      const loop = buildLoop({
        stateDir,
        inputs,
        sessions: [session({
          state: { revision: 4, status: 'blocked', interaction: { kind: 'confirmation', fingerprint: 'confirmation-4' } },
        })],
      });

      assert.equal(await loop.handleUpdate({
        update_id: 13,
        callback_query: {
          id: 'cb-replaced',
          data: 'answer:2',
          message: { message_id: 902, chat: { id: -100123 }, message_thread_id: 177, text: 'Choose one' },
        },
      }), false);
      assert.equal(inputs.length, 0);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'stale_answer_callback');
    });
  });

  it('does not send a visible ack for routed text', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      const inputs = [];
      const fetchCalls = [];
      const sender = new TelegramSender({
        stateDir,
        fetchImpl: async (url, options = {}) => {
          fetchCalls.push({ url, body: JSON.parse(options.body || '{}') });
          return response({ ok: true, result: { message_id: 910 } });
        },
      });
      const loop = new TelegramBridgeLoop({
        sender,
        stateDir,
        listSessions: async () => [session({ state: { state: 'waiting_for_input' } })],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 15,
        message: {
          message_id: 906,
          chat: { id: -100123 },
          message_thread_id: 177,
          text: 'queued input',
        },
      }), true);
      assert.equal(inputs[0].text, 'queued input');
      assert.equal(fetchCalls.some((call) => call.url.endsWith('/sendMessage')), false);
    });
  });

  it('routes callback answers by clicked message before shared thread topic fallback', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'thread:thr_9': { thread_id: 300, scope_type: 'thread', scope_id: 'thr_9', session_id: 'codex-session', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        902: { session_id: 'claude-session', thread_id: 300, topic_key: 'thread:thr_9', backend: 'claude' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'claude-session': {
          message_id: 902,
          thread_id: 300,
          interaction_revision: 3,
          interaction_kind: 'selection',
          interaction_fingerprint: 'selection-3',
        },
      }));
      const inputs = [];
      const fetchCalls = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({
          stateDir,
          fetchImpl: async (url, options = {}) => {
            fetchCalls.push({ url, body: typeof options.body === 'string' ? JSON.parse(options.body) : null });
            return response({ ok: true, result: true });
          },
        }),
        stateDir,
        listSessions: async () => [
          session({ id: 'codex-session', runtime: 'codex', busThreadId: 'thr_9' }),
          session({ id: 'claude-session', runtime: 'claude', busThreadId: 'thr_9', state: selectionState() }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 15,
        callback_query: {
          id: 'cb-2',
          data: 'answer:1',
          message: {
            message_id: 902,
            chat: { id: -100123 },
            message_thread_id: 300,
            text: 'Pick one',
          },
        },
      }), true);

      assert.equal(inputs.length, 1);
      assert.equal(inputs[0].session.id, 'claude-session');
      assert.equal(inputs[0].session.runtime, 'claude');
      assert.equal(inputs[0].text, '1');
      assert.ok(fetchCalls.some((call) => call.url.endsWith('/answerCallbackQuery')));
    });
  });

  it('ignores stale callback answers after the prompt was consumed', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'thread:thr_9': { thread_id: 300, scope_type: 'thread', scope_id: 'thr_9', session_id: 'claude-session', backend: 'claude' },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        902: { session_id: 'claude-session', thread_id: 300, topic_key: 'thread:thr_9', backend: 'claude' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'claude-session': { message_id: 902, thread_id: 300, answer_consumed: true },
      }));
      const inputs = [];
      const fetchCalls = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({
          stateDir,
          fetchImpl: async (url, options = {}) => {
            fetchCalls.push({ url, body: typeof options.body === 'string' ? JSON.parse(options.body) : null });
            return response({ ok: true, result: true });
          },
        }),
        stateDir,
        listSessions: async () => [
          session({ id: 'codex-session', runtime: 'codex', busThreadId: 'thr_9' }),
          session({ id: 'claude-session', runtime: 'claude', busThreadId: 'thr_9' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 16,
        callback_query: {
          id: 'cb-stale',
          data: 'answer:1',
          message: {
            message_id: 902,
            chat: { id: -100123 },
            message_thread_id: 300,
            text: 'Pick one',
          },
        },
      }), false);

      assert.equal(inputs.length, 0);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'stale_answer_callback');
      assert.ok(fetchCalls.some((call) => call.url.endsWith('/answerCallbackQuery')));
      assert.ok(fetchCalls.some((call) => call.url.endsWith('/editMessageReplyMarkup')));
      const processed = await readJson(join(stateDir, 'processed_updates.json'));
      assert.equal(processed['16'].stale_answer, true);
    });
  });

  it('dedupes processed update ids', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      const inputs = [];
      const loop = buildLoop({ stateDir, inputs });
      const update = {
        update_id: 12,
        message: {
          message_id: 903,
          chat: { id: -100123 },
          message_thread_id: 177,
          text: 'Only once',
        },
      };

      assert.equal(await loop.handleUpdate(update), true);
      assert.equal(await loop.handleUpdate(update), false);
      assert.equal(inputs.length, 1);
    });
  });

  it('handles tts callbacks by sending a voice reply instead of session input', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        902: { session_id: 'session-123456', text: 'stored message text', thread_id: 177 },
      }));
      const inputs = [];
      const fetchCalls = [];
      const voices = [];
      const speeches = [];
      const loop = buildLoop({ stateDir, inputs, fetchCalls, voices, speeches });

      const handled = await loop.handleUpdate({
        update_id: 21,
        callback_query: {
          id: 'cb-tts',
          data: 'tts',
          message: {
            message_id: 902,
            chat: { id: -100123 },
            message_thread_id: 177,
            text: 'truncated telegram text',
          },
        },
      });

      assert.equal(handled, true);
      assert.equal(inputs.length, 0);
      await loop.drainTtsJobs();
      assert.deepEqual(speeches, ['stored message text']);
      assert.equal(voices.length, 1);
      assert.ok(fetchCalls.some((call) => call.url.endsWith('/answerCallbackQuery')));
      assert.ok(fetchCalls.some((call) => call.url.endsWith('/sendVoice')));
      const processed = await readJson(join(stateDir, 'processed_updates.json'));
      assert.equal(processed['21'].tts, true);
    });
  });

  it('voices every page of a paged message when Listen is tapped', async () => {
    await withTempState(async (stateDir) => {
      const sent = [];
      const voices = [];
      const sender = new TelegramSender({
        stateDir,
        ttsAvailable: async () => true,
        fetchImpl: async (url, options = {}) => {
          if (url.endsWith('/sendVoice')) voices.push(options.body);
          if (url.endsWith('/createForumTopic')) return response({ ok: true, result: { message_thread_id: 177 } });
          if (!url.endsWith('/sendMessage')) return response({ ok: true, result: true });
          sent.push({ message_id: 900 + sent.length, ...JSON.parse(options.body) });
          return response({ ok: true, result: { message_id: sent.at(-1).message_id } });
        },
      });
      const speeches = [];
      const loop = new TelegramBridgeLoop({ sender, stateDir, listSessions: async () => [session()],
        synthesizeSpeech: async (text) => { speeches.push(text); return Buffer.from('OGG'); }, logger: { warn() {} } });
      const text = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' ');
      await sender.deliver({ route: { sessionId: 'session-123456', key: 'session:session-123456', name: 'demo' }, text });
      assert.ok(sent.length > 1);
      const listen = sent.find((page) => page.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data === 'tts'));

      await loop.handleUpdate({ update_id: 30, callback_query: { id: 'cb-pages', data: 'tts',
        message: { message_id: listen.message_id, chat: { id: -100123 }, message_thread_id: 177, text: listen.text } } });
      await loop.drainTtsJobs();

      assert.equal(speeches.join(' '), text);
      assert.ok(speeches.length > 1 && speeches.every((speech) => speech.length <= 3000));
      assert.equal(voices.length, speeches.length);
      assert.ok(voices.every((form) => form.get('reply_to_message_id') === String(listen.message_id)));
    });
  });

  it('resolves thread-scoped topics to a live bus participant when the recorded session is gone', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'thread:thr_9': { thread_id: 300, scope_type: 'thread', scope_id: 'thr_9', session_id: 'dead-session', backend: 'codex' },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }),
        stateDir,
        listSessions: async () => [session({ id: 'live-session', busThreadId: 'thr_9' })],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 22,
        message: {
          message_id: 906,
          chat: { id: -100123 },
          message_thread_id: 300,
          text: 'route to live participant',
        },
      }), true);
      assert.equal(inputs[0].session.id, 'live-session');
    });
  });

  it('refuses to guess a target for freeform text in a shared topic', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'thread:thr_9': { thread_id: 300, scope_type: 'thread', scope_id: 'thr_9', session_id: 'session-a', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        900: { session_id: 'session-a', thread_id: 300, topic_key: 'thread:thr_9', ts: 100, backend: 'codex' },
        901: { session_id: 'session-b', thread_id: 300, topic_key: 'thread:thr_9', ts: 200, backend: 'codex' },
      }));
      const inputs = [];
      const fetchCalls = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({
          stateDir,
          fetchImpl: async (url, options = {}) => {
            fetchCalls.push({ url, body: JSON.parse(options.body || '{}') });
            return response({ ok: true, result: { message_id: 999 } });
          },
        }),
        stateDir,
        listSessions: async () => [
          session({ id: 'session-a', busThreadId: 'thr_9' }),
          session({ id: 'session-b', busThreadId: 'thr_9' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 23,
        message: {
          message_id: 909,
          chat: { id: -100123 },
          message_thread_id: 300,
          text: 'route to latest speaker',
        },
      }), false);
      assert.equal(inputs.length, 0);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'unresolved_session');
      assert.equal(fetchCalls.at(-1).body.text, 'Multiple live sessions share this topic. Reply to a specific agent message.');
    });
  });

  it('routes replies through the durable message-route index after text cache pruning', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'thread:thr_9': {
          thread_id: 300,
          scope_type: 'thread',
          scope_id: 'thr_9',
          session_id: 'session-b',
          backend: 'codex',
        },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({}));
      await writeFile(join(stateDir, 'message_routes.json'), JSON.stringify({
        700: {
          session_id: 'session-a',
          thread_id: 300,
          topic_key: 'thread:thr_9',
          ts: 1,
          backend: 'codex',
        },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({
          stateDir,
          fetchImpl: async () => response({ ok: true, result: { message_id: 999 } }),
        }),
        stateDir,
        listSessions: async () => [
          session({ id: 'session-a', busThreadId: 'thr_9' }),
          session({ id: 'session-b', busThreadId: 'thr_9' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 25,
        message: {
          message_id: 910,
          chat: { id: -100123 },
          message_thread_id: 300,
          reply_to_message: { message_id: 700 },
          text: 'route by durable reply binding',
        },
      }), true);
      assert.equal(inputs[0].session.id, 'session-a');
    });
  });

  it('routes legacy project topics to the unique live session for that cwd and runtime', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'name:legacy': {
          thread_id: 301,
          scope_type: 'thread',
          scope_id: 'dead-thread',
          session_id: 'dead-session',
          cwd: '/tmp/project',
          backend: 'codex',
        },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }),
        stateDir,
        listSessions: async () => [
          session({ id: 'live-session', workDir: '/tmp/project', runtime: 'codex' }),
          session({ id: 'other-session', workDir: '/tmp/other', runtime: 'codex' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 23,
        message: {
          message_id: 907,
          chat: { id: -100123 },
          message_thread_id: 301,
          text: 'route by project topic',
        },
      }), true);
      assert.equal(inputs[0].session.id, 'live-session');
    });
  });

  it('reports unresolved inbound updates in bridge status', async () => {
    await withTempState(async (stateDir) => {
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }),
        stateDir,
        listSessions: async () => [],
        sendSessionInput: async () => ({ ok: true }),
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 24,
        message: {
          message_id: 908,
          chat: { id: -100123 },
          message_thread_id: 302,
          text: 'lost',
        },
      }), false);
      assert.equal(loop.status().ignoredUpdateCount, 1);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'unresolved_session');
      assert.equal(loop.status().lastIgnoredUpdate.threadId, 302);
    });
  });

  it('tells the sender when a message targets an ended session topic', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:gone-session': { thread_id: 303, scope_type: 'session', session_id: 'gone-session', backend: 'codex' },
      }));
      const inputs = [];
      const fetchCalls = [];
      const loop = buildLoop({ stateDir, inputs, fetchCalls });

      assert.equal(await loop.handleUpdate({
        update_id: 25,
        message: { message_id: 910, chat: { id: -100123 }, message_thread_id: 303, text: 'still there?' },
      }), false);
      assert.equal(inputs.length, 0);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'unresolved_session');
      assert.deepEqual(fetchCalls.map((call) => [call.body.message_thread_id, call.body.text]),
        [[303, 'Not delivered: this session has ended.']]);
    });
  });

  it('posts an ended notice to a room topic when the room closes', async () => {
    await withTempState(async (stateDir) => {
      const fetchCalls = [];
      const loop = buildLoop({ stateDir, inputs: [], fetchCalls });
      const store = new AgentBusStore({ stateDir: join(stateDir, 'bus') });
      await store.init();
      try {
        const room = await store.createThread({ title: 'Room', participants: [{ kind: 'user', sessionId: 'operator' }] });
        await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
          [`thread:${room.id}`]: { thread_id: 304, scope_type: 'thread', scope_id: room.id, session_id: 'session-123456' },
        }));
        const notices = [];
        store.onThreadClosed = (thread) => notices.push(loop.noticeTopicEnded(`thread:${thread.id}`));
        await store.closeThread(room.id, 'done');
        await store.closeThread(room.id, 'again');
        await Promise.all(notices);
      } finally {
        await store.close();
      }
      assert.deepEqual(fetchCalls.map((call) => [call.body.message_thread_id, call.body.text]),
        [[304, 'This room has ended.']]);
    });
  });

  it('commits offsets only up to the last successfully handled update', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      const inputs = [];
      let fail = true;
      const loop = new TelegramBridgeLoop({
        sender: Object.assign(new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }), {
          getUpdates: async () => [
            { update_id: 30, message: { message_id: 907, chat: { id: -100123 }, message_thread_id: 177, text: 'ok one' } },
            { update_id: 31, message: { message_id: 908, chat: { id: -100123 }, message_thread_id: 177, text: 'boom' } },
          ],
        }),
        stateDir,
        listSessions: async () => [session()],
        sendSessionInput: async (input) => {
          if (fail && input.text === 'boom') throw new Error('session input failed');
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      await assert.rejects(() => loop.pollOnce(), /session input failed/);
      assert.equal(loop.status().offset, 31);

      fail = false;
      await loop.pollOnce().catch(() => {});
      assert.deepEqual(inputs.map((input) => input.text), ['ok one', 'boom']);
    });
  });

  it('drops a poison update after repeated failures instead of blocking the queue', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: Object.assign(new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }), {
          getUpdates: async () => [
            { update_id: 40, message: { message_id: 910, chat: { id: -100123 }, message_thread_id: 177, text: 'poison' } },
            { update_id: 41, message: { message_id: 911, chat: { id: -100123 }, message_thread_id: 177, text: 'after poison' } },
          ],
        }),
        stateDir,
        listSessions: async () => [session()],
        sendSessionInput: async (input) => {
          if (input.text === 'poison') throw new Error('always fails');
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      await loop.pollOnce().catch(() => {});
      await loop.pollOnce().catch(() => {});
      await loop.pollOnce().catch(() => {});

      assert.equal(loop.status().offset, 42);
      assert.deepEqual(inputs.map((input) => input.text), ['after poison']);
    });
  });

  it('logs a hung update and keeps processing the next one', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      const inputs = [];
      const warnings = [];
      const loop = new TelegramBridgeLoop({
        sender: Object.assign(new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }), {
          getUpdates: async () => [
            { update_id: 50, message: { message_id: 920, chat: { id: -100123 }, message_thread_id: 177, text: 'hang' } },
            { update_id: 51, message: { message_id: 921, chat: { id: -100123 }, message_thread_id: 177, text: 'after hang' } },
          ],
        }),
        stateDir,
        listSessions: async () => [session()],
        sendSessionInput: (input) => {
          if (input.text === 'hang') return new Promise(() => {});
          inputs.push(input);
          return Promise.resolve({ ok: true });
        },
        updateTimeoutMs: 20,
        now: () => 5000,
        logger: { warn: (message) => warnings.push(message) },
      });

      await loop.pollOnce();

      assert.deepEqual(inputs.map((input) => input.text), ['after hang']);
      assert.equal(loop.status().offset, 52);
      assert.deepEqual(warnings, ['telegram bridge update 50 stalled after 20ms; continuing']);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'stalled');
    });
  });

  it('reports rejected session input in the topic instead of retrying it', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'claude' },
      }));
      const requests = [];
      const fetchCalls = [];
      const loop = new TelegramBridgeLoop({
        sender: Object.assign(new TelegramSender({
          stateDir,
          fetchImpl: async (url, options = {}) => {
            fetchCalls.push({ url, body: JSON.parse(options.body || '{}') });
            return response({ ok: true, result: { message_id: 912 } });
          },
        }), {
          getUpdates: async () => [
            { update_id: 50, message: { message_id: 920, chat: { id: -100123 }, message_thread_id: 177, text: 'go ahead' } },
          ],
        }),
        stateDir,
        listSessions: async () => [session({ runtime: 'claude' })],
        requestImpl: async (path) => {
          requests.push(path);
          return { statusCode: 403, payload: { error: 'operator authority required' } };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      await loop.pollOnce();

      assert.equal(requests.length, 1);
      assert.equal(loop.status().offset, 51);
      const notices = fetchCalls.filter((call) => call.url.endsWith('/sendMessage'));
      assert.equal(notices.length, 1);
      assert.equal(notices[0].body.message_thread_id, 177);
      assert.equal(notices[0].body.text, 'Not delivered: the session is waiting on a prompt; answer it in the dashboard.');
      const processed = await readJson(join(stateDir, 'processed_updates.json'));
      assert.equal(processed['50'].undelivered, 'operator authority required');
    });
  });

  it('acknowledges a rejected answer button so the Telegram spinner ends', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'sent.json'), JSON.stringify({
        'session-123456': { message_id: 902, thread_id: 177, interaction_revision: 3, interaction_kind: 'selection', interaction_fingerprint: 'selection-3' },
      }));
      const fetchCalls = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({
          stateDir,
          fetchImpl: async (url, options = {}) => {
            fetchCalls.push({ url, body: JSON.parse(options.body || '{}') });
            return response({ ok: true, result: true });
          },
        }),
        stateDir,
        listSessions: async () => [session({ state: selectionState(3) })],
        requestImpl: async () => ({ statusCode: 409, payload: { error: 'interaction_changed' } }),
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 60,
        callback_query: { id: 'cb-9', data: 'answer:1', message: { message_id: 902, chat: { id: -100123 }, message_thread_id: 177 } },
      }), false);

      const ack = fetchCalls.find((call) => call.url.endsWith('/answerCallbackQuery'));
      assert.equal(ack.body.callback_query_id, 'cb-9');
      assert.equal(ack.body.text, 'Not delivered');
      const notice = fetchCalls.find((call) => call.url.endsWith('/sendMessage'));
      assert.equal(notice.body.text, 'Not delivered: interaction_changed');
    });
  });

  it('prefers the forum thread mapping over stale reply metadata', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:target-session': { thread_id: 177, session_id: 'target-session', backend: 'codex' },
        'session:other-session': { thread_id: 188, session_id: 'other-session', backend: 'codex' },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        900: { session_id: 'other-session', thread_id: 188, topic_key: 'session:other-session', backend: 'codex' },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }),
        stateDir,
        listSessions: async () => [
          session({ id: 'target-session' }),
          session({ id: 'other-session' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 13,
        message: {
          message_id: 904,
          chat: { id: -100123 },
          message_thread_id: 177,
          reply_to_message: { message_id: 900 },
          text: 'Stay in this forum topic',
        },
      }), true);
      assert.equal(inputs[0].session.id, 'target-session');
    });
  });

  it('prefers same-thread reply-to message mapping over the topic session', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify({
        'session:topic-session': { thread_id: 177, session_id: 'topic-session', backend: 'codex' },
        'session:reply-session': { thread_id: 177, session_id: 'reply-session', backend: 'claude' },
      }));
      await writeFile(join(stateDir, 'messages.json'), JSON.stringify({
        900: { session_id: 'reply-session', thread_id: 177, topic_key: 'session:reply-session', backend: 'claude' },
      }));
      const inputs = [];
      const loop = new TelegramBridgeLoop({
        sender: new TelegramSender({ stateDir, fetchImpl: async () => response({ ok: true, result: true }) }),
        stateDir,
        listSessions: async () => [
          session({ id: 'topic-session', runtime: 'codex' }),
          session({ id: 'reply-session', runtime: 'claude' }),
        ],
        sendSessionInput: async (input) => {
          inputs.push(input);
          return { ok: true };
        },
        now: () => 5000,
        logger: { warn() {} },
      });

      assert.equal(await loop.handleUpdate({
        update_id: 14,
        message: {
          message_id: 905,
          chat: { id: -100123 },
          message_thread_id: 177,
          reply_to_message: { message_id: 900 },
          text: 'Route to the replied Claude message',
        },
      }), true);
      assert.equal(inputs[0].session.id, 'reply-session');
      assert.equal(inputs[0].session.runtime, 'claude');
    });
  });
});

describe('telegram voice line', () => {
  // Stub Telegram API: getFile and the file URL serve a voice note; sends are recorded.
  function voiceSender(stateDir, calls) {
    return new TelegramSender({
      stateDir,
      fetchImpl: async (url, options = {}) => {
        if (url.includes('/getFile?')) return response({ ok: true, result: { file_path: 'voice/file_7.oga' } });
        if (url.endsWith('/file/botsecret-token/voice/file_7.oga')) {
          return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('OPUS').buffer };
        }
        const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
        calls.push({ method: url.split('/').pop(), body });
        if (url.endsWith('/createForumTopic')) return response({ ok: true, result: { message_thread_id: 177 } });
        return response({ ok: true, result: { message_id: 950 + calls.length } });
      },
    });
  }

  function voiceLoop(stateDir, { calls, inputs, transcribe, speeches = [], speaking = null }) {
    return new TelegramBridgeLoop({
      sender: voiceSender(stateDir, calls),
      stateDir,
      listSessions: async () => [session()],
      sendSessionInput: async (input) => { inputs.push(input); return { ok: true }; },
      transcribe,
      synthesizeSpeech: async (text) => { await speaking; speeches.push(text); return Buffer.from('OGG'); },
      now: () => 5000,
      logger: { warn() {} },
    });
  }

  const topics = { 'session:session-123456': { thread_id: 177, session_id: 'session-123456', backend: 'codex' } };
  const voiceUpdate = (updateId) => ({
    update_id: updateId,
    message: { message_id: 40 + updateId, chat: { id: -100123 }, message_thread_id: 177, voice: { file_id: 'voice-file', duration: 3 } },
  });
  const texts = (calls) => calls.filter((call) => call.method === 'sendMessage').map((call) => call.body.text);

  it('delivers a transcribed voice note to the session as typed text and echoes it', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify(topics));
      const calls = [];
      const inputs = [];
      const clips = [];
      const loop = voiceLoop(stateDir, { calls, inputs, transcribe: async (audio, ext) => { clips.push({ audio: String(audio), ext }); return ' run the tests '; } });

      assert.equal(await loop.handleUpdate(voiceUpdate(1)), true);

      assert.deepEqual(clips, [{ audio: 'OPUS', ext: 'ogg' }]);
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0].session.id, 'session-123456');
      assert.equal(inputs[0].text, 'run the tests');
      assert.deepEqual(texts(calls), ['🎙 run the tests']);
      const processed = await readJson(join(stateDir, 'processed_updates.json'));
      assert.equal(processed['1'].session_id, 'session-123456');
    });
  });

  it('replies with an error and delivers nothing when transcription fails', async () => {
    await withTempState(async (stateDir) => {
      await writeFile(join(stateDir, 'topics.json'), JSON.stringify(topics));
      const calls = [];
      const inputs = [];
      const loop = voiceLoop(stateDir, { calls, inputs, transcribe: async () => { throw new Error('fleet-transcribe exited 3'); } });

      assert.equal(await loop.handleUpdate(voiceUpdate(2)), false);

      assert.equal(inputs.length, 0);
      assert.deepEqual(texts(calls), ['🎙 Could not transcribe that voice note; nothing was sent.']);
      assert.equal(loop.status().lastIgnoredUpdate.reason, 'transcription_failed');
    });
  });

  it('voices every relayed reply in a topic with /voice on, and none after /voice off', async () => {
    await withTempState(async (stateDir) => {
      const calls = [];
      const inputs = [];
      const speeches = [];
      let finishSpeaking;
      const speaking = new Promise((resolve) => { finishSpeaking = resolve; });
      const loop = voiceLoop(stateDir, { calls, inputs, speeches, speaking });
      let transcript = '';
      const relay = new TelegramRelayLoop({
        config: { enabled: true },
        sender: loop.sender,
        sentStore: buildSentStore({ stateDir }),
        bindingStore: buildBindingStore({ stateDir }),
        listSessions: async () => [session()],
        resolveBinding: async () => ({ path: '/tmp/rollout.jsonl', anchor: 'identity', ino: 1 }),
        readTranscriptDelta: async (path, offset) => ({ text: transcript.slice(offset), nextOffset: transcript.length, path }),
        readHookEvents: async () => ({ events: [] }),
        onReply: (reply) => loop.voiceReply(reply),
        logger: { warn() {} },
      });
      const toggle = (id, text) => loop.handleUpdate({ update_id: id, message: { message_id: 60 + id, chat: { id: -100123 }, message_thread_id: 177, text } });
      const voiceNotes = () => calls.filter((call) => call.method === 'sendVoice');

      assert.equal(await toggle(10, '/voice on'), true);
      const long = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' ');
      transcript = long;
      // The relay step finishes while speech synthesis is still running.
      assert.equal(await relay.step(), true);
      assert.equal(speeches.length, 0);
      finishSpeaking();
      await loop.drainTtsJobs();
      assert.ok(speeches.length > 1);
      assert.equal(speeches.join(' '), long);
      assert.equal(voiceNotes().length, speeches.length);
      assert.ok(voiceNotes().every((call) => call.body.get('message_thread_id') === '177'));

      assert.equal(await toggle(11, '/voice off'), true);
      transcript += ' and a second reply';
      await relay.step();
      await loop.drainTtsJobs();
      assert.equal(voiceNotes().length, speeches.length);
      assert.ok(texts(calls).some((text) => text.includes('and a second reply')));
      assert.equal(inputs.length, 0);
    });
  });
});
