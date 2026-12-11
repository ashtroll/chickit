'use strict';
// Delivery zones and rider trips: zones by neighbourhood, checkout refusing
// areas the shop does not serve, taking a zone's orders in one trip, the
// orders-per-trip limit, two riders racing for the same trip, stop order by
// map pin, and the admin's zone and trip numbers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

// Shop in Bareilly; the test pins below are 1, 3 and 6 km north of it.
const SHOP = { lat: 28.367, lng: 79.4304 };
const north = (km) => ({ lat: SHOP.lat + km / 111.2, lng: SHOP.lng, accuracy: 10 });

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer({ SHOP_LAT: String(SHOP.lat), SHOP_LNG: String(SHOP.lng) });
  admin = await t.login('admin');
  butcher = await t.login('butcher');
});
after(() => t.close());

const GREEN = '#1d6b4f';
const BLUE = '#2f5d9e';
const addZone = (body) => t.request('POST', '/api/admin/zones', { token: admin, body });
const setTripMax = (n) => t.request('PATCH', '/api/admin/settings', { token: admin, body: { tripMaxOrders: n } });

let phoneSeq = 0;
async function newRider(name = 'Ravi Kumar') {
  const phone = `91000${String(++phoneSeq).padStart(5, '0')}`;
  const created = await t.request('POST', '/api/admin/riders', { token: admin, body: { name, phone, password: 'rider-pass-123' } });
  assert.equal(created.status, 201, created.text);
  const login = await t.request('POST', '/api/rider/login', { body: { phone, password: 'rider-pass-123' } });
  const token = login.body.data.token;
  assert.equal((await t.request('PATCH', '/api/rider/duty', { token, body: { onDuty: true } })).status, 200);
  return { id: created.body.data.id, token };
}

const idOf = (res) => t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);

/** A cash order for a neighbourhood, taken to Ready by the butcher. */
async function readyOrder(area, extra = {}) {
  const res = await t.placeOrder({ area, ...extra });
  assert.equal(res.status, 201, res.text);
  const id = idOf(res);
  for (const status of ['accepted', 'preparing', 'ready']) {
    assert.equal((await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status } })).status, 200);
  }
  return { id, trackingToken: res.body.data.trackingToken };
}

const takeTrip = (rider, orderIds) => t.request('POST', '/api/rider/trips', { token: rider.token, body: { orderIds } });
const board = async (rider) => (await t.request('GET', '/api/rider/orders', { token: rider.token })).body.data;
const tripOf = (id) => t.db.prepare('SELECT trip_id FROM orders WHERE id = ?').pluck().get(id);
const deliver = (rider, id) => {
  const code = t.db.prepare('SELECT delivery_code FROM orders WHERE id = ?').pluck().get(id);
  return t.request('POST', `/api/rider/orders/${id}/deliver`, { token: rider.token, body: { code } });
};
/** Clears the rider's hands so each test starts with room for a full trip. */
async function deliverAll(rider) {
  for (const o of (await board(rider)).mine) assert.equal((await deliver(rider, o.id)).status, 200);
}

// Runs first: with no zones, checkout works exactly as before.
test('without zones the checkout needs no area', async () => {
  const config = await t.request('GET', '/api/config');
  assert.deepEqual(config.body.data.areas, []);
  const res = await t.placeOrder();
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.data.order.areaName, '');
});

test('admin sets up zones by neighbourhood; each neighbourhood belongs to one zone', async () => {
  const green = await addZone({ name: 'Civil Lines', color: GREEN, areas: 'Civil Lines\nModel Town, Rampur Garden\ncivil lines' });
  assert.equal(green.status, 201, green.text);
  assert.deepEqual(green.body.data.areas, ['Civil Lines', 'Model Town', 'Rampur Garden'], 'split on lines and commas, duplicates dropped');

  const blue = await addZone({ name: 'Izatnagar', color: BLUE, areas: ['Izatnagar', 'Suresh Sharma Nagar'] });
  assert.equal(blue.status, 201, blue.text);

  const taken = await addZone({ name: 'Elsewhere', color: BLUE, areas: ['model town'] });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'AREA_TAKEN');
  assert.match(taken.body.error.message, /Civil Lines/);

  const sameName = await addZone({ name: 'civil lines', color: BLUE, areas: ['Kargaina'] });
  assert.equal(sameName.status, 409);
  assert.equal(sameName.body.error.code, 'ZONE_NAME_TAKEN');

  const bad = await addZone({ name: 'X', color: '#ffffff', areas: '' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error.details.name && bad.body.error.details.color && bad.body.error.details.areas);

  assert.equal((await t.request('POST', '/api/admin/zones', { token: butcher, body: { name: 'Nope', color: GREEN, areas: ['Nope'] } })).status, 403);
  assert.equal((await t.request('GET', '/api/admin/zones', { token: butcher })).status, 403);

  const config = await t.request('GET', '/api/config');
  assert.deepEqual(config.body.data.areas, ['Civil Lines', 'Izatnagar', 'Model Town', 'Rampur Garden', 'Suresh Sharma Nagar']);
});

