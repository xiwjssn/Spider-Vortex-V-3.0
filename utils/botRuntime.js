const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { loadCommands } = require('./commandLoader');
const { validateAppState } = require('./appState');
const { atomicWrite } = require('./atomicFile');
const { ReconnectManager } = require('./reconnect');
const { AppStateRefreshManager } = require('./appStateRefresh');
const { createHumanWriter } = require('./humanWriter');
const { isAuthorizedSender } = require('./accessControl');
const { isSessionAuthError } = require('./sessionErrors');
const { validateMessengerThreadID, sendMessengerPayload } = require('./messengerSend');
const { MemberGuard } = require('./memberGuard');
const { DmControl, mergePrivateThreads, isPrivateThread, handleDmControl } = require('./dmControl');
const { E2eeDmBridge, withE2eeDm } = require('./e2eeDm');
const { fingerprintAppState, looksLikeSessionRejection, isConclusiveRejection } = require('./sessionAudit');

// FCA hands back plain objects for MQTT failures, which stringify to
// "[object Object]" and hide the real reason. Keep the useful fields.
function describeFcaError(error) {
  if (error === undefined || error === null) return 'unknown';
  if (typeof error === 'string') return error.slice(0, 300);
  try {
    const code = error.error ?? error.errorCode ?? error.code ?? error.status;
    const message = error.message || error.msg || error.errorMessage || error.description;
    const text = [code !== undefined ? 'code=' + code : '', message ? String(message) : ''].filter(Boolean).join(' ');
    if (text) return text.slice(0, 300);
    return JSON.stringify(error).slice(0, 300);
  } catch { return String(error).slice(0, 300); }
}

/**
 * fca-nx stops the whole realtime (MQTT) lane — it nulls the socket, sets
 * `_ending`, stops the scheduler and fires `account_inactive` — as soon as one
 * HTTP request answers "Facebook blocked the login" (error 1357001) or a
 * `stop_listen`/verification notice arrives. Group events travel on MQTT only,
 * while encrypted DM events travel on a separate E2EE websocket, so after that
 * moment the bot looks connected, keeps answering private chats, and silently
 * receives nothing from groups. These are the callbacks that mean "lane dead".
 */
function isListenerKillError(error, text = '') {
  if (!error || typeof error !== 'object') return /login_blocked|account_inactive|verification_required|stop_listen/i.test(String(text || error || ''));
  const reason = String(error.reason || error.type || '');
  if (/account_inactive|login_blocked|verification_required|stop_listen/i.test(reason)) return true;
  const code = String(error.error || error.code || '');
  if (/login_blocked|account_inactive|verification_required|stop_listen/i.test(code)) return true;
  return /login_blocked|account_inactive|verification_required|stop_listen/i.test(String(text || ''));
}

/**
 * Read fca-nx's own view of the realtime lane without trusting our cached
 * status flag. `null` means "cannot tell", which callers must treat as alive so
 * a half-built client never triggers a pointless restart.
 */
function mqttLivenessOf(client) {
  if (!client) return { alive: false, known: true, reason: 'no-client' };
  // The returned client is `api`; the socket and the lifecycle flags live on
  // fca-nx's context object, reachable through the E2EE bridge.
  let ctx = null;
  try { ctx = client.ctx || (client.e2ee && client.e2ee.ctx) || null; } catch { ctx = null; }
  const source = ctx || client;
  const state = { alive: true, known: false, reason: '', socket: false };
  try {
    if (source._ending === true) { state.alive = false; state.known = true; state.reason = 'ending'; }
  } catch { /* ignore */ }
  try {
    if (source.loggedIn === false) { state.alive = false; state.known = true; state.reason = state.reason || 'logged-out'; }
  } catch { /* ignore */ }
  try {
    const socket = source.mqttClient;
    if (socket === undefined || socket === null) {
      // ctx is only exposed once the client finished booting, so an absent
      // socket on an unexposed context proves nothing.
      if (ctx) { state.alive = false; state.known = true; state.reason = state.reason || 'socket-missing'; }
    } else {
      state.socket = true;
      state.socketConnected = socket.connected !== false;
      if (state.socketConnected && state.alive) state.known = true;
    }
  } catch { /* ignore */ }
  return state;
}

/**
 * fca-nx reports the exact reason of a lane death only through its own logger,
 * which writes straight to stderr and never reaches the dashboard. Wrap that
 * module before the library loads so warnings/errors show up in /api/logs.
 */
let fcaLogSink = null;
let lastSessionRejection = null;
let sessionRejectionInFlight = null;
function noteSessionRejection(message) {
  const record = { at: new Date().toISOString(), message: String(message || '').slice(0, 300), conclusive: isConclusiveRejection(message) };
  lastSessionRejection = record;
  if (record.conclusive) sessionRejectionInFlight = record;
}
function installFcaLogBridge(logger) {
  // Re-target on every call: tests and restarts may hand over a new logger.
  fcaLogSink = logger && typeof logger.warn === 'function' ? logger : fcaLogSink;
  try {
    // fca-nx restricts its "exports" map to the package root, so resolve the
    // logger file through the installed index path instead of a subpath.
    const packageIndex = require.resolve('fca-nx');
    const target = path.join(path.dirname(packageIndex), 'func', 'logger.js');
    const cached = require.cache[target];
    if (cached && cached.exports && cached.exports.__vortexBridge) return true;
    const original = require(target);
    if (typeof original !== 'function') return false;
    if (original.__vortexBridge) return true;
    const bridged = (text, type = 'info') => {
      try {
        const message = String(text ?? '').slice(0, 300);
        if (looksLikeSessionRejection(message)) noteSessionRejection(message);
        if ((type === 'error' || type === 'warn') && fcaLogSink) {
          fcaLogSink.warn('FCA_NX_LOG', { level: type, message });
        }
      } catch { /* diagnostics only */ }
      try { return original(text, type); } catch { /* never break logging */ }
    };
    bridged.setQuiet = original.setQuiet;
    bridged.__vortexBridge = true;
    require.cache[target] = { id: target, filename: target, loaded: true, exports: bridged, children: [], paths: [] };
    return true;
  } catch { return false; }
}

/**
 * fca-nx keeps one E2EE device file at a fixed path, so a new account would try
 * to reuse the previous account's registered device and fail the handshake.
 * Stamp the file with the account id from the cookies and wipe it on a change.
 */
function accountIdFromAppState(appState) {
  if (!Array.isArray(appState)) return '';
  const cookie = appState.find(entry => entry && entry.key === 'c_user');
  const value = cookie && cookie.value != null ? String(cookie.value) : '';
  return /^\d{5,40}$/.test(value) ? value : '';
}

function resetE2eeDeviceOnAccountChange(appState, { dir = path.join(process.cwd(), '.fca-nx'), logger = null } = {}) {
  const accountId = accountIdFromAppState(appState);
  if (!accountId) return { changed: false, reason: 'no-account-id' };
  const deviceFile = path.join(dir, 'e2ee_device.json');
  const threadsFile = path.join(dir, 'e2ee_threads.json');
  const ownerFile = path.join(dir, 'e2ee_device.owner');
  let previous = '';
  try { previous = String(fsSync.readFileSync(ownerFile, 'utf8')).trim(); } catch { previous = ''; }
  if (previous && previous !== accountId) {
    for (const file of [deviceFile, threadsFile]) {
      try { fsSync.unlinkSync(file); } catch { /* already gone */ }
    }
    logger?.info?.('E2EE_DEVICE_RESET', { from: previous, to: accountId });
    try { fsSync.writeFileSync(ownerFile, accountId, { mode: 0o600 }); } catch { /* best effort */ }
    return { changed: true, from: previous, to: accountId };
  }
  try {
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(ownerFile, accountId, { mode: 0o600 });
  } catch { /* best effort */ }
  return { changed: false, accountId };
}

/**
 * A suppression is fatal only when Meta/local protection actually paused us.
 * Plain duplicate/rate-limit ticks must let the loop continue next interval.
 */
function isFatalRepeatSuppression(reason) {
  return /pause|platform|circuit|restriction|failure|offline|limit-exhausted/i.test(String(reason || ''));
}

