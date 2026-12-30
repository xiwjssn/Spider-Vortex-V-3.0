'use strict';
const test = require('node:test');
const assert = require('node:assert');
const command = require('./install');

function harness() {
  const sent = [];
  const api = { sendMessage: (text) => { sent.push(text); return Promise.resolve(); } };
  return { api, sent };
}

test('*تركيب فحص reports both libraries', async () => {
  const { api, sent } = harness();
  await command.execute(api, { threadID: '1', args: ['فحص'], messageID: 'm' });
  const text = sent.join('\n');
  assert.match(text, /messengerlibmob/);
  assert.match(text, /fca-nx/);
});

test('the command is admin-only and does not clash with other names', () => {
  assert.strictEqual(command.adminOnly, true);
  assert.strictEqual(command.name, 'تركيب');
  assert.ok(command.aliases.includes('install'));
});
