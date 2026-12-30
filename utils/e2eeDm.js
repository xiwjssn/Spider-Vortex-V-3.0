'use strict';

/**
 * E2EE private-chat bridge (optional).
 *
 * Messenger 1:1 conversations are end-to-end encrypted, so the normal GraphQL
 * client (fca-nx) can neither read nor quote them - the bot receives nothing.
 * This module adds a *second, optional* transport that speaks the E2EE protocol
 * as a linked device and feeds those private messages into the same runtime that
 * handles groups.
 *
 * Nothing here is required for groups: if the E2EE library is missing or fails,
 * every function degrades to "not available" and the bot keeps working exactly
 * as before.
 */

const fs = require('node:fs');
const path = require('node:path');

const E2EE_PACKAGE = 'messengerlibmob';
const JID_SUFFIX = '@msgr';

function cookiesFromAppState(appState) {
  if (!Array.isArray(appState)) return '';
  return appState
    .filter(entry => entry && entry.key && entry.value !== undefined && entry.value !== null)
    .map(entry => String(entry.key) + '=' + String(entry.value))
    .join('; ');
}

function bareUid(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const withoutSuffix = text.endsWith(JID_SUFFIX) ? text.slice(0, -JID_SUFFIX.length) : text;
  const digits = withoutSuffix.split(/[@:]/)[0];
  return /^\d{5,40}$/.test(digits) ? digits : '';
}

function toJid(uid) {
  const bare = bareUid(uid);
  return bare ? bare + JID_SUFFIX : '';
}

/**
 * Normalises whatever shape the E2EE library hands us into the same event the
 * runtime already understands for group traffic.
 */
function normalizeE2eeMessage(raw, selfUid = '') {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw.body ?? raw.text ?? raw.message ?? raw.caption ?? '';
  const senderID = bareUid(raw.senderID ?? raw.senderId ?? raw.author ?? raw.from ?? raw.participant ?? '');
  const threadID = bareUid(raw.threadID ?? raw.threadId ?? raw.chatJid ?? raw.chat ?? raw.to ?? raw.from ?? '');
  if (!body && !raw.attachments) return null;
  if (!threadID) return null;
  if (selfUid && senderID === String(selfUid)) return null;
  return {
    type: raw.type === 'event' ? 'event' : 'message',
    threadID,
    senderID: senderID || threadID,
    body: String(body),
    messageID: String(raw.messageID ?? raw.id ?? raw.messageId ?? ''),
    isGroup: false,
    e2ee: true,
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    timestamp: Number(raw.timestamp ?? raw.timestampMs ?? Date.now()) || Date.now()
  };
}

// Vendored copy first: it carries the VORTEX patch (multi-host init-data lookup).
const E2EE_CANDIDATES = ['../vendor/messengerlibmob', E2EE_PACKAGE];

function loadE2eeLibrary(loader = require) {
  for (const candidate of E2EE_CANDIDATES) {
    try {
      const lib = loader(candidate);
      const engineModule = (() => {
        try { return loader(candidate + '/lib/engine/whalibmob-engine'); } catch { return lib; }
      })();
      const createEngine = engineModule?.createWhalibmobEngine || lib.createWhalibmobEngine;
      if (!lib?.MessengerClient || typeof createEngine !== 'function') continue;
      return { MessengerClient: lib.MessengerClient, createWhalibmobEngine: createEngine, toJid: lib.toJID || toJid, source: candidate };
    } catch { /* try the next location */ }
  }
  return null;
}


/**
 * The bot's own FCA session already carries fb_dtsg/lsd, so it can fetch the
 * crypto auth token even when an anonymous page fetch comes back without it.
 * Everything here is best-effort: any failure just returns null.
 */
