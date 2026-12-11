'use strict';
// Right to erasure (DPDP Act): the admin erases a customer's personal data on
// request; sales records stay, open orders block it, and nobody else can do it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer();
  admin = await t.login('admin');
  butcher = await t.login('butcher');
});
after(() => t.close());

const orderId = (res) => t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
const move = (id, status, reason) =>
  t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status, ...(reason ? { reason } : {}) } });
const customerByPhone = (phone) => t.db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);

test('erasing removes personal data everywhere and keeps the sales record', async () => {
  const phone = '9811100001';
  const first = await t.placeOrder({
    phone,
    customerName: 'Ravi Verma',
    landmark: 'Near the temple',
    pincode: '243001',
    notes: 'Small pieces',
    marketingConsent: true,
    location: { lat: 28.36, lng: 79.43, accuracy: 12 },
  });
  assert.equal(first.status, 201, first.text);
  const id1 = orderId(first);
  for (const s of ['accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered']) assert.equal((await move(id1, s)).status, 200);
  const second = await t.placeOrder({ phone, customerName: 'Ravi Verma' });
  const id2 = orderId(second);
  const customer = customerByPhone(phone);
  assert.equal(customer.marketing_consent, 1);

  // An open order blocks erasure: the rider still needs the address.
  const blocked = await t.request('POST', `/api/admin/customers/${customer.id}/erase`, { token: admin });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'OPEN_ORDERS');
  assert.equal((await move(id2, 'rejected', 'Out of stock')).status, 200);

  // Only the admin can erase.
  assert.equal((await t.request('POST', `/api/admin/customers/${customer.id}/erase`, { token: butcher })).status, 403);
  assert.equal((await t.request('POST', `/api/admin/customers/${customer.id}/erase`)).status, 401);

  const before = t.db.prepare('SELECT total_paise, status FROM orders WHERE id = ?').get(id1);
  const res = await t.request('POST', `/api/admin/customers/${customer.id}/erase`, { token: admin });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.data, { id: customer.id, erasedOrders: 2 });

  const c = t.db.prepare('SELECT * FROM customers WHERE id = ?').get(customer.id);
  assert.equal(c.name, 'Erased customer');
  assert.equal(c.phone, `erased-${customer.id}`);
  assert.equal(c.marketing_consent, 0);
  assert.ok(c.erased_at);
  for (const id of [id1, id2]) {
    const o = t.db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    assert.equal(o.customer_name, 'Erased customer');
    assert.equal(o.phone, '');
    assert.equal(o.address, 'Erased on request');
    assert.equal(o.landmark + o.pincode + o.notes, '');
    assert.equal(o.location_lat, null);
  }
  // What was sold, and the proof of consent, stay.
  assert.deepEqual(t.db.prepare('SELECT total_paise, status FROM orders WHERE id = ?').get(id1), before);
  assert.ok(t.db.prepare('SELECT COUNT(*) FROM order_items WHERE order_id = ?').pluck().get(id1) > 0);
  assert.deepEqual(
    t.db.prepare('SELECT granted FROM consent_events WHERE customer_id = ? ORDER BY id').pluck().all(customer.id),
    [1, 0],
  );
  const dump = JSON.stringify(t.db.prepare('SELECT * FROM orders WHERE customer_id = ?').all(customer.id));
  for (const secret of ['Ravi', phone, 'temple', '243001', 'Small pieces']) assert.ok(!dump.includes(secret), secret);

  // Gone from the customer list and the ad exports; receipts still render.
  const list = await t.request('GET', '/api/admin/customers?q=Erased', { token: admin });
  assert.equal(list.body.data.total, 0);
  const csv = await t.request('GET', '/api/admin/customers/export?format=full', { token: admin });
  assert.ok(!csv.text.includes('Erased customer'));
  const receipt = await fetch(`${t.base}/api/staff/orders/${id1}/receipt`, { headers: { Authorization: `Bearer ${butcher}` } });
  assert.equal(receipt.status, 200);

  // Erasing twice is refused; the same phone can order again as a new customer.
  assert.equal((await t.request('POST', `/api/admin/customers/${customer.id}/erase`, { token: admin })).body.error.code, 'ALREADY_ERASED');
  assert.equal((await t.placeOrder({ phone, customerName: 'Ravi Verma' })).status, 201);
  const fresh = customerByPhone(phone);
  assert.notEqual(fresh.id, customer.id);
  assert.equal(fresh.marketing_consent, 0);
});

test('erasing an unknown customer is a 404', async () => {
  assert.equal((await t.request('POST', '/api/admin/customers/99999/erase', { token: admin })).status, 404);
});
