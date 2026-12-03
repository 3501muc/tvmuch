// Web Push to the owner's devices (iPhone Home Screen app, desktop browsers).
// VAPID keys are generated on first start and kept in the database, so there is nothing to configure.
import webpush from 'web-push';
import * as db from './db.js';
import { HttpError, readJson, sendJson } from './http-util.js';

// Only real push services: the server POSTs to whatever endpoint a subscription names.
const PUSH_HOSTS = ['.push.apple.com', 'fcm.googleapis.com', '.push.services.mozilla.com', '.notify.windows.com'];
const isPushEndpoint = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && PUSH_HOSTS.some((h) => url.hostname === h.replace(/^\./, '') || url.hostname.endsWith(h));
  } catch {
    return false;
  }
};

export async function createPush({ owner, subject }) {
  let keys = await db.getSetting('vapid');
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    await db.setSetting('vapid', keys);
    console.log('[push] generated VAPID keys');
  }
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);

  // Returns how many devices accepted the message. Expired subscriptions are removed.
  async function sendAll(payload) {
    const subs = await db.listPushSubscriptions();
    let sent = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 3600, urgency: 'high' },
        );
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await db.deletePushSubscription(s.endpoint);
          console.log(`[push] removed expired subscription (${s.label || 'device'})`);
        } else {
          console.error(`[push] send to ${s.label || 'device'} failed:`, err.statusCode ?? err.message, err.body ?? '');
        }
      }
    }));
    return { devices: subs.length, sent };
  }

  return {
    sendAll,

    // GET /api/push/key (public), GET /api/push/devices, POST /api/push/subscribe|unsubscribe|test
    async handle(req, res, pathname) {
      if (pathname === '/api/push/key' && req.method === 'GET') {
        return sendJson(res, 200, { publicKey: keys.publicKey, enabled: owner.enabled });
      }
      owner.require(req);

      if (pathname === '/api/push/devices' && req.method === 'GET') {
        const subs = await db.listPushSubscriptions();
        return sendJson(res, 200, subs.map((s) => ({ label: s.label, created_at: s.created_at })));
      }
      if (pathname === '/api/push/subscribe' && req.method === 'POST') {
        const { subscription: sub, label } = await readJson(req);
        const p256dh = sub?.keys?.p256dh;
        const auth = sub?.keys?.auth;
        if (!isPushEndpoint(sub?.endpoint)) throw new HttpError(400, 'endpoint is not a known push service');
        if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) {
          throw new HttpError(400, 'invalid subscription keys');
        }
        await db.upsertPushSubscription({
          endpoint: sub.endpoint, p256dh, auth, label: typeof label === 'string' ? label.slice(0, 60) : '',
        });
        return sendJson(res, 201, { ok: true });
      }
      if (pathname === '/api/push/unsubscribe' && req.method === 'POST') {
        const { endpoint } = await readJson(req);
        return sendJson(res, 200, { removed: typeof endpoint === 'string' && await db.deletePushSubscription(endpoint) });
      }
      if (pathname === '/api/push/test' && req.method === 'POST') {
        const result = await sendAll({ title: 'Tes notifikasi', body: 'Notifikasi terminal berjalan.', url: '/', tag: 'test' });
        return sendJson(res, 200, result);
      }
      throw new HttpError(405, 'method not allowed');
    },
  };
}