function buildCatProvider(coreApi, logger = console) {
  if (!coreApi || typeof coreApi.httpGet !== 'function') return null;
  return async function catProvider(session) {
    try {
      const { extractInit, buildCatForm, parseCatResponse } = require('../vendor/messengerlibmob/lib/messenger/facebook-login');
      let dtsg = null;
      let lsd = null;
      for (const url of ['https://www.facebook.com/messages', 'https://www.facebook.com/']) {
        try {
          const html = String((await coreApi.httpGet(url)) || '');
          const init = extractInit(html);
          if (init.cat) return init.cat;
          if (init.dtsg) { dtsg = init.dtsg; lsd = init.lsd; break; }
        } catch { /* try the next page */ }
      }
      if (!dtsg && typeof coreApi.refreshFb_dtsg === 'function') {
        const refreshed = await coreApi.refreshFb_dtsg().catch(() => null);
        dtsg = refreshed?.data?.fb_dtsg || null;
      }
      if (!dtsg) return null;
      const form = Object.fromEntries(buildCatForm({ fbid: session?.fbid, dtsg, lsd: lsd || dtsg }));
      const body = String((await coreApi.httpPost('https://www.facebook.com/api/graphql/', form)) || '');
      const parsed = parseCatResponse(body);
      if (parsed.cat) return parsed.cat;
      logger.warn?.('E2EE_CAT_EMPTY', { error: parsed.error || 'no cat in bot session response' });
      return null;
    } catch (error) {
      logger.warn?.('E2EE_CAT_FAILED', { error: String(error?.message || error).slice(0, 160) });
      return null;
    }
  };
}

class E2eeDmBridge {
  constructor({ dataDir, logger = console, loader = require, now = () => Date.now() } = {}) {
    this.dataDir = dataDir;
    this.logger = logger;
    this.loader = loader;
    this.now = now;
    this.client = null;
    this.state = {
      available: false,
      started: false,
      connected: false,
      deviceRegistered: false,
      lastError: null,
      lastEventAt: null,
      received: 0,
      sent: 0,
      frames: 0
    };
    this.threads = new Set();
    this.handlers = { message: [], error: [] };
  }

  get deviceFile() {
    return path.join(this.dataDir || '.', 'e2ee-device.json');
  }

  on(event, handler) {
    if (!this.handlers[event]) this.handlers[event] = [];
    this.handlers[event].push(handler);
    return this;
  }

  emit(event, payload) {
    for (const handler of this.handlers[event] || []) {
      try { handler(payload); } catch (error) {
        this.logger.warn?.('E2EE_HANDLER_FAILED', { error: String(error?.message || error).slice(0, 160) });
      }
    }
  }

  knows(threadID) {
    return this.threads.has(bareUid(threadID));
  }

  readDevice() {
    try { return JSON.parse(fs.readFileSync(this.deviceFile, 'utf8')); } catch { return null; }
  }

