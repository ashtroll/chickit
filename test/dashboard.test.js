'use strict';
// Admin dashboard revenue rules and the searchable order list.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { istDayBounds, parseIstDate } = require('../src/lib/time');

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer({ DELIVERY_FEE: '30' });
  admin = await t.login('admin');
  butcher = await t.login('butcher');
});
after(() => t.close());

async function order(items, name = 'Ravi Kumar') {
  const res = await t.placeOrder({ items, customerName: name });
  assert.equal(res.status, 201);
  const id = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
  return { id, number: res.body.data.order.orderNumber, total: res.body.data.order.total };
}
async function advance(id, to) {
  const path = ['accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered'];
  for (const s of path.slice(0, path.indexOf(to) + 1)) {
    const res = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status: s } });
    assert.equal(res.status, 200);
  }
}

test('14. revenue counts delivered orders only; pending and cancelled are separate', async () => {
  const empty = (await t.request('GET', '/api/admin/dashboard', { token: admin })).body.data;
  assert.equal(empty.totalOrders, 0);
  assert.equal(empty.allTimeRevenue, 0);

  const delivered1 = await order([{ productId: 2, quantityKg: 2 }]); // 520 + 30 fee = 550
  const delivered2 = await order([{ productId: 3, quantityKg: 0.5 }]); // 190 + 30 = 220
  const inProgress = await order([{ productId: 1, quantityKg: 1 }]); // 220 + 30 = 250
  const placed = await order([{ productId: 7, quantityKg: 1 }]); // 180 + 30 = 210
  const rejected = await order([{ productId: 6, quantityKg: 3 }]); // 1080 + 30
  const cancelled = await order([{ productId: 4, quantityKg: 1 }]); // 300 + 30
  assert.equal(delivered1.total, 550);

  await advance(delivered1.id, 'delivered');
  await advance(delivered2.id, 'delivered');
  await advance(inProgress.id, 'ready');
  await t.request('PATCH', `/api/staff/orders/${rejected.id}/status`, { token: butcher, body: { status: 'rejected', reason: 'Sold out' } });
  await advance(cancelled.id, 'preparing');
  await t.request('PATCH', `/api/staff/orders/${cancelled.id}/status`, { token: butcher, body: { status: 'cancelled', reason: 'Customer asked' } });

  // an old delivered order from a previous day: all-time revenue only
  const old = await order([{ productId: 5, quantityKg: 1 }]); // 240 + 30 = 270
  await advance(old.id, 'delivered');
  const twoDaysAgo = Date.now() - 2 * 86400000;
  t.db.prepare('UPDATE orders SET created_at = ?, delivered_at = ? WHERE id = ?').run(twoDaysAgo, twoDaysAgo, old.id);

  const d = (await t.request('GET', '/api/admin/dashboard', { token: admin })).body.data;
  assert.equal(d.totalOrders, 7);
  assert.equal(d.todayOrders, 6);
  assert.equal(d.todayRevenue, 550 + 220);
  assert.equal(d.todayDelivered, 2);
  assert.equal(d.allTimeRevenue, 550 + 220 + 270);
  assert.equal(d.deliveredOrders, 3);
  assert.equal(d.inProgressOrders, 2);
  assert.equal(d.inProgressValue, 250 + 210);
  assert.equal(d.rejectedOrCancelledOrders, 2);
  void placed;
});

test('admin order list: search, status filter, date filter and pagination', async () => {
  const mine = await order([{ productId: 2, quantityKg: 1 }], 'Zainab Searchable');
  let res = await t.request('GET', '/api/admin/orders?q=Searchable', { token: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.total, 1);
  assert.equal(res.body.data.orders[0].orderNumber, mine.number);

  res = await t.request('GET', `/api/admin/orders?q=${mine.number.toLowerCase()}`, { token: admin });
  assert.equal(res.body.data.total, 1);

  res = await t.request('GET', '/api/admin/orders?q=%25', { token: admin });
  assert.equal(res.body.data.total, 0, 'LIKE wildcards are escaped');

  res = await t.request('GET', '/api/admin/orders?status=delivered', { token: admin });
  assert.ok(res.body.data.orders.every((o) => o.status === 'delivered'));
  assert.equal(res.body.data.total, 3);

  res = await t.request('GET', '/api/admin/orders?status=active', { token: admin });
  assert.ok(res.body.data.orders.every((o) => !['delivered', 'rejected', 'cancelled'].includes(o.status)));

  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  res = await t.request('GET', `/api/admin/orders?from=${today}&to=${today}`, { token: admin });
  assert.equal(res.body.data.total, 7, "only today's orders (the backdated one is excluded)");

  res = await t.request('GET', '/api/admin/orders?pageSize=3&page=2', { token: admin });
  assert.equal(res.body.data.orders.length, 3);
  assert.equal(res.body.data.page, 2);
  assert.equal(res.body.data.pages, Math.ceil(res.body.data.total / 3));

  assert.equal((await t.request('GET', '/api/admin/orders?status=bogus', { token: admin })).status, 400);
  assert.equal((await t.request('GET', '/api/admin/orders?from=2026-02-31', { token: admin })).status, 400);
});

test('IST day boundaries are used for "today"', () => {
  // 2026-12-10 00:10 IST == 2026-12-09 18:40 UTC
  const justAfterMidnightIst = Date.UTC(2026, 11, 9, 18, 40);
  const { start, end } = istDayBounds(justAfterMidnightIst);
  assert.equal(start, Date.UTC(2026, 11, 9, 18, 30));
  assert.equal(end - start, 86400000);
  assert.equal(parseIstDate('2026-12-10'), start);
  assert.equal(parseIstDate('2026-13-01'), null);
});
