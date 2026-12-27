'use strict';

/**
 * MemberGuard — keeps selected accounts inside a group chat.
 *
 * When a locked member leaves (or is removed) Facebook delivers a
 * `log:unsubscribe` event over MQTT. The guard reacts on that event with no
 * queuing, no typing delay and no message pacing, then calls
 * `addUserToGroup` immediately and retries with a short backoff.
 *
 * Safety rails exist because repeated forced adds are exactly the pattern
 * Facebook treats as abusive: a per-target cooldown, an hourly cap per thread
 * and a circuit breaker that pauses the guard after repeated failures.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_RETRY_DELAYS_MS = [0, 700, 2000, 5000];
const MIN_REACTION_INTERVAL_MS = 15 * 1000;
const MAX_READDS_PER_HOUR = 6;
const CIRCUIT_FAILURE_LIMIT = 3;
const CIRCUIT_PAUSE_MS = 10 * 60 * 1000;
const ADD_TIMEOUT_MS = 15000;

function normalizeUid(value) {
  const text = String(value ?? '').trim();
  return /^\d{5,20}$/.test(text) ? text : '';
}

/**
 * Accepts a raw numeric ID or a Facebook profile reference and returns
 * `{ uid }`, `{ username }` or `{ error }`.
 */
function parseProfileReference(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return { error: 'empty' };
  const numeric = normalizeUid(raw);
  if (numeric) return { uid: numeric };
  if (/^\d{1,4}$/.test(raw)) return { error: 'numeric-too-short' };

  let candidate = raw;
  if (!/^https?:\/\//i.test(candidate) && /(facebook\.com|fb\.com|fb\.me|m\.me)/i.test(candidate)) {
    candidate = 'https://' + candidate.replace(/^\/+/, '');
  }
  if (/^https?:\/\//i.test(candidate)) {
    let url;
    try { url = new URL(candidate); } catch { return { error: 'invalid-url' }; }
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (!['facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.com', 'fb.me', 'm.me', 'messenger.com'].includes(host)) {
      return { error: 'unsupported-host' };
    }
    const idParam = url.searchParams.get('id');
    if (idParam && normalizeUid(idParam)) return { uid: normalizeUid(idParam) };
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] === 'profile.php' && idParam) {
      return normalizeUid(idParam) ? { uid: normalizeUid(idParam) } : { error: 'invalid-id' };
    }
    const skip = new Set(['p', 'people', 'groups', 'watch', 'reel', 'story.php', 'permalink.php', 'share']);
    const username = segments.find(segment => !skip.has(segment.toLowerCase()) && /^[A-Za-z0-9._-]{3,64}$/.test(segment));
    if (username && !/^\d+$/.test(username)) return { username: username.toLowerCase() };
    if (username && normalizeUid(username)) return { uid: normalizeUid(username) };
    return { error: 'no-profile-in-url' };
  }
  if (/^[A-Za-z0-9._-]{3,64}$/.test(raw)) return { username: raw.toLowerCase() };
  return { error: 'unrecognised' };
}