  persistDevice() {
    try {
      const saved = this.client?.saveDevice?.();
      if (!saved) return false;
      fs.mkdirSync(path.dirname(this.deviceFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.deviceFile, JSON.stringify(saved), { mode: 0o600 });
      return true;
    } catch (error) {
      this.logger.warn?.('E2EE_DEVICE_SAVE_FAILED', { error: String(error?.message || error).slice(0, 160) });
      return false;
    }
  }

  describe() {
    return { ...this.state, threads: this.threads.size };
  }

  async start(appState, coreApi = null) {
    // Hosts that cannot resolve Meta domains get a DoH fallback before we dial.
    try {
      require('./dnsFallback').installDnsFallback({ logger: this.logger });
    } catch { /* never block the bot on this */ }
    const lib = loadE2eeLibrary(this.loader);
    if (!lib) {
      this.state.available = false;
      this.state.lastError = 'مكتبة الخاص غير مثبتة (messengerlibmob) ولا النسخة المرفقة (vendor)';
      return this.describe();
    }
    this.state.available = true;
    const cookies = cookiesFromAppState(appState);
    if (!cookies) {
      this.state.lastError = 'لا توجد كوكيز جلسة (AppState) لبدء قناة الخاص';
      return this.describe();
    }
    try {
      const device = this.readDevice();
      this.catProvider = buildCatProvider(coreApi, this.logger);
      this.client = new lib.MessengerClient({
        cookies,
        ...(device ? { device } : {}),
        ...(this.catProvider ? { catProvider: this.catProvider } : {}),
        engine: lib.createWhalibmobEngine()
      });
      this.client.on?.('message', raw => {
        const event = normalizeE2eeMessage(raw);
        if (!event) return;
        this.threads.add(event.threadID);
        this.state.received += 1;
        this.state.lastEventAt = new Date(this.now()).toISOString();
        this.emit('message', event);
      });
      this.client.on?.('close', code => {
        this.state.connected = false;
        this.state.started = false;
        this.state.lastError = 'انقطع اتصال قناة الخاص (code ' + code + ')';
        this.logger.warn?.('E2EE_DM_CLOSED', { code, frames: this.state.frames });
        this.emit('error', new Error('E2EE socket closed: ' + code));
      });
      this.client.on?.('frame', frame => {
        this.state.frames += 1;
        if (this.state.frames > 25) return;
        try {
          const { decodeNodes } = require('whalibmob/lib/BinaryNode');
          const nodes = decodeNodes(Buffer.from(frame)) || [];
          this.logger.info?.('E2EE_FRAME', {
            n: this.state.frames,
            bytes: Buffer.from(frame).length,
            tags: nodes.map(node => node && node.tag).filter(Boolean).slice(0, 6),
            attrs: nodes.map(node => node && node.attrs && node.attrs.type).filter(Boolean).slice(0, 6)
          });
        } catch (error) {
          this.logger.info?.('E2EE_FRAME_RAW', {
            n: this.state.frames,
            bytes: Buffer.from(frame).length,
            hex: Buffer.from(frame).subarray(0, 24).toString('hex'),
            error: String(error?.message || error).slice(0, 80)
          });
        }
      });
      this.client.on?.('error', error => {
        this.state.lastError = String(error?.message || error).slice(0, 200);
        this.logger.warn?.('E2EE_CLIENT_ERROR', { error: this.state.lastError });
        this.emit('error', error);
      });
      const withTimeout = (promise, ms, label) => Promise.race([
        promise,
        new Promise((resolve, reject) => setTimeout(() => reject(new Error(label + ': انتهت المهلة ' + Math.round(ms / 1000) + 'ث')), ms).unref?.())
      ]);
      await withTimeout(Promise.resolve(this.client.login()), 60000, 'login');
      if (!device) {
        await this.client.registerDevice();
        this.state.deviceRegistered = this.persistDevice();
      } else {
        this.state.deviceRegistered = true;
      }
      await withTimeout(Promise.resolve(this.client.connect()), 90000, 'connect');
      this.state.started = true;
      this.state.connected = true;
      this.state.lastError = null;
      this.logger.info?.('E2EE_DM_CONNECTED', { device: this.state.deviceRegistered });
    } catch (error) {
      this.state.connected = false;
      this.state.lastError = String(error?.message || error).slice(0, 200);
      this.logger.warn?.('E2EE_DM_FAILED', { error: this.state.lastError });
    }
    return this.describe();
  }

  async sendText(threadID, text) {
    const jid = toJid(threadID);
    if (!jid || !this.client) throw new Error('قناة الخاص غير مهيّأة');
    await this.client.sendText(jid, String(text));
    this.threads.add(bareUid(threadID));
    this.state.sent += 1;
    return true;
  }

  async stop() {
    try { await this.client?.disconnect?.(); } catch {}
    this.client = null;
    this.state.connected = false;
    this.state.started = false;
  }
}

/**
 * Wraps the FCA client so replies to an encrypted thread leave through the E2EE
 * transport while every other thread keeps using the normal client.
 */
function withE2eeDm(coreApi, getBridge, logger = console) {
  if (!coreApi || typeof coreApi !== 'object') return coreApi;
  return new Proxy(coreApi, {
    get(target, property) {
      if (property === 'sendMessage') {
        return (message, threadID, ...rest) => {
          const callback = rest.find(item => typeof item === 'function');
          const bridge = typeof getBridge === 'function' ? getBridge() : null;
          if (bridge && bridge.knows(threadID)) {
            return bridge.sendText(threadID, typeof message === 'string' ? message : JSON.stringify(message))
              .then(() => { if (callback) callback(null, { messageID: 'e2ee' }); })
              .catch(error => {
                logger.warn?.('E2EE_SEND_FAILED', { error: String(error?.message || error).slice(0, 160) });
                if (callback) callback(error);
              });
          }
          return target.sendMessage(message, threadID, ...rest);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

module.exports = {
  E2eeDmBridge,
  buildCatProvider,
  E2EE_CANDIDATES,
  withE2eeDm,
  normalizeE2eeMessage,
  cookiesFromAppState,
  loadE2eeLibrary,
  toJid,
  bareUid,
  E2EE_PACKAGE,
  JID_SUFFIX
};
