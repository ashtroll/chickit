'use strict';
// Customer records, marketing consent and advertising audience exports.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { csvCell } = require('../src/services/customers');

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer();
  admin = await t.login('admin');
  butcher = await t.login('butcher');
});
after(() => t.close());

const list = (query = '') => t.request('GET', `/api/admin/customers${query}`, { token: admin });
const exportCsv = (query) => t.request('GET', `/api/admin/customers/export${query}`, { token: admin });
const findCustomer = async (phone) => (await list(`?q=${phone}`)).body.data.customers.find((c) => c.phone === phone);

test('every order is recorded against one customer per phone, with what they bought', async () => {
  const phone = '9811111111';
  // product 1 = whole chicken, 2 = curry cut in the seed catalogue
  assert.equal((await t.placeOrder({ phone, customerName: 'Ravi K', items: [{ productId: 1, quantityKg: 1 }] })).status, 201);
  assert.equal((await t.placeOrder({ phone, customerName: 'Ravi Kumar', items: [{ productId: 1, quantityKg: 1.5 }, { productId: 2, quantityKg: 1 }] })).status, 201);

  const c = await findCustomer(phone);
  assert.equal(c.name, 'Ravi Kumar', 'latest name wins');
  assert.equal(c.orders, 2);
  assert.equal(c.spent, 0, 'nothing delivered yet');
  assert.equal(c.marketingConsent, false, 'opt-in: no consent unless ticked');
  const whole = c.products.find((p) => p.orders === 2);
  assert.equal(whole.quantityKg, 2.5);
  assert.equal(c.products.length, 2);
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM customers WHERE phone = ?').pluck().get(phone), 1);
});

test('spend counts delivered orders; rejected orders are not counted as purchases', async () => {
  const phone = '9822222222';
  const a = await t.placeOrder({ phone, items: [{ productId: 3, quantityKg: 2 }] });
  const b = await t.placeOrder({ phone, items: [{ productId: 4, quantityKg: 1 }] });
  const id = (o) => t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(o.body.data.order.orderNumber);
  for (const status of ['accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered']) {
    await t.request('PATCH', `/api/staff/orders/${id(a)}/status`, { token: butcher, body: { status } });
  }
  await t.request('PATCH', `/api/staff/orders/${id(b)}/status`, { token: butcher, body: { status: 'rejected', reason: 'Sold out' } });
  const c = await findCustomer(phone);
  assert.equal(c.orders, 1);
  assert.equal(c.spent, a.body.data.order.total);
  assert.equal(c.products.length, 1);
});

