'use strict';
// Order lifecycle: valid workflow, invalid transitions, reasons, terminal states, races.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { STATUSES, TRANSITIONS, canTransition } = require('../src/lib/orderStatus');

let t;
let butcher;
before(async () => {
  t = await startServer();
  butcher = await t.login('butcher');
});
after(() => t.close());

async function newOrder() {
  const res = await t.placeOrder();
  const { order, trackingToken } = res.body.data;
  const id = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(order.orderNumber);
  return { id, trackingToken };
}
const setStatus = (id, body, token = butcher) => t.request('PATCH', `/api/staff/orders/${id}/status`, { token, body });

test('the full workflow updates staff and customer views and records history', async () => {
  const { id, trackingToken } = await newOrder();
  const expectedStage = { accepted: 'cutting', preparing: 'cutting', ready: 'cutting', out_for_delivery: 'out_for_delivery', delivered: 'delivered' };
  for (const status of ['accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered']) {
    const res = await setStatus(id, { status });
    assert.equal(res.status, 200, status);
    assert.equal(res.body.data.status, status);
    const track = await t.request('GET', `/api/orders/${trackingToken}`);
    assert.equal(track.body.data.stage, expectedStage[status]);
  }
  const detail = await t.request('GET', `/api/staff/orders/${id}`, { token: butcher });
  assert.deepEqual(detail.body.data.history.map((h) => h.to), ['placed', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered']);
  assert.ok(detail.body.data.history.slice(1).every((h) => h.by === 'butcher'));
  assert.ok(detail.body.data.deliveredAt);
  const track = await t.request('GET', `/api/orders/${trackingToken}`);
  assert.equal(track.body.data.isClosed, true);
  assert.ok(track.body.data.stageTimes.delivered);
});

test('9. invalid transitions are rejected by the server', async () => {
  const { id } = await newOrder();
  for (const status of ['preparing', 'ready', 'out_for_delivery', 'delivered', 'placed']) {
    const res = await setStatus(id, { status });
    assert.equal(res.status, 409, `placed -> ${status}`);
    assert.equal(res.body.error.code, 'INVALID_TRANSITION');
  }
  assert.equal((await setStatus(id, { status: 'accepted' })).status, 200);
  assert.equal((await setStatus(id, { status: 'delivered' })).status, 409, 'cannot skip steps');
  assert.equal((await setStatus(id, { status: 'rejected', reason: 'Too late' })).status, 409, 'accepted orders are cancelled, not rejected');
  assert.equal((await setStatus(id, { status: 'shipped' })).status, 400, 'unknown status');
  assert.equal((await setStatus(id, { status: 'cooking' })).status, 400);
  assert.equal(t.db.prepare('SELECT status FROM orders WHERE id = ?').pluck().get(id), 'accepted');
});

test('state machine table: every pair outside the whitelist is refused', () => {
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      assert.equal(canTransition(from, to), TRANSITIONS[from].includes(to), `${from} -> ${to}`);
    }
  }
  for (const terminal of ['delivered', 'rejected', 'cancelled']) assert.deepEqual(TRANSITIONS[terminal], []);
});

test('rejection and cancellation need a reason, which the customer sees', async () => {
  const { id, trackingToken } = await newOrder();
  let res = await setStatus(id, { status: 'rejected' });
  assert.equal(res.status, 400);
  assert.ok(res.body.error.details.reason);
  res = await setStatus(id, { status: 'rejected', reason: 'Outside delivery area' });
  assert.equal(res.status, 200);
  const track = await t.request('GET', `/api/orders/${trackingToken}`);
  assert.equal(track.body.data.stage, 'cancelled');
  assert.equal(track.body.data.cancelReason, 'Outside delivery area');

  const second = await newOrder();
  await setStatus(second.id, { status: 'accepted' });
  await setStatus(second.id, { status: 'preparing' });
  assert.equal((await setStatus(second.id, { status: 'cancelled' })).status, 400);
  assert.equal((await setStatus(second.id, { status: 'cancelled', reason: 'Customer asked to cancel' })).status, 200);
});

test('completed orders can never be cancelled or changed', async () => {
  const { id } = await newOrder();
  for (const s of ['accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered']) await setStatus(id, { status: s });
  for (const status of ['cancelled', 'rejected', 'placed', 'out_for_delivery']) {
    const res = await setStatus(id, { status, reason: 'Trying to undo' });
    assert.equal(res.status, 409, `delivered -> ${status}`);
  }
  assert.equal(t.db.prepare('SELECT status FROM orders WHERE id = ?').pluck().get(id), 'delivered');
});

test('two staff phones pressing the same button: only one change is applied', async () => {
  const { id } = await newOrder();
  const admin = await t.login('admin');
  const [a, b] = await Promise.all([
    setStatus(id, { status: 'accepted', expectedStatus: 'placed' }),
    setStatus(id, { status: 'accepted', expectedStatus: 'placed' }, admin),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const loser = a.status === 409 ? a : b;
  assert.equal(loser.body.error.code, 'STATUS_CHANGED');
  const history = t.db.prepare("SELECT COUNT(*) FROM order_status_history WHERE order_id = ? AND to_status = 'accepted'").pluck().get(id);
  assert.equal(history, 1);
});

test('staff board lists open orders and reports the latest board position', async () => {
  const { id } = await newOrder();
  const res = await t.request('GET', '/api/staff/orders', { token: butcher });
  assert.equal(res.status, 200);
  const listed = res.body.data.orders.find((o) => o.id === id);
  assert.equal(res.body.data.latestSeq, listed.boardSeq);
  assert.equal(listed.phone, '9876543210');
  assert.equal(listed.items[0].quantityKg, 1);
  assert.equal(listed.items[0].pricePerKg, 260);
  assert.equal(listed.total, 260);
  assert.equal((await t.request('GET', '/api/staff/orders/999999', { token: butcher })).status, 404);
  assert.equal((await t.request('GET', '/api/staff/orders/abc', { token: butcher })).status, 400);
});
