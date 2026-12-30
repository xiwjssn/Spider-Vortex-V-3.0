'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MemberGuard, parseProfileReference, normalizeUid } = require('./memberGuard');

function tempGuard(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-guard-'));
  const guard = new MemberGuard({ dataDir: dir, logger: { info() {}, warn() {}, error() {} }, sleepFn: async () => {}, ...overrides });
  guard.init();
  return { guard, dir };
}

function fakeApi({ failTimes = 0, error = new Error('add blocked') } = {}) {
  const calls = [];
  let remaining = failTimes;
  return {
    calls,
    addUserToGroup(uid, threadID, callback) {
      calls.push({ uid, threadID });
      if (remaining > 0) {
        remaining -= 1;
        callback(error);
        return;
      }
      callback(null, { success: true });
    }
  };
}

test('parseProfileReference understands ids, profile links and usernames', () => {
  assert.deepStrictEqual(parseProfileReference('100012345678'), { uid: '100012345678' });
  assert.deepStrictEqual(parseProfileReference('https://www.facebook.com/profile.php?id=100012345678'), { uid: '100012345678' });
  assert.deepStrictEqual(parseProfileReference('facebook.com/profile.php?id=100012345678&sk=about'), { uid: '100012345678' });
  assert.deepStrictEqual(parseProfileReference('https://www.facebook.com/Magnus.Vortex'), { username: 'magnus.vortex' });
  assert.deepStrictEqual(parseProfileReference('m.me/magnusvortex'), { username: 'magnusvortex' });
  assert.strictEqual(parseProfileReference('https://example.com/profile.php?id=1234567').error, 'unsupported-host');
  assert.strictEqual(parseProfileReference('').error, 'empty');
  assert.strictEqual(normalizeUid(' 100012345678 '), '100012345678');
  assert.strictEqual(normalizeUid('abc'), '');
});

test('lock, list and unlock persist across a restart', () => {
  const { guard, dir } = tempGuard();
  guard.lock('123', '100012345678', { addedBy: '999' });
  assert.strictEqual(guard.listLocked('123').length, 1);
  assert.ok(guard.isLocked('123', '100012345678'));

  const reloaded = new MemberGuard({ dataDir: dir, logger: { info() {}, warn() {}, error() {} } }).init();
  assert.ok(reloaded.isLocked('123', '100012345678'), 'lock survives a restart');

  assert.strictEqual(reloaded.unlock('123', '100012345678'), '100012345678');
  assert.ok(!reloaded.isLocked('123', '100012345678'));
  assert.strictEqual(reloaded.unlock('123', '100012345678'), null);
});

test('a locked member who leaves is re-added once with the right arguments', async () => {
  const { guard } = tempGuard();
  guard.lock('555', '100012345678');
  const api = fakeApi();
  const started = Date.now();
  const report = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', receivedAt: started });
  assert.strictEqual(report.acted, true);
  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.attempts, 1);
  assert.deepStrictEqual(api.calls, [{ uid: '100012345678', threadID: '555' }]);
  assert.ok(report.reactionMs >= 0 && report.reactionMs < 1000);
  assert.strictEqual(guard.listLocked('555')[0].readds, 1);
});

test('members who are not locked are ignored', async () => {
  const { guard } = tempGuard();
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100099999999' });
  assert.strictEqual(report.acted, false);
  assert.strictEqual(report.reason, 'not-locked');
  assert.strictEqual(api.calls.length, 0);
});

test('the bot being removed itself does not trigger an add', async () => {
  const { guard } = tempGuard();
  guard.lock('555', '100012345678');
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', selfUid: '100012345678' });
  assert.strictEqual(report.reason, 'bot-removed');
  assert.strictEqual(api.calls.length, 0);
});

test('per-target cooldown prevents add spam', async () => {
  const { guard } = tempGuard();
  guard.lock('555', '100012345678');
  const api = fakeApi();
  await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678' });
  const second = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678' });
  assert.strictEqual(second.reason, 'cooldown');
  assert.strictEqual(api.calls.length, 1);
});

test('transient failures are retried and then succeed', async () => {
  const { guard } = tempGuard({ retryDelaysMs: [0, 1, 1] });
  guard.lock('555', '100012345678');
  const api = fakeApi({ failTimes: 2 });
  const report = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678' });
  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.attempts, 3);
  assert.strictEqual(api.calls.length, 3);
});