/**
 * One tick of a repeat job. It never stops the job: an offline connection, a
 * platform pause, a duplicate suppression or a failed send only skip this tick.
 */
async function repeatTick({ job, key, send, isConnected, logger = console }) {
  if (!job || job.sending) return 'busy';
  job.sending = true;
  try {
    const text = job.messages[job.index++ % job.messages.length];
    if (!isConnected()) {
      job.skipped += 1;
      logger.warn?.('VORTEX_REPEAT_OFFLINE_SKIP', { threadID: key, skipped: job.skipped, sentCount: job.sentCount });
      return 'offline';
    }
    const result = await send(text);
    if (result && result.suppressed) {
      job.skipped += 1;
      logger.warn?.('VORTEX_REPEAT_SKIPPED', {
        threadID: key,
        reason: result.reason || 'outbound-protection',
        skipped: job.skipped,
        sentCount: job.sentCount
      });
      return 'skipped';
    }
    job.sentCount += 1;
    return 'sent';
  } catch (error) {
    job.failed += 1;
    logger.warn?.('VORTEX_REPEAT_SEND_FAILED', {
      threadID: key,
      error: String(error?.message || error).slice(0, 160),
      failed: job.failed,
      sentCount: job.sentCount
    });
    return 'failed';
  } finally {
    job.sending = false;
  }
}

