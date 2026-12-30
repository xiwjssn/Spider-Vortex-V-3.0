'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const STREAM_PATH = require.resolve('whalibmob/lib/WebSocketStream');
require(STREAM_PATH); // populate the module cache so the fake can be swapped in
const TRANSPORT_PATH = require.resolve('../vendor/messengerlibmob/lib/noise-transport');

function withFakeStream(run) {
  const realExports = require.cache[STREAM_PATH].exports;
  const writes = [];
  class FakeStream extends EventEmitter {
    connect() {
      process.nextTick(() => this.emit('connect')); // net.Socket-style open event
      return this;
    }
    write(buffer) { writes.push(Buffer.from(buffer)); return true; }
    close() {}
  }
  require.cache[STREAM_PATH].exports = { WebSocketStream: FakeStream };
  delete require.cache[TRANSPORT_PATH];
  try {
    return run({ writes, NoiseTransport: require(TRANSPORT_PATH).NoiseTransport });
  } finally {
    require.cache[STREAM_PATH].exports = realExports;
    delete require.cache[TRANSPORT_PATH];
  }
}

const device = require('../vendor/messengerlibmob/lib/device');

test('the noise transport sends its ClientHello on the socket "connect" event', async () => {
  await withFakeStream(async ({ writes, NoiseTransport }) => {
    const dev = device.createDevice();
    dev.jid = { user: '61597488837753', server: 'msgr', device: 0 };
    const transport = new NoiseTransport({
      url: 'wss://web-chat-e2ee.facebook.com/ws/chat',
      origin: 'https://www.messenger.com',
      device: dev,
      buildPayload: () => Buffer.from('payload')
    });
    await transport.connect();
    assert.strictEqual(writes.length, 1, 'one write: prologue + framed ClientHello');
    const wire = writes[0];
    assert.deepStrictEqual([...wire.subarray(0, 4)], [0x57, 0x41, 0x06, 0x03], 'WA prologue');
    const frameLength = wire.readUIntBE(4, 3);
    assert.strictEqual(frameLength, wire.length - 7, 'frame length covers the ClientHello');
  });
});

test('a socket that closes before the handshake rejects instead of hanging', async () => {
  const realExports = require.cache[STREAM_PATH].exports;
  class ClosingStream extends EventEmitter {
    connect() {
      process.nextTick(() => { this.emit('connect'); this.emit('close', 1006); });
      return this;
    }
    write() { return true; }
    close() {}
  }
  require.cache[STREAM_PATH].exports = { WebSocketStream: ClosingStream };
  delete require.cache[TRANSPORT_PATH];
  try {
    const { MessengerClient, createWhalibmobEngine } = require('../vendor/messengerlibmob');
    const client = new MessengerClient({ cookies: 'c_user=1; xs=2', engine: createWhalibmobEngine() });
    client.session = { fbid: 1, appId: 1, cat: 'x', cookies: { c_user: '1', xs: '2' }, userAgent: 'ua' };
    client.device = device.createDevice();
    client.device.jid = { user: '1', server: 'msgr', device: 0 };
    await assert.rejects(client.connect(), /closed before handshake/i);
  } finally {
    require.cache[STREAM_PATH].exports = realExports;
    delete require.cache[TRANSPORT_PATH];
  }
});

test('a saved device (base64 JSON, jid null) is revived into 32-byte buffers', () => {
  const { MessengerClient, createWhalibmobEngine } = require('../vendor/messengerlibmob');
  const fresh = device.createDevice();
  fresh.jid = { user: '61597488837753', server: 'msgr', device: 0 };
  const saved = device.toJSON(fresh);
  assert.strictEqual(typeof saved.noiseKeyPair.private, 'string');
  const revived = new MessengerClient({ cookies: 'c_user=1; xs=2', device: saved, engine: createWhalibmobEngine() });
  assert.ok(Buffer.isBuffer(revived.device.noiseKeyPair.private), 'private key must be a Buffer');
  assert.strictEqual(revived.device.noiseKeyPair.private.length, 32);
  assert.ok(Buffer.isBuffer(revived.device.identityKeyPair.private));
  assert.strictEqual(revived.device.noiseKeyPair.public.length, 33, 'public keeps the 0x05 prefix');
  assert.deepStrictEqual(revived.device.jid, fresh.jid);
  assert.ok(revived.device.noiseKeyPair.private.equals(fresh.noiseKeyPair.private), 'same identity as saved');
});

test('a live device object is used as-is, not re-parsed', () => {
  const { MessengerClient, createWhalibmobEngine } = require('../vendor/messengerlibmob');
  const live = device.createDevice();
  const client = new MessengerClient({ cookies: 'c_user=1; xs=2', device: live, engine: createWhalibmobEngine() });
  assert.strictEqual(client.device, live);
});
