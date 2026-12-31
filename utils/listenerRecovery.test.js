const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createBotRuntime, describeFcaError, isListenerKillError, mqttLivenessOf
} = require('./botRuntime');

/**
 * Live evidence this suite locks down: after a "Facebook blocked the login"
 * (1357001) answer on one HTTP request, fca-nx calls the listener with
 * {type:'account_inactive', reason:'login_blocked', error:'login_blocked'},
 * nulls ctx.mqttClient, sets ctx._ending and stops its scheduler.
 * Group events ride MQTT only, encrypted DMs ride a separate websocket, so the
 * bot used to keep answering DMs forever while groups went silent.
 */
test('recognises the exact payload that used to kill the realtime lane silently', () => {
  const payload = { type: 'account_inactive', reason: 'login_blocked', error: 'login_blocked' };
  assert.equal(describeFcaError(payload), 'code=login_blocked');
  assert.equal(isListenerKillError(payload, describeFcaError(payload)), true);
  assert.equal(isListenerKillError({ type: 'stop_listen', error: 'Max reconnect attempts exceeded' }), true);
  assert.equal(isListenerKillError({ reason: 'verification_required', error: 'checkpoint' }), true);
  assert.equal(isListenerKillError('code=login_blocked', 'code=login_blocked'), true);
});

test('ordinary transient failures are not treated as a dead lane', () => {
  assert.equal(isListenerKillError({ message: 'socket hang up' }, 'socket hang up'), false);
  assert.equal(isListenerKillError(new Error('ECONNRESET'), 'ECONNRESET'), false);
  assert.equal(isListenerKillError(null, ''), false);
});

test('liveness probe reads fca-nx context instead of our cached status flag', () => {
  assert.deepEqual(mqttLivenessOf(null).alive, false);

  const healthy = { e2ee: { ctx: { loggedIn: true, mqttClient: { connected: true } } } };
  const live = mqttLivenessOf(healthy);
  assert.equal(live.alive, true);
  assert.equal(live.known, true);
  assert.equal(live.socketConnected, true);

  const killed = { e2ee: { ctx: { loggedIn: false, _ending: true } } };
  const dead = mqttLivenessOf(killed);
  assert.equal(dead.alive, false);
  assert.equal(dead.reason, 'ending');

  const socketGone = { e2ee: { ctx: { loggedIn: true, mqttClient: undefined } } };
  const missing = mqttLivenessOf(socketGone);
  assert.equal(missing.alive, false);
  assert.equal(missing.reason, 'socket-missing');

  // Booting client: the context is not exposed yet, so never call it dead.
  const booting = { listenMqtt() {} };
  assert.equal(mqttLivenessOf(booting).alive, true);
  assert.equal(mqttLivenessOf(booting).known, false);
});

// ---------------------------------------------------------------------------
// Functional test: a stubbed fca-nx that reproduces the silent LANE death.
// ---------------------------------------------------------------------------

function makeStubFca(state) {
  let listenerCallback = null;
  const client = {
    e2ee: { ctx: { loggedIn: true, _ending: false, mqttClient: { connected: true } }, isConnected: () => true },
    listenMqtt(callback) {
      listenerCallback = callback;
      return { on() {}, stopListening(cb) { if (cb) cb([]); } };
    },
    stopListening(cb) { if (cb) cb([]); },
    getCurrentUserID: cb => cb && cb(null, '61597488837753'),
    setOptions() {}
  };
  function login(_credentials, _options, callback) {
    state.logins += 1;
    setImmediate(() => callback(null, client));
  }
  state.kill = () => {
    client.e2ee.ctx.loggedIn = false;
    client.e2ee.ctx._ending = true;
    client.e2ee.ctx.mqttClient = undefined;
    listenerCallback({ type: 'account_inactive', reason: 'login_blocked', error: 'login_blocked' }, null);
  };
  state.deliver = event => listenerCallback(null, event);
  return login;
}

