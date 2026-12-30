'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { accountIdFromAppState, resetE2eeDeviceOnAccountChange } = require('./botRuntime');

const APP = id => [{ key: 'c_user', value: id }, { key: 'xs', value: 'x' }];

test('the account id is read from the c_user cookie only', () => {
  assert.strictEqual(accountIdFromAppState(APP('61597488837753')), '61597488837753');
  assert.strictEqual(accountIdFromAppState([{ key: 'xs', value: '1' }]), '');
  assert.strictEqual(accountIdFromAppState([{ key: 'c_user', value: 'abc' }]), '');
  assert.strictEqual(accountIdFromAppState(null), '');
});

test('the E2EE device survives the same account and is wiped on a new one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-acct-'));
  fs.writeFileSync(path.join(dir, 'e2ee_device.json'), '{"jid":{"user":"61597488837753"}}');
  fs.writeFileSync(path.join(dir, 'e2ee_threads.json'), '["61597598960452"]');

  const first = resetE2eeDeviceOnAccountChange(APP('61597488837753'), { dir });
  assert.strictEqual(first.changed, false);
  assert.ok(fs.existsSync(path.join(dir, 'e2ee_device.json')));

  const same = resetE2eeDeviceOnAccountChange(APP('61597488837753'), { dir });
  assert.strictEqual(same.changed, false, 'same account keeps its device');

  const switched = resetE2eeDeviceOnAccountChange(APP('100012345678901'), { dir });
  assert.strictEqual(switched.changed, true);
  assert.strictEqual(switched.from, '61597488837753');
  assert.ok(!fs.existsSync(path.join(dir, 'e2ee_device.json')), 'old device removed');
  assert.ok(!fs.existsSync(path.join(dir, 'e2ee_threads.json')), 'old threads removed');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'e2ee_device.owner'), 'utf8'), '100012345678901');
});

test('a missing or invalid session never touches the device file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-acct2-'));
  fs.writeFileSync(path.join(dir, 'e2ee_device.json'), '{}');
  const result = resetE2eeDeviceOnAccountChange([], { dir });
  assert.strictEqual(result.reason, 'no-account-id');
  assert.ok(fs.existsSync(path.join(dir, 'e2ee_device.json')));
});
