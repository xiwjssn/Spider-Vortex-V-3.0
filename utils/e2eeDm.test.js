'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  E2eeDmBridge, withE2eeDm, normalizeE2eeMessage, cookiesFromAppState, loadE2eeLibrary, toJid, bareUid
} = require('./e2eeDm');

function fakeLibrary() {
  const listeners = {};
  class FakeClient {
    constructor(options) { this.options = options; this.calls = []; }
    on(event, handler) { (listeners[event] = listeners[event] || []).push(handler); }
    async login() { this.calls.push('login'); }
    async registerDevice() { this.calls.push('registerDevice'); }
    async connect() { this.calls.push('connect'); }
    saveDevice() { return { deviceId: 'fake-device' }; }
    async sendText(jid, text) { this.calls.push(['sendText', jid, text]); }
    async disconnect() { this.calls.push('disconnect'); }
  }
  const loader = () => ({ MessengerClient: FakeClient, createWhalibmobEngine: () => ({ fake: true }) });
  return { loader, listeners, FakeClient };
}

test('AppState cookies are flattened the way the E2EE client expects', () => {
  assert.strictEqual(
    cookiesFromAppState([{ key: 'c_user', value: '123' }, { key: 'xs', value: 'abc' }]),
    'c_user=123; xs=abc'
  );
  assert.strictEqual(cookiesFromAppState(null), '');
  assert.strictEqual(cookiesFromAppState([{ key: 'x' }, null]), '');
});

test('jid helpers keep only real numeric ids', () => {
  assert.strictEqual(bareUid('100006222222222@msgr'), '100006222222222');
  assert.strictEqual(bareUid('100006222222222'), '100006222222222');
  assert.strictEqual(bareUid('abc'), '');
  assert.strictEqual(toJid('100006222222222'), '100006222222222@msgr');
});

test('an E2EE message becomes a normal runtime event', () => {
  const event = normalizeE2eeMessage({
    threadID: '100006222222222@msgr', senderID: '100006222222222@msgr', body: '*uptime', messageID: 'm1'
  });
  assert.strictEqual(event.threadID, '100006222222222');
  assert.strictEqual(event.senderID, '100006222222222');
  assert.strictEqual(event.body, '*uptime');
  assert.strictEqual(event.isGroup, false);
  assert.strictEqual(event.e2ee, true);
  assert.strictEqual(normalizeE2eeMessage({ text: 'hi', from: '100006222222222' }).body, 'hi');
  assert.strictEqual(normalizeE2eeMessage({ body: 'from me', from: '100006222222222' }, '100006222222222'), null);
  assert.strictEqual(normalizeE2eeMessage(null), null);
});

test('the bridge starts, persists the device and forwards incoming messages', async () => {
  const fake = fakeLibrary();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-'));
  const received = [];
  const bridge = new E2eeDmBridge({ dataDir, loader: fake.loader, logger: { info() {}, warn() {}, error() {} } });
  bridge.on('message', event => received.push(event));
  const state = await bridge.start([{ key: 'c_user', value: '123' }, { key: 'xs', value: 'abc' }]);
  assert.strictEqual(state.connected, true);
  assert.strictEqual(state.deviceRegistered, true);
  assert.ok(fs.existsSync(path.join(dataDir, 'e2ee-device.json')));
  fake.listeners.message.forEach(handler => handler({ threadID: '100006222222222@msgr', senderID: '100006222222222', body: '*حالة' }));
  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].body, '*حالة');
  assert.strictEqual(bridge.knows('100006222222222'), true);
  await bridge.sendText('100006222222222', 'مرحبا');
  assert.strictEqual(bridge.describe().sent, 1);
});

test('a missing library or broken handshake is reported, never thrown', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-'));
  const missing = new E2eeDmBridge({ dataDir, loader: () => { throw new Error('MODULE_NOT_FOUND'); }, logger: { info() {}, warn() {} } });
  const state = await missing.start([{ key: 'c_user', value: '1' }]);
  assert.strictEqual(state.available, false);
  assert.strictEqual(state.connected, false);
  assert.match(state.lastError, /messengerlibmob/);

  const broken = new E2eeDmBridge({ dataDir, loader: () => ({
    MessengerClient: class { on() {} async login() { throw new Error('bad cookies'); } },
    createWhalibmobEngine: () => ({})
  }), logger: { info() {}, warn() {} } });
  const brokenState = await broken.start([{ key: 'c_user', value: '1' }]);
  assert.strictEqual(brokenState.connected, false);
  assert.match(brokenState.lastError, /bad cookies/);
});

test('replies to an encrypted thread use the E2EE transport, others use FCA', async () => {
  const sent = [];
  const coreApi = { sendMessage: (text, threadID) => { sent.push(['fca', threadID, text]); return Promise.resolve(); }, getCurrentUserID: () => '900' };
  const bridge = { knows: id => id === '100006222222222', sendText: async (id, text) => { sent.push(['e2ee', id, text]); } };
  const wrapped = withE2eeDm(coreApi, () => bridge, { warn() {} });
  await wrapped.sendMessage('hello there', '100006222222222');
  await wrapped.sendMessage('group hello', '999');
  assert.deepStrictEqual(sent, [['e2ee', '100006222222222', 'hello there'], ['fca', '999', 'group hello']]);
  assert.strictEqual(wrapped.getCurrentUserID(), '900', 'other client methods stay bound to FCA');
});