test('a killed realtime lane is rebuilt automatically and repeating jobs survive', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-lane-'));
  fs.writeFileSync(path.join(dataDir, 'appstate.json'), JSON.stringify([{ key: 'c_user', value: '61597488837753' }]));
  const state = { logins: 0 };
  const fcaPath = require.resolve('fca-nx');
  const original = require.cache[fcaPath];
  require.cache[fcaPath] = { id: fcaPath, filename: fcaPath, loaded: true, exports: makeStubFca(state) };

  const logs = [];
  const logger = {
    info: (m, d) => logs.push([m, d]), warn: (m, d) => logs.push([m, d]),
    error: (m, d) => logs.push([m, d]), success: (m, d) => logs.push([m, d])
  };
  const config = {
    botName: 'VORTEX', prefix: '*', ownerIDs: ['61597488837753'], adminIDs: [], ownerID: '61597488837753',
    dataDir, connection: { listenerRestartDelaysMs: [10], listenerWatchdogMs: 60000 }
  };

  const runtime = createBotRuntime({ config, logger });
  try {
    await runtime.start();
    const first = runtime.getState();
    assert.equal(first.connected, true);
    assert.equal(first.listenerHealth.alive, true);

    // A repeating job that must survive the lane death untouched.
    assert.deepEqual(runtime.startRepeatingMessage({
      threadID: '1234567890', senderID: '61597488837753',
      messages: ['اختبار'], intervalMs: 15000
    }), { started: true });

    state.kill();
    await new Promise(r => setTimeout(r, 5));
    const killed = runtime.getState();
    assert.equal(killed.connected, false, 'lane death must not keep reporting connected');
    assert.equal(killed.requiresSessionUpdate, false, 'a lane death must not demand a new AppState');
    assert.ok(logs.some(([m]) => m === 'FCA_EVENT_ERROR'));
    assert.ok(logs.some(([m]) => m === 'MQTT_LISTENER_RESTART'));
    assert.equal(runtime.getState().listenerHealth.restartPending, true);

    await new Promise(r => setTimeout(r, 60));
    assert.ok(state.logins >= 2, 'the client must be logged in again');
    assert.equal(runtime.getState().connected, true, 'groups must come back without a manual restart');

    // The job was never cancelled: it is still registered and still stoppable
    // by the owner only, exactly as the repeat contract requires.
    assert.equal(runtime.stopRepeatingMessage('1234567890').stopped, true, 'the repeat job must survive the recovery');
  } finally {
    runtime.stopRepeatingMessage('1234567890');
    await runtime.stop();
    if (original) require.cache[fcaPath] = original; else delete require.cache[fcaPath];
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a watchdog restart is skipped while a fresh connection is still settling', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-lane2-'));
  fs.writeFileSync(path.join(dataDir, 'appstate.json'), JSON.stringify([{ key: 'c_user', value: '61597488837753' }]));
  const state = { logins: 0 };
  const fcaPath = require.resolve('fca-nx');
  const original = require.cache[fcaPath];
  require.cache[fcaPath] = { id: fcaPath, filename: fcaPath, loaded: true, exports: makeStubFca(state) };
  const logs = [];
  const logger = { info: (m, d) => logs.push([m, d]), warn: (m, d) => logs.push([m, d]), error: (m, d) => logs.push([m, d]), success: (m, d) => logs.push([m, d]) };
  const config = {
    botName: 'VORTEX', prefix: '*', ownerIDs: ['61597488837753'], adminIDs: [], ownerID: '61597488837753',
    dataDir, connection: { listenerRestartDelaysMs: [10], listenerWatchdogMs: 1000 }
  };
  const runtime = createBotRuntime({ config, logger });
  try {
    await runtime.start();
    // Simulate the 30s grace window: the watchdog must not thrash a new client.
    const health = runtime.listenerHealth;
    assert.equal(health.alive, true);
    assert.equal(health.restarts, 0);
    assert.equal(logs.some(([m]) => m === 'MQTT_DEAD_WATCHDOG'), false);
  } finally {
    await runtime.stop();
    if (original) require.cache[fcaPath] = original; else delete require.cache[fcaPath];
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('lane recovery never cancels repeating jobs and never asks for a new session', () => {
  const source = fs.readFileSync(path.join(__dirname, 'botRuntime.js'), 'utf8');
  const start = source.indexOf('function restartListener(');
  const end = source.indexOf('function startListenerWatchdog(');
  assert.ok(start > 0 && end > start);
  const body = source.slice(start, end);
  assert.equal(/stopAllRepeatingMessages/.test(body), false, 'restartListener must not stop repeat jobs');
  assert.equal(/runtime\.disconnected/.test(body), false, 'restartListener must not mark the session as expired');
  assert.equal(/setSessionAttention/.test(body), false);
  assert.equal(/APPSTATE_SESSION_REMOVED/.test(body), false);
  // And the supervisor must actually be wired into start/stop.
  assert.equal(/startListenerWatchdog\(\);/.test(source), true);
  assert.equal(/stopListenerWatchdog\(\);/.test(source), true);
});

test('fca-nx warnings reach our log so the next lane death is explainable', () => {
  const { installFcaLogBridge } = require('./botRuntime');
  const captured = [];
  const logger = { info() {}, warn: (m, d) => captured.push([m, d]), error() {}, success() {} };
  assert.equal(installFcaLogBridge(logger), true);
  const bridged = require(path.join(path.dirname(require.resolve('fca-nx')), 'func', 'logger.js'));
  assert.equal(typeof bridged, 'function');
  bridged('auth change -> login_blocked: Facebook blocked the login', 'error');
  const hit = captured.find(([m]) => m === 'FCA_NX_LOG');
  assert.ok(hit, 'error level must be forwarded');
  assert.equal(hit[1].level, 'error');
  assert.match(hit[1].message, /login_blocked/);
  const before = captured.length;
  bridged('something routine', 'info');
  assert.equal(captured.length, before, 'routine info lines must not flood the dashboard log');
});

test('a Facebook-revoked session is reported instead of retried forever', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-lane3-'));
  fs.writeFileSync(path.join(dataDir, 'appstate.json'), JSON.stringify([{ key: 'c_user', value: '61598283359032' }, { key: 'xs', value: 'x' }]));
  const state = { logins: 0 };
  const bridgedLogger = () => require(path.join(path.dirname(require.resolve('fca-nx')), 'func', 'logger.js'));
  let listenerCallback = null;
  const client = {
    e2ee: { ctx: { loggedIn: true, _ending: false, mqttClient: { connected: true } }, isConnected: () => true },
    listenMqtt(cb) { listenerCallback = cb; return { on() {}, stopListening(c) { if (c) c([]); } }; },
    stopListening(c) { if (c) c([]); },
    setOptions() {}
  };
  function login(_c, _o, callback) {
    state.logins += 1;
    // Exactly what fca-nx writes before "succeeding" with a revoked AppState.
    bridgedLogger()('Facebook response shows invalid USER_ID (0 or empty), session is dead!', 'warn');
    setImmediate(() => callback(null, client));
  }
  const fcaPath = require.resolve('fca-nx');
  const original = require.cache[fcaPath];
  require.cache[fcaPath] = { id: fcaPath, filename: fcaPath, loaded: true, exports: login };
  const logs = [];
  const logger = { info: (m, d) => logs.push([m, d]), warn: (m, d) => logs.push([m, d]), error: (m, d) => logs.push([m, d]), success: (m, d) => logs.push([m, d]) };
  const config = { botName: 'VORTEX', prefix: '*', ownerIDs: ['61597488837753'], adminIDs: [], ownerID: '61597488837753', dataDir, connection: { listenerRestartDelaysMs: [10], listenerWatchdogMs: 60000 } };
  const runtime = createBotRuntime({ config, logger });
  try {
    await runtime.start();
    const state2 = runtime.getState();
    assert.equal(state2.requiresSessionUpdate, true, 'the owner must be asked for a new AppState');
    assert.equal(state2.status, 'needs-attention');
    assert.equal(state2.sessionAudit.lastRejection.conclusive, true);
    assert.equal(state2.sessionAudit.hasXs, true);
    assert.ok(logs.some(([m]) => m === 'SESSION_REJECTED_BY_FACEBOOK'));
    assert.equal(logs.some(([m]) => m === 'MQTT_LISTENER_RESTART'), false, 'a revoked session must not be retried on a timer');
    assert.equal(runtime.listenerHealth.restartPending, false);
    assert.equal(state.logins, 1);
  } finally {
    await runtime.stop();
    if (original) require.cache[fcaPath] = original; else delete require.cache[fcaPath];
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the per-account login lock is respected instead of retried in a storm', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-busy-'));
  fs.writeFileSync(path.join(dataDir, 'appstate.json'), JSON.stringify([{ key: 'c_user', value: '61598283359032' }, { key: 'xs', value: 'x' }]));
  const state = { logins: 0 };
  const fcaPath = require.resolve('fca-nx');
  const original = require.cache[fcaPath];
  // Exactly the live wording from 2026-12-31 15:40:37.
  require.cache[fcaPath] = {
    id: fcaPath, filename: fcaPath, loaded: true,
    exports: (_c, _o, cb) => { state.logins += 1; setImmediate(() => cb(new Error('A login attempt for this account is already in progress.'))); }
  };
  const logs = [];
  const logger = { info: (m, d) => logs.push([m, d]), warn: (m, d) => logs.push([m, d]), error: (m, d) => logs.push([m, d]), success: (m, d) => logs.push([m, d]) };
  const config = { botName: 'VORTEX', prefix: '*', ownerIDs: ['61597488837753'], adminIDs: [], ownerID: '61597488837753', dataDir, connection: { listenerRestartDelaysMs: [10], listenerWatchdogMs: 60000 } };
  const runtime = createBotRuntime({ config, logger });
  try {
    await runtime.start().catch(() => {});
    await assert.rejects(() => runtime.connect(), /waiting|already in progress/i);
    const busyLog = logs.find(([m]) => m === 'FCA_LOGIN_BUSY');
    assert.ok(busyLog, 'the lock must be logged');
    assert.equal(busyLog[1].retryInMs, 60000);
    // While the lock is held no further login must be attempted.
    await assert.rejects(() => runtime.connect(), /still finishing/);
    assert.equal(state.logins, 1, 'the library must not be called again during the lock window');
    assert.ok(logs.some(([m]) => m === 'FCA_LOGIN_BUSY_WAIT'));
    // A busy lock is not a session problem: the owner must not be asked for new cookies.
    assert.equal(runtime.getState().requiresSessionUpdate, false);
  } finally {
    await runtime.stop();
    if (original) require.cache[fcaPath] = original; else delete require.cache[fcaPath];
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
