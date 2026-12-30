const test = require('node:test');
const assert = require('node:assert/strict');
const { createHumanWriter } = require('./humanWriter');

function makeApi(sendMessage) {
  return { sendMessage };
}

test('pauses outbound sending and invokes safety callback on platform restriction errors', async () => {
  const events = [];
  const writer = createHumanWriter({
    logger: {},
    minIntervalMs: 0,
    globalIntervalMs: 0,
    onSafetyStop: event => events.push(event)
  });
  const api = makeApi(async () => { throw new Error('Rate limit: too many messages'); });

  await assert.rejects(writer.wrap(api).sendMessage('hello', 'thread-1'));
  const state = writer.getState();
  assert.equal(state.paused, true);
  assert.equal(state.pauseReason, 'platform-restriction-or-rate-limit');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'platform');

  const result = await writer.wrap(makeApi(async () => assert.fail('must not send while paused')))
    .sendMessage('next', 'thread-1');
  assert.equal(result.suppressed, true);
});

test('opens circuit breaker after three consecutive generic send failures', async () => {
  const events = [];
  const writer = createHumanWriter({
    logger: {},
    minIntervalMs: 0,
    globalIntervalMs: 0,
    maxConsecutiveFailures: 3,
    onSafetyStop: event => events.push(event)
  });
  const api = makeApi(async () => { throw new Error('socket write failed'); });

  for (let i = 0; i < 3; i++) {
    await assert.rejects(writer.wrap(api).sendMessage('message ' + i, 'thread-2'));
  }
  assert.equal(writer.getState().paused, true);
  assert.equal(writer.getState().pauseReason, 'repeated-send-failures');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'circuit-breaker');
});

test('authentication/checkpoint errors pause until protection is explicitly reset', async () => {
  const events = [];
  const writer = createHumanWriter({
    logger: {},
    minIntervalMs: 0,
    globalIntervalMs: 0,
    onSafetyStop: event => events.push(event)
  });
  const api = makeApi(async () => { throw new Error('Facebook checkpoint required'); });

  await assert.rejects(writer.wrap(api).sendMessage('hello', 'thread-3'));
  assert.equal(writer.getState().paused, true);
  assert.equal(writer.getState().pauseReason, 'session-authentication');
  assert.equal(writer.getState().pausedUntil, null);
  assert.equal(events[0].type, 'session');

  writer.resetProtection();
  assert.equal(writer.getState().paused, false);
  const result = await writer.wrap(makeApi(async () => 'sent')).sendMessage('fresh session', 'thread-3');
  assert.equal(result, 'sent');
});

test('intentional repeats bypass only the duplicate window, never the pause', async () => {
  const { createHumanWriter } = require('./humanWriter');
  const sent = [];
  const api = { sendMessage: async (message, threadID) => { sent.push(message); return { messageID: String(sent.length) }; } };
  const writer = createHumanWriter({ minIntervalMs: 0, globalIntervalMs: 0, maxPerMinute: 100, logger: { warn() {} } }).wrap(api);

  const first = await writer.sendRepeated('رسالة التكرار', 'T1');
  const second = await writer.sendRepeated('رسالة التكرار', 'T1');
  assert.strictEqual(first.messageID, '1');
  assert.strictEqual(second.messageID, '2', 'the same text is delivered twice when repeated on purpose');

  const duplicate = await writer.sendMessage('رسالة التكرار', 'T1');
  assert.deepStrictEqual(duplicate, { suppressed: true, reason: 'duplicate' }, 'normal sends still deduplicate');
});

test('fatal suppression reasons stop the loop, soft ones only skip', () => {
  const { isFatalRepeatSuppression } = require('./botRuntime');
  assert.strictEqual(isFatalRepeatSuppression('platform-restriction-or-rate-limit'), true);
  assert.strictEqual(isFatalRepeatSuppression('temporary-pause'), true);
  assert.strictEqual(isFatalRepeatSuppression('repeated-send-failures'), true);
  assert.strictEqual(isFatalRepeatSuppression('duplicate'), false);
  assert.strictEqual(isFatalRepeatSuppression('local-rate-limit'), false);
  assert.strictEqual(isFatalRepeatSuppression(undefined), false);
});

test('a repeating loop keeps delivering the same text (no 2-3 message cutoff)', async () => {
  const { createHumanWriter } = require('./humanWriter');
  const { isFatalRepeatSuppression } = require('./botRuntime');
  const delivered = [];
  const api = { sendMessage: async (message) => { delivered.push(message); return { messageID: String(delivered.length) }; } };
  const writer = createHumanWriter({ minIntervalMs: 0, globalIntervalMs: 0, maxPerMinute: 100, logger: { warn() {} } }).wrap(api);

  let stopped = false;
  for (let tick = 0; tick < 8; tick += 1) {
    const result = await writer.sendRepeated('⚡ رسالة مكررة', 'THREAD');
    if (result?.suppressed && isFatalRepeatSuppression(result.reason)) { stopped = true; break; }
  }
  assert.strictEqual(stopped, false, 'duplicate suppression must never stop the repeat');
  assert.strictEqual(delivered.length, 8, 'every tick reached the platform');
});
