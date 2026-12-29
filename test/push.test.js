'use strict';
// New-order alerts by Web Push, and cancelling an order when the customer closes the payment window.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('./helpers');
const { allowedEndpoint } = require('../src/services/push');

const FCM = 'https://fcm.googleapis.com/fcm/send/abc123';
const subscription = (endpoint = FCM) => ({
  endpoint,
  keys: { p256dh: 'B'.repeat(87), auth: 'a1b2c3d4e5f6g7h8i9j0kk' },
});

/** Records pushes instead of sending them; `fail` maps an endpoint to an HTTP status. */
function fakeSender(fail = {}) {
  const sent = [];
  return {
    sent,
    generateVAPIDKeys: () => ({ publicKey: `BPub${crypto.randomBytes(30).toString('base64url')}`, privateKey: crypto.randomBytes(32).toString('base64url') }),
    async sendNotification(sub, payload, options) {
      if (fail[sub.endpoint]) {
        const err = new Error('push failed');
        err.statusCode = fail[sub.endpoint];
        throw err;
      }
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
    },
  };
}

/** The push is sent after the response; give it a moment. */
const settle = () => new Promise((r) => setTimeout(r, 50));

test('push: only browser push services can be subscribed', () => {
  assert.equal(allowedEndpoint(FCM), true);
  assert.equal(allowedEndpoint('https://web.push.apple.com/QAbc'), true);
  assert.equal(allowedEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'), true);
  assert.equal(allowedEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x'), true);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x', 42]) {
    assert.equal(allowedEndpoint(bad), false, String(bad));
  }
});

test('push: the butcher subscribes a phone and gets an alert for every new order', async (tt) => {
  const sender = fakeSender();
  const t = await startServer({}, { pushSender: sender });
  tt.after(() => t.close());

  assert.equal((await t.request('GET', '/api/staff/push/key')).status, 401);
  assert.equal((await t.request('POST', '/api/staff/push/subscribe', { body: subscription() })).status, 401);

  const butcher = await t.login('butcher');
  const key1 = (await t.request('GET', '/api/staff/push/key', { token: butcher })).body.data.publicKey;
  const key2 = (await t.request('GET', '/api/staff/push/key', { token: butcher })).body.data.publicKey;
  assert.ok(key1.startsWith('BPub'));
  assert.equal(key1, key2, 'the key pair is made once and kept');

  const evil = await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: subscription('https://evil.example/hook') });
  assert.equal(evil.status, 400);
  const badKeys = await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: { endpoint: FCM, keys: { p256dh: 'x', auth: 'y' } } });
  assert.equal(badKeys.status, 400);

  const ok = await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: subscription() });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.devices, 1);
  // Subscribing the same phone again does not add a second device.
  assert.equal((await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: subscription() })).body.data.devices, 1);

  // Cash on delivery: the alert goes out when the order is placed.
  const codKey = crypto.randomUUID();
  const cod = await t.placeOrder({ notes: 'Small pieces' }, codKey);
  assert.equal(cod.status, 201);
  await settle();
  assert.equal(sender.sent.length, 1);
  const [push] = sender.sent;
  assert.equal(push.endpoint, FCM);
  assert.equal(push.payload.title, `New order ${cod.body.data.order.orderNumber}`);
  assert.match(push.payload.body, /Asha Rao · 1 item · ₹\d+ · Cash on delivery/);
  assert.match(push.payload.body, /Note: Small pieces/);
  assert.equal(push.payload.url, '/#butcher');
  assert.equal(push.options.urgency, 'high');
  assert.equal(push.options.vapidDetails.publicKey, key1);

  // A retry of the same order does not alert twice.
  assert.equal((await t.placeOrder({ notes: 'Small pieces' }, codKey)).status, 200);
  await settle();
  assert.equal(sender.sent.length, 1);

  // Online: nothing until it is paid.
  const online = await t.placeOrder({ paymentMethod: 'online' });
  await settle();
  assert.equal(sender.sent.length, 1);
  const token = online.body.data.trackingToken;
  assert.equal((await t.request('POST', `/api/orders/${token}/payment/confirm`, { body: { simulated: true } })).status, 200);
  await settle();
  assert.equal(sender.sent.length, 2);
  assert.match(sender.sent[1].payload.body, /Paid online/);

  // Test button.
  const testPush = await t.request('POST', '/api/staff/push/test', { token: butcher });
  assert.equal(testPush.body.data.delivered, 1);

  // Turning alerts off removes the phone.
  await t.request('POST', '/api/staff/push/unsubscribe', { token: butcher, body: { endpoint: FCM } });
  await t.placeOrder();
  await settle();
  assert.equal(sender.sent.filter((s) => s.payload.title.startsWith('New order')).length, 2);
});

