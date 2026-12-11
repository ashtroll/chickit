'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('./helpers');
const { loadConfig } = require('../src/config');

const KEY_ID = 'rzp_test_AbCdEf123456';
const KEY_SECRET = 'test_key_secret_123';
const WEBHOOK_SECRET = 'test_webhook_secret_456';
const RAZORPAY_ENV = {
  PAYMENT_GATEWAY: 'razorpay',
  RAZORPAY_KEY_ID: KEY_ID,
  RAZORPAY_KEY_SECRET: KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
};

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const tokenOf = (res) => res.body.data.trackingToken;
const idOf = (t, res) => t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);

/** A fake Razorpay API that records calls. */
function fakeRazorpay({ failRefund = false } = {}) {
  const opts = { failRefund };
  const calls = [];
  let n = 0;
  async function fetchImpl(url, init) {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, auth: init.headers.Authorization, body });
    n += 1;
    const json = (status, payload) => ({ ok: status < 300, status, json: async () => payload });
    if (url.endsWith('/orders')) return json(200, { id: `order_Fake${n}`, amount: body.amount, currency: 'INR', status: 'created' });
    if (/\/payments\/.+\/refund$/.test(url)) {
      if (opts.failRefund) return json(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Insufficient balance' } });
      return json(200, { id: `rfnd_Fake${n}`, status: 'pending' });
    }
    return json(404, { error: { description: 'not found' } });
  }
  return { calls, fetchImpl, opts };
}

