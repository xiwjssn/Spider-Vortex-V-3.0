'use strict';

/**
 * Non-secret diagnostics for the E2EE handshake.
 *
 * The login step scrapes an "init data" payload from a Facebook HTML page. When
 * that fails we must know *why* without ever printing cookie values: which hosts
 * answer, what they return, and whether the payload markers are present.
 */

const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// Same set the patched login sends: without these Facebook answers 400.
const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'sec-ch-ua-platform': '"Linux"'
};

const HOSTS = [
  'https://www.facebook.com',
  'https://www.messenger.com',
  'https://web.facebook.com',
  'https://m.facebook.com'
];

const MARKERS = [
  'MessengerWebInitData',
  'crypto_auth_token',
  'encrypted_serialized_cat',
  'USER_ID',
  'actorID'
];

function cookieNames(appState) {
  if (!Array.isArray(appState)) return [];
  return appState
    .filter(entry => entry && entry.key)
    .map(entry => String(entry.key))
    .filter((name, index, list) => list.indexOf(name) === index)
    .sort();
}

function cookieHeader(appState) {
  if (!Array.isArray(appState)) return '';
  return appState
    .filter(entry => entry && entry.key && entry.value !== undefined && entry.value !== null)
    .map(entry => String(entry.key) + '=' + String(entry.value))
    .join('; ');
}

function inspect(html) {
  const body = String(html || '');
  const found = {};
  for (const marker of MARKERS) found[marker] = body.includes(marker);
  return {
    bytes: body.length,
    markers: found,
    looksLikeLogin: /name="email"|checkpoint|login_form|Log in to Facebook/i.test(body),
    initDataFound: found.MessengerWebInitData || found.encrypted_serialized_cat || found.crypto_auth_token
  };
}

async function probeHosts({ fetchImpl, appState, userAgent = DEFAULT_UA, timeoutMs = 15000 } = {}) {
  const cookie = cookieHeader(appState);
  if (!cookie) return { error: 'no cookies', hosts: [] };
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return { error: 'fetch unavailable', hosts: [] };
  const results = [];
  for (const host of HOSTS) {
    const startedAt = Date.now();
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      const response = await doFetch(host + '/', {
        redirect: 'follow',
        headers: { ...BROWSER_HEADERS, 'User-Agent': userAgent, cookie },
        ...(controller ? { signal: controller.signal } : {})
      });
      if (timer) clearTimeout(timer);
      const html = await response.text();
      results.push({ host, status: response.status, ms: Date.now() - startedAt, ...inspect(html) });
    } catch (error) {
      results.push({ host, status: 0, ms: Date.now() - startedAt, error: String(error?.message || error).slice(0, 120) });
    }
  }
  return { hosts: results };
}

function reportNamesOnly(appState) {
  const names = cookieNames(appState);
  const required = ['c_user', 'xs', 'datr', 'sb'];
  return {
    count: names.length,
    names,
    missingCommon: required.filter(name => !names.includes(name))
  };
}

module.exports = { probeHosts, inspect, cookieNames, cookieHeader, reportNamesOnly, HOSTS, MARKERS, DEFAULT_UA, BROWSER_HEADERS };