test('push: a phone the push service no longer knows is removed', async (tt) => {
  const gone = 'https://fcm.googleapis.com/fcm/send/gone';
  const sender = fakeSender({ [gone]: 410 });
  const t = await startServer({}, { pushSender: sender });
  tt.after(() => t.close());
  const butcher = await t.login('butcher');
  await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: subscription(gone) });
  await t.request('POST', '/api/staff/push/subscribe', { token: butcher, body: subscription() });
  await t.placeOrder();
  await settle();
  assert.deepEqual(t.db.prepare('SELECT endpoint FROM push_subscriptions').pluck().all(), [FCM]);
  assert.equal(sender.sent.length, 1);
});

test('closing the payment window cancels the order: the shop never sees it', async (tt) => {
  const t = await startServer();
  tt.after(() => t.close());
  const butcher = await t.login('butcher');
  const admin = await t.login('admin');

  const res = await t.placeOrder({ paymentMethod: 'online' });
  assert.equal(res.status, 201);
  const token = res.body.data.trackingToken;
  const number = res.body.data.order.orderNumber;
  // The payment window says what was ordered, not the order number.
  assert.match(res.body.data.payment.description, / 1 kg$/);
  assert.ok(!res.body.data.payment.description.includes(number));

  // Before the customer decides, the admin list does not show it either.
  const listed = async () => (await t.request('GET', '/api/admin/orders', { token: admin })).body.data.orders.map((o) => o.orderNumber);
  assert.ok(!(await listed()).includes(number));

  const cancel = await t.request('POST', `/api/orders/${token}/payment/cancel`);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.data.result, 'cancelled');
  // The items come back so the order page can refill the cart for another way to pay.
  assert.deepEqual(cancel.body.data.items, [{ productId: 2, grams: 1000 }]);
  const order = (await t.request('GET', `/api/orders/${token}`)).body.data;
  assert.equal(order.stage, 'cancelled');
  assert.equal(order.paymentStatus, 'expired');
  assert.equal(order.isClosed, true);
  assert.ok(!(await listed()).includes(number));
  const board = (await t.request('GET', '/api/staff/orders', { token: butcher })).body.data.orders;
  assert.ok(!board.some((o) => o.orderNumber === number));
  // Cancelling twice is harmless.
  assert.equal((await t.request('POST', `/api/orders/${token}/payment/cancel`)).body.data.result, 'cancelled');

  // A payment that still arrives afterwards (slow UPI approval) is refunded.
  assert.equal((await t.request('POST', `/api/orders/${token}/payment/confirm`, { body: { simulated: true } })).status, 200);
  const after = (await t.request('GET', `/api/orders/${token}`)).body.data;
  assert.equal(after.paymentStatus, 'refunded');
  assert.equal(after.stage, 'cancelled');
});

test('payment cancel after a successful payment leaves the order alone; cash orders cannot be cancelled this way', async (tt) => {
  const t = await startServer();
  tt.after(() => t.close());
  const res = await t.placeOrder({ paymentMethod: 'online' });
  const token = res.body.data.trackingToken;
  await t.request('POST', `/api/orders/${token}/payment/confirm`, { body: { simulated: true } });
  const cancel = await t.request('POST', `/api/orders/${token}/payment/cancel`);
  assert.equal(cancel.body.data.result, 'paid');
  assert.deepEqual(cancel.body.data.items, []); // a paid order is not handed back to the cart
  const order = (await t.request('GET', `/api/orders/${token}`)).body.data;
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.stage, 'placed');

  const cod = await t.placeOrder();
  const codCancel = await t.request('POST', `/api/orders/${cod.body.data.trackingToken}/payment/cancel`);
  assert.equal(codCancel.status, 409);
  assert.equal((await t.request('GET', `/api/orders/${cod.body.data.trackingToken}`)).body.data.stage, 'placed');
});
