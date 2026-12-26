'use strict';
// Downloadable PDF receipts: customer copy via tracking link, shop copy for staff.
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { amountInWords, pdfText, renderReceipt } = require('../src/services/receipts');

let t;
let butcher;
let admin;
before(async () => {
  t = await startServer({ SHOP_FSSAI: '11224333000123', SHOP_ADDRESS: 'Shop 4, 2nd Cross, Bengaluru' });
  butcher = await t.login('butcher');
  admin = await t.login('admin');
});
after(() => t.close());

async function newOrder(overrides) {
  const res = await t.placeOrder(overrides);
  assert.equal(res.status, 201);
  const { order, trackingToken } = res.body.data;
  const id = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(order.orderNumber);
  return { id, order, trackingToken };
}

async function download(url, token) {
  const res = await fetch(t.base + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { res, body: Buffer.from(await res.arrayBuffer()) };
}

function assertPdf({ res, body }, filename) {
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('content-disposition'), `attachment; filename="${filename}"`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(body.subarray(0, 5).toString(), '%PDF-');
  assert.match(body.subarray(-8).toString(), /%%EOF\s*$/);
}

test('customers download their receipt with the tracking link', async () => {
  const { order, trackingToken } = await newOrder();
  assertPdf(await download(`/api/orders/${trackingToken}/receipt`), `receipt-${order.orderNumber}.pdf`);
});

test('a guessed or forged tracking link cannot download a receipt', async () => {
  const { order, trackingToken } = await newOrder();
  const forged = `${order.orderNumber}.${'a'.repeat(43)}`;
  for (const token of [order.orderNumber, forged, `${trackingToken}x`]) {
    const { res } = await download(`/api/orders/${encodeURIComponent(token)}/receipt`);
    assert.equal(res.status, 404, token);
  }
});

test('butcher and admin download the shop copy; anonymous users cannot', async () => {
  const { id, order } = await newOrder({ notes: 'Ring twice' });
  for (const token of [butcher, admin]) {
    assertPdf(await download(`/api/staff/orders/${id}/receipt`, token), `shop-copy-receipt-${order.orderNumber}.pdf`);
  }
  assert.equal((await download(`/api/staff/orders/${id}/receipt`)).res.status, 401);
  assert.equal((await download('/api/staff/orders/999999/receipt', butcher)).res.status, 404);
  assert.equal((await download('/api/staff/orders/abc/receipt', butcher)).res.status, 400);
});

test('receipts of cancelled orders are still available', async () => {
  const { id, order, trackingToken } = await newOrder();
  const res = await t.request('PATCH', `/api/staff/orders/${id}/status`, {
    token: butcher,
    body: { status: 'rejected', reason: 'Outside delivery area' },
  });
  assert.equal(res.status, 200);
  assertPdf(await download(`/api/orders/${trackingToken}/receipt`), `receipt-${order.orderNumber}.pdf`);
});

test('tracking links from before the CK- prefix (FC-) keep working', async () => {
  const { id } = await newOrder();
  t.db.prepare("UPDATE orders SET order_number = 'FC-ABCDEF' WHERE id = ?").run(id);
  const salt = t.db.prepare('SELECT tracking_salt FROM orders WHERE id = ?').pluck().get(id);
  const sig = crypto.createHmac('sha256', t.config.sessionSecret).update(`track|FC-ABCDEF|${salt}`).digest('base64url');
  const token = `FC-ABCDEF.${sig}`;
  assert.equal((await t.request('GET', `/api/orders/${token}`)).status, 200);
  assertPdf(await download(`/api/orders/${token}/receipt`), 'receipt-FC-ABCDEF.pdf');
});

test('receipt helpers: Indian amount in words and PDF-safe text', async () => {
  assert.equal(amountInWords(89000), 'Rupees Eight Hundred Ninety Only');
  assert.equal(amountInWords(86050), 'Rupees Eight Hundred Sixty and Fifty Paise Only');
  assert.equal(amountInWords(123456700), 'Rupees Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven Only');
  assert.equal(amountInWords(0), 'Rupees Zero Only');
  assert.equal(pdfText('₹ 10 – “ok” …'), 'Rs. 10 - "ok" ...');
  assert.equal(pdfText('José आशा'), 'José ???');
  // Long orders flow onto a second page instead of running off the first.
  const items = Array.from({ length: 40 }, (_, i) => ({
    product_name: `Item ${i + 1}`,
    category: 'Test',
    price_per_kg_paise: 10000,
    quantity_grams: 1000,
    line_total_paise: 10000,
  }));
  const row = {
    order_number: 'CK-AAAAAA', customer_name: 'A', phone: '9876543210', address: 'x', landmark: '', pincode: '', notes: '',
    payment_method: 'cod', status: 'placed', status_reason: '', subtotal_paise: 400000, delivery_fee_paise: 0,
    total_paise: 400000, created_at: Date.now(), delivered_at: null,
  };
  const pdf = (await renderReceipt({ row, items, history: [] }, 'customer', { name: 'Chickit' }, { compress: false })).toString('latin1');
  assert.ok(pdf.match(/\/Type \/Page\b/g).length >= 2);
});
