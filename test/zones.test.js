'use strict';
// Delivery zones and rider trips: zones drawn on the map, the door pin
// deciding the zone (customers never choose), pins outside every zone
// refused, taking a zone's orders in one trip, the orders-per-trip limit,
// two riders racing for the same trip, stop order by map pin, and the
// admin's zone and trip numbers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { pointInPolygon } = require('../src/lib/geo');

// Shop in Bareilly. Distances are rough: 0.009 degrees of latitude is about 1 km.
const SHOP = { lat: 28.367, lng: 79.4304 };
const at = (dLat, dLng = 0) => ({ lat: SHOP.lat + dLat, lng: SHOP.lng + dLng, accuracy: 10 });
/** A rectangle from (lat1, lng1) to (lat2, lng2) relative to the shop. */
const box = (lat1, lng1, lat2, lng2) => [
  [SHOP.lat + lat1, SHOP.lng + lng1],
  [SHOP.lat + lat1, SHOP.lng + lng2],
  [SHOP.lat + lat2, SHOP.lng + lng2],
  [SHOP.lat + lat2, SHOP.lng + lng1],
];
const NORTH = box(0, -0.03, 0.06, 0.03); // north of the shop, about 6 km deep
const SOUTH = box(-0.05, -0.03, 0, 0.03);

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer({ SHOP_LAT: String(SHOP.lat), SHOP_LNG: String(SHOP.lng), SHOP_PHONE: '9876500000' });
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

