'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { probeHosts, inspect, cookieNames, reportNamesOnly } = require('./e2eeProbe');

const APPSTATE = [{ key: 'c_user', value: '123' }, { key: 'xs', value: 'secret-value' }, { key: 'datr', value: 'd' }];

test('cookie names are listed without their values', () => {
  const names = cookieNames(APPSTATE);
  assert.deepStrictEqual(names, ['c_user', 'datr', 'xs']);
  assert.ok(!JSON.stringify(reportNamesOnly(APPSTATE)).includes('secret-value'));
  assert.deepStrictEqual(reportNamesOnly(APPSTATE).missingCommon, ['sb']);
});

test('the inspector detects init-data markers and login pages', () => {
  const good = inspect('{"MessengerWebInitData":{"USER_ID":"1"}}');
  assert.strictEqual(good.initDataFound, true);
  assert.strictEqual(good.markers.USER_ID, true);
  const bad = inspect('<form name="email">Log in to Facebook</form>');
  assert.strictEqual(bad.initDataFound, false);
  assert.strictEqual(bad.looksLikeLogin, true);
});

test('probing stops and reports per host, with failures contained', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('messenger.com')) return { status: 200, text: async () => '<html>no payload</html>' };
    if (url.includes('web.facebook.com')) throw new Error('ENETUNREACH');
    return { status: 200, text: async () => '{"encrypted_serialized_cat":"abc"}' };
  };
  const result = await probeHosts({ fetchImpl, appState: APPSTATE });
  assert.strictEqual(result.hosts.length, 4);
  assert.strictEqual(result.hosts[0].initDataFound, true, 'facebook.com is probed first');
  assert.strictEqual(result.hosts[1].initDataFound, false);
  assert.match(result.hosts[2].error, /ENETUNREACH/);
  assert.ok(calls.every(url => url.endsWith('/')));
});

test('probing without cookies reports a clear error', async () => {
  const result = await probeHosts({ fetchImpl: async () => ({ status: 200, text: async () => '' }), appState: [] });
  assert.strictEqual(result.error, 'no cookies');
});
