'use strict';

/**
 * Session forensics.
 *
 * When Facebook stops accepting an AppState the bot only sees a logged-out HTML
 * page ("USER_ID=0 ... session is dead") and an error 1357001 on the next
 * GraphQL call. Nothing in the logs said *what* the bot had presented at that
 * moment, so a revoked session and a locally corrupted cookie file looked
 * identical. This module records a shape-only fingerprint (names + expiry, never
 * values) so the next rejection is explainable.
 */

const REQUIRED_COOKIES = ['c_user', 'xs'];
const USEFUL_COOKIES = ['datr', 'fr', 'sb', 'presence', 'wd'];

function cookieEntries(appState) {
  return (Array.isArray(appState) ? appState : []).filter(entry => entry && entry.key);
}

function daysUntil(expires, now) {
  const seconds = Number(expires);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(((seconds * 1000) - now) / 86400000);
}

/**
 * @returns {{cookies:number, names:string[], missing:string[], hasXs:boolean,
 *   hasCUser:boolean, sessionDaysLeft:number|null, earliestExpiryDays:number|null,
 *   userId:string, usable:boolean, fingerprint:string}}
 */
function fingerprintAppState(appState, { now = Date.now() } = {}) {
  const entries = cookieEntries(appState);
  const names = entries.map(entry => String(entry.key));
  const lower = names.map(name => name.toLowerCase());
  const byKey = new Map();
  for (const entry of entries) byKey.set(String(entry.key).toLowerCase(), entry);

  const has = key => lower.includes(key);
  const missing = REQUIRED_COOKIES.filter(key => !has(key));
  const xs = byKey.get('xs');
  const sessionDaysLeft = xs ? daysUntil(xs.expires, now) : null;
  const expiries = entries
    .map(entry => (Number(entry.expires) > 0 ? Number(entry.expires) * 1000 : null))
    .filter(value => value !== null);
  const earliestExpiryDays = expiries.length ? Math.round((Math.min(...expiries) - now) / 86400000) : null;
  const cUser = byKey.get('c_user');

  // Shape only: cookie names, their expiry buckets and the account id length.
  // No cookie value ever leaves this function.
  const fingerprint = entries
    .map(entry => `${String(entry.key).toLowerCase()}:${Number(entry.expires) > 0 ? Number(entry.expires) : 0}`)
    .sort()
    .join('|');

  return {
    cookies: entries.length,
    names: [...new Set(names)].slice(0, 40),
    missing,
    hasXs: has('xs'),
    hasCUser: has('c_user'),
    hasDatr: has('datr'),
    extras: USEFUL_COOKIES.filter(key => has(key)),
    sessionDaysLeft,
    earliestExpiryDays,
    userId: cUser && /^\d{5,40}$/.test(String(cUser.value)) ? String(cUser.value) : '',
    usable: missing.length === 0,
    fingerprint
  };
}

/**
 * fca-nx / Facebook wordings that mean "this AppState is no longer accepted",
 * as opposed to a network or rate-limit hiccup. Retrying those on a timer only
 * keeps submitting a revoked session.
 */
const REJECTION_PATTERNS = [
  /session is dead/i,
  /USER_ID=0/i,
  /login_blocked/i,
  /blocked the login/i,
  /checkpoint/i,
  /please log in|not logged in/i,
  /invalid cookie|appstate_(invalid|expired)/i
];

function looksLikeSessionRejection(text) {
  const value = String(text || '');
  if (!value) return false;
  return REJECTION_PATTERNS.some(pattern => pattern.test(value));
}

// "USER_ID=0" can still be rescued by fca-nx's cookie fallback, so it only
// raises suspicion. These wordings mean the session is finished.
const CONCLUSIVE_PATTERNS = [
  /session is dead/i,
  /login_blocked/i,
  /blocked the login/i,
  /checkpoint/i,
  /not logged in/i,
  /invalid appstate|appstate_(invalid|expired)/i
];

function isConclusiveRejection(text) {
  const value = String(text || '');
  if (!value) return false;
  return CONCLUSIVE_PATTERNS.some(pattern => pattern.test(value));
}

module.exports = { fingerprintAppState, looksLikeSessionRejection, isConclusiveRejection, REQUIRED_COOKIES };
