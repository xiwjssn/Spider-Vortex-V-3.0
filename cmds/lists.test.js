'use strict';
const test = require('node:test');
const assert = require('node:assert');
const command = require('./lists');
const { DmControl } = require('../utils/dmControl');

function fakeApi() {
  const sent = [];
  return { sent, sendMessage: async (body, threadID) => { sent.push({ body, threadID }); return { messageID: 'm1' }; } };
}

function fakeRuntime(threads = []) {
  return {
    dmControl: new DmControl(),
    // mirrors the real runtime: merged private conversations, inbox as fallback
    listPrivateConversations: async () => threads.filter(t => t && t.isGroup !== true && /^\d{5,40}$/.test(String(t.threadID || ''))),
    listMessengerThreads: async () => threads
  };
}

const THREADS = [
  { threadID: '100001', name: 'أحمد' },
  { threadID: '100002', name: 'محمد' },
  { threadID: '999', isGroup: true, name: 'مجموعة' },
  { threadID: 'abc', name: 'اسم غير صالح' }
];

test('Arabic-Indic and Persian digits are accepted, junk is not', () => {
  assert.strictEqual(command.toNumber('٢'), 2);
  assert.strictEqual(command.toNumber('۱۲'), 12);
  assert.strictEqual(command.toNumber('3'), 3);
  assert.strictEqual(command.toNumber('خروج'), null);
  assert.strictEqual(command.toNumber(''), null);
});

test('only private numeric threads are offered', async () => {
  assert.deepStrictEqual((await command.fetchPrivateThreads(fakeRuntime(THREADS))).map(t => t.threadID), ['100001', '100002']);
});

test('a runtime without listPrivateConversations still lists through the inbox', async () => {
  const legacy = { dmControl: new DmControl(), listMessengerThreads: async () => THREADS };
  assert.deepStrictEqual((await command.fetchPrivateThreads(legacy)).map(t => t.threadID), ['100001', '100002']);
});

test('the runtime is never asked for a function it does not have', async () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'utils', 'botRuntime.js'), 'utf8');
  assert.ok(!source.includes('getMessengerThreads'), 'botRuntime must not call the non-existent getMessengerThreads');
  assert.ok(!require('node:fs').readFileSync(require('node:path').join(__dirname, 'lists.js'), 'utf8').includes('runtime.getMessengerThreads('),
    'the command must not call getMessengerThreads directly');
});

test('*قوائم prints a numbered list and a bare number selects the thread', async () => {
  const api = fakeApi();
  const runtime = fakeRuntime(THREADS);
  await command.execute(api, { args: [], senderID: 'owner', threadID: 'owner', runtime });
  assert.match(api.sent[0].body, /محادثات البوت الخاصة \(2\)/);
  assert.match(api.sent[0].body, /1\. أحمد/);
  assert.match(api.sent[0].body, /2\. محمد/);

  const handled = await command.handleReply(api, { body: '٢', senderID: 'owner', threadID: 'owner', runtime });
  assert.strictEqual(handled, true);
  assert.match(api.sent[1].body, /تم اختيار: محمد/);
  assert.strictEqual(runtime.dmControl.target('owner').threadID, '100002');
});

test('an out-of-range pick is rejected with the real count', async () => {
  const api = fakeApi();
  const runtime = fakeRuntime(THREADS);
  await command.execute(api, { args: [], senderID: 'owner', threadID: 'owner', runtime });
  await command.execute(api, { args: ['9'], senderID: 'owner', threadID: 'owner', runtime });
  assert.match(api.sent.at(-1).body, /القائمة فيها 2 محادثة/);
});

test('picking without a list and exiting both answer clearly', async () => {
  const api = fakeApi();
  const runtime = fakeRuntime(THREADS);
  await command.execute(api, { args: ['1'], senderID: 'owner', threadID: 'owner', runtime });
  assert.match(api.sent.at(-1).body, /\*قوائم أولاً/);
  await command.execute(api, { args: ['خروج'], senderID: 'owner', threadID: 'owner', runtime });
  assert.match(api.sent.at(-1).body, /ما فيه جلسة/);
});

test('a non-numeric bare reply is left for other handlers', async () => {
  const api = fakeApi();
  const runtime = fakeRuntime(THREADS);
  await command.execute(api, { args: [], senderID: 'owner', threadID: 'owner', runtime });
  assert.strictEqual(await command.handleReply(api, { body: 'مرحبا', senderID: 'owner', threadID: 'owner', runtime }), false);
});
