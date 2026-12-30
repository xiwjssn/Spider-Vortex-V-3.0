'use strict';

const cookies = require('./cookies');
const { endpointsFor } = require('./endpoints');

const DEFAULT_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// PATCH (VORTEX): Facebook answers 400 to a bare "UA + cookie" request from a
// server IP. Sending the headers a real browser sends returns the normal page.
const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'sec-ch-ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Linux"',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache'
};

// PATCH (VORTEX): the CAT (crypto auth token) query, kept in sync with
// mautrix-meta's graphql doc table (MAWCatQuery). Without a real doc_id the
// GraphQL call always answers without a CAT.
const CAT_DOC_ID = '29559957360285299';
const CAT_GRAPHQL_HOSTS = ['https://www.facebook.com/api/graphql/', 'https://www.messenger.com/api/graphql/'];
const PAGE_PATHS = ['/messages/t/', '/messages', '/'];
const PAGE_HOSTS = ['https://www.facebook.com', 'https://www.messenger.com', 'https://web.facebook.com', 'https://m.facebook.com'];
const pageUrls = () => PAGE_HOSTS.flatMap(host => PAGE_PATHS.map(pagePath => host + pagePath));

function extractJSON(html, key) {
  const idx = html.indexOf(`"${key}"`);
  if (idx < 0) return null;
  const colon = html.indexOf(':', idx + key.length + 2);
  if (colon < 0) return null;
  let i = colon + 1;
  while (i < html.length && /\s/.test(html[i])) i++;
  if (html[i] !== '{' && html[i] !== '[') {
    const m = html.slice(i).match(/^("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?|true|false|null)/);
    return m ? JSON.parse(m[1]) : null;
  }
  const open = html[i];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(i, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function unescapeJsonString(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\\\//g, '/').replace(/\\u0025/gi, '%').replace(/\\u002F/gi, '/');
}

/**
 * Pull everything the handshake needs out of a logged-in Facebook/Messenger page.
 * PATCH (VORTEX): also returns fb_dtsg + lsd, which the CAT GraphQL call requires.
 */
// Facebook ships these either as {"Key":{...}} or as ["Key",[],{...}] inside
// the require() bundle, so look for the token shortly after the key.
function tokenNear(body, key) {
  const idx = body.indexOf('"' + key + '"');
  if (idx < 0) return null;
  const window = body.slice(idx, idx + 500);
  const match = window.match(/"token"\s*:\s*"([^"]+)"/);
  return match ? unescapeJsonString(match[1]) : null;
}

function extractInit(html) {
  const body = String(html || '');
  const init = extractJSON(body, 'MessengerWebInitData') || {};
  const fbid =
    init.USER_ID ||
    (body.match(/"USER_ID"\s*:\s*"?(\d+)"/) || [])[1] ||
    (body.match(/"actorID"\s*:\s*"?(\d+)"/) || [])[1] ||
    null;
  const appID =
    init.APP_ID ||
    (body.match(/"APP_ID"\s*:\s*"?(\d+)"?/) || [])[1] ||
    (body.match(/"appID"\s*:\s*"?(\d+)"/) || [])[1] ||
    null;
  const cat =
    unescapeJsonString((body.match(/"encrypted_serialized_cat"\s*:\s*"([^"]+)"/) || [])[1]) || null;
  const expiration = Number((body.match(/"expiration_time_in_seconds"\s*:\s*(\d+)/) || [])[1] || 0);
  const dtsg = tokenNear(body, 'DTSGInitData') || tokenNear(body, 'dtsg');
  const lsd = tokenNear(body, 'LSD') || tokenNear(body, 'lsd');
  return {
    fbid: fbid ? Number(fbid) : null,
    appID: appID ? Number(appID) : null,
    cat,
    expiration,
    dtsg,
    lsd
  };
}

// Facebook's jazoest is "2" followed by the char codes of fb_dtsg.
function jazoestOf(token) {
  if (!token) return '';
  let out = '2';
  for (const char of String(token)) out += char.charCodeAt(0);
  return out;
}

function buildCatForm({ fbid, dtsg, lsd, locale = 'en_US' }) {
  const form = new URLSearchParams();
  form.set('av', String(fbid || ''));
  form.set('__user', String(fbid || ''));
  form.set('__a', '1');
  form.set('__req', '2');
  form.set('__hs', '');
  form.set('dpr', '1');
  form.set('__ccg', 'UNKNOWN');
  form.set('__rev', '');
  form.set('__s', '');
  form.set('__hsi', '');
  form.set('__dyn', '');
  form.set('__csr', '');
  form.set('__comet_req', '');
  form.set('lsd', lsd || '');
  form.set('fb_dtsg', dtsg || '');
  form.set('jazoest', jazoestOf(dtsg));
  form.set('__spin_r', '');
  form.set('__spin_b', 'trunk');
  form.set('__spin_t', '');
  form.set('__jssesw', '1');
  form.set('fb_api_caller_class', 'RelayModern');
  form.set('fb_api_req_friendly_name', 'MAWCatQuery');
  form.set('variables', '{}');
  form.set('server_timestamps', 'true');
  form.set('doc_id', CAT_DOC_ID);
  form.set('locale', locale);
  return form;
}

function parseCatResponse(text) {
  const body = String(text || '').replace(/^\s*for\s*\(;;\);/, '');
  try {
    const parsed = JSON.parse(body);
    const token =
      parsed?.data?.secure_message_over_wa_cat_query?.encrypted_serialized_cat ||
      parsed?.data?.secure_message_over_wa_cat_query?.encryptedSerializedCat ||
      null;
    const expiration = Number(
      parsed?.data?.secure_message_over_wa_cat_query?.expiration_time_in_seconds || 0
    );
    if (token) return { cat: unescapeJsonString(token), expiration };
    const error = parsed?.errors?.[0]?.summary || parsed?.error_summary || null;
    return { cat: null, expiration: 0, error: error ? String(error).slice(0, 160) : null };
  } catch {
    const token = (body.match(/"encrypted_serialized_cat"\s*:\s*"([^"]+)"/) || [])[1] || null;
    return { cat: token ? unescapeJsonString(token) : null, expiration: 0, error: null };
  }
}

async function fetchPage(jar, userAgent) {
  const attempted = [];
  let best = null;
  for (const url of pageUrls()) {
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
      const res = await fetch(url, {
        redirect: 'follow',
        ...(controller ? { signal: controller.signal } : {}),
        headers: { ...BROWSER_HEADERS, 'User-Agent': userAgent, cookie: cookies.header(jar) }
      });
      if (timer) clearTimeout(timer);
      attempted.push(`${url.replace('https://', '')} -> HTTP ${res.status}`);
      if (res.status >= 400) continue;
      const html = await res.text();
      const init = extractInit(html);
      if (init.cat) return { init, host: url, attempted };
      if ((!best || (!best.init.dtsg && init.dtsg)) && (init.fbid || init.dtsg)) best = { init, host: url };
    } catch (error) {
      attempted.push(`${host} -> ${String(error?.message || error).slice(0, 60)}`);
    }
  }
  if (best) return { ...best, attempted };
  return { init: null, host: null, attempted };
}

async function refreshCAT(session) {
  const jar = session.cookies || {};
  const fbid = session.fbid || cookies.userId(jar);
  const dtsg = session.dtsg || null;
  const lsd = session.lsd || jar.lsd || null;
  const form = buildCatForm({ fbid, dtsg, lsd });
  const attempted = [];
  for (const url of CAT_GRAPHQL_HOSTS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...BROWSER_HEADERS,
          Accept: '*/*',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Sec-Fetch-Dest': 'empty',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://www.facebook.com',
          Referer: 'https://www.facebook.com/',
          'x-fb-friendly-name': 'MAWCatQuery',
          'x-fb-lsd': lsd || '',
          'x-csrftoken': lsd || '',
          'User-Agent': session.userAgent || DEFAULT_UA,
          cookie: cookies.header(jar)
        },
        body: form.toString()
      });
      const text = await res.text();
      const parsed = parseCatResponse(text);
      attempted.push(`${url} -> HTTP ${res.status}${parsed.error ? ' ' + parsed.error : ''}`);
      if (parsed.cat) {
        session.cat = parsed.cat;
        if (parsed.expiration) session.catExpiration = parsed.expiration;
        return session.cat;
      }
    } catch (error) {
      attempted.push(`${url} -> ${String(error?.message || error).slice(0, 60)}`);
    }
  }
  const hint = lsd ? '' : ' • لا يوجد lsd في الصفحة (الجلسة مو جلسة متصفح كاملة)';
  throw new Error('refreshCAT: no CAT in response. tried: ' + attempted.join(', ') + hint);
}

