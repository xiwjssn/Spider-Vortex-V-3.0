'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DmControl, isPrivateThread, threadLabel, handleDmControl } = require('./dmControl');

function makeClock(start = 1000) {
  let t = start;
  return { now: () => t, tick: ms => { t += ms; } };
}

test('detects a private conversation from the FCA event shape', () => {
  assert.strictEqual(isPrivateThread({ threadID: '5', senderID: '5' }), true);
  assert.strictEqual(isPrivateThread({ threadID: '5', senderID: '5', isGroup: false }), true);
  assert.strictEqual(isPrivateThread({ threadID: '9', senderID: '5', isGroup: true }), false);
  assert.strictEqual(isPrivateThread({ threadID: '9', senderID: '5' }), false);
});

test('builds a numbered list of the bot private conversations', () => {
  const dm = new DmControl();
  const session = dm.offer('42', [
    { threadID: '111', name: 'Ali' },
    { threadID: '222', name: 'Sara' }
  ]);
  const text = dm.listText(session);
  assert.match(text, /1\. Ali/);
  assert.match(text, /2\. Sara/);
  assert.match(text, /أرسل رقم المحادثة/);
});

test('picking a number targets that conversation, out-of-range is rejected', () => {
  const dm = new DmControl();
  dm.offer('42', [{ threadID: '111', name: 'Ali' }, { threadID: '222', name: 'Sara' }]);
  assert.strictEqual(dm.pick('42', '9').reason, 'out-of-range');
  assert.strictEqual(dm.pick('42', 'abc').reason, 'bad-number');
  assert.strictEqual(dm.target('42'), null);
  const picked = dm.pick('42', '2');
  assert.strictEqual(picked.ok, true);
  assert.strictEqual(picked.target.threadID, '222');
  assert.strictEqual(dm.target('42').threadID, '222');
  assert.match(dm.confirmText(picked.target), /كل أمر تكتبه هنا/);
});

test('the session expires and stops routing', () => {
  const clock = makeClock();
  const dm = new DmControl({ now: clock.now, ttlMs: 5000 });
  dm.offer('42', [{ threadID: '111' }]);
  dm.pick('42', '1');
  assert.strictEqual(dm.target('42').threadID, '111');
  clock.tick(6000);
  assert.strictEqual(dm.target('42'), null);
});

test('ending a session clears the target and other admins are independent', () => {
  const dm = new DmControl();
  dm.offer('42', [{ threadID: '111' }]);
  dm.pick('42', '1');
  dm.offer('77', [{ threadID: '999' }]);
  dm.pick('77', '1');
  assert.strictEqual(dm.target('42').threadID, '111');
  assert.strictEqual(dm.target('77').threadID, '999');
  assert.strictEqual(dm.end('42'), true);
  assert.strictEqual(dm.target('42'), null);
  assert.strictEqual(dm.target('77').threadID, '999');
});

test('a group-shaped thread inside the list is labelled as a group', () => {
  assert.strictEqual(threadLabel({ threadID: '1', isGroup: true, name: 'Team' }), 'Team');
  const dm = new DmControl();
  const session = dm.offer('42', [{ threadID: '1', name: 'Team', isGroup: true }]);
  assert.match(dm.listText(session), /Team · مجموعة/);
});

test('the whole DM flow: list, pick, then route the command to the picked chat', async () => {
  const dm = new DmControl();
  const out = [];
  const send = async text => { out.push(text); };
  const listThreads = async () => [
    { threadID: '100006111111111', name: 'Ali', isGroup: false },
    { threadID: '100006222222222', name: 'Sara', isGroup: false },
    { threadID: '100006333333333', name: 'Team', isGroup: true }
  ];
  const event = { threadID: '555', senderID: '555', isGroup: false, messageID: 'm1' };
  const call = body => handleDmControl({ event, body, prefix: '*', dmControl: dm, listThreads, send });

  let result = await call('*قوائم');
  assert.strictEqual(result.handled, true);
  assert.match(out.pop(), /1\. Ali/);
  assert.ok(!out.join().includes('Team'), 'group threads are filtered out of the private list');

  result = await call('2');
  assert.match(out.pop(), /Sara/);

  result = await call('*حالة');
  assert.strictEqual(result.handled, false);
  assert.strictEqual(result.event.threadID, '100006222222222');
  assert.strictEqual(result.event.messageID, null);

  result = await call('*خروج');
  assert.strictEqual(result.handled, true);
  assert.strictEqual(dm.target('555'), null);

  result = await call('*حالة');
  assert.strictEqual(result.handled, false);
  assert.strictEqual(result.event.threadID, '555', 'after *خروج commands run in the DM itself');
});

test('a bad pick is answered without changing the target', async () => {
  const dm = new DmControl();
  const out = [];
  const send = async text => { out.push(text); };
  dm.offer('555', [{ threadID: '111', name: 'Ali' }]);
  const event = { threadID: '555', senderID: '555', isGroup: false };
  const result = await handleDmControl({ event, body: '7', prefix: '*', dmControl: dm, listThreads: async () => [], send });
  assert.strictEqual(result.handled, true);
  assert.match(out.pop(), /الرقم غير موجود/);
  assert.strictEqual(dm.target('555'), null);
});