async function webhook(t, event, { secret = WEBHOOK_SECRET } = {}) {
  const raw = JSON.stringify(event);
  const res = await fetch(`${t.base}/api/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': hmac(secret, raw) },
    body: raw,
  });
  return { status: res.status, body: await res.json() };
}

const paymentEvent = (name, orderId, paymentId, amount) => ({
  event: name,
  payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, status: 'captured' } } },
});

test('simulator: unpaid orders are hidden from the shop until paid', async (tt) => {
  const t = await startServer();
  tt.after(() => t.close());
  const butcher = await t.login('butcher');

  const res = await t.placeOrder({ paymentMethod: 'online' });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.order.paymentStatus, 'pending');
  assert.equal(res.body.data.payment.gateway, 'simulator');
  assert.equal(res.body.data.payment.amount, res.body.data.order.total * 100);
  const id = idOf(t, res);

  let board = await t.request('GET', '/api/staff/orders', { token: butcher });
  assert.ok(!board.body.data.orders.some((o) => o.id === id), 'unpaid order must not be on the board');
  const blocked = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status: 'accepted' } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'PAYMENT_PENDING');

  const bad = await t.request('POST', `/api/orders/${tokenOf(res)}/payment/confirm`, { body: {} });
  assert.equal(bad.status, 400);
  const ok = await t.request('POST', `/api/orders/${tokenOf(res)}/payment/confirm`, { body: { simulated: true } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.paymentStatus, 'paid');

  board = await t.request('GET', '/api/staff/orders', { token: butcher });
  const listed = board.body.data.orders.find((o) => o.id === id);
  assert.ok(listed, 'paid order is on the board');
  assert.equal(listed.boardSeq, board.body.data.latestSeq);
  assert.match(listed.payment.paymentId, /^sim_pay_/);

  // Paying again is a harmless no-op, and /pay refuses a paid order.
  assert.equal((await t.request('POST', `/api/orders/${tokenOf(res)}/payment/confirm`, { body: { simulated: true } })).status, 200);
  assert.equal((await t.request('POST', `/api/orders/${tokenOf(res)}/pay`)).status, 409);

  const receipt = await fetch(`${t.base}/api/orders/${tokenOf(res)}/receipt`);
  assert.equal(receipt.status, 200);
});

test('simulator: rejecting a paid order refunds it', async (tt) => {
  const t = await startServer();
  tt.after(() => t.close());
  const butcher = await t.login('butcher');
  const res = await t.placeOrder({ paymentMethod: 'online' });
  await t.request('POST', `/api/orders/${tokenOf(res)}/payment/confirm`, { body: { simulated: true } });
  const id = idOf(t, res);
  const rejected = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status: 'rejected', reason: 'Out of stock' } });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.data.paymentStatus, 'refunded');
  assert.match(rejected.body.data.payment.refundId, /^sim_rfnd_/);
});

test('only the payment methods the shop accepts can be used', async (tt) => {
  const t = await startServer({ PAYMENT_METHODS: 'online' });
  tt.after(() => t.close());
  const cod = await t.placeOrder({ paymentMethod: 'cod' });
  assert.equal(cod.status, 400);
  assert.ok(cod.body.error.details.paymentMethod);
  const cfg = await t.request('GET', '/api/config');
  assert.deepEqual(cfg.body.data.paymentMethods, ['online']);
});

test('razorpay: creates an order for the server total and verifies the checkout signature', async (tt) => {
  const rp = fakeRazorpay();
  const t = await startServer(RAZORPAY_ENV, { fetchImpl: rp.fetchImpl });
  tt.after(() => t.close());

  const res = await t.placeOrder({ paymentMethod: 'online' });
  assert.equal(res.status, 201);
  const checkout = res.body.data.payment;
  assert.equal(checkout.gateway, 'razorpay');
  assert.equal(checkout.keyId, KEY_ID);
  assert.equal(rp.calls.length, 1);
  assert.equal(rp.calls[0].body.amount, res.body.data.order.total * 100);
  assert.equal(rp.calls[0].auth, `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`);

  // Retrying /pay reuses the same gateway order.
  const again = await t.request('POST', `/api/orders/${tokenOf(res)}/pay`);
  assert.equal(again.body.data.gatewayOrderId, checkout.gatewayOrderId);
  assert.equal(rp.calls.length, 1);

  const confirmUrl = `/api/orders/${tokenOf(res)}/payment/confirm`;
  const forged = await t.request('POST', confirmUrl, {
    body: { razorpay_order_id: checkout.gatewayOrderId, razorpay_payment_id: 'pay_Forged123', razorpay_signature: hmac('wrong', 'x') },
  });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.error.code, 'PAYMENT_INVALID');
  const simulated = await t.request('POST', confirmUrl, { body: { simulated: true } });
  assert.equal(simulated.status, 400, 'the simulator shortcut must not work with Razorpay');

  const paymentId = 'pay_Real123456';
  const ok = await t.request('POST', confirmUrl, {
    body: {
      razorpay_order_id: checkout.gatewayOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: hmac(KEY_SECRET, `${checkout.gatewayOrderId}|${paymentId}`),
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.paymentStatus, 'paid');
});

test('razorpay: webhook confirms payment, is idempotent and rejects bad signatures', async (tt) => {
  const rp = fakeRazorpay();
  const t = await startServer(RAZORPAY_ENV, { fetchImpl: rp.fetchImpl });
  tt.after(() => t.close());
  const res = await t.placeOrder({ paymentMethod: 'online' });
  const { gatewayOrderId, amount } = res.body.data.payment;

  const forged = await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Hook123456', amount), { secret: 'nope' });
  assert.equal(forged.status, 400);

  const wrongAmount = await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Hook123456', amount - 100));
  assert.equal(wrongAmount.status, 400);
  assert.equal((await t.request('GET', `/api/orders/${tokenOf(res)}`)).body.data.paymentStatus, 'pending');

  const first = await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Hook123456', amount));
  assert.equal(first.status, 200);
  assert.equal(first.body.data.result, 'paid');
  const second = await webhook(t, paymentEvent('order.paid', gatewayOrderId, 'pay_Hook123456', amount));
  assert.equal(second.status, 200);
  const order = (await t.request('GET', `/api/orders/${tokenOf(res)}`)).body.data;
  assert.equal(order.paymentStatus, 'paid');
  const seqs = t.db.prepare('SELECT COUNT(*) FROM orders WHERE board_seq IS NOT NULL').pluck().get();
  assert.equal(seqs, 1, 'a duplicate event must not renumber the order');

  const unknown = await webhook(t, paymentEvent('payment.captured', 'order_Unknown', 'pay_X12345678', 100));
  assert.equal(unknown.status, 200);
});

test('razorpay: refunds on cancel, records failures, and admin can retry', async (tt) => {
  const rp = fakeRazorpay({ failRefund: true });
  const t = await startServer(RAZORPAY_ENV, { fetchImpl: rp.fetchImpl });
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const res = await t.placeOrder({ paymentMethod: 'online' });
  const { gatewayOrderId, amount } = res.body.data.payment;
  await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Refund12345', amount));
  const id = idOf(t, res);

  const cancelled = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: admin, body: { status: 'rejected', reason: 'Shop closed' } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.status, 'rejected');
  assert.equal(cancelled.body.data.paymentStatus, 'refund_failed');
  assert.match(cancelled.body.data.payment.refundError, /Insufficient balance/);
  const refundCall = rp.calls.find((c) => c.url.includes('/refund'));
  assert.ok(refundCall.url.endsWith('/payments/pay_Refund12345/refund'));

  const butcher = await t.login('butcher');
  const forbidden = await t.request('POST', `/api/admin/orders/${id}/refund`, { token: butcher });
  assert.equal(forbidden.status, 403, 'butchers cannot retry refunds');

  // Retry succeeds once the account has balance.
  rp.opts.failRefund = false;
  const retry = await t.request('POST', `/api/admin/orders/${id}/refund`, { token: admin });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.paymentStatus, 'refund_pending');
  assert.match(retry.body.data.payment.refundId, /^rfnd_Fake/);
});
test('razorpay: refund webhooks update the status', async (tt) => {
  const rp = fakeRazorpay();
  const t = await startServer(RAZORPAY_ENV, { fetchImpl: rp.fetchImpl });
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const res = await t.placeOrder({ paymentMethod: 'online' });
  const { gatewayOrderId, amount } = res.body.data.payment;
  await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Wh1234567', amount));
  const id = idOf(t, res);
  const r = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: admin, body: { status: 'rejected', reason: 'No stock' } });
  assert.equal(r.body.data.paymentStatus, 'refund_pending');
  const refundId = r.body.data.payment.refundId;

  const failed = await webhook(t, { event: 'refund.failed', payload: { refund: { entity: { id: refundId, payment_id: 'pay_Wh1234567' } } } });
  assert.equal(failed.body.data.result, 'refund failed');
  let order = (await t.request('GET', `/api/admin/orders?q=${res.body.data.order.orderNumber}`, { token: admin })).body.data.orders[0];
  assert.equal(order.paymentStatus, 'refund_failed');

  const retry = await t.request('POST', `/api/admin/orders/${id}/refund`, { token: admin });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.paymentStatus, 'refund_pending');

  const processed = await webhook(t, { event: 'refund.processed', payload: { refund: { entity: { id: retry.body.data.payment.refundId, payment_id: 'pay_Wh1234567' } } } });
  assert.equal(processed.body.data.result, 'refunded');
  order = (await t.request('GET', `/api/admin/orders?q=${res.body.data.order.orderNumber}`, { token: admin })).body.data.orders[0];
  assert.equal(order.paymentStatus, 'refunded');

  const again = await t.request('POST', `/api/admin/orders/${id}/refund`, { token: admin });
  assert.equal(again.status, 409);
});

test('unpaid orders expire, and a late payment is refunded automatically', async (tt) => {
  const rp = fakeRazorpay();
  const t = await startServer({ ...RAZORPAY_ENV, PAYMENT_TIMEOUT_MINUTES: '30' }, { fetchImpl: rp.fetchImpl });
  tt.after(() => t.close());
  const res = await t.placeOrder({ paymentMethod: 'online' });
  const { gatewayOrderId, amount } = res.body.data.payment;

  assert.equal(t.services.payments.expireUnpaid(Date.now()), 0, 'not yet');
  assert.equal(t.services.payments.expireUnpaid(Date.now() + 31 * 60 * 1000), 1);
  let order = (await t.request('GET', `/api/orders/${tokenOf(res)}`)).body.data;
  assert.equal(order.stage, 'cancelled');
  assert.equal(order.paymentStatus, 'expired');
  assert.equal((await t.request('POST', `/api/orders/${tokenOf(res)}/pay`)).status, 409);

  await webhook(t, paymentEvent('payment.captured', gatewayOrderId, 'pay_Late1234567', amount));
  order = (await t.request('GET', `/api/orders/${tokenOf(res)}`)).body.data;
  assert.equal(order.paymentStatus, 'refund_pending');
  assert.ok(rp.calls.some((c) => c.url.endsWith('/payments/pay_Late1234567/refund')));
  const onBoard = t.db.prepare('SELECT board_seq FROM orders').pluck().get();
  assert.equal(onBoard, null, 'an expired order never reaches the board');
});

test('gateway outage still saves the order so the customer can pay later', async (tt) => {
  let down = true;
  const rp = fakeRazorpay();
  const fetchImpl = (url, init) => (down ? Promise.reject(new TypeError('fetch failed')) : rp.fetchImpl(url, init));
  const t = await startServer(RAZORPAY_ENV, { fetchImpl });
  tt.after(() => t.close());
  const res = await t.placeOrder({ paymentMethod: 'online' });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.payment, null);
  const failed = await t.request('POST', `/api/orders/${tokenOf(res)}/pay`);
  assert.equal(failed.status, 502);
  down = false;
  const ok = await t.request('POST', `/api/orders/${tokenOf(res)}/pay`);
  assert.equal(ok.status, 200);
  assert.match(ok.body.data.gatewayOrderId, /^order_Fake/);
});

test('dashboard and customer stats ignore unpaid orders', async (tt) => {
  const t = await startServer();
  tt.after(() => t.close());
  const admin = await t.login('admin');
  await t.placeOrder({ paymentMethod: 'online', phone: '9000000001' });
  await t.placeOrder({ paymentMethod: 'cod', phone: '9000000002' });
  const dash = await t.request('GET', '/api/admin/dashboard', { token: admin });
  assert.equal(dash.status, 200);
  assert.equal(dash.body.data.todayOrders, 1, 'only the cash order counts');
  const customers = await t.request('GET', '/api/admin/customers', { token: admin });
  const unpaid = customers.body.data.customers.find((x) => x.phone === '9000000001');
  const paid = customers.body.data.customers.find((x) => x.phone === '9000000002');
  assert.equal(paid.orders, 1);
  assert.equal(unpaid ? unpaid.orders : 0, 0);
});

test('config: online payments in production need Razorpay keys', () => {
  const base = {
    NODE_ENV: 'production',
    BUTCHER_PASSWORD: 'butcher-strong-password-1',
    ADMIN_PASSWORD: 'admin-strong-password-22',
    SESSION_SECRET: 'p'.repeat(48),
  };
  assert.throws(() => loadConfig(base), /PAYMENT_GATEWAY=razorpay/);
  assert.throws(() => loadConfig({ ...base, PAYMENT_GATEWAY: 'razorpay' }), /RAZORPAY_KEY_ID/);
  assert.throws(() => loadConfig({ ...base, RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: 's' }), /RAZORPAY_WEBHOOK_SECRET/);
  const ok = loadConfig({ ...base, ...RAZORPAY_ENV });
  assert.equal(ok.paymentGateway, 'razorpay');
  assert.deepEqual(ok.paymentMethods, ['online']);
  assert.equal(ok.otpRequired, false);
});