test('three consecutive failures open the circuit breaker', async () => {
  const { guard } = tempGuard({ retryDelaysMs: [0] });
  guard.lock('555', '100012345678');
  const api = fakeApi({ failTimes: 100 });

  const first = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', receivedAt: 1000 });
  assert.strictEqual(first.ok, false);
  // clear the cooldown so the next attempts actually run
  guard.state.threads['555'].targets['100012345678'].lastReaddAt = 0;
  const second = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', receivedAt: 2000 });
  assert.strictEqual(second.ok, false);
  guard.state.threads['555'].targets['100012345678'].lastReaddAt = 0;
  const third = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', receivedAt: 3000 });
  assert.strictEqual(third.ok, false);

  assert.strictEqual(guard.circuitOpen(), true);
  guard.state.threads['555'].targets['100012345678'].lastReaddAt = 0;
  const blocked = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678', receivedAt: 4000 });
  assert.strictEqual(blocked.reason, 'circuit-open');
});

test('hourly cap stops repeated forced adds in one thread', async () => {
  const { guard } = tempGuard({ maxReaddsPerHour: 1 });
  guard.lock('555', '100012345678');
  const api = fakeApi();
  await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678' });
  guard.state.threads['555'].targets['100012345678'].lastReaddAt = 0;
  const capped = await guard.handleUnsubscribe({ api, threadID: '555', uid: '100012345678' });
  assert.strictEqual(capped.reason, 'hourly-cap');
  assert.strictEqual(api.calls.length, 1);
});

test('status reports locks and the last attempt', async () => {
  const { guard } = tempGuard();
  guard.lock('555', '100012345678');
  await guard.handleUnsubscribe({ api: fakeApi(), threadID: '555', uid: '100012345678' });
  const status = guard.status();
  assert.strictEqual(status.threads, 1);
  assert.strictEqual(status.locks, 1);
  assert.strictEqual(status.totalReadds, 1);
  assert.strictEqual(status.lastReport.ok, true);
});

test('debug mode toggles and survives a restart', () => {
  const { guard, dir } = tempGuard();
  assert.strictEqual(guard.status().debug, false);
  assert.strictEqual(guard.setDebug(true), true);
  assert.strictEqual(guard.status().debug, true);
  const reloaded = new MemberGuard({ dataDir: dir, logger: { info() {}, warn() {}, error() {} } }).init();
  assert.strictEqual(reloaded.status().debug, true);
});

test('fill mode adds the linked account when somebody else leaves', async () => {
  const { guard } = tempGuard();
  guard.setMode('900', 'any');
  guard.lock('900', '100012345678');
  const api = fakeApi();
  // the leaver is a different member, the locked account is not in the group
  const report = await guard.handleUnsubscribe({
    api, threadID: '900', uid: '100099999999',
    getParticipants: async () => ['100099999999', '100011111111']
  });
  assert.strictEqual(report.mode, 'any');
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(api.calls, [{ uid: '100012345678', threadID: '900' }]);
});

test('fill mode does nothing when the linked account is already inside', async () => {
  const { guard } = tempGuard();
  guard.setMode('901', 'any');
  guard.lock('901', '100012345678');
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({
    api, threadID: '901', uid: '100099999999',
    getParticipants: async () => ['100012345678', '100099999999']
  });
  assert.strictEqual(report.reason, 'already-inside');
  assert.strictEqual(api.calls.length, 0);
});

test('fill mode still adds the linked account when it is the one who left', async () => {
  const { guard } = tempGuard();
  guard.setMode('902', 'any');
  guard.lock('902', '100012345678');
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({
    api, threadID: '902', uid: '100012345678',
    getParticipants: async () => []
  });
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(api.calls, [{ uid: '100012345678', threadID: '902' }]);
});

test('target mode ignores departures of other members', async () => {
  const { guard } = tempGuard();
  guard.lock('903', '100012345678');
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({
    api, threadID: '903', uid: '100099999999',
    getParticipants: async () => []
  });
  assert.strictEqual(report.reason, 'not-locked');
  assert.strictEqual(api.calls.length, 0);
});