function createBotRuntime({ config, logger }) {
  installFcaLogBridge(logger);
  const cmdsDir = path.join(__dirname, '..', 'cmds');
  let loaded = loadCommands(cmdsDir, logger);
  let api = null;
  let status = 'offline';
  let lastError = null;
  let lastConnect = null;
  let lastDisconnect = null;
  let startedAt = Date.now();
  let connecting = false;
  let appStatePresent = false;
  let appState = null;
  let sessionCleared = false;
  let appStateRefreshManager;
  let reconnectManager;
  let mqttStatus = 'offline';
  let manualDisconnect = false;
  let requiresSessionUpdate = false;
  let sessionHealth = 'unknown';
  let sessionMessage = 'Session status has not been verified yet.';
  // Realtime-lane supervision: fca-nx can tear MQTT down without telling us
  // (see isListenerKillError). Keep our own generation counter, a restart
  // throttle, and a watchdog so groups never go silent unnoticed.
  let listenerGeneration = 0;
  let listenerRestarts = 0;
  let listenerRestartTimer = null;
  let listenerWatchdogTimer = null;
  let lastMqttEventAt = 0;
  // fca-nx keeps one login per account: while a login is still running every
  // new call fails with "already in progress". Timing that login out too early
  // (30s was not enough on this host) caused a retry storm of six useless
  // attempts, so wait far longer and back off whenever the lock is reported.
  const LOGIN_TIMEOUT_MS = (() => {
    const custom = Number(config?.connection?.loginTimeoutMs);
    return Number.isFinite(custom) && custom >= 15000 ? custom : 90000;
  })();
  let loginBusyUntil = 0;
  const LISTENER_RESTART_DELAYS = (() => {
    const custom = config?.connection?.listenerRestartDelaysMs;
    if (Array.isArray(custom) && custom.length && custom.every(n => Number.isFinite(n) && n >= 0)) return custom.slice();
    return [20000, 60000, 180000, 600000];
  })();
  const LISTENER_WATCHDOG_MS = (() => {
    const custom = Number(config?.connection?.listenerWatchdogMs);
    return Number.isFinite(custom) && custom >= 1000 ? custom : 45000;
  })();
  async function initializeAppStateRefreshManager() {
    if (appStateRefreshManager) return;
    appStateRefreshManager = new AppStateRefreshManager({
      dataDir: config.dataDir,
      getApi: () => api,
      ensureConnected: async () => { if (!api) await runtime.connect(); },
      setAppState: value => { appState = value; appStatePresent = true; },
      logger
    });
    await appStateRefreshManager.init();
  }
  function setSessionAttention(reason) {
    requiresSessionUpdate = true;
    sessionHealth = 'needs-attention';
    sessionMessage = 'Facebook may have expired this session or requires account verification. Update AppState in the dashboard, then connect again.';
    lastError = sessionMessage;
    reconnectManager?.stop();
    logger.warn('SESSION_REAUTH_REQUIRED', { reason: 'authentication-or-checkpoint-error' });
  }
  const humanWriter = createHumanWriter({
    logger, minIntervalMs: 6000, globalIntervalMs: 4000, duplicateWindowMs: 60000, maxPerMinute: 5, circuitPauseMs: 60 * 60 * 1000, maxConsecutiveFailures: 2,
    onSafetyStop: ({ type, reason }) => {
      logger.warn('OUTBOUND_AUTOMATION_STOPPED', { type, reason });
      stopAllRepeatingMessages('outbound-protection');
      if (type === 'session' && runtime) {
        runtime.disconnected('checkpoint/login required after outbound send error').catch(() => {});
      }
    }
  });
  async function readThreadParticipants(threadID) {
    if (!api || typeof api.getThreadInfo !== 'function') throw new Error('getThreadInfo unavailable');
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('thread-info-timeout')), 12000);
      try {
        api.getThreadInfo(String(threadID), (error, value) => {
          clearTimeout(timer);
          error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(value);
        });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
    return Array.isArray(info?.participantIDs) ? info.participantIDs.map(String) : [];
  }
  const dmControl = new DmControl();
  // Inbox listing only returns groups here (encrypted threads are invisible to
  // GraphQL), so remember every 1:1 conversation a message actually came from.
  const dmThreads = new Map();
  const dmThreadsFile = () => path.join(config.dataDir || '.', 'dm-threads.json');
  try {
    const saved = JSON.parse(fsSync.readFileSync(dmThreadsFile(), 'utf8'));
    for (const entry of Array.isArray(saved) ? saved : []) {
      if (entry && entry.threadID) dmThreads.set(String(entry.threadID), { name: entry.name || '', at: Number(entry.at) || 0 });
    }
  } catch { /* first run */ }
  let dmThreadsTimer = null;
  function rememberDmThread(threadID, name = '') {
    const id = String(threadID || '');
    if (!/^\d{5,40}$/.test(id)) return;
    const previous = dmThreads.get(id);
    dmThreads.set(id, { name: name || previous?.name || '', at: Date.now() });
    if (dmThreadsTimer) return;
    dmThreadsTimer = setTimeout(() => {
      dmThreadsTimer = null;
      try {
        const list = [...dmThreads].map(([id2, record]) => ({ threadID: id2, name: record.name, at: record.at })).slice(-500);
        fsSync.mkdirSync(path.dirname(dmThreadsFile()), { recursive: true });
        fsSync.writeFileSync(dmThreadsFile(), JSON.stringify(list), { mode: 0o600 });
      } catch { /* best effort */ }
    }, 2000);
    dmThreadsTimer.unref?.();
  }
  // Optional E2EE private-chat transport. Disabled with E2EE_DM=off; silently
  // skipped when the library is absent, so groups never depend on it.
  let e2eeBridge = null;
  let rawClient = null;
  function describeE2ee() {
    if (e2eeBridge) return { ...e2eeBridge.describe(), lane: 'bridge' };
    const native = rawClient && rawClient.e2ee;
    if (!native) return { available: false, started: false, connected: false, lane: 'fca-nx' };
    let connected = false;
    try {
      connected = typeof native.isConnected === 'function' ? Boolean(native.isConnected()) : Boolean(native.connected);
    } catch { connected = false; }
    return { available: true, started: connected, connected, lastError: null, lane: 'fca-nx' };
  }
  async function startE2eeDm(coreClient = null) {
    if (String(process.env.E2EE_DM || 'off').toLowerCase() === 'off') {
      logger.info('E2EE_DM_DISABLED', { reason: 'E2EE_DM=off' });
      return;
    }
    try {
      const bridge = new E2eeDmBridge({ dataDir: config.dataDir, logger });
      bridge.on('message', event => {
        runtime.handleEvent(event).catch(error => logger.warn('E2EE_EVENT_FAILED', { error: String(error?.message || error).slice(0, 160) }));
      });
      e2eeBridge = bridge;
      const state = await bridge.start(appState || [], coreClient);
      logger.info('E2EE_DM_STATE', state);
    } catch (error) {
      logger.warn('E2EE_DM_START_FAILED', { error: String(error?.message || error).slice(0, 160) });
    }
  }
  const memberGuard = new MemberGuard({ dataDir: config.dataDir, logger });
  try { memberGuard.init(); } catch (error) {
    logger.warn('MEMBER_GUARD_INIT_FAILED', { error: String(error?.message || error).slice(0, 160) });
  }
  const seenCommandMessages = new Map();
  // Runtime support used by cmds/vortex.js. This is not a separate repeat command.
  const repeatingJobs = new Map();
  function stopRepeatingMessage(threadID) {
    const key = String(threadID || '');
    const job = repeatingJobs.get(key);
    if (!job) return { stopped: false };
    clearInterval(job.timer);
    repeatingJobs.delete(key);
    return { stopped: true };
  }
  function stopAllRepeatingMessages(reason = 'manual') {
    const keys = [...repeatingJobs.keys()];
    for (const key of keys) stopRepeatingMessage(key);
    if (keys.length) logger.warn('VORTEX_REPEAT_JOBS_STOPPED', { count: keys.length, reason });
    return keys.length;
  }
  /**
   * Repeat runs until it is stopped explicitly (`*vortex off`).
   * No message cap, no inactivity stop, and neither a platform pause nor a
   * single failed send kills the job: those only skip a tick and retry.
   */
  function startRepeatingMessage({ threadID, senderID, messages, intervalMs }) {
    const key = String(threadID || '');
    if (!key || status !== 'connected' || !api) return { started: false, reason: 'offline' };
    if (repeatingJobs.has(key)) return { started: false, reason: 'already-running' };
    if (!Array.isArray(messages) || !messages.length ||
        !Number.isSafeInteger(intervalMs) || intervalMs < 15000 || intervalMs > 86400000) {
      return { started: false, reason: 'invalid' };
    }
    const job = {
      senderID: String(senderID || ''),
      messages: messages.map(value => String(value || '').trim()).filter(Boolean),
      intervalMs,
      index: 0,
      sentCount: 0,
      skipped: 0,
      failed: 0,
      sending: false,
      timer: null
    };
    if (!job.messages.length) return { started: false, reason: 'invalid' };
    job.timer = setInterval(() => {
      if (repeatingJobs.get(key) !== job) return;
      const writer = api ? humanWriter.wrap(api) : null;
      return repeatTick({
        job,
        key,
        isConnected: () => Boolean(api) && status === 'connected',
        send: text => (typeof writer?.sendRepeated === 'function'
          ? writer.sendRepeated(text, key)
          : writer.sendMessage(text, key)),
        logger
      });
    }, intervalMs);
    job.timer.unref?.();
    repeatingJobs.set(key, job);
    return { started: true };
  }

  async function callMessengerApi(method,args,timeoutMs=15000){
    if(!api||typeof api[method]!=='function')throw new Error('FCA method unavailable: '+method);
    return new Promise((resolve,reject)=>{let done=false;const timer=setTimeout(()=>finish(new Error(method+' timed out.')),timeoutMs);
      function finish(error,value){if(done)return;done=true;clearTimeout(timer);error?reject(new Error(String(error.message||error).slice(0,220))):resolve(value);}
      try{const result=api[method](...args,finish);if(result&&typeof result.then==='function')result.then(v=>finish(null,v),finish);else if(result!==undefined&&api[method].length<=args.length)finish(null,result);}catch(e){finish(e);}
    });
  }
  /**
   * Rebuild the whole FCA client when the realtime lane dies. Deliberately does
   * NOT call `runtime.disconnected()`: that stops repeating jobs and marks the
   * session as needing a new AppState, while here the AppState is fine — only
   * the socket needs to come back. Repeat jobs keep their timer and simply skip
   * ticks until `api` exists again.
   */
  function restartListener(reason, { source = 'event' } = {}) {
    if (manualDisconnect || sessionCleared || !appStatePresent || requiresSessionUpdate) return false;
    if (listenerRestartTimer) return false;
    listenerGeneration += 1;
    try { if (rawClient && typeof rawClient.stopListening === 'function') rawClient.stopListening(() => {}); } catch { /* best effort */ }
    rawClient = null;
    api = null;
    e2eeBridge = null;
    mqttStatus = 'offline';
    status = 'offline';
    sessionHealth = 'disconnected';
    sessionMessage = 'The realtime connection dropped. Reconnecting automatically; private chats keep working meanwhile.';
    lastError = String(reason || 'mqtt-lane-dead').slice(0, 200);
    lastDisconnect = new Date().toISOString();
    const delay = LISTENER_RESTART_DELAYS[Math.min(listenerRestarts, LISTENER_RESTART_DELAYS.length - 1)];
    listenerRestarts += 1;
    logger.warn('MQTT_LISTENER_RESTART', { source, reason: lastError, attempt: listenerRestarts, delayMs: delay });
    listenerRestartTimer = setTimeout(() => {
      listenerRestartTimer = null;
      Promise.resolve()
        .then(() => runtime.connect())
        .catch(error => {
          logger.warn('MQTT_LISTENER_RESTART_FAILED', { error: String(error?.message || error).slice(0, 160) });
          reconnectManager?.schedule();
        });
    }, delay);
    listenerRestartTimer.unref?.();
    return true;
  }
  function startListenerWatchdog() {
    if (listenerWatchdogTimer) return;
    listenerWatchdogTimer = setInterval(() => {
      try {
        if (manualDisconnect || connecting || status !== 'connected' || !rawClient) return;
        const age = Date.now() - (lastConnect ? Date.parse(lastConnect) : Date.now());
        if (!Number.isFinite(age) || age < 30000) return;
        const live = mqttLivenessOf(rawClient);
        if (live.alive) {
          if (Date.now() - lastMqttEventAt < 600000) listenerRestarts = 0;
          return;
        }
        logger.warn('MQTT_DEAD_WATCHDOG', { ...live, uptimeSinceConnectMs: age });
        restartListener(live.reason || 'mqtt-lane-dead', { source: 'watchdog' });
      } catch { /* never let supervision crash the runtime */ }
    }, LISTENER_WATCHDOG_MS);
    listenerWatchdogTimer.unref?.();
  }
  function stopListenerWatchdog() {
    if (listenerWatchdogTimer) { clearInterval(listenerWatchdogTimer); listenerWatchdogTimer = null; }
    if (listenerRestartTimer) { clearTimeout(listenerRestartTimer); listenerRestartTimer = null; }
  }
  const runtime = {
    startRepeatingMessage,
    stopRepeatingMessage,
    memberGuard,
    dmControl,
    get e2eeDm() { return describeE2ee(); },
    get listenerHealth() {
      const live = mqttLivenessOf(rawClient);
      return {
        alive: live.alive,
        known: !!live.known,
        reason: live.reason || '',
        restarts: listenerRestarts,
        restartPending: !!listenerRestartTimer,
        lastEventAt: lastMqttEventAt ? new Date(lastMqttEventAt).toISOString() : null
      };
    },
    async resolveUid(reference) {
      const { parseProfileReference, normalizeUid } = require('./memberGuard');
      const parsed = parseProfileReference(reference);
      if (parsed.uid) return parsed.uid;
      if (parsed.username) {
        if (!api || typeof api.getUserID !== 'function') throw new Error('هذا الإصدار لا يدعم تحويل اسم المستخدم — استخدم رابط profile.php?id=…');
        const value = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('انتهت مهلة تحويل اسم المستخدم')), 12000);
          try {
            api.getUserID(parsed.username, (error, data) => {
              clearTimeout(timer);
              error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(data);
            });
          } catch (error) { clearTimeout(timer); reject(error); }
        });
        const uid = normalizeUid(value);
        if (uid) return uid;
        throw new Error('لم أستطع استخراج آيدي من هذا الاسم.');
      }
      const reasons = {
        empty: 'لم تُرسل رابطاً أو آيدي.',
        'numeric-too-short': 'الآيدي قصير جداً.',
        'invalid-url': 'الرابط غير صالح.',
        'unsupported-host': 'الرابط ليس من فيسبوك.',
        'no-profile-in-url': 'لم أجد ملفاً شخصياً في هذا الرابط.'
      };
      throw new Error(reasons[parsed.error] || 'مرجع غير مفهوم.');
    },
    getState() {
      return {
        bot: config.botName, prefix: config.prefix, status, fcaStatus: status, mqttStatus,
        connected: status === 'connected', uptimeMs: Date.now() - startedAt,
        sessionHealth, sessionMessage, requiresSessionUpdate,
        commands: loaded.unique.length,
        lastConnection: lastConnect, lastDisconnect, lastError,
        appStateConfigured: appStatePresent,
        appStateRefresh: appStateRefreshManager ? appStateRefreshManager.getState() : {
          successCount: 0, failureCount: 0, lastAttemptAt: null, lastSuccessAt: null,
          lastFailureAt: null, lastError: null, nextRefreshAt: null, refreshing: false,
          intervalMs: 3 * 60 * 60 * 1000
        },
        e2eeDm: describeE2ee(),
        listenerHealth: runtime.listenerHealth,
        sessionAudit: (() => {
          const shape = fingerprintAppState(appState || []);
          return {
            cookies: shape.cookies, userId: shape.userId, hasXs: shape.hasXs, hasCUser: shape.hasCUser,
            sessionDaysLeft: shape.sessionDaysLeft, missing: shape.missing,
            lastRejection: lastSessionRejection
          };
        })(),
        outboundProtection: humanWriter.getState(), botID: null, version: require('../package.json').version,
        build: require('./buildInfo').summary()
      };
    },
    getCommands() {
      return loaded.unique.map(c => ({
        name: c.name, aliases: c.aliases, description: c.description || '',
        adminOnly: !!c.adminOnly, file: c.file, status: 'loaded'
      }));
    },
    getCommandSource(name) {
      const c = loaded.unique.find(x => x.name === name || x.aliases.includes(name));
      if (!c) throw new Error('Command not found');
      return require('node:fs').readFileSync(path.join(cmdsDir, c.file), 'utf8');
    },
    refreshCommands() {
      loaded = loadCommands(cmdsDir, logger);
      return { count: loaded.unique.length, errors: loaded.errors };
    },
    async setAdminIDs(ids) {
      if (!Array.isArray(ids) || ids.some(id => !/^\d{1,30}$/.test(String(id)))) throw new Error('Invalid admin IDs');
      const next = [...new Set(ids.map(String).filter(id => !(config.ownerIDs || [config.ownerID]).includes(id)))];
      if (next.length > 20) throw new Error('Maximum of 20 regular Admins reached');
      config.adminIDs = next;
      await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      await atomicWrite(path.join(config.dataDir, 'settings.json'), JSON.stringify({
        botName: config.botName, prefix: config.prefix, language: config.language,
        ownerIDs: config.ownerIDs || (config.ownerID ? [config.ownerID] : []), adminIDs: config.adminIDs
      }, null, 2), 0o600);
      return { admins: [...config.adminIDs] };
    },
    async setOwnerIDs(ids) {
      if (!Array.isArray(ids) || ids.some(id => !/^\d{1,30}$/.test(String(id)))) throw new Error('Invalid Owner IDs');
      const next = [...new Set(ids.map(String))];
      if (next.length < 1 || next.length > 3) throw new Error('Owner list must contain 1 to 3 IDs');
      const oldOwners = config.ownerIDs || (config.ownerID ? [config.ownerID] : []);
      const oldOwnerID = config.ownerID;
      const oldAdmins = config.adminIDs;
      config.ownerIDs = next;
      config.ownerID = next[0];
      config.adminIDs = config.adminIDs.filter(id => !next.includes(id));
      await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      try {
        await atomicWrite(path.join(config.dataDir, 'settings.json'), JSON.stringify({
          botName: config.botName, prefix: config.prefix, language: config.language,
          ownerIDs: config.ownerIDs, adminIDs: config.adminIDs
        }, null, 2), 0o600);
      } catch (error) {
        config.ownerIDs = oldOwners; config.ownerID = oldOwnerID; config.adminIDs = oldAdmins;
        throw error;
      }
      return { owners: [...config.ownerIDs], ownerID: config.ownerID, admins: [...config.adminIDs] };
    },
    async saveAppState(raw, connect = false) {
      const parsed = validateAppState(raw);
      const file = path.join(config.dataDir, 'appstate.json');
      await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      await atomicWrite(file, JSON.stringify(parsed), 0o600);
      await fs.rm(path.join(config.dataDir, '.appstate-cleared'), { force: true });
      appState = parsed;
      appStatePresent = true;
      sessionCleared = false;
      humanWriter.resetProtection();
      await initializeAppStateRefreshManager();
      requiresSessionUpdate = false;
      sessionHealth = 'checking';
      sessionMessage = 'New AppState saved. Checking the session connection.';
      lastError = null;
      if (connect) await runtime.connect();
      return { valid: true, connected: status === 'connected' };
    },
    async connect() {
      if (connecting || status === 'connected') return { status, mqttStatus };
      if (requiresSessionUpdate) return { status: 'needs-attention', mqttStatus, sessionHealth, sessionMessage };
      if (Date.now() < loginBusyUntil) {
        const waitMs = loginBusyUntil - Date.now();
        logger.warn('FCA_LOGIN_BUSY_WAIT', { waitMs });
        throw new Error('The previous login attempt is still finishing; waiting ' + Math.round(waitMs / 1000) + 's before retrying.');
      }
      if (reconnectManager && manualDisconnect) { reconnectManager.start(); manualDisconnect = false; }
      connecting = true;
      status = 'connecting';
      mqttStatus = 'connecting';
      lastError = null;
      try {
        if (!appState) {
          try { await fs.access(path.join(config.dataDir, '.appstate-cleared')); sessionCleared = true; } catch {}
          if (sessionCleared) throw new Error('No AppState saved. Add a new session in the dashboard.');
          let raw = '';
          try { raw = await fs.readFile(path.join(config.dataDir, 'appstate.json'), 'utf8'); } catch {}
          if (!raw && config.appStateJson) raw = config.appStateJson;
          if (!raw && config.appStateFile) {
            try { raw = await fs.readFile(config.appStateFile, 'utf8'); } catch {}
          }
          if (!raw) throw new Error('No AppState configured');
          appState = validateAppState(raw);
          appStatePresent = true;
        }
        const mod = require('fca-nx');
        const login = typeof mod === 'function' ? mod : (mod.login || mod.default?.login || mod.default);
        if (typeof login !== 'function') throw new Error('Installed FCA package does not expose a supported login() API');
        await new Promise((resolve, reject) => {
          let settled = false;
          const timeout = setTimeout(() => finish(new Error('FCA login timed out after ' + Math.round(LOGIN_TIMEOUT_MS / 1000) + 's')), LOGIN_TIMEOUT_MS);
          function finish(err, value) {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            err ? reject(err) : resolve(value);
          }
          try {
            try { resetE2eeDeviceOnAccountChange(appState, { logger }); } catch { /* never block login */ }
            const presented = fingerprintAppState(appState);
            sessionRejectionInFlight = null;
            logger.info('SESSION_PRESENTED', {
              cookies: presented.cookies, userId: presented.userId, hasXs: presented.hasXs,
              hasCUser: presented.hasCUser, hasDatr: presented.hasDatr,
              sessionDaysLeft: presented.sessionDaysLeft, earliestExpiryDays: presented.earliestExpiryDays,
              missing: presented.missing
            });
            login({ appState }, { listenEvents: true, autoReconnect: false, logLevel: 'error', e2ee: true }, (err, client) => {
              if (err) return finish(new Error('FCA login failed: ' + String(err.message || err).slice(0, 300)));
              if (!client || typeof client.listenMqtt !== 'function') return finish(new Error('FCA returned an unsupported client'));
              rawClient = client;
              api = withE2eeDm(client, () => e2eeBridge, logger);
              try {
                client.setOptions?.({ listenEvents: true, autoReconnect: false });
                try {
                  logger.info('LISTENER_MODE', {
                    listenE2EE: typeof client.listenE2EE === 'function',
                    e2eeConnected: (() => { try { return Boolean(client.e2ee && client.e2ee.isConnected && client.e2ee.isConnected()); } catch { return null; } })(),
                    listenMqttIsCombined: typeof client.listenMqtt === 'function' && client.listenMqtt !== client._listenMqttRaw,
                    rawMqttPresent: typeof client._listenMqttRaw === 'function'
                  });
                } catch { /* diagnostics only */ }
                const generation = ++listenerGeneration;
                const listener = client.listenMqtt((e, event) => {
                  if (generation !== listenerGeneration) return;
                  if (e) {
                    // Serialise first: a login block arrives as an object with no
                    // message, which used to degrade to "mqtt-event-error" and made
                    // the runtime retry forever instead of asking for a new session.
                    const fcaText = describeFcaError(e);
                    const authIssue = isSessionAuthError(fcaText);
                    const laneDead = isListenerKillError(e, fcaText);
                    logger.warn('FCA_EVENT_ERROR', { error: fcaText, auth: authIssue, laneDead });
                    // `api` is the E2EE wrapper, never the raw client, so the old
                    // `api === client` guard could never fire: the realtime lane
                    // died and nobody noticed. Supervise by generation instead.
                    if (laneDead) { restartListener(fcaText, { source: 'event' }); return; }
                    if (rawClient === client) runtime.disconnected(fcaText);
                    return;
                  }
                  if (event) {
                    lastMqttEventAt = Date.now();
                    mqttStatus = 'connected';
                    try { event.__receivedAt = Date.now(); } catch {}
                    runtime.handleEvent(event).catch(x => logger.error('EVENT_HANDLER_FAILED', { error: String(x.message || x).slice(0, 200) }));
                  }
                });
                if (listener?.on) {
                  listener.on('error', e => {
                    if (generation !== listenerGeneration) return;
                    mqttStatus = 'error';
                    logger.warn('MQTT_ERROR', { error: isSessionAuthError(e) ? 'authentication-or-checkpoint-error' : String(e.message || e).slice(0, 200) });
                    if (rawClient === client) runtime.disconnected(e.message || 'mqtt-listener-error');
                  });
                  listener.on('close', () => {
                    if (generation !== listenerGeneration) return;
                    mqttStatus = 'offline';
                    if (rawClient === client) runtime.disconnected('mqtt-close');
                  });
                  listener.on('end', () => {
                    if (generation !== listenerGeneration) return;
                    mqttStatus = 'offline';
                    if (rawClient === client) runtime.disconnected('mqtt-end');
                  });
                }
                mqttStatus = 'connected';
                lastMqttEventAt = Date.now();
              } catch (e) { return finish(e); }
              // fca-nx still "logs in" with a revoked AppState (it falls back to
              // the cookie uid), so the only reliable evidence is its own report
              // that Facebook served a logged-out page. Stop pretending otherwise
              // and stop re-submitting a dead session on a timer.
              const rejection = sessionRejectionInFlight;
              if (rejection) {
                logger.warn('SESSION_REJECTED_BY_FACEBOOK', {
                  presentedCookieCount: presented.cookies, userId: presented.userId,
                  hasXs: presented.hasXs, sessionDaysLeft: presented.sessionDaysLeft,
                  detail: rejection.message, detectedAt: rejection.at
                });
                setSessionAttention('facebook-rejected-session');
                status = 'needs-attention';
                mqttStatus = 'offline';
                finish(null, client);
                return;
              }
              status = 'connected';
              sessionHealth = 'healthy';
              sessionMessage = 'The FCA session is connected. Facebook presence may still be controlled by Facebook.';
              requiresSessionUpdate = false;
              lastConnect = new Date().toISOString();
              lastError = null;
              finish(null, client);
              // Groups are live at this point; the encrypted private channel is
              // started in the background so a slow E2EE handshake never delays it.
              startE2eeDm(client).catch(error => logger.warn('E2EE_DM_START_FAILED', { error: String(error?.message || error).slice(0, 160) }));
            });
          } catch (e) { finish(e); }
        });
        return { status };
      } catch (e) {
        mqttStatus = 'offline';
        const failText = String(e?.message || e);
        if (/already in progress|still finishing/i.test(failText)) {
          loginBusyUntil = Date.now() + 60000;
          logger.warn('FCA_LOGIN_BUSY', { retryInMs: 60000, error: failText.slice(0, 160) });
        }
        if (isSessionAuthError(e)) {
          setSessionAttention(e);
          status = 'needs-attention';
        } else {
          status = 'offline';
          sessionHealth = 'disconnected';
          sessionMessage = 'The connection failed. The bot will retry with a delay; check logs if it continues.';
          lastError = String(e.message || e).slice(0, 300);
        }
        lastDisconnect = new Date().toISOString();
        logger.error('FCA_CONNECT_FAILED', { error: requiresSessionUpdate ? 'authentication-or-checkpoint-error' : lastError });
        throw e;
      } finally {
        connecting = false;
      }
    },
    async disconnected(reason) {
      stopAllRepeatingMessages('connection-lost');
      if (!api && (status === 'offline' || requiresSessionUpdate)) return;
      lastDisconnect = new Date().toISOString();
      mqttStatus = 'offline';
      api = null;
      if (isSessionAuthError(reason)) {
        setSessionAttention(reason);
        status = 'needs-attention';
      } else {
        status = 'offline';
        sessionHealth = 'disconnected';
        sessionMessage = 'The connection was lost. Automatic reconnection will retry with increasing delays.';
        lastError = String(reason || 'connection lost').slice(0, 200);
      }
      logger.warn('FCA_DISCONNECTED', { reason: requiresSessionUpdate ? 'authentication-or-checkpoint-error' : lastError });
      if (!manualDisconnect && !requiresSessionUpdate) reconnectManager?.schedule();
    },
    async handleEvent(event) {
      // Membership events are handled before the message filter: the guard must
      // react to a departure, not to a chat message.
      if (event && event.type === 'event' && event.logMessageType === 'log:unsubscribe') {
        const leftUid = String(event.logMessageData?.leftParticipantFbId || event.logMessageData?.unsubscribedFbId || '');
        let selfUid = '';
        try { selfUid = typeof api?.getCurrentUserID === 'function' ? String(api.getCurrentUserID() || '') : ''; } catch {}
        memberGuard.handleUnsubscribe({
          api,
          threadID: event.threadID,
          uid: leftUid,
          selfUid,
          receivedAt: Number(event.__receivedAt) || Date.now(),
          getParticipants: readThreadParticipants,
          participantIDs: Array.isArray(event.participantIDs) ? event.participantIDs.map(String) : null
        }).then(report => {
          if (!api || !report) return;
          if (memberGuard.state?.debug) {
            const detail = report.results
              ? report.results.map(item => item.uid + ':' + (item.ok ? 'ok' : (item.error || item.reason || 'fail'))).join(' | ')
              : String(report.reason || '');
            humanWriter.wrap(api).sendMessage(
              '\ud83d\udd0d \u062e\u0631\u0648\u062c: ' + String(leftUid) +
              ' \u2014 \u0627\u0644\u0648\u0636\u0639: ' + String(report.mode || 'target') +
              ' \u2014 \u0627\u0644\u0646\u062a\u064a\u062c\u0629: ' + (report.reason ? String(report.reason) : (report.ok ? 'ok' : 'fail')) +
              (detail ? ' \u2014 ' + detail.slice(0, 200) : ''),
              event.threadID
            ).catch(() => {});
          }
          if (report.reason === 'bot-removed') {
            // The bot itself was removed from the thread: it can no longer act there,
            // so tell the owner privately instead of failing silently.
            const ownerId = String((config.ownerIDs || [config.ownerID] || []).filter(Boolean)[0] || '');
            if (ownerId) {
              humanWriter.wrap(api).sendMessage(
                '\u26a0\ufe0f \u062a\u0645\u062a \u0625\u0632\u0627\u0644\u0629 \u062d\u0633\u0627\u0628 \u0627\u0644\u0628\u0648\u062a \u0645\u0646 \u0627\u0644\u0645\u062c\u0645\u0648\u0639\u0629 ' +
                String(event.threadID) + '. \u0644\u0627 \u0623\u0633\u062a\u0637\u064a\u0639 \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u0623\u0639\u0636\u0627\u0621 \u062d\u062a\u0649 \u0623\u0639\u0648\u062f \u0625\u0644\u064a\u0647\u0627.',
                ownerId
              ).catch(() => {});
            }
            return;
          }
          if (!report.acted) return;
          if (report.ok) {
            // Report the add and, for one-shot entries, say plainly that the
            // account was dropped from the lock list so it is never repeated.
            const added = (report.results || []).filter(item => item.ok);
            const lines = ['\u2705 \u062a\u0645\u062a \u0627\u0644\u0625\u0636\u0627\u0641\u0629: ' +
              added.map(item => item.uid).join('\u060c ') +
              ' \u2014 \u062e\u0644\u0627\u0644 ' + (report.reactionMs ?? 0) + ' \u0645\u0644\u0644\u064a \u062b\u0627\u0646\u064a\u0629'];
            if (report.leftUid) lines.push('\u0627\u0644\u0630\u064a \u062e\u0631\u062c: ' + report.leftUid);
            const forgotten = added.filter(item => item.forgotten).map(item => item.uid);
            if (forgotten.length) lines.push('\ud83e\uddf9 \u0623\u064f\u0632\u064a\u0644 \u0645\u0646 \u0642\u0627\u0626\u0645\u0629 \u0627\u0644\u0642\u0641\u0644 (\u0645\u0631\u0629 \u0648\u0627\u062d\u062f\u0629): ' + forgotten.join('\u060c '));
            humanWriter.wrap(api).sendMessage(lines.join('\n'), event.threadID).catch(() => {});
            return;
          }
          const text = '\u26a0\ufe0f \u062a\u0639\u0630\u0651\u0631\u062a \u0625\u0636\u0627\u0641\u0629 ' +
            report.uid + ' \u0628\u0639\u062f ' + report.attempts + ' \u0645\u062d\u0627\u0648\u0644\u0627\u062a.\n' +
            '\u0627\u0644\u0633\u0628\u0628: ' + (report.error || 'unknown') +
            '\n\u062a\u0623\u0643\u062f \u0623\u0646 \u0627\u0644\u0628\u0648\u062a \u0623\u062f\u0645\u0646 \u0641\u064a \u0627\u0644\u0645\u062c\u0645\u0648\u0639\u0629 \u0648\u0623\u0646 \u0627\u0644\u0639\u0636\u0648 \u0644\u0645 \u064a\u063a\u0644\u0642 \u0627\u0644\u0625\u0636\u0627\u0641\u0629.';
          humanWriter.wrap(api).sendMessage(text, event.threadID).catch(() => {});
        }).catch(error => logger.warn('MEMBER_GUARD_ERROR', { error: String(error?.message || error).slice(0, 160) }));
        return;
      }
      if (!event || !['message', 'message_reply', 'messageCreate'].includes(event.type) || !event.body || !event.threadID) return;
      const body = String(event.body).trim();
      const activeRepeat = repeatingJobs.get(String(event.threadID));
      if (activeRepeat && String(event.senderID || '') !== activeRepeat.senderID) {
        activeRepeat.lastOtherActivityAt = Date.now();
      }
      // Strict allow-list: only IDs configured as Owners/Admins may invoke commands or answer command prompts.
      // This intentionally keeps ordinary group messages from triggering command handlers or replies.
      if (!isAuthorizedSender(event.senderID, config.ownerIDs || [config.ownerID], config.adminIDs || [])) return;
      if (isPrivateThread(event)) rememberDmThread(event.threadID, String(event.threadName || event.name || ''));
      // ---- private-chat control -------------------------------------------------
      // An Owner/Admin drives any conversation from the bot's DM: *قوائم lists the
      // account's private chats, a number picks one, and from then on every command
      // typed in the DM runs against the picked thread with the exact same handlers.
      if (api && isPrivateThread(event)) {
        const routed = await handleDmControl({
          event, body, prefix: config.prefix, dmControl, logger,
          listThreads: () => runtime.listPrivateConversations(),
          send: text => humanWriter.wrap(api).sendMessage(text, event.threadID).catch(() => {})
        });
        if (routed.handled) return;
        event = routed.event;
      }
      // Stateful commands may consume plain numeric/confirmation replies without the command prefix.
      const replySender = String(event.senderID || '');
      const replyIsOwner = (config.ownerIDs || [config.ownerID]).filter(Boolean).includes(replySender);
      const replyIsAdmin = replyIsOwner || config.adminIDs.includes(replySender);
      const replyContext = { ...event, args: [], commandName: '', startedAt: Date.now(), config, runtime, isOwner: replyIsOwner, isAdmin: replyIsAdmin };
      for (const command of loaded.unique) {
        if (typeof command.handleReply !== 'function') continue;
        try {
          const handled = await command.handleReply(humanWriter.wrap(api), replyContext);
          if (handled) return;
        } catch (error) {
          logger.warn('COMMAND_REPLY_HANDLER_FAILED', { name: command.name, error: String(error?.message || error).slice(0, 180) });
          return;
        }
      }
      // All commands, including repeating-message controls, must use the dashboard-configured prefix.
      if (!body.startsWith(config.prefix)) return;
      const commandText = body.slice(config.prefix.length).trim();
      const [rawName, ...args] = commandText.split(/\s+/);
      if (!rawName) return;
      const cmd = loaded.commands.get(rawName.toLowerCase());
      if (!cmd) return;
      const sender = String(event.senderID || '');
      const isOwner = (config.ownerIDs || [config.ownerID]).filter(Boolean).includes(sender);
      const isAdmin = isOwner || config.adminIDs.includes(sender);
      if (event.messageID) {
        const now = Date.now();
        for (const [key, at] of seenCommandMessages) if (now - at > 300000) seenCommandMessages.delete(key);
        const dedupeKey = String(event.threadID) + ':' + String(event.messageID);
        if (seenCommandMessages.has(dedupeKey)) {
          logger.warn('DUPLICATE_COMMAND_SUPPRESSED', { command: cmd.name, threadID: String(event.threadID) });
          return;
        }
        seenCommandMessages.set(dedupeKey, now);
        while (seenCommandMessages.size > 2000) {
          const oldestKey = seenCommandMessages.keys().next().value;
          if (oldestKey === undefined) break;
          seenCommandMessages.delete(oldestKey);
        }
      }
      // Give every recognized command a natural typing pause before it responds.
      // FCA exposes sendTypingIndicator(threadID, callback) on supported versions.
      try {
        if (typeof api?.sendTypingIndicator === 'function') {
          api.sendTypingIndicator(event.threadID, () => {});
        }
      } catch (error) {
        logger.warn('TYPING_INDICATOR_FAILED', { error: String(error?.message || error).slice(0, 120) });
      }
      const typingDelayMs = 4000 + Math.floor(Math.random() * 2001);
      await new Promise(resolve => setTimeout(resolve, typingDelayMs));

      if (cmd.adminOnly && !isAdmin) {
        humanWriter.wrap(api).sendMessage('⛔ هذا الأمر للمسؤولين فقط.', event.threadID, event.messageID).catch(() => {});
        return;
      }
      const ctx = { ...event, args, commandName: rawName, startedAt: Date.now(), config, runtime, isOwner, isAdmin };
      try {
        logger.info('COMMAND_DISPATCH', { name: cmd.name, threadID: String(event.threadID || ''), group: event.isGroup === true });
        await cmd.execute(humanWriter.wrap(api), ctx);
        logger.command('COMMAND_OK', {
          name: cmd.name,
          senderID: sender,
          role: isOwner ? 'owner' : isAdmin ? 'admin' : 'user',
          threadID: String(event.threadID || ''),
          thread: event.isGroup === true ? 'group' : event.isGroup === false ? 'dm' : 'unknown',
          e2ee: event.isE2EE === true || event.e2ee === true
        });
      } catch (e) {
        logger.error('COMMAND_FAILED', { name: cmd.name, error: String(e.message || e).slice(0, 200) });
      }
    },
    async disconnect() {
      stopAllRepeatingMessages('manual-disconnect');
      manualDisconnect = true;
      stopListenerWatchdog();
      listenerGeneration += 1;
      rawClient = null;
      reconnectManager?.stop();
      if (api && typeof api.logout === 'function') {
        try { await api.logout(); } catch (e) { logger.warn('FCA_LOGOUT_FAILED', { error: e.message }); }
      }
      api = null;
      status = 'offline';
      mqttStatus = 'offline';
      lastDisconnect = new Date().toISOString();
      return { status, mqttStatus };
    },
    async clearAppStateSession() {
      if (appStateRefreshManager) {
        await appStateRefreshManager.stopAndWait();
        appStateRefreshManager = null;
      }
      await runtime.disconnect();
      const appStateFile = path.join(config.dataDir, 'appstate.json');
      const refreshStatsFile = path.join(config.dataDir, 'appstate-refresh-stats.json');
      await fs.rm(appStateFile, { force: true });
      await fs.rm(refreshStatsFile, { force: true });
      await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      await atomicWrite(path.join(config.dataDir, '.appstate-cleared'), new Date().toISOString(), 0o600);
      appState = null;
      appStatePresent = false;
      config.appStateJson = '';
      config.appStateFile = '';
      sessionCleared = true;
      requiresSessionUpdate = false;
      sessionHealth = 'no-session';
      sessionMessage = 'Session removed. Paste a new AppState to connect again.';
      lastError = null;
      lastConnect = null;
      lastDisconnect = null;
      mqttStatus = 'offline';
      startedAt = Date.now();
      seenCommandMessages.clear();
      logger.warn('APPSTATE_SESSION_REMOVED', { localSessionDataRemoved: true });
      return { status: 'offline', appStateConfigured: false, sessionCleared: true };
    },
    async refreshAppStateNow() {
      if (!appStateRefreshManager) throw new Error('AppState refresh manager is not ready');
      return appStateRefreshManager.refresh({ manual: true });
    },
    async stop() {
      stopAllRepeatingMessages('runtime-stop');
      stopListenerWatchdog();
      appStateRefreshManager?.stop();
      await runtime.disconnect();
    },
    async start() {
      try {
        await fs.access(path.join(config.dataDir, '.appstate-cleared'));
        sessionCleared = true;
        appStatePresent = false;
        sessionHealth = 'no-session';
        sessionMessage = 'Session removed. Paste a new AppState to connect again.';
      } catch {
        await initializeAppStateRefreshManager();
      }
      reconnectManager = new ReconnectManager({
        connect: () => runtime.connect(), logger,
        baseMs: config.connection?.baseBackoffMs || 2000,
        maxMs: config.connection?.maxBackoffMs || 60000
      });
      reconnectManager.start();
      manualDisconnect = false;
      startListenerWatchdog();
      try { await runtime.connect(); } catch { if (appStatePresent && !sessionCleared && !requiresSessionUpdate) reconnectManager.schedule(); }
    },
    async listPrivateConversations() {
      const registry = [...dmThreads].map(([threadID, record]) => ({ threadID, name: record.name }));
      const e2eeIds = (() => {
        try {
          const map = api && api.e2ee && api.e2ee._e2eeThreads;
          return map && typeof map.keys === 'function' ? [...map.keys()].map(String) : [];
        } catch { return []; }
      })();
      let inboxThreads = [];
      try { inboxThreads = await this.listMessengerThreads('inbox'); } catch { inboxThreads = []; }
      let userInfo = [];
      const known = new Set([...registry.map(entry => entry.threadID), ...e2eeIds]);
      const missing = [...known].filter(id => {
        const hit = registry.find(entry => entry.threadID === id);
        return !hit || !hit.name;
      });
      if (missing.length && typeof api?.getUserInfo === 'function') {
        try {
          const info = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('getUserInfo timed out')), 12000);
            try {
              const result = api.getUserInfo(missing.slice(0, 40), (error, value) => {
                clearTimeout(timer);
                error ? reject(error) : resolve(value);
              });
              if (result && typeof result.then === 'function') result.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
            } catch (error) { clearTimeout(timer); reject(error); }
          });
          userInfo = Array.isArray(info) ? info : Object.values(info || {});
        } catch { userInfo = []; }
      }
      const merged = mergePrivateThreads({ registry, e2eeIds, inboxThreads, userInfo });
      for (const thread of merged) if (thread.name && !thread.name.startsWith('محادثة ')) rememberDmThread(thread.threadID, thread.name);
      return merged;
    },
    async listMessengerThreads(folder = 'inbox') {
      if (!api || status !== 'connected') throw new Error('Connect the account with a valid AppState first.');
      if (typeof api.getThreadList !== 'function') throw new Error('This FCA version does not support listing Messenger threads.');
      const tags = { inbox: ['INBOX'], requests: ['PENDING'], spam: ['OTHER'] };
      if (!Object.prototype.hasOwnProperty.call(tags, folder)) throw new Error('Invalid Messenger folder.');
      return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => finish(new Error('Messenger request timed out.')), 15000);
        function finish(error, value) {
          if (done) return; done = true; clearTimeout(timer);
          error ? reject(new Error(String(error.message || error).slice(0, 220))) : resolve(Array.isArray(value) ? value : []);
        }
        try {
          const result = api.getThreadList(40, null, tags[folder], finish);
          if (result && typeof result.then === 'function') result.then(value => finish(null, value), finish);
        } catch (error) { finish(error); }
      });
    },
    async getMessengerHistory(threadID, limit = 40) {
      if (!api || status !== 'connected') throw new Error('Connect the account with a valid AppState first.');
      if (!/^\d{1,40}$/.test(String(threadID))) throw new Error('Invalid thread ID.');
      if (typeof api.getThreadHistory !== 'function') throw new Error('This FCA version does not support conversation history.');
      return new Promise((resolve, reject) => {
        let done = false; const timer = setTimeout(() => finish(new Error('Messenger history request timed out.')), 15000);
        function finish(error, value) {
          if (done) return; done = true; clearTimeout(timer);
          error ? reject(new Error(String(error.message || error).slice(0, 220))) : resolve(Array.isArray(value) ? value : []);
        }
        try {
          const result = api.getThreadHistory(String(threadID), Math.max(1, Math.min(60, Number(limit) || 40)), null, finish);
          if (result && typeof result.then === 'function') result.then(value => finish(null, value), finish);
        } catch (error) { finish(error); }
      });
    },
    async sendMessengerReply(threadID, message, options = {}) {
      if (!api || status !== 'connected') throw new Error('Connect the account with a valid AppState first.');
      const targetID = validateMessengerThreadID(threadID);
      if (typeof message !== 'string' || message.length > 2000) throw new Error('Message must be 2000 characters or fewer.');
      const body = message.trim();
      const imageData = typeof options.imageData === 'string' ? options.imageData : '';
      let attachmentPath = null;
      let payload = body;
      if (imageData) {
        const match = imageData.match(/^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) throw new Error('صيغة الصورة غير صالحة. أعد اختيار الصورة.');
        const mime = match[1].toLowerCase();
        const buffer = Buffer.from(match[2], 'base64');
        if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('حجم الصورة يجب ألا يتجاوز 5 MB.');
        const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[mime];
        const dir = path.join(config.dataDir, 'messenger-uploads');
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        attachmentPath = path.join(dir, require('node:crypto').randomUUID() + extension);
        await fs.writeFile(attachmentPath, buffer, { mode: 0o600, flag: 'wx' });
        payload = { attachment: require('node:fs').createReadStream(attachmentPath) };
        if (body) payload.body = body;
      } else if (!body) {
        throw new Error('اكتب رسالة أو اختر صورة لإرسالها.');
      }
      if (options.silent === true && payload && typeof payload === 'object') payload.isSilent = true;
      try {
        const result = await sendMessengerPayload(api, payload, targetID, 45000);
        return { sent: true, result: result || null };
      } finally {
        if (attachmentPath) { try { await fs.unlink(attachmentPath); } catch {} }
      }
    },
    async getMessengerGroupInfo(threadID) {
      if(!api||status!=='connected')throw new Error('Connect the account with a valid AppState first.');
      const id=String(threadID||'');if(!/^\d{1,40}$/.test(id))throw new Error('Invalid thread ID.');
      const info=await callMessengerApi('getThreadInfo',[id]);
      const normalizeID=value=>{if(value==null)return'';if(typeof value==='object')return String(value.id||value.userID||value.uid||value.actorID||value.user_id||'');return String(value);};
      const participantsSource=Array.isArray(info.participantIDs)?info.participantIDs:Object.keys(info.participantIDs||{});
      const participants=[...new Set(participantsSource.map(normalizeID).filter(uid=>/^[0-9]{1,40}$/.test(uid)))].slice(0,1000);
      const adminSource=Array.isArray(info.adminIDs)?info.adminIDs:(info.adminIDs&&typeof info.adminIDs==='object'?Object.entries(info.adminIDs).flatMap(([key,value])=>value===true?key:(normalizeID(value)||key)):[]);
      const admins=[...new Set(adminSource.map(normalizeID).filter(uid=>/^[0-9]{1,40}$/.test(uid)))];
      let botID='';try{botID=String(await callMessengerApi('getCurrentUserID',[]));}catch{}
      const raw=Array.isArray(info.userInfo)?info.userInfo:Object.entries(info.userInfo||{}).map(([key,value])=>({id:key,...value}));
      const names=new Map(raw.map(u=>[normalizeID(u),String(u.name||u.fullName||u.firstName||u.displayName||'')]).filter(([uid])=>uid));
      if(participants.some(uid=>!names.has(uid))&&typeof api.getUserInfo==='function'){try{const more=await callMessengerApi('getUserInfo',[participants]);for(const u of(Array.isArray(more)?more:Object.values(more||{}))){const uid=normalizeID(u),name=String(u.name||u.fullName||u.firstName||u.displayName||'');if(uid&&name)names.set(uid,name);}}catch{}}
      return{threadID:id,threadName:String(info.threadName||''),isGroup:!!info.isGroup||participants.length>2,botID,isBotAdmin:!!botID&&admins.includes(botID),admins:participants.filter(uid=>admins.includes(uid)).map(uid=>({id:uid,name:names.get(uid)||''})),members:participants.filter(uid=>!admins.includes(uid)).map(uid=>({id:uid,name:names.get(uid)||''})),participantCount:participants.length};
    },
    async addMessengerMember(threadID,userID){
      const id=String(threadID||''),uid=String(userID||'').trim();if(!/^\d{1,40}$/.test(id)||!/^\d{1,40}$/.test(uid))throw new Error('Enter a valid numeric Messenger user ID.');
      const info=await runtime.getMessengerGroupInfo(id);if(!info.isGroup)throw new Error('Only group chats support member management.');if(!info.isBotAdmin)throw new Error('Bot must be a group admin.');if(uid===info.botID)throw new Error('Bot is already in this group.');
      await callMessengerApi('addUserToGroup',[uid,id]);return{ok:true,added:uid};
    },
    async removeMessengerMember(threadID,userID){
      const id=String(threadID||''),uid=String(userID||'').trim();if(!/^\d{1,40}$/.test(id)||!/^\d{1,40}$/.test(uid))throw new Error('Invalid group/member ID.');
      const info=await runtime.getMessengerGroupInfo(id);if(!info.isGroup)throw new Error('Only group chats support member management.');if(!info.isBotAdmin)throw new Error('Bot must be a group admin.');if(uid===info.botID)throw new Error('Bot cannot remove itself.');
      if(![...info.admins,...info.members].some(m=>m.id===uid))throw new Error('User is not in this group.');
      await callMessengerApi('removeUserFromGroup',[uid,id]);return{ok:true,removed:uid};
    },
    async sendMessengerReply(threadID,message,options={}){
      if(!api||status!=='connected')throw new Error('Connect the account with a valid AppState first.');
      const id=String(threadID||''),body=typeof message==='string'?message.trim():'';if(!/^\d{1,40}$/.test(id))throw new Error('Invalid thread ID.');if(body.length>2000)throw new Error('Message is limited to 2000 characters.');
      let temp='';const data=typeof options.imageData==='string'?options.imageData:'';
      if(data){const match=data.match(/^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/);if(!match)throw new Error('Unsupported image format.');
        const buf=Buffer.from(match[2],'base64');if(!buf.length||buf.length>5*1024*1024)throw new Error('Image must be 5 MB or smaller.');
        const mime=match[1],valid=mime==='image/png'?buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):mime==='image/jpeg'?buf[0]===255&&buf[1]===216&&buf[buf.length-1]===255&&buf[buf.length-2]===217:mime==='image/gif'?buf.subarray(0,3).toString()==='GIF':buf.subarray(0,4).toString()==='RIFF'&&buf.subarray(8,12).toString()==='WEBP';if(!valid)throw new Error('Image signature mismatch.');
        const dir=path.join(config.dataDir,'messenger-uploads');await fs.mkdir(dir,{recursive:true,mode:0o700});const extension={ 'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp' }[mime];temp=path.join(dir,require('node:crypto').randomUUID()+extension);await fs.writeFile(temp,buf,{mode:0o600,flag:'wx'});
      }
      if(!body&&!temp)throw new Error('Write a message or attach an image.');if(typeof api.sendMessage!=='function')throw new Error('FCA sendMessage is unavailable.');
      const payload=temp?{body,attachment:fs.createReadStream(temp),...(options.silent?{isSilent:true}:{})}:options.silent?{body,isSilent:true}:body;
      try{const result=await callMessengerApi('sendMessage',[payload,id],30000);return{sent:true,silent:!!options.silent,hasImage:!!temp,result:result||null};}finally{if(temp)await fs.unlink(temp).catch(()=>{});}
    },
    async handleMessengerRequest(threadID, accept = true) {
      if (!api || status !== 'connected') throw new Error('Connect the account with a valid AppState first.');
      if (!/^\d{1,40}$/.test(String(threadID))) throw new Error('Invalid thread ID.');
      if (typeof api.handleMessageRequest !== 'function') throw new Error('This FCA version does not expose message-request accept/decline.');
      return new Promise((resolve, reject) => {
        let done = false; const timer = setTimeout(() => finish(new Error('Message-request action timed out.')), 15000);
        function finish(error, value) {
          if (done) return; done = true; clearTimeout(timer);
          error ? reject(new Error(String(error.message || error).slice(0, 220))) : resolve({ ok: true, result: value || null });
        }
        try {
          const result = api.handleMessageRequest(String(threadID), !!accept, finish);
          if (result && typeof result.then === 'function') result.then(value => finish(null, value), finish);
        } catch (error) { finish(error); }
      });
    },
    get api() { return api; },
    async editCommand(name, source) {
      // Normalize dashboard input before validating; mobile keyboards may add whitespace.
      name = typeof name === 'string' ? name.replace(/[\u200B-\u200D\uFEFF]/g, '').trim() : '';
      if (!/^[a-z0-9_-]{1,32}\.js$/i.test(name)) throw new Error('Invalid command filename. Use a name like nm.js (letters, numbers, _ or - only).');
      const vm = require('node:vm');
      new vm.Script(source, { filename: name });
      const target = path.resolve(cmdsDir, name);
      if (path.dirname(target) !== path.resolve(cmdsDir)) throw new Error('Invalid path');
      await fs.mkdir(path.join(config.dataDir, 'backups'), { recursive: true, mode: 0o700 });
      try {
        const old = await fs.readFile(target, 'utf8');
        await atomicWrite(path.join(config.dataDir, 'backups', `${name}.${Date.now()}.bak`), old);
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      await atomicWrite(target, source, 0o600);
      const result = runtime.refreshCommands();
      if (result.errors.some(e => e.file === name)) throw new Error('Command failed validation after save');
      return result;
    },
    async deleteCommand(name) {
      name = typeof name === 'string' ? name.trim() : '';
      if (!/^[a-z0-9_-]{1,32}\.js$/i.test(name)) throw new Error('Invalid command filename. Use a name like nm.js (letters, numbers, _ or - only).');
      const target = path.resolve(cmdsDir, name);
      if (path.dirname(target) !== path.resolve(cmdsDir)) throw new Error('Invalid path');
      await fs.unlink(target);
      return runtime.refreshCommands();
    }
  };
  return runtime;
}
module.exports = {
  createBotRuntime, describeFcaError, accountIdFromAppState, resetE2eeDeviceOnAccountChange,
  isFatalRepeatSuppression, repeatTick, isListenerKillError, mqttLivenessOf, installFcaLogBridge, noteSessionRejection
};
