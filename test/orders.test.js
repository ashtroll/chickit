'use strict';
// Customer ordering: creation, validation, server-side pricing, availability,
// idempotency and tracking authorisation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('./helpers');

let t;
before(async () => {
  t = await startServer();
});
after(() => t.close());

test('1. a customer can place an order and receives a tracking token', async () => {
  const res = await t.placeOrder();
  assert.equal(res.status, 201);
  const { order, trackingToken, replayed } = res.body.data;
  assert.equal(replayed, false);
  assert.match(order.orderNumber, /^CK-[A-Z0-9]{6}$/);
  assert.equal(order.stage, 'placed');
  assert.ok(trackingToken.startsWith(`${order.orderNumber}.`));
  assert.equal(order.items[0].name, 'Curry cut');
  assert.equal(order.phoneMasked, '******3210');
  // stored in the database with one line item and an audit entry
  const row = t.db.prepare('SELECT * FROM orders WHERE order_number = ?').get(order.orderNumber);
  assert.equal(row.status, 'placed');
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM order_items WHERE order_id = ?').pluck().get(row.id), 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM order_status_history WHERE order_id = ?').pluck().get(row.id), 1);
});

test('2. invalid mobile numbers are rejected', async () => {
  for (const phone of ['12345', '5876543210', '98765432101', 'abcdefghij', '', '+1 9876543210']) {
    const res = await t.placeOrder({ phone });
    assert.equal(res.status, 400, `phone ${phone}`);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.ok(res.body.error.details.phone);
  }
  // accepted formats are normalised to 10 digits
  for (const phone of ['+91 98765 43210', '09876543210', '91-9876543210']) {
    const res = await t.placeOrder({ phone });
    assert.equal(res.status, 201, `phone ${phone}`);
    const stored = t.db.prepare('SELECT phone FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
    assert.equal(stored, '9876543210');
  }
});

test('3. quantities must be 0.5 kg steps between 0.5 and 20 kg', async () => {
  for (const quantityKg of [0, -1, 0.25, 0.75, 1.3, 20.5, 'abc', null, Infinity]) {
    const res = await t.placeOrder({ items: [{ productId: 2, quantityKg }] });
    assert.equal(res.status, 400, `quantity ${quantityKg}`);
    assert.ok(res.body.error.details['items.0.quantityKg']);
  }
  const ok = await t.placeOrder({ items: [{ productId: 2, quantityKg: 20 }] });
  assert.equal(ok.status, 201);
});

test('4. unavailable products are rejected at checkout', async () => {
  const butcher = await t.login('butcher');
  const off = await t.request('PATCH', '/api/staff/products/5/availability', { token: butcher, body: { isAvailable: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.isAvailable, false);

  const listed = await t.request('GET', '/api/products');
  assert.equal(listed.body.data.find((p) => p.id === 5).isAvailable, false);

  const res = await t.placeOrder({ items: [{ productId: 2, quantityKg: 1 }, { productId: 5, quantityKg: 1 }] });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PRODUCT_UNAVAILABLE');
  assert.equal(res.body.error.details.unavailable[0].productId, 5);
  // nothing was written for the failed order
  const before = t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get();
  await t.placeOrder({ items: [{ productId: 5, quantityKg: 1 }] });
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get(), before);

  await t.request('PATCH', '/api/staff/products/5/availability', { token: butcher, body: { isAvailable: true } });
  const again = await t.placeOrder({ items: [{ productId: 5, quantityKg: 1 }] });
  assert.equal(again.status, 201);
});

test('5. totals are calculated on the server; client prices are ignored', async () => {
  const res = await t.placeOrder({
    items: [{ productId: 3, quantityKg: 1.5, price: 1, pricePerKg: 1, lineTotal: 1, name: 'Free chicken' }],
    total: 1,
    subtotal: 1,
  });
  assert.equal(res.status, 201);
  const { order } = res.body.data;
  // Boneless breast is ₹380/kg -> 1.5 kg = ₹570
  assert.equal(order.items[0].name, 'Boneless breast');
  assert.equal(order.items[0].pricePerKg, 380);
  assert.equal(order.items[0].lineTotal, 570);
  assert.equal(order.subtotal, 570);
  assert.equal(order.total, 570);
  const row = t.db.prepare('SELECT subtotal_paise, total_paise FROM orders WHERE order_number = ?').get(order.orderNumber);
  assert.deepEqual(row, { subtotal_paise: 57000, total_paise: 57000 });
});

test('6. one order can contain several products', async () => {
  const res = await t.placeOrder({
    items: [
      { productId: 1, quantityKg: 2 }, // 220 x 2   = 440
      { productId: 4, quantityKg: 0.5 }, // 300 x 0.5 = 150
      { productId: 7, quantityKg: 1.5 }, // 180 x 1.5 = 270
    ],
  });
  assert.equal(res.status, 201);
  const { order } = res.body.data;
  assert.equal(order.items.length, 3);
  assert.deepEqual(order.items.map((i) => i.lineTotal), [440, 150, 270]);
  assert.equal(order.total, 860);
});

test('duplicate product lines, empty carts and unknown products are rejected', async () => {
  let res = await t.placeOrder({ items: [{ productId: 2, quantityKg: 1 }, { productId: 2, quantityKg: 1 }] });
  assert.equal(res.status, 400);
  res = await t.placeOrder({ items: [] });
  assert.equal(res.status, 400);
  res = await t.placeOrder({ items: [{ productId: 9999, quantityKg: 1 }] });
  assert.equal(res.status, 400);
  res = await t.placeOrder({ items: [{ productId: 'abc', quantityKg: 1 }] });
  assert.equal(res.status, 400);
  res = await t.placeOrder({ paymentMethod: 'online_upi' });
  assert.equal(res.status, 400);
  assert.ok(res.body.error.details.paymentMethod);
  res = await t.placeOrder({ customerName: 'x'.repeat(81), address: 'short' });
  assert.equal(res.status, 400);
  assert.ok(res.body.error.details.customerName && res.body.error.details.address);
});

test('malformed requests get clean JSON errors', async () => {
  let res = await t.request('POST', '/api/orders', { body: '{bad json', headers: { 'Idempotency-Key': crypto.randomUUID() } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'MALFORMED_JSON');
  res = await t.request('POST', '/api/orders', { body: [1, 2], headers: { 'Idempotency-Key': crypto.randomUUID() } });
  assert.equal(res.status, 400);
  res = await t.request('POST', '/api/orders', { body: { padding: 'x'.repeat(30000) }, headers: { 'Idempotency-Key': crypto.randomUUID() } });
  assert.equal(res.status, 413);
  res = await t.request('GET', '/api/does-not-exist');
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'NOT_FOUND');
});

test('15. tracking requires the private token; guessing order numbers fails', async () => {
  const placed = await t.placeOrder();
  const { trackingToken, order } = placed.body.data;

  const ok = await t.request('GET', `/api/orders/${trackingToken}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.orderNumber, order.orderNumber);
  assert.equal(ok.body.data.phone, undefined, 'full phone number is never exposed');
  assert.equal(ok.headers.get('cache-control'), 'no-store');

  const internalId = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(order.orderNumber);
  const sig = trackingToken.split('.')[1];
  const forged = `${order.orderNumber}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  const other = await t.placeOrder({ customerName: 'Other Customer' });
  const otherSig = other.body.data.trackingToken.split('.')[1];
  for (const guess of [order.orderNumber, String(internalId), forged, `${order.orderNumber}.${otherSig}`, 'FC-AAAAAA.' + 'a'.repeat(43)]) {
    const res = await t.request('GET', `/api/orders/${encodeURIComponent(guess)}`);
    assert.equal(res.status, 404, `guess ${guess}`);
  }
});

test('16. resubmitting with the same Idempotency-Key does not create a duplicate', async () => {
  const key = crypto.randomUUID();
  const count = () => t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get();
  const start = count();
  // simultaneous double-tap
  const [a, b] = await Promise.all([t.placeOrder({}, key), t.placeOrder({}, key)]);
  const third = await t.placeOrder({}, key);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(third.status, 200);
  assert.equal(third.body.data.replayed, true);
  assert.equal(a.body.data.order.orderNumber, b.body.data.order.orderNumber);
  assert.equal(third.body.data.trackingToken, a.body.data.trackingToken);
  assert.equal(count(), start + 1);

  // same key with different contents is refused
  const changed = await t.placeOrder({ items: [{ productId: 1, quantityKg: 3 }] }, key);
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  // a missing key is refused
  const res = await t.request('POST', '/api/orders', { body: { customerName: 'A' } });
  assert.equal(res.status, 400);
  assert.equal(count(), start + 1);
});

test('many simultaneous orders are all stored with correct totals', async () => {
  const start = t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get();
  const results = await Promise.all(Array.from({ length: 25 }, () => t.placeOrder({ items: [{ productId: 6, quantityKg: 2.5 }] })));
  assert.ok(results.every((r) => r.status === 201));
  assert.equal(new Set(results.map((r) => r.body.data.order.orderNumber)).size, 25);
  assert.ok(results.every((r) => r.body.data.order.total === 900)); // 360 x 2.5
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get(), start + 25);
});