test('the thread mode is persisted', () => {
  const { guard, dir } = tempGuard();
  assert.strictEqual(guard.getMode('904'), 'target');
  assert.strictEqual(guard.setMode('904', 'any'), 'any');
  const reloaded = new MemberGuard({ dataDir: dir, logger: { info() {}, warn() {}, error() {} } }).init();
  assert.strictEqual(reloaded.getMode('904'), 'any');
});

test('fill mode uses the unsubscribe payload and never queries the thread', async () => {
  const { guard } = tempGuard();
  guard.setMode('910', 'any');
  guard.lock('910', '100012345678');
  const api = fakeApi();
  let queried = 0;
  const receivedAt = Date.now();
  const report = await guard.handleUnsubscribe({
    api, threadID: '910', uid: '100099999999', receivedAt,
    participantIDs: ['100099999999', '100011111111'],
    getParticipants: async () => { queried += 1; return ['100099999999']; }
  });
  assert.strictEqual(queried, 0, 'must not call getThreadInfo on the fast path');
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(api.calls, [{ uid: '100012345678', threadID: '910' }]);
  assert.ok(report.reactionMs < 50, 'reaction should be immediate, got ' + report.reactionMs);
});

test('fill mode falls back to getThreadInfo only when the payload has no list', async () => {
  const { guard } = tempGuard();
  guard.setMode('911', 'any');
  guard.lock('911', '100012345678');
  const api = fakeApi();
  let queried = 0;
  const report = await guard.handleUnsubscribe({
    api, threadID: '911', uid: '100099999999',
    getParticipants: async () => { queried += 1; return ['100012345678']; }
  });
  assert.strictEqual(queried, 1);
  assert.strictEqual(report.reason, 'already-inside');
  assert.strictEqual(api.calls.length, 0);
});

test('a one-shot lock is used once, reported and removed from the list', async () => {
  const { guard } = tempGuard();
  guard.setMode('920', 'any');
  guard.lock('920', '100012345678', { once: true });
  const api = fakeApi();
  const report = await guard.handleUnsubscribe({
    api, threadID: '920', uid: '100099999999', participantIDs: ['100099999999']
  });
  assert.strictEqual(report.ok, true);
  assert.deepStrictEqual(report.consumed, ['100012345678']);
  assert.strictEqual(report.results[0].forgotten, true);
  assert.strictEqual(guard.listLocked('920').length, 0, 'the account must be forgotten');
  assert.strictEqual(guard.snapshot().threads[0].locks.length, 0);
});

test('a permanent lock survives and is never consumed', async () => {
  const { guard } = tempGuard();
  guard.setMode('921', 'any');
  guard.lock('921', '100012345678', { once: false });
  const api = fakeApi();
  await guard.handleUnsubscribe({ api, threadID: '921', uid: '100099999999', participantIDs: ['100099999999'] });
  assert.strictEqual(guard.listLocked('921').length, 1);
  assert.strictEqual(guard.listLocked('921')[0].once, false);
  const snapshot = guard.snapshot();
  assert.strictEqual(snapshot.threads[0].mode, 'any');
  assert.strictEqual(snapshot.threads[0].locks[0].uid, '100012345678');
  assert.ok(snapshot.limits.cooldownMs > 0);
});

test('mqtt error objects are reported with their code instead of [object Object]', () => {
  const { describeFcaError } = require('./botRuntime');
  assert.match(describeFcaError({ error: 1357001, message: 'Not logged in' }), /code=1357001 Not logged in/);
  assert.match(describeFcaError({ code: 'ECONNRESET' }), /code=ECONNRESET/);
  assert.strictEqual(describeFcaError('plain message'), 'plain message');
  assert.strictEqual(describeFcaError(null), 'unknown');
  assert.ok(describeFcaError({ weird: true }).length > 0);
});

test('a blocked login is classified as a session problem, not a retryable dropper', () => {
  const { describeFcaError } = require('./botRuntime');
  const { isSessionAuthError } = require('./sessionErrors');
  assert.strictEqual(isSessionAuthError(describeFcaError({ error: 'login_blocked' })), true);
  assert.strictEqual(isSessionAuthError(describeFcaError({ code: 1357001, message: 'Not logged in' })), true);
  assert.strictEqual(isSessionAuthError(describeFcaError({ code: 'ECONNRESET' })), false);
});
