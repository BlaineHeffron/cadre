import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { buildInProcessFastifyRequest } from '../modules/agent-bus/in-process-mcp.mjs';
import { TelegramBridgeLoop } from '../modules/telegram/bridge-loop.mjs';
import { TelegramSender } from '../modules/telegram/sender.mjs';

const CHAT_ID = -100123;
let queue;
let app;
let stateRoot;
let deliveryGate = null;
const commands = [];

// Import the queue after choosing its hermetic on-disk store.
before(async () => {
  stateRoot = await mkdtemp(join(tmpdir(), 'cadre-telegram-queue-'));
  process.env.CADRE_STATE_DIR = join(stateRoot, 'state');
  queue = await import('../modules/integrations/command-center-ai.mjs');
  app = Fastify();
  await app.register(queue.commandCenterAIPlugin, {
    enqueueSessionCommand: async (kind, sessionId, input) => {
      commands.push({ kind, sessionId, text: input.text });
      await deliveryGate;
      return { ok: true };
    },
  });
});

after(async () => {
  await app.close();
  delete process.env.CADRE_STATE_DIR;
  await rm(stateRoot, { recursive: true, force: true });
});

async function bridge({ start = true, failing = false, maxMsgLength = 3000, gate = null, now } = {}) {
  const stateDir = await mkdtemp(join(stateRoot, 'telegram-'));
  await writeFile(join(stateDir, 'config.env'), `TELEGRAM_BOT_TOKEN="secret-token"\nTELEGRAM_CHAT_ID=${CHAT_ID}\nMAX_MSG_LENGTH=${maxMsgLength}\n`);
  const calls = [];
  const warnings = [];
  let nextMessageId = 500;
  const network = { failing, reject: null, updates: () => new Promise(() => {}) };
  const sender = new TelegramSender({
    stateDir,
    sleep: async () => {},
    fetchImpl: async (url, options = {}) => {
      const method = url.split('/').at(-1).split('?')[0];
      // Park the poll loop so the test drives updates through handleUpdate.
      if (method === 'getUpdates') return network.updates();
      calls.push({ method, body: JSON.parse(options.body) });
      await gate;
      if (network.failing) throw new TypeError('fetch failed');
      if (network.reject) return { status: 400, json: async () => ({ ok: false, description: network.reject }) };
      const result = method === 'createForumTopic' ? { message_thread_id: 77, name: 'Command Queue' }
        : method === 'sendMessage' ? { message_id: nextMessageId++ } : true;
      return { status: 200, json: async () => ({ ok: true, result }) };
    },
  });
  const loop = new TelegramBridgeLoop({
    sender,
    stateDir,
    now,
    listSessions: async () => [],
    requestImpl: buildInProcessFastifyRequest({ app, buildHeaders: () => ({}) }),
    watchQueue: queue.onHumanQueueChange,
    logger: { warn: (line) => warnings.push(line) },
  });
  if (start) loop.start();
  return { loop, calls, warnings, network, sent: () => calls.filter((call) => call.method === 'sendMessage') };
}

function addItem(input = {}, options = {}) {
  return queue.addHumanQueueItem({
    title: 'Deploy?',
    question: 'Deploy the release now?',
    details: 'Tests are green.',
    priority: 'high',
    sessionKind: 'codex',
    sessionId: 'sess-1',
    passThrough: true,
    options: [{ id: 'yes', label: 'Ship it' }, { id: 'no', label: 'Hold' }],
    ...input,
  }, { persist: false, ...options });
}

function callback(id, data, messageId, chatId = CHAT_ID) {
  return { update_id: id, callback_query: { id: `cb-${id}`, data, message: { message_id: messageId, message_thread_id: 77, chat: { id: chatId } } } };
}

