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

function findInitData(html) {
  const init = extractJSON(html, 'MessengerWebInitData');
  if (init) return init;
  const fbid =
    (html.match(/"USER_ID"\s*:\s*"(\d+)"/) || [])[1] ||
    (html.match(/"actorID"\s*:\s*"(\d+)"/) || [])[1];
  const appID =
    (html.match(/"APP_ID"\s*:\s*"?(\d+)"?/) || [])[1] ||
    (html.match(/"appID"\s*:\s*(\d+)/) || [])[1];
  const cat =
    (html.match(/"crypto_auth_token"\s*:\s*{[^}]*"encrypted_serialized_cat"\s*:\s*"([^"]+)"/) || [])[1] ||
    (html.match(/"encrypted_serialized_cat"\s*:\s*"([^"]+)"/) || [])[1];
  if (!fbid && !cat) return null;
  return {
    fbid: fbid ? Number(fbid) : null,
    appID: appID ? Number(appID) : null,
    cryptoAuthToken: cat ? { encryptedSerializedCat: cat } : null,
  };
}

async function login(opts = {}) {
  const jar = cookies.parse(opts.cookies);
  cookies.validate(jar);
  const product = opts.product || 'messenger';
  const ep = endpointsFor(product);
  const userAgent = opts.userAgent || DEFAULT_UA;

  // PATCH (VORTEX): the init-data payload is not always served on messenger.com
  // for facebook.com sessions, so try the other hosts before giving up.
  const bases = [...new Set(['https://www.facebook.com', ep.base, 'https://web.facebook.com', 'https://m.facebook.com'])];
  let init = null;
  const attempted = [];
  for (const base of bases) {
    const res = await fetch(base + '/', {
      redirect: 'follow',
      headers: { ...BROWSER_HEADERS, 'User-Agent': userAgent, cookie: cookies.header(jar) },
    });
    attempted.push(base + ' -> HTTP ' + res.status);
    if (res.status >= 400) continue;
    const html = await res.text();
    init = findInitData(html);
    if (init) break;
  }
  if (!init) {
    throw new Error('login: could not locate init data (cookies invalid or layout changed). tried: ' + attempted.join(', '));
  }

  const fbid = init.fbid || Number(cookies.userId(jar));
  const cat =
    (init.cryptoAuthToken && (init.cryptoAuthToken.encryptedSerializedCat || init.cryptoAuthToken.encrypted_serialized_cat)) || null;
  if (!fbid) throw new Error('login: no fbid');

  const session = {
    product,
    fbid: Number(fbid),
    appId: init.appID || null,
    cat,
    catExpiration: (init.cryptoAuthToken && init.cryptoAuthToken.expirationTimeInSeconds) || 0,
    cookies: jar,
    userAgent,
  };
  if (!session.cat) await refreshCAT(session);
  return session;
}

async function refreshCAT(session) {
  const ep = endpointsFor(session.product);
  const res = await fetch(ep.graphql, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Origin: 'https://www.messenger.com',
      Referer: 'https://www.messenger.com/',
      'User-Agent': session.userAgent,
      cookie: cookies.header(session.cookies),
    },
    body: new URLSearchParams({ fb_api_req_friendly_name: 'MAWCatQuery', variables: '{}', doc_id: '0' }).toString(),
  });
  const body = await res.text();
  const m = body.match(/"encrypted_serialized_cat"\s*:\s*"([^"]+)"/);
  if (!m) throw new Error('refreshCAT: no CAT in response');
  session.cat = m[1];
  const exp = body.match(/"expiration_time_in_seconds"\s*:\s*(\d+)/);
  if (exp) session.catExpiration = Number(exp[1]);
  return session.cat;
}

module.exports = { login, refreshCAT, DEFAULT_UA, BROWSER_HEADERS };
