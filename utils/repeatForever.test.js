'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { repeatTick } = require('./botRuntime');

function makeJob() {
  return { messages: ['رسالة'], index: 0, sentCount: 0, skipped: 0, failed: 0, sending: false };
}

const silent = { warn() {} };

test('a platform pause skips one tick and the job stays alive', async () => {
  const job = makeJob();
  const status = await repeatTick({
    job, key: 'T1', logger: silent, isConnected: () => true,
    send: async () => ({ suppressed: true, reason: 'platform-restriction-or-rate-limit' })
  });
  assert.strictEqual(status, 'skipped');
  assert.strictEqual(job.skipped, 1);
  assert.strictEqual(job.sentCount, 0);
});

test('failures and offline ticks never end the job', async () => {
  const job = makeJob();
  assert.strictEqual(await repeatTick({ job, key: 'T1', logger: silent, isConnected: () => false, send: async () => ({}) }), 'offline');
  assert.strictEqual(await repeatTick({ job, key: 'T1', logger: silent, isConnected: () => true, send: async () => { throw new Error('boom'); } }), 'failed');
  assert.strictEqual(await repeatTick({ job, key: 'T1', logger: silent, isConnected: () => true, send: async () => ({ suppressed: true, reason: 'duplicate' }) }), 'skipped');
  assert.strictEqual(job.failed, 1);
  assert.strictEqual(job.skipped, 2);
  assert.strictEqual(job.sending, false, 'the lock is always released');

  for (let i = 0; i < 25; i += 1) {
    assert.strictEqual(await repeatTick({ job, key: 'T1', logger: silent, isConnected: () => true, send: async () => ({ messageID: 'm' + i }) }), 'sent');
  }
  assert.strictEqual(job.sentCount, 25, '25 sends in one run — no 10-message cap');
});

test('the runtime never stops the job on its own', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, 'botRuntime.js'), 'utf8');
  const job = source.slice(source.indexOf('function startRepeatingMessage'), source.indexOf('async function callMessengerApi'));
  assert.ok(!/maxSends|inactivityMs/.test(job), 'no cap and no inactivity timer');
  assert.ok(!/stopRepeatingMessage\(key\)/.test(job), 'only an explicit *vortex off stops it');
});
