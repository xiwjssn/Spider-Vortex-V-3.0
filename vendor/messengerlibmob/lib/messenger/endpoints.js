'use strict';

const MESSENGER = {
  base: 'https://www.messenger.com',
  graphql: 'https://www.messenger.com/api/graphql/',
  register: 'https://v.whatsapp.net/v2/fb_register_v2',
  registerAlt: 'https://reg-e2ee.facebook.com/v2/fb_register_v2',
    // PATCH (VORTEX): web.whatsapp.net has no DNS record at all (no A, no AAAA).
  // The realtime E2EE socket is served from the web-chat-e2ee host.
  e2eeWs: 'wss://web-chat-e2ee.facebook.com/ws/chat',
};

const INSTAGRAM = {
  base: 'https://www.instagram.com',
  graphql: 'https://www.instagram.com/api/graphql/',
  register: 'https://reg-e2ee.instagram.com/v2/fb_register_v2',
    e2eeWs: 'wss://web-chat-e2ee.instagram.com/ws/chat',
};

function endpointsFor(product) {
  return product === 'instagram' ? INSTAGRAM : MESSENGER;
}

module.exports = { MESSENGER, INSTAGRAM, endpointsFor };