async function login(opts = {}) {
  const jar = cookies.parse(opts.cookies);
  cookies.validate(jar);
  const product = opts.product || 'messenger';
  const userAgent = opts.userAgent || DEFAULT_UA;

  // PATCH (VORTEX): start from the cookies alone. The bot's own session is the
  // most reliable CAT source, and it avoids scraping a page at all when it works.
  const session = {
    product,
    fbid: Number(cookies.userId(jar)) || null,
    appId: null,
    cat: null,
    catExpiration: 0,
    dtsg: null,
    lsd: jar.lsd || null,
    cookies: jar,
    userAgent
  };

  if (typeof opts.catProvider === 'function') {
    try {
      const provided = await opts.catProvider(session);
      if (provided) session.cat = typeof provided === 'string' ? provided : provided.cat || null;
    } catch (error) {
      session.catProviderError = String(error?.message || error).slice(0, 160);
    }
  }
  if (session.cat) return session;

  const page = await fetchPage(jar, userAgent);
  const init = page.init || {};
  session.fbid = session.fbid || init.fbid || null;
  if (!session.fbid) {
    throw new Error('login: no fbid (tried: ' + (page.attempted || []).join(', ') + ')');
  }
  session.appId = init.appID || null;
  session.cat = init.cat || null;
  session.catExpiration = init.expiration || 0;
  session.dtsg = init.dtsg || null;
  session.lsd = init.lsd || jar.lsd || null;
  if (!session.cat) await refreshCAT(session);
  return session;
}

module.exports = { login, refreshCAT, DEFAULT_UA, BROWSER_HEADERS, extractInit, buildCatForm, parseCatResponse, jazoestOf, CAT_DOC_ID, PAGE_HOSTS, pageUrls };
