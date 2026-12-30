'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dns = require('node:dns');
const { installDnsFallback, resolveViaDoh, resetDnsFallback, cache } = require('./dnsFallback');

function fakeRequest(map) {
  const calls = [];
  const request = async (provider, hostname) => {
    calls.push(provider.name + ':' + hostname);
    const answer = map[provider.name];
    if (!answer) throw new Error('blocked');
    return { Answer: [{ type: 1, data: answer }] };
  };
  request.calls = calls;
  return request;
}

test('DoH lookup answers when the system resolver fails', async () => {
  resetDnsFallback();
  const request = fakeRequest({ cloudflare: '57.144.27.134' });
  const realLookup = dns.lookup;
  dns.lookup = (host, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    done(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
  };
  installDnsFallback({ request });
  const address = await new Promise((resolve, reject) =>
    dns.lookup('web-chat-e2ee.facebook.com', {}, (error, addr) => (error ? reject(error) : resolve(addr)))
  );
  assert.strictEqual(address, '57.144.27.134');
  assert.deepStrictEqual(request.calls, ['cloudflare:web-chat-e2ee.facebook.com']);
  resetDnsFallback();
  dns.lookup = realLookup;
});

test('the second provider is tried when the first one is blocked', async () => {
  const request = fakeRequest({ google: '57.144.26.141' });
  const result = await resolveViaDoh('reg-e2ee.facebook.com', { request });
  assert.deepStrictEqual(result, { address: '57.144.26.141', family: 4, provider: 'google' });
  assert.deepStrictEqual(request.calls, ['cloudflare:reg-e2ee.facebook.com', 'google:reg-e2ee.facebook.com']);
});

test('IP literals are never sent to a resolver and failures return null', async () => {
  const request = fakeRequest({});
  assert.strictEqual((await resolveViaDoh('1.1.1.1', { request })).provider, 'literal');
  assert.strictEqual(await resolveViaDoh('nope.invalid', { request }), null);
  assert.deepStrictEqual(request.calls, ['cloudflare:nope.invalid', 'google:nope.invalid']);
});

test('the original error is reported when every resolver fails', async () => {
  resetDnsFallback();
  const realLookup = dns.lookup;
  dns.lookup = (host, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    done(Object.assign(new Error('getaddrinfo ENOTFOUND web.whatsapp.net'), { code: 'ENOTFOUND' }));
  };
  installDnsFallback({ request: fakeRequest({}) });
  await assert.rejects(
    new Promise((resolve, reject) => dns.lookup('web.whatsapp.net', {}, (error) => (error ? reject(error) : resolve()))),
    /ENOTFOUND/
  );
  resetDnsFallback();
  dns.lookup = realLookup;
  cache.clear();
});