test('the E2EE library loads from npm or from the vendored copy', () => {
  const lib = loadE2eeLibrary();
  assert.ok(lib, 'messengerlibmob must be loadable (npm package or vendor/messengerlibmob)');
  assert.strictEqual(typeof lib.MessengerClient, 'function');
  assert.ok(['messengerlibmob', '../vendor/messengerlibmob'].includes(lib.source));
});

test('the vendored copy alone is enough when npm has nothing installed', () => {
  const path = require('node:path');
  const utilsDir = __dirname;
  const lib = loadE2eeLibrary(spec => {
    if (spec === 'messengerlibmob') throw new Error('MODULE_NOT_FOUND');
    return require(require.resolve(spec, { paths: [utilsDir] }));
  });
  assert.ok(lib, 'vendor fallback must work without the npm package');
  assert.strictEqual(lib.source, '../vendor/messengerlibmob');
  const client = new lib.MessengerClient({ cookies: 'c_user=1', engine: lib.createWhalibmobEngine() });
  assert.strictEqual(typeof client.login, 'function');
});

test('the E2EE socket host resolves (web.whatsapp.net has no DNS record)', () => {
  const { endpointsFor } = require('../vendor/messengerlibmob/lib/messenger/endpoints');
  const url = endpointsFor('messenger').e2eeWs;
  assert.strictEqual(url, 'wss://web-chat-e2ee.facebook.com/ws/chat');
  assert.ok(!url.includes('whatsapp.net'), 'never use the dead whatsapp.net socket host');
});

test('the CAT provider reads fb_dtsg from the bot session and posts MAWCatQuery', async () => {
  const { buildCatProvider } = require('./e2eeDm');
  const calls = [];
  const coreApi = {
    httpGet: async (url) => {
      calls.push(['get', url]);
      return '["DTSGInitData",[],{"token":"BOTDTSG"}]';
    },
    httpPost: async (url, form) => {
      calls.push(['post', url, form]);
      return 'for (;;);' + JSON.stringify({ data: { secure_message_over_wa_cat_query: { encrypted_serialized_cat: 'BOT-CAT', expiration_time_in_seconds: 3600 } } });
    }
  };
  const provider = buildCatProvider(coreApi, { warn() {} });
  const cat = await provider({ fbid: 61597488837753 });
  assert.strictEqual(cat, 'BOT-CAT');
  assert.strictEqual(calls[0][1], 'https://www.facebook.com/messages');
  assert.strictEqual(calls[1][2].doc_id, '29559957360285299');
  assert.strictEqual(calls[1][2].fb_dtsg, 'BOTDTSG');
  assert.strictEqual(calls[1][2].lsd, 'BOTDTSG');
  const { jazoestOf } = require('../vendor/messengerlibmob/lib/messenger/facebook-login');
  assert.strictEqual(calls[1][2].jazoest, jazoestOf('BOTDTSG'));
});

test('a broken bot session yields null instead of throwing', async () => {
  const { buildCatProvider } = require('./e2eeDm');
  assert.strictEqual(buildCatProvider(null), null);
  const provider = buildCatProvider({ httpGet: async () => { throw new Error('boom'); }, httpPost: async () => '' }, { warn() {} });
  assert.strictEqual(await provider({ fbid: 1 }), null);
});

test('the bridge hands the provider to the library and survives a stalled login', async () => {
  const { buildCatProvider } = require('./e2eeDm');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  let seenOptions = null;
  class SlowClient {
    constructor(options) { seenOptions = options; }
    on() {}
    async login() { await new Promise(() => {}); }
    async registerDevice() {}
    async connect() {}
    saveDevice() { return {}; }
  }
  const loader = () => ({ MessengerClient: SlowClient, createWhalibmobEngine: () => ({}) });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-timeout-'));
  const bridge = new E2eeDmBridge({ dataDir, loader, logger: { info() {}, warn() {} } });
  const coreApi = { httpGet: async () => '', httpPost: async () => '' };
  assert.ok(buildCatProvider(coreApi));
  const started = bridge.start([{ key: 'c_user', value: '1' }], coreApi);
  assert.strictEqual(typeof seenOptions.catProvider, 'function');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.strictEqual(bridge.describe().connected, false);
  void started;
});

test('frames are counted and a socket close flips the state back to disconnected', async () => {
  const fake = fakeLibrary();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-frames-'));
  const bridge = new E2eeDmBridge({ dataDir, loader: fake.loader, logger: { info() {}, warn() {} } });
  await bridge.start([{ key: 'c_user', value: '1' }]);
  assert.strictEqual(bridge.describe().connected, true);
  const frameHandler = (fake.listeners.frame || [])[0];
  assert.strictEqual(typeof frameHandler, 'function');
  frameHandler(Buffer.from([0x01, 0x02, 0x03]));
  assert.strictEqual(bridge.describe().frames, 1);
  const closeHandler = (fake.listeners.close || [])[0];
  closeHandler(1006);
  assert.strictEqual(bridge.describe().connected, false);
  assert.match(bridge.describe().lastError, /انقطع/);
});