/** A cash order pinned at `location`, taken to Ready by the butcher. */
async function readyOrder(location) {
  const res = await t.placeOrder({ location });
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
const zoneOf = (id) => t.db.prepare('SELECT zone_id FROM orders WHERE id = ?').pluck().get(id);
const deliver = (rider, id) => {
  const code = t.db.prepare('SELECT delivery_code FROM orders WHERE id = ?').pluck().get(id);
  return t.request('POST', `/api/rider/orders/${id}/deliver`, { token: rider.token, body: { code } });
};
/** Clears the rider's hands so each test starts with room for a full trip. */
async function deliverAll(rider) {
  for (const o of (await board(rider)).mine) assert.equal((await deliver(rider, o.id)).status, 200);
}

let north;
let south;

test('point in zone: inside, outside and on a concave corner', () => {
  assert.equal(pointInPolygon(at(0.01), NORTH), true);
  assert.equal(pointInPolygon(at(-0.01), NORTH), false);
  assert.equal(pointInPolygon(at(0.1), NORTH), false);
  // An L shape: the notch is outside.
  const L = [[0, 0], [0, 2], [1, 2], [1, 1], [2, 1], [2, 0]];
  assert.equal(pointInPolygon({ lat: 0.5, lng: 1.5 }, L), true);
  assert.equal(pointInPolygon({ lat: 1.5, lng: 1.5 }, L), false);
});

// Runs before any zone exists: checkout works exactly as before.
test('without zones the checkout needs no pin', async () => {
  assert.deepEqual((await t.request('GET', '/api/config')).body.data.deliveryArea, []);
  assert.equal((await t.placeOrder()).status, 201);
});

test('admin draws zones on the map; names are unique and the drawing is checked', async () => {
  const n = await addZone({ name: 'Civil Lines', color: GREEN, boundary: NORTH });
  assert.equal(n.status, 201, n.text);
  assert.equal(n.body.data.boundary.length, 4);
  north = n.body.data;
  const s = await addZone({ name: 'Izatnagar', color: BLUE, boundary: SOUTH });
  assert.equal(s.status, 201, s.text);
  south = s.body.data;

  const same = await addZone({ name: 'civil lines', color: BLUE, boundary: SOUTH });
  assert.equal(same.status, 409);
  assert.equal(same.body.error.code, 'ZONE_NAME_TAKEN');

  const twoCorners = await addZone({ name: 'Line', color: GREEN, boundary: NORTH.slice(0, 2) });
  assert.equal(twoCorners.status, 400);
  assert.match(twoCorners.body.error.details.boundary, /at least 3 corners/);
  const abroad = await addZone({ name: 'Abroad', color: GREEN, boundary: [[51.5, -0.1], [51.6, -0.1], [51.6, 0]] });
  assert.equal(abroad.status, 400);
  const bad = await addZone({ name: 'X', color: '#ffffff' });
  assert.ok(bad.body.error.details.name && bad.body.error.details.color && bad.body.error.details.boundary);

  assert.equal((await t.request('POST', '/api/admin/zones', { token: butcher, body: { name: 'Nope', color: GREEN, boundary: NORTH } })).status, 403);

  const config = (await t.request('GET', '/api/config')).body.data;
  assert.equal(config.deliveryArea.length, 2, 'the checkout map gets the outlines');
  assert.ok(!JSON.stringify(config).includes('Civil Lines'), 'but not the zone names');
});

test('once zones exist, the door pin decides the zone and a pin outside every zone is refused', async () => {
  const noPin = await t.placeOrder();
  assert.equal(noPin.status, 400);
  assert.match(noPin.body.error.details.location, /Pin your door/);

  const outside = await t.placeOrder({ location: at(0.2) });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error.message, /don't deliver to this spot yet\. Call 9876500000/);

  const inNorth = await t.placeOrder({ location: at(0.01) });
  assert.equal(inNorth.status, 201, inNorth.text);
  assert.equal(zoneOf(idOf(inNorth)), north.id);
  const inSouth = await t.placeOrder({ location: at(-0.01) });
  assert.equal(zoneOf(idOf(inSouth)), south.id);

  // Anything the customer sends about zones is ignored: the pin decides.
  const sneaky = await t.placeOrder({ location: at(-0.01), zone: north.id, zoneId: north.id });
  assert.equal(zoneOf(idOf(sneaky)), south.id);

  const staff = await t.request('GET', `/api/staff/orders/${idOf(inNorth)}`, { token: butcher });
  assert.deepEqual(staff.body.data.zone, { id: north.id, name: 'Civil Lines', color: GREEN });
});

test('where zones overlap the smaller zone wins; a switched-off zone stops taking orders', async () => {
  const market = await addZone({ name: 'Market', color: BLUE, boundary: box(0.005, -0.005, 0.015, 0.005) });
  assert.equal(market.status, 201);
  assert.equal(zoneOf(idOf(await t.placeOrder({ location: at(0.01) }))), market.body.data.id, 'inside both: the smaller zone');
  assert.equal(zoneOf(idOf(await t.placeOrder({ location: at(0.03) }))), north.id);

  const off = await t.request('PATCH', `/api/admin/zones/${market.body.data.id}`, { token: admin, body: { isActive: false } });
  assert.equal(off.body.data.isActive, false);
  assert.equal(zoneOf(idOf(await t.placeOrder({ location: at(0.01) }))), north.id, 'falls back to the big zone');

  // Redrawing a zone moves its edge.
  const redrawn = await t.request('PATCH', `/api/admin/zones/${south.id}`, { token: admin, body: { boundary: box(-0.02, -0.03, 0, 0.03) } });
  assert.equal(redrawn.status, 200);
  assert.equal((await t.placeOrder({ location: at(-0.03) })).status, 400);
  assert.equal((await t.request('PATCH', `/api/admin/zones/${south.id}`, { token: admin, body: { boundary: SOUTH } })).status, 200);
});

test('orders per trip: 3 by default, the admin can change it, and the rider can never carry more', async () => {
  assert.equal((await t.request('GET', '/api/admin/zones', { token: admin })).body.data.tripMaxOrders, 3);
  assert.equal((await setTripMax(0)).status, 400);
  assert.equal((await setTripMax(6)).status, 400);
  assert.equal((await t.request('PATCH', '/api/admin/settings', { token: butcher, body: { tripMaxOrders: 2 } })).status, 403);
  assert.equal((await setTripMax(2)).body.data.tripMaxOrders, 2);

  const rider = await newRider();
  assert.equal((await board(rider)).tripMaxOrders, 2);
  const a = await readyOrder(at(0.02));
  const b = await readyOrder(at(0.025));
  const c = await readyOrder(at(0.03));

  const tooMany = await takeTrip(rider, [a.id, b.id, c.id]);
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.code, 'TRIP_FULL');
  assert.equal(tripOf(a.id), null, 'nothing taken when over the limit');

  const trip = await takeTrip(rider, [a.id, b.id]);
  assert.equal(trip.status, 200, trip.text);
  assert.ok(tripOf(a.id) && tripOf(a.id) === tripOf(b.id), 'one trip');

  const third = await t.request('POST', `/api/rider/orders/${c.id}/pickup`, { token: rider.token });
  assert.equal(third.status, 409);
  assert.equal(third.body.error.code, 'TRIP_FULL');

  // Room again after one delivery: the new order joins the trip still under way.
  assert.equal((await deliver(rider, a.id)).status, 200);
  assert.equal((await t.request('POST', `/api/rider/orders/${c.id}/pickup`, { token: rider.token })).status, 200);
  assert.equal(tripOf(c.id), tripOf(b.id));

  await deliverAll(rider);
  const d = await readyOrder(at(-0.01));
  assert.equal((await takeTrip(rider, [d.id])).status, 200);
  assert.notEqual(tripOf(d.id), tripOf(c.id), 'a finished trip is not reused');
  await deliverAll(rider);
  assert.equal((await setTripMax(3)).status, 200);
});