function defaultAddUser(api, uid, threadID) {
  return new Promise((resolve, reject) => {
    if (!api || typeof api.addUserToGroup !== 'function') {
      reject(new Error('addUserToGroup is unavailable in this FCA build'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(new Error('addUserToGroup timed out')), ADD_TIMEOUT_MS);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(result ?? null);
    }
    try {
      api.addUserToGroup(uid, threadID, (error, result) => (error ? finish(error) : finish(null, result)));
    } catch (error) {
      finish(error);
    }
  });
}

class MemberGuard {
  constructor({
    dataDir,
    logger = console,
    now = () => Date.now(),
    sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms)),
    addUserFn = defaultAddUser,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    minReactionIntervalMs = MIN_REACTION_INTERVAL_MS,
    maxReaddsPerHour = MAX_READDS_PER_HOUR
  } = {}) {
    this.dataDir = dataDir || path.join(process.cwd(), 'data');
    this.file = path.join(this.dataDir, 'member-guard.json');
    this.logger = logger;
    this.now = now;
    this.sleepFn = sleepFn;
    this.addUserFn = addUserFn;
    this.retryDelaysMs = retryDelaysMs;
    this.minReactionIntervalMs = minReactionIntervalMs;
    this.maxReaddsPerHour = maxReaddsPerHour;
    this.state = { version: 1, threads: {}, circuit: { failures: 0, openedAt: 0 }, debug: false };
    this.lastReport = null;
    this.totalReadds = 0;
    this.traceFile = path.join(this.dataDir, 'member-guard-events.log');
  }

  init() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.threads && typeof parsed.threads === 'object') {
        this.state.threads = parsed.threads;
      }
      if (typeof parsed?.debug === 'boolean') this.state.debug = parsed.debug;
      if (parsed?.circuit && typeof parsed.circuit === 'object') {
        this.state.circuit = { failures: Number(parsed.circuit.failures) || 0, openedAt: Number(parsed.circuit.openedAt) || 0 };
      }
      this.totalReadds = Number(parsed?.totalReadds) || 0;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return this;
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const tmp = this.file + '.' + process.pid + '.' + Date.now() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ ...this.state, totalReadds: this.totalReadds }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.logger.warn?.('MEMBER_GUARD_SAVE_FAILED', { error: String(error?.message || error).slice(0, 160) });
    }
  }

  threadEntry(threadID, create = false) {
    const key = String(threadID ?? '');
    if (!key) return null;
    if (!this.state.threads[key]) {
      if (!create) return null;
      this.state.threads[key] = { targets: {}, readds: [] };
    }
    const entry = this.state.threads[key];
    if (!entry.targets || typeof entry.targets !== 'object') entry.targets = {};
    if (!Array.isArray(entry.readds)) entry.readds = [];
    return entry;
  }

  appendTrace(entry) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const line = JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry }) + '\n';
      fs.appendFileSync(this.traceFile, line, { mode: 0o600 });
      // keep the trace bounded
      const raw = fs.readFileSync(this.traceFile, 'utf8');
      const lines = raw.trimEnd().split('\n');
      if (lines.length > 200) {
        fs.writeFileSync(this.traceFile, lines.slice(-200).join('\n') + '\n', { mode: 0o600 });
      }
    } catch { /* tracing must never break the guard */ }
  }

  lock(threadID, uid, { name = '', addedBy = '', once = false } = {}) {
    const target = normalizeUid(uid);
    if (!target) throw new Error('Invalid user ID.');
    const entry = this.threadEntry(threadID, true);
    const existing = entry.targets[target];
    entry.targets[target] = {
      uid: target,
      name: String(name || existing?.name || '').slice(0, 80),
      addedBy: String(addedBy || existing?.addedBy || '').slice(0, 40),
      addedAt: existing?.addedAt || new Date(this.now()).toISOString(),
      readds: Number(existing?.readds) || 0,
      lastReaddAt: Number(existing?.lastReaddAt) || 0,
      // One-shot entries are forgotten the moment they are used: the bot reports
      // the add and drops the account from the lock list by itself.
      once: once === true
    };
    this.save();
    return entry.targets[target];
  }

  unlock(threadID, uid) {
    const target = normalizeUid(uid);
    const entry = this.threadEntry(threadID);
    if (!entry || !target || !entry.targets[target]) return null;
    delete entry.targets[target];
    this.save();
    return target;
  }

  setMode(threadID, mode) {
    const entry = this.threadEntry(threadID, true);
    entry.mode = mode === 'any' ? 'any' : 'target';
    this.save();
    return entry.mode;
  }

  getMode(threadID) {
    const entry = this.threadEntry(threadID);
    return entry?.mode === 'any' ? 'any' : 'target';
  }

  clearThread(threadID) {
    const entry = this.threadEntry(threadID);
    if (!entry) return 0;
    const count = Object.keys(entry.targets).length;
    delete this.state.threads[String(threadID)];
    this.save();
    return count;
  }

  listLocked(threadID) {
    const entry = this.threadEntry(threadID);
    return entry ? Object.values(entry.targets) : [];
  }

  isLocked(threadID, uid) {
    const target = normalizeUid(uid);
    if (!target) return false;
    return !!this.threadEntry(threadID)?.targets?.[target];
  }

  circuitOpen() {
    const { failures, openedAt } = this.state.circuit;
    if (failures < CIRCUIT_FAILURE_LIMIT) return false;
    return this.now() - openedAt < CIRCUIT_PAUSE_MS;
  }

  noteSuccess() {
    this.state.circuit = { failures: 0, openedAt: 0 };
  }

  noteFailure() {
    const failures = (this.state.circuit.failures || 0) + 1;
    this.state.circuit = {
      failures,
      openedAt: failures >= CIRCUIT_FAILURE_LIMIT ? this.now() : this.state.circuit.openedAt || 0
    };
  }

  hourlyReaddCount(entry) {
    const cutoff = this.now() - 60 * 60 * 1000;
    entry.readds = entry.readds.filter(value => Number(value) >= cutoff);
    return entry.readds.length;
  }

  /**
   * Reacts to a `log:unsubscribe` event. Returns a small report so callers can
   * log/notify without awaiting anything on the hot path.
   */
  /**
   * Reacts to a `log:unsubscribe` event.
   *
   * Two modes per thread:
   *  - 'target' (default): if the member who left is the locked one, re-add him.
   *  - 'any': as soon as anybody leaves the group, add the locked member(s) that
   *    are not currently participants, no matter who left. This is the "refill
   *    the empty slot with the account from the link" behaviour.
   */
  async handleUnsubscribe({ api, threadID, uid, selfUid = '', receivedAt = this.now(), getParticipants = null, participantIDs = null } = {}) {
    const target = normalizeUid(uid);
    const key = String(threadID ?? '');
    if (!target || !key) return { acted: false, reason: 'invalid-event' };
    if (selfUid && target === String(selfUid)) {
      this.logger.warn?.('MEMBER_GUARD_SELF_REMOVED', { threadID: key });
      this.appendTrace({ outcome: 'skipped', reason: 'bot-removed', threadID: key, uid: target });
      return { acted: false, reason: 'bot-removed' };
    }
    const entry = this.threadEntry(key);
    if (!entry) {
      this.appendTrace({ outcome: 'skipped', reason: 'not-locked', threadID: key, uid: target });
      return { acted: false, reason: 'not-locked' };
    }
    const mode = entry.mode === 'any' ? 'any' : 'target';
    const self = String(selfUid || '');
    const locked = Object.values(entry.targets).filter(record => record.uid !== self);
    if (!locked.length) {
      this.appendTrace({ outcome: 'skipped', reason: 'not-locked', threadID: key, uid: target });
      return { acted: false, reason: 'not-locked' };
    }

    let candidates;
    if (mode === 'target') {
      candidates = locked.filter(record => record.uid === target);
      if (!candidates.length) {
        this.appendTrace({ outcome: 'skipped', reason: 'not-locked', threadID: key, uid: target });
        return { acted: false, reason: 'not-locked' };
      }
    } else {
      // Fill mode: the account from the link is added whenever a slot frees up.
      // The unsubscribe payload already ships the member list, so the fast path
      // never performs a network call before the add: reaction stays ~0 ms.
      let participants = Array.isArray(participantIDs) ? participantIDs.map(String) : null;
      if (!participants && typeof getParticipants === 'function') {
        try { participants = await getParticipants(key); } catch { participants = null; }
      }
      candidates = locked.filter(record => {
        if (record.uid === target) return true;            // the leaver is definitely out
        if (!Array.isArray(participants)) return true;      // unknown -> attempt anyway
        return !participants.includes(record.uid);          // add only if not already inside
      });
      if (!candidates.length) {
        this.appendTrace({ outcome: 'skipped', reason: 'already-inside', threadID: key, uid: target });
        return { acted: false, reason: 'already-inside' };
      }
    }

    if (this.circuitOpen()) {
      this.appendTrace({ outcome: 'skipped', reason: 'circuit-open', threadID: key, uid: target });
      return { acted: false, reason: 'circuit-open' };
    }

    const results = [];
    const consumed = [];
    let anySuccess = false;
    let firstError = '';
    let maxAttempts = 0;
    let firstReaction = null;

    for (const record of candidates) {
      if (record.lastReaddAt && this.now() - record.lastReaddAt < this.minReactionIntervalMs) {
        results.push({ uid: record.uid, ok: false, reason: 'cooldown', attempts: 0 });
        continue;
      }
      if (this.hourlyReaddCount(entry) >= this.maxReaddsPerHour) {
        this.logger.warn?.('MEMBER_GUARD_HOURLY_CAP', { threadID: key, uid: record.uid });
        results.push({ uid: record.uid, ok: false, reason: 'hourly-cap', attempts: 0 });
        continue;
      }

      let attempts = 0;
      let lastError = null;
      let reactionMs = null;
      let ok = false;

      for (const delay of this.retryDelaysMs) {
        if (delay > 0) await this.sleepFn(delay);
        attempts += 1;
        if (reactionMs === null) reactionMs = Math.max(0, this.now() - receivedAt);
        try {
          await this.addUserFn(api, record.uid, key);
          ok = true;
          break;
        } catch (error) {
          lastError = error;
          this.logger.warn?.('MEMBER_GUARD_READD_ATTEMPT_FAILED', {
            threadID: key, uid: record.uid, attempt: attempts,
            error: String(error?.message || error).slice(0, 160)
          });
        }
      }

      if (firstReaction === null) firstReaction = reactionMs;
      maxAttempts = Math.max(maxAttempts, attempts);

      if (ok) {
        anySuccess = true;
        record.readds = (Number(record.readds) || 0) + 1;
        record.lastReaddAt = this.now();
        entry.readds.push(record.lastReaddAt);
        this.totalReadds += 1;
        this.noteSuccess();
        let forgotten = false;
        if (record.once) {
          delete entry.targets[record.uid];
          forgotten = true;
          consumed.push(record.uid);
        }
        results.push({ uid: record.uid, ok: true, attempts, reactionMs, forgotten });
        this.logger.info?.('MEMBER_GUARD_READD', { threadID: key, uid: record.uid, attempts, reactionMs, mode });
        this.appendTrace({ outcome: 'readded', threadID: key, uid: record.uid, attempts, reactionMs, mode });
      } else {
        record.lastReaddAt = this.now();
        this.noteFailure();
        const message = String(lastError?.message || lastError || 'unknown error').slice(0, 160);
        if (!firstError) firstError = message;
        results.push({ uid: record.uid, ok: false, attempts, reactionMs, error: message });
        this.logger.error?.('MEMBER_GUARD_READD_FAILED', { threadID: key, uid: record.uid, attempts, reactionMs, error: message, mode });
        this.appendTrace({ outcome: 'failed', threadID: key, uid: record.uid, attempts, reactionMs, error: message, mode });
      }
    }

    this.save();

    const attempted = results.some(item => item.attempts > 0);
    if (!attempted) {
      const reason = results[0]?.reason || 'skipped';
      this.appendTrace({ outcome: 'skipped', reason, threadID: key, uid: target });
      return { acted: false, reason };
    }

    const report = {
      acted: true,
      ok: anySuccess,
      mode,
      leftUid: target,
      uid: (results.find(item => item.ok) || results[0]).uid,
      attempts: maxAttempts,
      reactionMs: firstReaction ?? Math.max(0, this.now() - receivedAt),
      totalMs: Math.max(0, this.now() - receivedAt),
      threadID: key,
      results,
      consumed,
      error: firstError
    };
    this.lastReport = report;
    return report;
  }

  setDebug(value) {
    this.state.debug = !!value;
    this.save();
    return this.state.debug;
  }

  snapshot() {
    const threads = Object.entries(this.state.threads || {}).map(([threadID, entry]) => {
      const locks = Object.values(entry.targets || {}).map(record => ({
        uid: record.uid,
        name: record.name || '',
        once: record.once === true,
        readds: Number(record.readds) || 0,
        addedAt: record.addedAt || null,
        lastReaddAt: Number(record.lastReaddAt) || 0
      }));
      return {
        threadID,
        mode: entry.mode === 'any' ? 'any' : 'target',
        locks,
        readdsLastHour: this.hourlyReaddCount(entry)
      };
    }).sort((a, b) => b.locks.length - a.locks.length);
    return {
      threads,
      status: this.status(),
      limits: {
        cooldownMs: this.minReactionIntervalMs,
        maxReaddsPerHour: this.maxReaddsPerHour,
        retryDelaysMs: this.retryDelaysMs
      }
    };
  }

  status() {
    const threads = Object.keys(this.state.threads).length;
    const locks = Object.values(this.state.threads)
      .reduce((sum, entry) => sum + Object.keys(entry.targets || {}).length, 0);
    return {
      threads,
      locks,
      totalReadds: this.totalReadds,
      circuitOpen: this.circuitOpen(),
      failures: this.state.circuit.failures || 0,
      lastReport: this.lastReport,
      debug: !!this.state.debug,
      traceFile: this.traceFile
    };
  }
}

module.exports = {
  MemberGuard,
  parseProfileReference,
  normalizeUid,
  defaultAddUser,
  constants: {
    DEFAULT_RETRY_DELAYS_MS,
    MIN_REACTION_INTERVAL_MS,
    MAX_READDS_PER_HOUR,
    CIRCUIT_FAILURE_LIMIT,
    CIRCUIT_PAUSE_MS
  }
};
