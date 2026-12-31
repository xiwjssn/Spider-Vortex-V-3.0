const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fingerprintAppState, looksLikeSessionRejection, isConclusiveRejection } = require('./sessionAudit');

const NOW = Date.parse('2026-12-31T12:00:00Z');
const soon = Math.floor((NOW + 86400000 * 30) / 1000);

function jar(overrides = {}) {
  const base = [
    { key: 'c_user', value: '61598283359032', expires: 0 },
    { key: 'xs', value: 'super-secret-session-token', expires: soon },
    { key: 'datr', value: 'device-token', expires: Math.floor((NOW + 86400000 * 700) / 1000) }
  ].filter(Boolean);
  return overrides.drop ? base.filter(entry => !overrides.drop.includes(entry.key)) : base;
}

test('fingerprint records the cookie shape, never a cookie value', () => {
  const shape = fingerprintAppState(jar(), { now: NOW });
  assert.equal(shape.cookies, 3);
  assert.equal(shape.hasXs, true);
  assert.equal(shape.hasCUser, true);
  assert.equal(shape.hasDatr, true);
  assert.equal(shape.userId, '61598283359032');
  assert.equal(shape.usable, true);
  assert.equal(shape.sessionDaysLeft, 30);
  assert.deepEqual(shape.missing, []);
  const serialised = JSON.stringify(shape);
  assert.equal(serialised.includes('super-secret-session-token'), false, 'values must never be fingerprinted');
  assert.equal(serialised.includes('device-token'), false);
});

test('a jar that lost xs or c_user is flagged unusable', () => {
  const noXs = fingerprintAppState(jar({ drop: ['xs'] }), { now: NOW });
  assert.equal(noXs.usable, false);
  assert.deepEqual(noXs.missing, ['xs']);
  assert.equal(noXs.sessionDaysLeft, null);

  const noUser = fingerprintAppState(jar({ drop: ['c_user'] }), { now: NOW });
  assert.equal(noUser.usable, false);
  assert.equal(noUser.userId, '');

  assert.equal(fingerprintAppState([], { now: NOW }).usable, false);
  assert.equal(fingerprintAppState(null, { now: NOW }).cookies, 0);
});

test('the message Facebook actually sends is recognised as a rejection', () => {
  // Verbatim lines from the live log of 2026-12-31.
  assert.equal(isConclusiveRejection('Facebook response shows invalid USER_ID (0 or empty), session is dead!'), true);
  assert.equal(isConclusiveRejection('getSeqID error: login_blocked'), true);
  assert.equal(isConclusiveRejection('auth change -> auth_error: login_blocked'), true);
  assert.equal(isConclusiveRejection('mqtt error: Connection refused: Server unavailable'), false);
  assert.equal(looksLikeSessionRejection('HTML shows USER_ID=0 but cookies have valid UID=61598283359032. Attempting to activate session...'), true);
  // USER_ID=0 alone is only suspicion: fca-nx can still rescue it.
  assert.equal(isConclusiveRejection('HTML shows USER_ID=0 but cookies have valid UID=5'), false);
});

test('the saved session file is never replaced by a broken jar', async () => {
  const { AppStateRefreshManager } = require('./appStateRefresh');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-refresh-'));
  const file = path.join(dataDir, 'appstate.json');
  const good = JSON.stringify(jar());
  fs.writeFileSync(file, good);
  const logs = [];
  const manager = new AppStateRefreshManager({
    dataDir,
    getApi: () => ({ getAppState: async () => [{ key: 'datr', value: 'x' }] }),
    setAppState: () => { throw new Error('must not accept a broken jar'); },
    logger: { info: (m, d) => logs.push([m, d]), warn: (m, d) => logs.push([m, d]) }
  });
  try {
    await assert.rejects(() => manager.refresh({ manual: true }), /keeping the previous session file/);
    assert.equal(fs.readFileSync(file, 'utf8'), good, 'the on-disk session must be untouched');
    assert.ok(logs.some(([m]) => m === 'APPSTATE_REFRESH_FAILED'));
  } finally {
    manager.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
