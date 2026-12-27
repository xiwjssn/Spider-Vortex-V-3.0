'use strict';
const test = require('node:test');
const assert = require('node:assert');
const command = require('./version');

function harness() {
  const sent = [];
  const api = { sendMessage: (text) => { sent.push(text); return Promise.resolve(); } };
  const event = { threadID: '1', messageID: 'm1', runtime: { getState: () => ({ uptimeMs: 65000 }) } };
  return { api, event, sent };
}

test('*نسخة reports the commit, uptime and every capability', async () => {
  const { api, event, sent } = harness();
  await command.execute(api, event);
  const text = sent[0];
  assert.match(text, /النسخة على السيرفر/);
  assert.match(text, /الكوميت/);
  assert.match(text, /وضع التعبئة/);
  assert.match(text, /مدة تشغيل البوت/);
});

test('every capability probe is satisfied by this checkout', () => {
  for (const check of command.checks()) {
    assert.strictEqual(check.ok, true, 'missing capability: ' + check.key + ' (' + check.label + ')');
  }
});

test('stamps are rendered without throwing', () => {
  assert.ok(command.formatStamp('2026-12-27T15:32:47Z').length > 0);
  assert.strictEqual(command.formatStamp('not-a-date'), '—');
  assert.match(command.formatUptime(90061000), /يوم/);
});

test('the file fingerprint matches utils/buildInfo and is stable', () => {
  const buildInfo = require('../utils/buildInfo');
  const mine = command.fingerprint();
  assert.match(mine, /^[0-9a-f]{7}$/);
  assert.strictEqual(mine, buildInfo.getBuild().fingerprint, 'the two implementations must agree');
  assert.strictEqual(mine, command.fingerprint(), 'fingerprint must be deterministic');
});