describe('telegram Command Queue topic', () => {
  it('leaves session interactions to the existing Telegram session relay', async () => {
    const { loop, sent } = await bridge();
    try {
      await addItem({}, { sessionInteraction: { kind: 'permission', fingerprint: 'session-only' } });
      await loop.queueSync;
      assert.equal(sent().length, 0);
    } finally { loop.stop(); }
  });

  it('posts a new item with its buttons and answers it from a button', async () => {
    const { loop, calls, sent } = await bridge();
    const item = await addItem();
    await loop.queueSync;

    assert.deepEqual(calls.find((call) => call.method === 'createForumTopic').body.name, 'Command Queue');
    const [post] = sent();
    assert.equal(post.body.message_thread_id, 77);
    assert.match(post.body.text, /Deploy\? \[high\][\s\S]*From: codex:sess-1[\s\S]*Deploy the release now\?\n\n1\. Ship it\n2\. Hold\n\nTests are green\./);
    assert.deepEqual(post.body.reply_markup.inline_keyboard, [
      [{ text: 'Ship it', callback_data: `q:${item.id}:yes` }],
      [{ text: 'Hold', callback_data: `q:${item.id}:no` }],
    ]);

    assert.equal(await loop.handleUpdate(callback(1, `q:${item.id}:no`, 500)), true);
    await loop.drainQueueAnswerJobs();
    await loop.queueSync;
    loop.stop();

    assert.equal(item.status, 'routed');
    assert.equal(item.answer.optionId, 'no');
    assert.deepEqual(commands.at(-1), { kind: 'codex', sessionId: 'sess-1', text: `Answer for Command Center queue item ${item.id}:\nHold` });
    assert.equal(calls.find((call) => call.method === 'answerCallbackQuery').body.text, 'Answering…');
    const edit = calls.filter((call) => call.method === 'editMessageText').at(-1);
    assert.equal(edit.body.message_id, 500);
    assert.match(edit.body.text, /Status: routed · Hold/);
    assert.deepEqual(edit.body.reply_markup.inline_keyboard, []);
  });

  it('keeps an old button on its option after the requester reorders the options', async () => {
    const { loop, sent } = await bridge();
    const requester = { type: 'agent', kind: 'codex', sessionId: 'sess-1' };
    const item = await addItem({ options: ['Ship it', 'Hold', 'Hold', 'Hold 2'] }, { principal: requester });
    await loop.queueSync;
    const [, hold] = sent()[0].body.reply_markup.inline_keyboard.flat();
    assert.deepEqual(item.options.map((option) => option.id), ['ship_it', 'hold', 'hold_2', 'hold_2_2']);
    await queue.updateHumanQueueItem(item.id, { options: ['Roll back', 'Hold', 'Ship it'] },
      { persist: false, principal: requester });
    await loop.queueSync;

    assert.equal(await loop.handleUpdate(callback(11, hold.callback_data, 500)), true);
    await loop.drainQueueAnswerJobs();
    loop.stop();
    assert.equal(item.answer.optionId, 'hold');
    assert.equal(commands.at(-1).text, `Answer for Command Center queue item ${item.id}:\nHold`);
  });

  it('keeps polling and acks later taps while a queue answer request is parked', { timeout: 2000 }, async () => {
    const { loop, calls } = await bridge();
    const item = await addItem();
    const second = await addItem();
    await loop.queueSync;
    const request = loop.requestImpl;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let answerStarted;
    const started = new Promise((resolve) => { answerStarted = resolve; });
    loop.requestImpl = async (path, options) => {
      assert.ok(calls.some((call) => call.method === 'answerCallbackQuery' && call.body.callback_query_id === 'cb-7'));
      if (path.includes(item.id) && options?.method === 'POST') {
        answerStarted();
        await gate;
      }
      return request(path, options);
    };
    loop.sender.getUpdates = async () => [callback(7, `q:${item.id}:yes`, 500), callback(8, `q:${second.id}:yes`, 501)];
    try {
      await loop.pollOnce();
      await started;
      assert.equal(loop.offset, 9);
      assert.deepEqual(calls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.body.callback_query_id), ['cb-7', 'cb-8']);
      assert.equal(item.status, 'open');
      // Repeated updates must not start a second answer job.
      await loop.pollOnce();
      assert.equal(calls.filter((call) => call.method === 'answerCallbackQuery').length, 2);
    } finally {
      release();
      await loop.drainQueueAnswerJobs();
      loop.stop();
    }
  });

  it('removes buttons while answer delivery is still waiting for the agent', { timeout: 2000 }, async () => {
    const { loop, calls } = await bridge();
    const item = await addItem();
    await loop.queueSync;
    let release;
    deliveryGate = new Promise((resolve) => { release = resolve; });
    try {
      await loop.handleUpdate(callback(10, `q:${item.id}:yes`, 500));
      while (!commands.some((command) => command.text.includes(item.id))) await new Promise((resolve) => setImmediate(resolve));
      await loop.queueSync;
      const edit = calls.find((call) => call.method === 'editMessageText');
      assert.match(edit.body.text, /Status: answered · Ship it/);
      assert.deepEqual(edit.body.reply_markup.inline_keyboard, []);
      assert.equal(loop.queueAnswerJobs.size, 1);
    } finally {
      release();
      deliveryGate = null;
      await loop.drainQueueAnswerJobs();
      loop.stop();
    }
  });

  it('tells a stale tap the item was already answered and removes its buttons', async () => {
    const { loop, calls, sent } = await bridge();
    const item = await addItem();
    await loop.queueSync;
    await app.inject({ method: 'POST', url: `/api/command-center/work-queue/${item.id}/answer`, payload: { optionId: 'yes' } });
    assert.equal(await loop.handleUpdate(callback(8, `q:${item.id}:yes`, 500)), true);
    await loop.drainQueueAnswerJobs();
    assert.equal(sent().at(-1).body.text, 'Already answered');
    assert.equal(sent().at(-1).body.message_thread_id, 77);
    assert.deepEqual(calls.filter((call) => call.method === 'editMessageReplyMarkup').at(-1).body.message_id, 500);
    loop.stop();
  });

  it('posts a visible reply when the answer request fails', async () => {
    const { loop, calls, sent } = await bridge();
    const item = await addItem();
    await loop.queueSync;
    const request = loop.requestImpl;
    loop.requestImpl = async (path, options) => {
      if (options?.method === 'POST') throw new Error('Answer unavailable; try again');
      return request(path, options);
    };
    assert.equal(await loop.handleUpdate(callback(9, `q:${item.id}:yes`, 500)), true);
    await loop.drainQueueAnswerJobs();
    assert.equal(sent().at(-1).body.text, 'Answer unavailable; try again');
    assert.equal(sent().at(-1).body.message_thread_id, 77);
    assert.equal(calls.some((call) => call.method === 'editMessageReplyMarkup'), false);
    assert.equal(item.status, 'open');
    loop.stop();
  });

  it('answers with the text of a reply to the item message', async () => {
    const { loop } = await bridge();
    const item = await addItem();
    await loop.queueSync;
    const handled = await loop.handleUpdate({
      update_id: 2,
      message: { message_id: 900, message_thread_id: 77, chat: { id: CHAT_ID }, text: 'Wait for QA', reply_to_message: { message_id: 500 } },
    });
    await loop.drainQueueAnswerJobs();
    loop.stop();

    assert.equal(handled, true);
    assert.equal(item.answer.text, 'Wait for QA');
    assert.equal(commands.at(-1).text, `Answer for Command Center queue item ${item.id}:\nWait for QA`);
  });

  it('edits the message when the item is answered in the dashboard, withdrawn or updated', async () => {
    const { loop, calls } = await bridge();
    const agent = { type: 'agent', kind: 'codex', sessionId: 'sess-1' };
    const answered = await addItem();
    const withdrawn = await addItem({ title: 'Rebase?' }, { principal: agent });
    await loop.queueSync;
    await app.inject({ method: 'POST', url: `/api/command-center/work-queue/${answered.id}/answer`, payload: { optionId: 'yes' } });
    await queue.updateHumanQueueItem(withdrawn.id, { question: 'Rebase onto main?' }, { persist: false, principal: agent });
    await loop.queueSync;
    await queue.dismissHumanQueueItem(withdrawn.id, { persist: false, principal: agent });
    await loop.queueSync;
    loop.stop();

    const edits = calls.filter((call) => call.method === 'editMessageText').map((call) => call.body);
    assert.equal(edits.length, 4);
    assert.equal(edits[0].message_id, 500);
    assert.match(edits[0].text, /Status: (answered|routed) · Ship it/);
    assert.match(edits[1].text, /Status: routed · Ship it/);
    assert.equal(edits[2].message_id, 501);
    assert.match(edits[2].text, /Rebase onto main\?\n\n1\. Ship it\n2\. Hold/);
    assert.deepEqual(edits[2].reply_markup.inline_keyboard, [
      [{ text: 'Ship it', callback_data: `q:${withdrawn.id}:yes` }],
      [{ text: 'Hold', callback_data: `q:${withdrawn.id}:no` }],
    ]);
    assert.match(edits[3].text, /Status: withdrawn/);
    assert.deepEqual(edits[3].reply_markup.inline_keyboard, []);
  });

  it('leaves operator actions to the dashboard', async () => {
    const { loop, sent, calls } = await bridge();
    const item = await addItem({ operatorAction: { method: 'POST', path: '/api/agents/github' } }, { principal: { type: 'agent', kind: 'codex', sessionId: 'sess-1' } });
    await loop.queueSync;
    const [post] = sent();
    assert.match(post.body.text, /Approve or reject this action in the dashboard\./);
    assert.deepEqual(post.body.reply_markup, undefined);

    // A forged approve callback is refused.
    assert.equal(await loop.handleUpdate(callback(3, `q:${item.id}:yes`, 500)), true);
    await loop.drainQueueAnswerJobs();
    assert.equal(loop.status().lastIgnoredUpdate.reason, 'queue_answer_failed');
    loop.stop();
    assert.equal(item.status, 'open');
    assert.equal(sent().at(-1).body.text, 'Answer in the dashboard');
  });

  it('keeps an updated item answerable from its buttons, resolving the option by id', async () => {
    const { loop, calls } = await bridge();
    const agent = { type: 'agent', kind: 'codex', sessionId: 'sess-1' };
    const item = await addItem({}, { principal: agent });
    await loop.queueSync;
    await queue.updateHumanQueueItem(item.id, { options: [{ id: 'no', label: 'Hold' }, { id: 'later', label: 'Ship tomorrow' }, { id: 'yes', label: 'Ship it' }] }, { persist: false, principal: agent });
    await loop.queueSync;
    const edit = calls.filter((call) => call.method === 'editMessageText').at(-1).body;
    assert.match(edit.text, /1\. Hold\n2\. Ship tomorrow\n3\. Ship it/);
    assert.deepEqual(edit.reply_markup.inline_keyboard.map(([button]) => button.callback_data), ['no', 'later', 'yes'].map((id) => `q:${item.id}:${id}`));

    // The button delivered before the edit still answers with the option it showed.
    assert.equal(await loop.handleUpdate(callback(11, `q:${item.id}:yes`, 500)), true);
    await loop.drainQueueAnswerJobs();
    await loop.queueSync;
    loop.stop();
    assert.equal(item.answer.optionId, 'yes');
    assert.equal(item.answer.text, 'Ship it');
  });

  it('rejects a button tapped after the options changed', async () => {
    const { loop, sent } = await bridge();
    const agent = { type: 'agent', kind: 'codex', sessionId: 'sess-1' };
    const item = await addItem({}, { principal: agent });
    await queue.updateHumanQueueItem(item.id, { options: ['Hold', 'Ship it'] }, { persist: false, principal: agent });
    await loop.queueSync;
    assert.equal(await loop.handleUpdate(callback(5, `q:${item.id}:yes`, 500)), true);
    await loop.drainQueueAnswerJobs();
    assert.equal(loop.status().lastIgnoredUpdate.reason, 'queue_answer_failed');
    loop.stop();
    assert.equal(item.status, 'open');
    assert.equal(sent().at(-1).body.text, 'Options changed; answer in the dashboard');
  });

  it('only accepts a button on the message recorded for its item, and clears the stray buttons', async () => {
    const { loop, calls } = await bridge();
    const first = await addItem();
    await addItem({ title: 'Second' });
    await loop.queueSync;
    // Message 501 belongs to the second item; a payload naming the first item there is refused.
    assert.equal(await loop.handleUpdate(callback(6, `q:${first.id}:yes`, 501)), true);
    await loop.drainQueueAnswerJobs();
    assert.equal(loop.status().lastIgnoredUpdate.reason, 'queue_answer_failed');
    assert.equal(calls.filter((call) => call.method === 'editMessageReplyMarkup').at(-1).body.message_id, 501);
    loop.stop();
    assert.equal(first.status, 'open');
  });

  it('keeps an oversized item in one message under the configured limit', async () => {
    const { loop, sent } = await bridge({ maxMsgLength: 200 });
    await addItem({ details: 'x'.repeat(1000) });
    await loop.queueSync;
    loop.stop();
    assert.equal(sent().length, 1);
    assert.ok(Array.from(sent()[0].body.text).length <= 200);
    assert.match(sent()[0].body.text, /…\n\nReply to this message/);
  });

  it('keeps a long dashboard answer edit under the configured limit', async () => {
    const { loop, calls } = await bridge({ maxMsgLength: 200 });
    const item = await addItem({ details: 'x'.repeat(1000) });
    await loop.queueSync;
    await app.inject({ method: 'POST', url: `/api/command-center/work-queue/${item.id}/answer`, payload: { answer: 'y'.repeat(1000) } });
    await loop.queueSync;
    loop.stop();
    const edit = calls.filter((call) => call.method === 'editMessageText').at(-1).body.text;
    assert.ok(Array.from(edit).length <= 200);
    assert.match(edit, /Status: routed · y+…$/);
  });

  it('ignores answers from another chat', async () => {
    const { loop } = await bridge();
    const item = await addItem();
    await loop.queueSync;
    assert.equal(await loop.handleUpdate(callback(4, `q:${item.id}:yes`, 500, -999)), false);
    loop.stop();
    assert.equal(loop.status().lastIgnoredUpdate.reason, 'wrong_chat');
    assert.equal(item.status, 'open');
  });

  it('keeps queue operations working when Telegram fails', async () => {
    const { loop, calls, warnings } = await bridge({ failing: true });
    const item = await addItem();
    await loop.queueSync;
    await queue.dismissHumanQueueItem(item.id, { persist: false });
    await loop.queueSync;
    loop.stop();

    assert.equal(item.status, 'dismissed');
    assert.equal(calls.length, 3, 'createForumTopic is retried with backoff');
    assert.match(warnings.join('\n'), /telegram queue sync failed for .*fetch failed/);
  });

  // Drives real polls: the network recovers, the clock passes the backoff, and getUpdates returns nothing.
  async function outage() {
    let clock = 0;
    const b = await bridge({ now: () => clock });
    const poll = async (advanceMs) => {
      clock += advanceMs;
      b.network.updates = async () => ({ status: 200, json: async () => ({ ok: true, result: [] }) });
      await b.loop.pollOnce();
      await b.loop.queueSync;
    };
    await new Promise((resolve) => setTimeout(resolve, 20)); // The loop's own poll is parked on getUpdates.
    return { ...b, poll, edits: () => b.calls.filter((call) => call.method === 'editMessageText') };
  }

  it('posts an item once with its options after sendMessage failed, backing off between retries', async () => {
    const { loop, calls, network, sent, poll } = await outage();
    network.failing = true;
    const item = await addItem();
    await loop.queueSync;
    const failedCalls = calls.length;
    await poll(0);
    assert.equal(calls.length, failedCalls, 'waits for the backoff');
    await poll(4000);
    assert.ok(calls.length > failedCalls, 'retried and failed again');
    calls.length = 0;
    network.failing = false;
    await poll(4000);
    assert.equal(calls.length, 0, 'the second delay is longer');
    await poll(4000);
    await poll(600_000);
    loop.stop();

    assert.equal(sent().length, 1);
    assert.match(sent()[0].body.text, /1\. Ship it\n2\. Hold/);
    assert.deepEqual(sent()[0].body.reply_markup.inline_keyboard.flat().map((button) => button.callback_data), [`q:${item.id}:yes`, `q:${item.id}:no`]);
  });

  it('re-applies the latest options and status after edits failed', async () => {
    const { loop, calls, network, sent, poll, edits } = await outage();
    const principal = { type: 'agent', kind: 'codex', sessionId: 'sess-1' };
    const item = await addItem({}, { principal });
    await loop.queueSync;

    network.failing = true;
    await queue.updateHumanQueueItem(item.id, { options: [{ id: 'later', label: 'Tomorrow' }] }, { principal, persist: false });
    await loop.queueSync;
    network.failing = false;
    calls.length = 0;
    await poll(4000);
    assert.equal(edits().length, 1);
    assert.match(edits()[0].body.text, /1\. Tomorrow/);
    assert.deepEqual(edits()[0].body.reply_markup.inline_keyboard, [[{ text: 'Tomorrow', callback_data: `q:${item.id}:later` }]]);

    network.failing = true;
    await queue.dismissHumanQueueItem(item.id, { persist: false });
    await loop.queueSync;
    network.failing = false;
    calls.length = 0;
    await poll(4000);
    await poll(600_000);
    loop.stop();
    assert.equal(edits().length, 1);
    assert.match(edits()[0].body.text, /Status: dismissed$/);
    assert.deepEqual(edits()[0].body.reply_markup.inline_keyboard, []);
    assert.equal(sent().length, 0, 'never posted again');
  });

  it('does not retry an edit Telegram rejected or post an item closed during the outage', async () => {
    const { loop, calls, network, poll } = await outage();
    const posted = await addItem();
    await loop.queueSync;
    network.reject = 'Bad Request: message to edit not found';
    await queue.dismissHumanQueueItem(posted.id, { persist: false });
    await loop.queueSync;
    network.reject = null;
    network.failing = true;
    const closed = await addItem();
    await loop.queueSync;
    closed.status = 'dismissed'; // Closed without a change event, so only the retry sees it.
    network.failing = false;
    calls.length = 0;
    await poll(600_000);
    loop.stop();
    assert.deepEqual(calls, []);
  });

  it('drops queued syncs once the bridge stops', async () => {
    let release;
    const { calls, loop } = await bridge({ gate: new Promise((resolve) => { release = resolve; }) });
    const first = await addItem();
    while (!calls.length) await new Promise((resolve) => setImmediate(resolve));
    // The first item is waiting on createForumTopic; its dismissal is queued behind it.
    await queue.dismissHumanQueueItem(first.id, { persist: false });
    loop.stop();
    release();
    await loop.queueSync;
    assert.deepEqual(calls.map((call) => call.method), ['createForumTopic']);
  });

  it('sends nothing for an item added just before stop', async () => {
    const { calls, loop } = await bridge();
    await addItem();
    loop.stop();
    await loop.queueSync;
    assert.deepEqual(calls, []);
  });

  it('sends nothing while the bridge is not running', async () => {
    const { calls, loop } = await bridge({ start: false });
    const item = await addItem();
    await queue.dismissHumanQueueItem(item.id, { persist: false });
    await loop.queueSync;
    assert.deepEqual(calls, []);
  });
});