test('once zones exist, the checkout needs a served area and the order keeps its zone', async () => {
  const none = await t.placeOrder();
  assert.equal(none.status, 400);
  assert.ok(none.body.error.details.area);

  const unknown = await t.placeOrder({ area: 'Pilibhit Bypass' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error.message, /don't deliver to Pilibhit Bypass/);

  const ok = await t.placeOrder({ area: 'model town' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.data.order.areaName, 'Model Town', 'stored with the shop spelling');

  const staff = await t.request('GET', `/api/staff/orders/${idOf(ok)}`, { token: butcher });
  assert.equal(staff.body.data.areaName, 'Model Town');
  assert.deepEqual(staff.body.data.zone, { id: staff.body.data.zone.id, name: 'Civil Lines', color: GREEN });
});

test('a switched-off zone is no longer offered or accepted', async () => {
  const z = await addZone({ name: 'Old City', color: GREEN, areas: ['Kutubkhana'] });
  assert.equal(z.status, 201);
  assert.equal((await t.placeOrder({ area: 'Kutubkhana' })).status, 201);
  const off = await t.request('PATCH', `/api/admin/zones/${z.body.data.id}`, { token: admin, body: { isActive: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.isActive, false);
  assert.ok(!(await t.request('GET', '/api/config')).body.data.areas.includes('Kutubkhana'));
  assert.equal((await t.placeOrder({ area: 'Kutubkhana' })).status, 400);

  // Editing the list replaces it.
  const edited = await t.request('PATCH', `/api/admin/zones/${z.body.data.id}`, { token: admin, body: { areas: 'Kutubkhana\nBada Bazar', isActive: true } });
  assert.deepEqual(edited.body.data.areas, ['Bada Bazar', 'Kutubkhana']);
  assert.equal((await t.placeOrder({ area: 'Bada Bazar' })).status, 201);
});

test('orders per trip: 3 by default, the admin can change it, and the rider can never carry more', async () => {
  const zones = await t.request('GET', '/api/admin/zones', { token: admin });
  assert.equal(zones.body.data.tripMaxOrders, 3);
  assert.equal((await setTripMax(0)).status, 400);
  assert.equal((await setTripMax(6)).status, 400);
  assert.equal((await t.request('PATCH', '/api/admin/settings', { token: butcher, body: { tripMaxOrders: 2 } })).status, 403);
  assert.equal((await setTripMax(2)).body.data.tripMaxOrders, 2);

  const rider = await newRider();
  assert.equal((await board(rider)).tripMaxOrders, 2);
  const a = await readyOrder('Civil Lines');
  const b = await readyOrder('Model Town');
  const c = await readyOrder('Rampur Garden');

  const tooMany = await takeTrip(rider, [a.id, b.id, c.id]);
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.code, 'TRIP_FULL');
  assert.equal(tripOf(a.id), null, 'nothing taken when over the limit');

  const trip = await takeTrip(rider, [a.id, b.id]);
  assert.equal(trip.status, 200, trip.text);
  assert.deepEqual(trip.body.data.picked.sort(), [a.id, b.id].sort());
  assert.ok(tripOf(a.id) && tripOf(a.id) === tripOf(b.id), 'one trip');

  const third = await t.request('POST', `/api/rider/orders/${c.id}/pickup`, { token: rider.token });
  assert.equal(third.status, 409);
  assert.equal(third.body.error.code, 'TRIP_FULL');

  // Room again after one delivery: the new order joins the trip still under way.
  assert.equal((await deliver(rider, a.id)).status, 200);
  assert.equal((await t.request('POST', `/api/rider/orders/${c.id}/pickup`, { token: rider.token })).status, 200);
  assert.equal(tripOf(c.id), tripOf(b.id));

  // The customer's tracking page shows the rider as usual.
  const track = await t.request('GET', `/api/orders/${c.trackingToken}`);
  assert.equal(track.body.data.stage, 'out_for_delivery');
  assert.equal(track.body.data.areaName, 'Rampur Garden');

  await deliverAll(rider);
  // A trip that has ended is not reused.
  const d = await readyOrder('Izatnagar');
  assert.equal((await takeTrip(rider, [d.id])).status, 200);
  assert.notEqual(tripOf(d.id), tripOf(c.id));
  await deliverAll(rider);
  assert.equal((await setTripMax(3)).status, 200);
});

test('two riders taking the same trip at once: every order goes to exactly one of them', async () => {
  const one = await newRider('Anil');
  const two = await newRider('Bala');
  const orders = [await readyOrder('Izatnagar'), await readyOrder('Izatnagar'), await readyOrder('Suresh Sharma Nagar')];
  const ids = orders.map((o) => o.id);
  const [r1, r2] = await Promise.all([takeTrip(one, ids), takeTrip(two, ids)]);
  const winners = [r1, r2].filter((r) => r.status === 200);
  assert.equal(winners.length, 1, 'IMMEDIATE transactions: the first rider takes them all');
  const loser = [r1, r2].find((r) => r.status !== 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.body.error.code, 'NOT_READY');
  const owners = t.db.prepare(`SELECT DISTINCT rider_id FROM orders WHERE id IN (${ids.join(',')})`).pluck().all();
  assert.equal(owners.length, 1);
  await deliverAll(r1.status === 200 ? one : two);
});

test('a trip skips orders another rider already took, and keeps the rest', async () => {
  const one = await newRider('Chetan');
  const two = await newRider('Deepak');
  const a = await readyOrder('Civil Lines');
  const b = await readyOrder('Civil Lines');
  assert.equal((await t.request('POST', `/api/rider/orders/${a.id}/pickup`, { token: one.token })).status, 200);
  const res = await takeTrip(two, [a.id, b.id]);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.data.picked, [b.id]);
  assert.equal(res.body.data.skipped.length, 1);
  await deliverAll(one);
  await deliverAll(two);
});

test('stops are listed nearest first from the shop; orders without a pin come last', async () => {
  const rider = await newRider('Faiz');
  const far = await readyOrder('Civil Lines', { location: north(6) });
  const noPin = await readyOrder('Civil Lines');
  const near = await readyOrder('Civil Lines', { location: north(1) });
  assert.equal((await takeTrip(rider, [far.id, noPin.id, near.id])).status, 200);
  const stops = (await board(rider)).mine.map((o) => o.id);
  assert.deepEqual(stops, [near.id, far.id, noPin.id]);
  const first = (await board(rider)).mine[0];
  assert.equal(first.zone.name, 'Civil Lines');
  assert.equal(first.areaName, 'Civil Lines');
  await deliverAll(rider);
});

test('"send again" takes the order out of its trip; the admin sees trips and zone numbers', async () => {
  const rider = await newRider('Gopal');
  const a = await readyOrder('Izatnagar');
  const b = await readyOrder('Izatnagar');
  assert.equal((await takeTrip(rider, [a.id, b.id])).status, 200);
  const report = await t.request('POST', `/api/rider/orders/${b.id}/attempt`, { token: rider.token, body: { reason: 'not_answering' } });
  assert.equal(report.status, 200);
  const again = await t.request('POST', `/api/staff/orders/${b.id}/attempt-resolution`, { token: butcher, body: { resolution: 'retry' } });
  assert.equal(again.status, 200, again.text);
  assert.equal(tripOf(b.id), null);
  assert.equal((await deliver(rider, a.id)).status, 200);

  const today = (await t.request('GET', '/api/rider/today', { token: rider.token })).body.data;
  assert.equal(today.trips, 1);

  const riders = (await t.request('GET', '/api/admin/riders', { token: admin })).body.data;
  const row = riders.find((r) => r.id === rider.id);
  assert.equal(row.trips, 1);
  assert.equal(row.ordersPerTrip, 1, 'the order sent again no longer counts in the trip');

  const zones = (await t.request('GET', '/api/admin/zones', { token: admin })).body.data.zones;
  const izat = zones.find((z) => z.name === 'Izatnagar');
  assert.ok(izat.orders >= 2 && izat.delivered >= 1);
  assert.ok(izat.revenue > 0);
});
