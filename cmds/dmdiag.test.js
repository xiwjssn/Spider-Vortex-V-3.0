'use strict';
const test = require('node:test');
const assert = require('node:assert');
const command = require('./dmdiag');

test('*فحص_خاص reports the environment without throwing', async () => {
  const sent = [];
  const api = { sendMessage: (text) => { sent.push(text); return Promise.resolve(); } };
  await command.execute(api, { threadID: '1', args: [], messageID: 'm' });
  const text = sent[0];
  assert.match(text, /تشخيص قناة الخاص/);
  assert.match(text, /Node: v/);
  assert.match(text, /package\.json/);
});

test('it is admin-only and has a distinct name', () => {
  assert.strictEqual(command.adminOnly, true);
  assert.strictEqual(command.name, 'فحص_خاص');
});
