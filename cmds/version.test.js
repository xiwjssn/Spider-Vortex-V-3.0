'use strict';
const test = require('node:test');
const assert = require('node:assert');
const command = require('./version');

function harness() {
  const sent = [];
  const api = { sendMessage: (text, threadID) => { sent.push(text); return Promise.resolve(); } };
  const event = { threadID: '1', messageID: 'm1', runtime: { getState: () => ({ uptimeMs: 65000 }) } };
  return { api, event, sent };
}

test('*نسخة reports the commit and every capability', async () => {
  const { api, event, sent } = harness();
  await command.execute(api, event);
  const text = sent[0];
  assert.match(text, /النسخة المشغّلة/);
  assert.match(text, /الكوميت/);
  assert.match(text, /وضع التعبئة/);
  assert.match(text, /مدة التشغيل/);
});

test('*نسخة tells the truth about fill mode', async () => {
  const buildInfo = require('../utils/buildInfo');
  const build = buildInfo.getBuild();
  assert.ok(['string'].includes(typeof build.commit));
  const fill = build.features.find(feature => feature.key === 'fill-mode');
  assert.ok(fill, 'fill-mode probe must exist');
  assert.strictEqual(fill.ok, true, 'this checkout must report fill mode as installed');
  assert.strictEqual(build.readyForFill, true);
});

test('every probe resolves without throwing', () => {
  const buildInfo = require('../utils/buildInfo');
  for (const feature of buildInfo.features()) {
    assert.strictEqual(typeof feature.ok, 'boolean', feature.key);
  }
});
