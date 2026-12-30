'use strict';

/**
 * DNS rescue for hosts that cannot resolve Meta's chat domains.
 *
 * Some Node hosts answer `getaddrinfo ENOTFOUND web.whatsapp.net` while normal
 * HTTPS to facebook.com works. Instead of asking the user to change hosting, we
 * patch Node's resolver: try the system resolver first, and when it fails fall
 * back to DNS-over-HTTPS against Cloudflare/Google — addressed by raw IP, so no
 * DNS is needed to reach the resolver itself.
 */

const dns = require('node:dns');
const https = require('node:https');

const DOH_PROVIDERS = [
  {
    name: 'cloudflare',
    ip: '1.1.1.1',
    path: (name) => 'https://1.1.1.1/dns-query?name=' + encodeURIComponent(name) + '&type=A',
    parse: (json) => (json.Answer || []).find((answer) => answer.type === 1)?.data || null
  },
  {
    name: 'google',
    ip: '8.8.8.8',
    path: (name) => 'https://8.8.8.8/resolve?name=' + encodeURIComponent(name) + '&type=A',
    parse: (json) => (json.Answer || []).find((answer) => answer.type === 1)?.data || null
  }
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const originals = {};
const cache = new Map();
const stats = { system: 0, doh: 0, failed: 0, lastDohHosts: [] };

function requestJson(provider, hostname, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: provider.ip,
        servername: provider.ip,
        port: 443,
        path: provider.path(hostname),
        method: 'GET',
        headers: { accept: 'application/dns-json', 'user-agent': 'vortex-bot' },
        timeout: timeoutMs
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
          if (body.length > 65536) request.destroy(new Error('DoH response too large'));
        });
        response.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(new Error(provider.name + ' DoH: bad JSON'));
          }
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error(provider.name + ' DoH: timeout')));
    request.on('error', reject);
    request.end();
  });
}

async function resolveViaDoh(hostname, { request = requestJson, providers = DOH_PROVIDERS } = {}) {
  if (!hostname || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) {
    return { address: hostname, family: 4, provider: 'literal' };
  }
  for (const provider of providers) {
    try {
      const json = await request(provider, hostname);
      const address = provider.parse(json);
      if (address) return { address, family: 4, provider: provider.name };
    } catch {
      /* try the next provider */
    }
  }
  return null;
}

function remember(hostname, result) {
  cache.set(hostname, { ...result, at: Date.now() });
  stats.lastDohHosts = [hostname, ...stats.lastDohHosts.filter((host) => host !== hostname)].slice(0, 5);
  stats.doh += 1;
}

function freshFromCache(hostname) {
  const hit = cache.get(hostname);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit;
  return null;
}

/**
 * Replace dns.lookup / dns.promises.lookup with a resolver that falls back to DoH.
 * Safe to call twice.
 */
function installDnsFallback({ logger = null, request = requestJson } = {}) {
  if (dns.__vortexDohInstalled) return stats;
  const systemLookup = dns.lookup;
  const systemPromisesLookup = dns.promises.lookup;
  originals.lookup = systemLookup;
  originals.promisesLookup = systemPromisesLookup;

  const lookupWithFallback = (hostname, options, callback) => {
    const opts = typeof options === 'function' ? {} : options || {};
    const done = typeof options === 'function' ? options : callback;
    const cached = !opts.all ? freshFromCache(hostname) : null;
    if (cached) return process.nextTick(() => done(null, cached.address, cached.family));

    systemLookup.call(dns, hostname, opts, (error, address, family) => {
      if (!error && address) {
        stats.system += 1;
        return done(null, address, family);
      }
      const host = hostname;
      resolveViaDoh(host, { request })
        .then((result) => {
          if (!result) {
            stats.failed += 1;
            return done(error || new Error('ENOTFOUND ' + host));
          }
          remember(host, result);
          if (logger && typeof logger.warn === 'function') {
            logger.warn('DNS_FALLBACK', { host, ip: result.address, provider: result.provider });
          }
          if (opts.all) return done(null, [{ address: result.address, family: result.family }]);
          return done(null, result.address, result.family);
        })
        .catch(() => {
          stats.failed += 1;
          done(error || new Error('ENOTFOUND ' + host));
        });
    });
  };

  dns.lookup = lookupWithFallback;
  dns.promises.lookup = async (hostname, options = {}) => {
    const cached = !options.all ? freshFromCache(hostname) : null;
    if (cached) return { address: cached.address, family: cached.family };
    try {
      return await systemPromisesLookup.call(dns.promises, hostname, options);
    } catch (error) {
      const result = await resolveViaDoh(hostname, { request });
      if (!result) throw error;
      remember(hostname, result);
      return options.all ? [{ address: result.address, family: result.family }] : { address: result.address, family: result.family };
    }
  };

  dns.__vortexDohInstalled = true;
  return stats;
}

function resetDnsFallback() {
  if (!dns.__vortexDohInstalled) return;
  if (originals.lookup) dns.lookup = originals.lookup;
  if (originals.promisesLookup) dns.promises.lookup = originals.promisesLookup;
  delete dns.__vortexDohInstalled;
  cache.clear();
}

module.exports = { installDnsFallback, resolveViaDoh, resetDnsFallback, DOH_PROVIDERS, stats, cache };
