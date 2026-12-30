'use strict';
const test = require('node:test');
const assert = require('node:assert');
const login = require('../vendor/messengerlibmob/lib/messenger/facebook-login');

const PAGE = `<html><script>
{"require":[["SiteData",[],{"server_revision":100}],["LSD",[],{"token":"AqLsdToken"}],
["DTSGInitData",[],{"token":"NAcdtsg-token","async_get_token":"x"}],
["CurrentUserInitialData",[],{"USER_ID":"61597488837753","APP_ID":"2220391788200892"}],
["MessengerWebInitData",[],{"crypto_auth_token":{"encrypted_serialized_cat":"CAT_ABC\\/def","expiration_time_in_seconds":86400}}]}
</script></html>`;

test('extractInit pulls fbid, cat, dtsg and lsd from a logged-in page', () => {
  const init = login.extractInit(PAGE);
  assert.strictEqual(init.fbid, 61597488837753);
  assert.strictEqual(init.cat, 'CAT_ABC/def');
  assert.strictEqual(init.dtsg, 'NAcdtsg-token');
  assert.strictEqual(init.lsd, 'AqLsdToken');
  assert.strictEqual(init.expiration, 86400);
});

test('extractInit returns nulls for a login page instead of throwing', () => {
  const init = login.extractInit('<form name="email">Log in to Facebook</form>');
  assert.strictEqual(init.cat, null);
  assert.strictEqual(init.fbid, null);
  assert.strictEqual(init.dtsg, null);
});

test('the CAT form carries the real doc id and a jazoest built from fb_dtsg', () => {
  const form = login.buildCatForm({ fbid: 123, dtsg: 'AB', lsd: 'L1' });
  assert.strictEqual(form.get('doc_id'), login.CAT_DOC_ID);
  assert.strictEqual(form.get('fb_api_req_friendly_name'), 'MAWCatQuery');
  assert.strictEqual(form.get('fb_api_caller_class'), 'RelayModern');
  assert.strictEqual(form.get('__jssesw'), '1');
  assert.strictEqual(form.get('__user'), '123');
  assert.strictEqual(form.get('lsd'), 'L1');
  assert.strictEqual(form.get('jazoest'), '26566');
});

test('parseCatResponse handles the anti-JS prefix, graphql errors and raw fallback', () => {
  const ok = login.parseCatResponse(
    'for (;;);' + JSON.stringify({ data: { secure_message_over_wa_cat_query: { encrypted_serialized_cat: 'CAT-1', expiration_time_in_seconds: 100 } } })
  );
  assert.deepStrictEqual(ok, { cat: 'CAT-1', expiration: 100 });

  const bad = login.parseCatResponse(JSON.stringify({ errors: [{ summary: 'Rate limit' }] }));
  assert.strictEqual(bad.cat, null);
  assert.strictEqual(bad.error, 'Rate limit');

  const raw = login.parseCatResponse('junk {"encrypted_serialized_cat":"CAT-2"}');
  assert.strictEqual(raw.cat, 'CAT-2');
});

test('login trusts the bot-session CAT provider and skips page scraping', async () => {
  const originalFetch = global.fetch;
  let fetched = 0;
  global.fetch = async () => { fetched += 1; return { status: 200, text: async () => '<html></html>' }; };
  try {
    const session = await login.login({
      cookies: 'c_user=61597488837753; xs=2',
      catProvider: async (sessionArg) => {
        assert.strictEqual(sessionArg.fbid, 61597488837753);
        return 'PROVIDER-CAT';
      }
    });
    assert.strictEqual(session.cat, 'PROVIDER-CAT');
    assert.strictEqual(fetched, 0, 'no page fetch when the bot session supplies the CAT');
  } finally {
    global.fetch = originalFetch;
  }
});

test('login falls back to the page when the provider returns nothing', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    status: 200,
    text: async () => '["LSD",[],{"token":"L"}],["DTSGInitData",[],{"token":"D"}],{"encrypted_serialized_cat":"PAGE-CAT"}'
  });
  try {
    const session = await login.login({
      cookies: 'c_user=61597488837753; xs=2',
      catProvider: async () => null
    });
    assert.strictEqual(session.cat, 'PAGE-CAT');
    assert.strictEqual(session.dtsg, 'D');
  } finally {
    global.fetch = originalFetch;
  }
});