test('two riders taking the same trip at once: every order goes to exactly one of them', async () => {
  const one = await newRider('Anil');
  const two = await newRider('Bala');
  const ids = [(await readyOrder(at(-0.01))).id, (await readyOrder(at(-0.02))).id, (await readyOrder(at(-0.03))).id];
  const [r1, r2] = await Promise.all([takeTrip(one, ids), takeTrip(two, ids)]);
  assert.equal([r1, r2].filter((r) => r.status === 200).length, 1);
  const loser = [r1, r2].find((r) => r.status !== 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.body.error.code, 'NOT_READY');
  assert.equal(t.db.prepare(`SELECT COUNT(DISTINCT rider_id) FROM orders WHERE id IN (${ids.join(',')})`).pluck().get(), 1);
  await deliverAll(r1.status === 200 ? one : two);
});

test('a trip skips orders another rider already took, and keeps the rest', async () => {
  const one = await newRider('Chetan');
  const two = await newRider('Deepak');
  const a = await readyOrder(at(0.02));
  const b = await readyOrder(at(0.02));
  assert.equal((await t.request('POST', `/api/rider/orders/${a.id}/pickup`, { token: one.token })).status, 200);
  const res = await takeTrip(two, [a.id, b.id]);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.data.picked, [b.id]);
  assert.equal(res.body.data.skipped.length, 1);
  await deliverAll(one);
  await deliverAll(two);
});

test('stops are listed nearest first from the shop', async () => {
  const rider = await newRider('Faiz');
  const far = await readyOrder(at(0.05));
  const mid = await readyOrder(at(0.03));
  const near = await readyOrder(at(0.008));
  assert.equal((await takeTrip(rider, [far.id, mid.id, near.id])).status, 200);
  const mine = (await board(rider)).mine;
  assert.deepEqual(mine.map((o) => o.id), [near.id, mid.id, far.id]);
  assert.equal(mine[0].zone.name, 'Civil Lines');
  await deliverAll(rider);
});

test('"send again" takes the order out of its trip; the admin sees trips and zone numbers', async () => {
  const rider = await newRider('Gopal');
  const a = await readyOrder(at(-0.01));
  const b = await readyOrder(at(-0.015));
  assert.equal((await takeTrip(rider, [a.id, b.id])).status, 200);
  assert.equal((await t.request('POST', `/api/rider/orders/${b.id}/attempt`, { token: rider.token, body: { reason: 'not_answering' } })).status, 200);
  const again = await t.request('POST', `/api/staff/orders/${b.id}/attempt-resolution`, { token: butcher, body: { resolution: 'retry' } });
  assert.equal(again.status, 200, again.text);
  assert.equal(tripOf(b.id), null);
  assert.equal((await deliver(rider, a.id)).status, 200);

  assert.equal((await t.request('GET', '/api/rider/today', { token: rider.token })).body.data.trips, 1);
  const row = (await t.request('GET', '/api/admin/riders', { token: admin })).body.data.find((r) => r.id === rider.id);
  assert.equal(row.trips, 1);
  assert.equal(row.ordersPerTrip, 1, 'the order sent again no longer counts in the trip');

  const zones = (await t.request('GET', '/api/admin/zones', { token: admin })).body.data.zones;
  const izat = zones.find((z) => z.name === 'Izatnagar');
  assert.ok(izat.orders >= 2 && izat.delivered >= 1 && izat.revenue > 0);
  assert.equal(izat.boundary.length, 4);
});
