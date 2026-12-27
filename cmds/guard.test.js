'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const command = require('./guard');
const { MemberGuard } = require('../utils/memberGuard');

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-guard-cmd-'));
  const guard = new MemberGuard({ dataDir: dir, logger: { info() {}, warn() {}, error() {} }, sleepFn: async () => {} }).init();
  const sent = [];
  const api = {
    sendMessage(text) { sent.push(String(text)); return Promise.resolve({ messageID: 'm1' }); },
    getUserID(name, callback) { callback(null, '100055550000'); }
  };
  const event = args => ({
    threadID: '777',
    messageID: 'mid-1',
    senderID: '100000000001',
    args,
    runtime: { memberGuard: guard },
    isAdmin: true
  });
  return { guard, api, sent, event, dir };
}

test('the command is registered with an admin-only schema', () => {
  assert.strictEqual(command.name, 'قفل');
  assert.ok(Array.isArray(command.aliases) && command.aliases.includes('guard'));
  assert.strictEqual(command.adminOnly, true);
  assert.strictEqual(typeof command.execute, 'function');
});

test('*قفل اضافة with a raw id stores the lock and confirms', async () => {
  const { guard, api, sent, event } = harness();
  await command.execute(api, event(['اضافة', '100012345678']));
  assert.match(sent[0], /تم تثبيت العضو/);
  assert.ok(guard.isLocked('777', '100012345678'));
});

test('*قفل اضافة accepts a profile.php link', async () => {
  const { guard, api, sent, event } = harness();
  await command.execute(api, event(['اضافة', 'https://www.facebook.com/profile.php?id=100077778888']));
  assert.ok(guard.isLocked('777', '100077778888'));
  assert.match(sent[0], /100077778888/);
});

test('*قفل اضافة resolves a username through getUserID', async () => {
  const { guard, api, sent, event } = harness();
  await command.execute(api, event(['add', 'https://www.facebook.com/magnus.vortex']));
  assert.ok(guard.isLocked('777', '100055550000'));
  assert.match(sent[0], /username/);
});

test('a bad reference produces a helpful error instead of throwing', async () => {
  const { api, sent, event } = harness();
  await command.execute(api, event(['اضافة', 'https://example.com/nope']));
  assert.match(sent[0], /فشل التثبيت/);
});

test('missing argument prints the usage line', async () => {
  const { api, sent, event } = harness();
  await command.execute(api, event(['اضافة']));
  assert.match(sent[0], /الاستخدام/);
});

test('list, remove and status work together', async () => {
  const { guard, api, sent, event } = harness();
  await command.execute(api, event(['اضافة', '100012345678']));
  await command.execute(api, event(['اضافة', '100012345679']));
  sent.length = 0;

  await command.execute(api, event(['قائمة']));
  assert.match(sent[0], /الأعضاء المثبّتون \(2\)/);

  await command.execute(api, event(['حذف', '100012345679']));
  assert.match(sent[1], /أُزيل التثبيت/);
  assert.strictEqual(guard.listLocked('777').length, 1);

  await command.execute(api, event(['حالة']));
  assert.match(sent[2], /حالة حماية الأعضاء/);
  assert.match(sent[2], /الأعضاء المثبّتون كلياً: 1/);
});

test('locking then a departure triggers the re-add end to end', async () => {
  const { guard, api, event } = harness();
  const calls = [];
  const liveApi = {
    ...api,
    addUserToGroup(uid, threadID, callback) { calls.push({ uid, threadID }); callback(null, { success: true }); }
  };
  await command.execute(api, event(['اضافة', '100012345678']));
  const report = await guard.handleUnsubscribe({ api: liveApi, threadID: '777', uid: '100012345678', receivedAt: Date.now() });
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(calls, [{ uid: '100012345678', threadID: '777' }]);
});

test('*قفل وضع switches this thread to fill mode', async () => {
  const { guard, api, sent, event } = harness();
  await command.execute(api, event(['وضع', 'الكل']));
  assert.strictEqual(guard.getMode('777'), 'any');
  assert.match(sent[0], /تعبئة/);
  await command.execute(api, event(['وضع', 'الخروج']));
  assert.strictEqual(guard.getMode('777'), 'target');
});

test('*قفل حذف accepts a profile link and reports the remaining count', async () => {
  const { guard, api, sent, event } = harness();
  guard.lock('777', '100012345678');
  guard.lock('777', '100098765432');
  await command.execute(api, event(['حذف', 'https://www.facebook.com/profile.php?id=100012345678']));
  assert.strictEqual(guard.listLocked('777').length, 1);
  assert.match(sent.pop(), /المتبقي في هذه المجموعة: 1/);
});

test('*قفل حذف without arguments lists what can be removed', async () => {
  const { guard, api, sent, event } = harness();
  guard.lock('777', '100012345678');
  await command.execute(api, event(['حذف']));
  assert.match(sent.pop(), /100012345678/);
});

test('*قفل اضافة warns when the locked account is the bot itself', async () => {
  const { guard, api, sent, event } = harness();
  api.getCurrentUserID = () => '61595192972844';
  await command.execute(api, event(['اضافة', '61595192972844']));
  assert.match(sent.pop(), /حساب البوت نفسه/);
  assert.strictEqual(guard.listLocked('777').length, 1);
});

test('*قفل اضافة points to fill mode when locked in target mode', async () => {
  const { api, sent, event } = harness();
  api.getCurrentUserID = () => '1';
  await command.execute(api, event(['اضافة', '100012345678']));
  assert.match(sent.pop(), /قفل وضع الكل/);
});

test('locking in fill mode is one-shot by default', async () => {
  const { guard, api, sent, event } = harness();
  guard.setMode('777', 'any');
  await command.execute(api, event(['اضافة', '100012345678']));
  assert.strictEqual(guard.listLocked('777')[0].once, true);
  assert.match(sent.pop(), /لمرة واحدة/);
});

test('the word دائم keeps the lock permanent, the word مرة makes it one-shot', async () => {
  const { guard, api, event } = harness();
  await command.execute(api, event(['اضافة', '100011111111', 'دائم']));
  assert.strictEqual(guard.listLocked('777')[0].once, false);
  guard.setMode('777', 'target');
  await command.execute(api, event(['اضافة', '100022222222', 'مرة']));
  const record = guard.listLocked('777').find(item => item.uid === '100022222222');
  assert.strictEqual(record.once, true);
});

test('*قفل قائمة marks one-shot accounts', async () => {
  const { guard, api, sent, event } = harness();
  guard.lock('777', '100012345678', { once: true });
  await command.execute(api, event(['قائمة']));
  assert.match(sent.pop(), /مرة واحدة/);
});
