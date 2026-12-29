'use strict';
/**
 * Web Push: a notification on the butcher's phone for every new order, even
 * when the panel is closed (public/sw.js shows it).
 *
 * - The VAPID key pair identifies this server to the push services. It is made
 *   once and kept in shop_settings, unless VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY
 *   are set.
 * - A device subscribes from the butcher panel; its endpoint must belong to a
 *   known browser push service, so a stolen staff login cannot make this server
 *   send requests to arbitrary addresses.
 * - Messages are encrypted to the device's keys; only the device can read them.
 *   Dead subscriptions (404/410 from the push service) are deleted.
 */
const webpush = require('web-push');
const { badRequest } = require('../lib/errors');

/** Hosts of the browser push services (Chrome/Android, Firefox, Safari/iOS, Edge). */
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const MAX_FAILURES = 10;

const PAYMENT_TEXT = { online: 'Paid online', cod: 'Cash on delivery', upi_on_delivery: 'UPI on delivery' };
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

function allowedEndpoint(value) {
  if (typeof value !== 'string' || value.length > 1000) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Validates the browser's PushSubscription JSON: { endpoint, keys: { p256dh, auth } }. */
function validateSubscription(body) {
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  if (!allowedEndpoint(endpoint)) throw badRequest('This browser\'s push service is not supported.');
  if (typeof p256dh !== 'string' || p256dh.length < 40 || p256dh.length > 200 || !B64URL.test(p256dh)) throw badRequest('Invalid push subscription.');
  if (typeof auth !== 'string' || auth.length < 10 || auth.length > 100 || !B64URL.test(auth)) throw badRequest('Invalid push subscription.');
  return { endpoint, p256dh, auth };
}

function createPushService(db, config, logger, { sender = webpush } = {}) {
  const stmt = {
    setting: db.prepare('SELECT value FROM shop_settings WHERE key = ?').pluck(),
    saveSetting: db.prepare(`
      INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO NOTHING`),
    upsert: db.prepare(`
      INSERT INTO push_subscriptions (role, endpoint, p256dh, auth, user_agent, created_at, updated_at)
      VALUES (@role, @endpoint, @p256dh, @auth, @userAgent, @now, @now)
      ON CONFLICT (endpoint) DO UPDATE SET role = @role, p256dh = @p256dh, auth = @auth,
             user_agent = @userAgent, updated_at = @now, failures = 0`),
    remove: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?'),
    forRole: db.prepare('SELECT * FROM push_subscriptions WHERE role = ?'),
    countForRole: db.prepare('SELECT COUNT(*) FROM push_subscriptions WHERE role = ?').pluck(),
    ok: db.prepare('UPDATE push_subscriptions SET last_success_at = ?, failures = 0 WHERE id = ?'),
    failed: db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?'),
    dropFailing: db.prepare('DELETE FROM push_subscriptions WHERE id = ? AND failures >= ?'),
    newOrder: db.prepare(`
      SELECT o.id, o.order_number, o.customer_name, o.total_paise, o.payment_method, o.notes,
             (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS item_count
        FROM orders o WHERE o.id = ?`),
  };

  let keys = null;
  function vapidKeys() {
    if (keys) return keys;
    if (config.vapidPublicKey) {
      keys = { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey };
      return keys;
    }
    let publicKey = stmt.setting.get('vapid_public_key');
    let privateKey = stmt.setting.get('vapid_private_key');
    if (!publicKey || !privateKey) {
      const made = sender.generateVAPIDKeys();
      db.transaction(() => {
        const now = Date.now();
        stmt.saveSetting.run('vapid_public_key', made.publicKey, now);
        stmt.saveSetting.run('vapid_private_key', made.privateKey, now);
      })();
      // Re-read: if two processes raced, the first pair saved wins for both.
      publicKey = stmt.setting.get('vapid_public_key');
      privateKey = stmt.setting.get('vapid_private_key');
      logger.info('web push keys created');
    }
    keys = { publicKey, privateKey };
    return keys;
  }

  async function sendTo(sub, payload) {
    const { publicKey, privateKey } = vapidKeys();
    try {
      await sender.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: { subject: config.vapidSubject, publicKey, privateKey },
          TTL: 30 * 60, // an order alert older than 30 minutes is no use
          urgency: 'high',
          timeout: 10_000,
        },
      );
      stmt.ok.run(Date.now(), sub.id);
      return true;
    } catch (err) {
      const status = err?.statusCode;
      if (status === 404 || status === 410) {
        stmt.remove.run(sub.endpoint); // the browser dropped this subscription
      } else {
        stmt.failed.run(sub.id);
        stmt.dropFailing.run(sub.id, MAX_FAILURES);
        logger.warn('web push failed', { status: status || null, reason: err?.code || err?.name || 'error' });
      }
      return false;
    }
  }

  async function notifyRole(role, payload) {
    const subs = stmt.forRole.all(role);
    if (!subs.length) return 0;
    const results = await Promise.all(subs.map((s) => sendTo(s, payload)));
    return results.filter(Boolean).length;
  }

  return {
    publicKey: () => vapidKeys().publicKey,

    subscribe(role, body, userAgent = '') {
      const sub = validateSubscription(body);
      stmt.upsert.run({ role, ...sub, userAgent: String(userAgent || '').slice(0, 200), now: Date.now() });
      return { subscribed: true, devices: stmt.countForRole.get(role) };
    },

    unsubscribe(body) {
      const endpoint = body?.endpoint;
      if (typeof endpoint === 'string') stmt.remove.run(endpoint);
      return { subscribed: false };
    },

    /** Sends a test alert to every device of a role. Resolves to the number delivered. */
    test(role) {
      return notifyRole(role, {
        title: 'Alerts are on',
        body: 'New orders will show up here, even when Chickit is closed.',
        tag: 'chickit-test',
        url: '/#butcher',
      });
    },

    /** Called once an order reaches the shop (placed for pay-on-delivery, or paid online). */
    async newOrder(orderId) {
      const o = stmt.newOrder.get(orderId);
      if (!o) return 0;
      const items = `${o.item_count} item${o.item_count === 1 ? '' : 's'}`;
      return notifyRole('butcher', {
        title: `New order ${o.order_number}`,
        body: `${o.customer_name} · ${items} · ${rupees(o.total_paise)} · ${PAYMENT_TEXT[o.payment_method] || ''}${o.notes ? '\nNote: ' + o.notes.slice(0, 80) : ''}`,
        tag: `order-${o.id}`,
        url: '/#butcher',
        orderId: o.id,
      });
    },
  };
}

module.exports = { createPushService, validateSubscription, allowedEndpoint, PUSH_HOSTS };