test('consent: opt-in at checkout, withdraw on the order page, logged as proof', async () => {
  const phone = '9833333333';
  const res = await t.placeOrder({ phone, marketingConsent: true });
  assert.equal(res.status, 201);
  const { trackingToken } = res.body.data;
  assert.equal(res.body.data.order.marketingConsent, true);
  assert.equal((await t.request('GET', `/api/orders/${trackingToken}`)).body.data.marketingConsent, true);

  // A later order with the box unticked does not silently withdraw consent.
  await t.placeOrder({ phone });
  assert.equal((await findCustomer(phone)).marketingConsent, true);

  const off = await t.request('POST', `/api/orders/${trackingToken}/marketing`, { body: { marketingConsent: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.marketingConsent, false);
  assert.equal((await findCustomer(phone)).marketingConsent, false);

  const events = t.db
    .prepare('SELECT granted, source FROM consent_events e JOIN customers c ON c.id = e.customer_id WHERE c.phone = ? ORDER BY e.id')
    .all(phone);
  assert.deepEqual(events.map((e) => [e.granted, e.source]), [[1, 'checkout'], [0, 'tracking_page']]);

  // Forged tracking tokens cannot change anyone's consent.
  const forged = `${res.body.data.order.orderNumber}.${'a'.repeat(43)}`;
  assert.equal((await t.request('POST', `/api/orders/${forged}/marketing`, { body: { marketingConsent: true } })).status, 404);
  assert.equal((await t.request('POST', `/api/orders/${trackingToken}/marketing`, { body: { marketingConsent: 'maybe' } })).status, 400);
  assert.equal((await t.placeOrder({ phone, marketingConsent: 'yes' })).status, 400);
});

test('admin can record a withdrawal but never grant consent for a customer', async () => {
  const phone = '9844444444';
  await t.placeOrder({ phone, marketingConsent: true });
  const c = await findCustomer(phone);
  const res = await t.request('POST', `/api/admin/customers/${c.id}/withdraw-consent`, { token: admin });
  assert.equal(res.status, 200);
  assert.equal((await findCustomer(phone)).marketingConsent, false);
  const source = t.db.prepare('SELECT source FROM consent_events WHERE customer_id = ? ORDER BY id DESC').pluck().get(c.id);
  assert.equal(source, 'admin');
  assert.equal((await t.request('POST', '/api/admin/customers/999999/withdraw-consent', { token: admin })).status, 404);
});

test('segments: product bought, number of orders, recency and consent', async () => {
  const fan = '9855555555';
  await t.placeOrder({ phone: fan, marketingConsent: true, items: [{ productId: 5, quantityKg: 1 }] });
  await t.placeOrder({ phone: fan, items: [{ productId: 5, quantityKg: 1 }] });
  const productName = t.db.prepare('SELECT name FROM products WHERE id = 5').pluck().get();

  const byProduct = (await list(`?product=${encodeURIComponent(productName)}`)).body.data;
  assert.ok(byProduct.customers.some((c) => c.phone === fan));
  assert.ok(byProduct.productOptions.includes(productName));
  assert.ok(byProduct.customers.every((c) => c.products.some((p) => p.name === productName)));

  const loyal = (await list('?minOrders=2&consent=yes')).body.data.customers;
  assert.ok(loyal.some((c) => c.phone === fan));
  assert.ok(loyal.every((c) => c.orders >= 2 && c.marketingConsent));

  assert.ok((await list('?activeDays=1')).body.data.customers.some((c) => c.phone === fan));
  assert.ok(!(await list('?inactiveDays=1')).body.data.customers.some((c) => c.phone === fan));
  assert.equal((await list('?minOrders=-1')).status, 400);
  assert.equal((await list('?consent=maybe')).status, 400);
});

test('exports contain only customers who consented, in ad-platform formats', async () => {
  await t.placeOrder({ phone: '9866666666', customerName: 'Opted In', marketingConsent: true });
  await t.placeOrder({ phone: '9877777777', customerName: 'Not Opted' });

  const meta = await exportCsv('?format=meta');
  assert.equal(meta.status, 200);
  assert.match(meta.headers.get('content-type'), /^text\/csv/);
  assert.match(meta.headers.get('content-disposition'), /^attachment; filename="chickit-customers-meta-\d{4}-\d{2}-\d{2}\.csv"$/);
  const metaLines = meta.text.trim().split('\r\n');
  assert.equal(metaLines[0], '"phone","fn","ln","zip","country"');
  assert.ok(metaLines.includes('"+919866666666","Opted","In","","IN"'));
  assert.ok(!meta.text.includes('9877777777'));

  const google = await exportCsv('?format=google');
  assert.equal(google.text.split('\r\n')[0], '"Phone"');
  assert.ok(google.text.includes('"+919866666666"') && !google.text.includes('9877777777'));

  // Even asking for non-consenting customers exports only consenting ones.
  const sneaky = await exportCsv('?format=full&consent=no');
  assert.equal(sneaky.text.replace(/^﻿/, '').trim().split('\r\n').length, 1, 'header only');

  const full = await exportCsv('?format=full&q=9866666666');
  // fetch().text() strips the byte-order mark, so look at the raw bytes.
  const raw = await fetch(`${t.base}/api/admin/customers/export?format=full`, { headers: { Authorization: `Bearer ${admin}` } });
  assert.deepEqual([...Buffer.from(await raw.arrayBuffer()).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(full.text, /"Opted In","\+919866666666","no","1","0\.00"/);

  assert.equal((await exportCsv('?format=excel')).status, 400);
});

test('customer data is admin-only', async () => {
  assert.equal((await t.request('GET', '/api/admin/customers')).status, 401);
  assert.equal((await t.request('GET', '/api/admin/customers', { token: butcher })).status, 403);
  assert.equal((await t.request('GET', '/api/admin/customers/export?format=meta', { token: butcher })).status, 403);
  assert.equal((await t.request('POST', '/api/admin/customers/1/withdraw-consent', { token: butcher })).status, 403);
});

test('CSV cells cannot smuggle spreadsheet formulas', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('+91 98'), '"\'+91 98"');
  assert.equal(csvCell('+919800000000', { raw: true }), '"+919800000000"');
  assert.equal(csvCell('Asha'), '"Asha"');
});
