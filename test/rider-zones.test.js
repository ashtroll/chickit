'use strict';
// Riders assigned to zones: a rider sees and takes only their zones' orders;
// a zone with nobody on duty goes to the riders of the zones next to it, and
// when those are off too, to every rider on duty. A rider with no zones covers
// every zone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { polygonsNear } = require('../src/lib/geo');

const SHOP = { lat: 28.367, lng: 79.4304 };
const at = (dLat, dLng) => ({ lat: SHOP.lat + dLat, lng: SHOP.lng + dLng, accuracy: 10 });
const box = (lat1, lng1, lat2, lng2) => [
  [SHOP.lat + lat1, SHOP.lng + lng1],
  [SHOP.lat + lat1, SHOP.lng + lng2],
  [SHOP.lat + lat2, SHOP.lng + lng2],
  [SHOP.lat + lat2, SHOP.lng + lng1],
];
// Three zones in a row (west touches centre, centre touches east) and one far
// to the north that touches nothing. 0.01 degrees is about 1 km.
const WEST = box(-0.01, -0.03, 0.01, -0.01);
const CENTRE = box(-0.01, -0.01, 0.01, 0.01);
const EAST = box(-0.01, 0.01, 0.01, 0.03);
const FAR = box(0.03, -0.01, 0.05, 0.01);

let t;
let admin;
let butcher;
const zone = {};
before(async () => {
  t = await startServer({ SHOP_LAT: String(SHOP.lat), SHOP_LNG: String(SHOP.lng) });
  admin = await t.login('admin');
  butcher = await t.login('butcher');
  const colors = ['#1d6b4f', '#b4462b', '#2f5d9e', '#8a5a00'];
  for (const [i, [name, boundary]] of Object.entries([['West', WEST], ['Centre', CENTRE], ['East', EAST], ['Far', FAR]])) {
    const res = await t.request('POST', '/api/admin/zones', { token: admin, body: { name, color: colors[i], boundary } });
    assert.equal(res.status, 201, res.text);
    zone[name] = res.body.data.id;
  }
});
after(() => t.close());

let phoneSeq = 0;
async function newRider(name, zoneIds) {
  const phone = `92000${String(++phoneSeq).padStart(5, '0')}`;
  const created = await t.request('POST', '/api/admin/riders', { token: admin, body: { name, phone, password: 'rider-pass-123', zoneIds } });
  assert.equal(created.status, 201, created.text);
  const login = await t.request('POST', '/api/rider/login', { body: { phone, password: 'rider-pass-123' } });
  const rider = { id: created.body.data.id, token: login.body.data.token };
  await duty(rider, true);
  return rider;
}
const duty = async (rider, onDuty) =>
  assert.equal((await t.request('PATCH', '/api/rider/duty', { token: rider.token, body: { onDuty } })).status, 200);
const board = async (rider) => (await t.request('GET', '/api/rider/orders', { token: rider.token })).body.data;
/** Ready orders a rider sees: { orderId: cover }. */
const sees = async (rider) => Object.fromEntries((await board(rider)).ready.map((o) => [o.id, o.cover]));

async function readyOrder(location) {
  const res = await t.placeOrder({ location });
  assert.equal(res.status, 201, res.text);
  const id = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
  for (const status of ['accepted', 'preparing', 'ready']) {
    assert.equal((await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status } })).status, 200);
  }
  return id;
}

test('neighbouring zones: touching, a small gap, far apart, laid across each other', () => {
  assert.equal(polygonsNear(WEST, CENTRE), true);
  assert.equal(polygonsNear(WEST, EAST), false); // 2 km apart
  assert.equal(polygonsNear(CENTRE, FAR), false);
  const nearlyTouching = box(0.0108, -0.01, 0.02, 0.01); // about 90 m north of CENTRE
  assert.equal(polygonsNear(CENTRE, nearlyTouching), true);
  const across = box(-0.002, -0.05, 0.002, 0.05); // a long strip through CENTRE, no corner inside it
  const tall = box(-0.05, -0.002, 0.05, 0.002);
  assert.equal(polygonsNear(across, tall), true);
});

test('admin gives a rider zones; unknown zones are refused; none means every zone', async () => {
  const rider = await newRider('Asif', [zone.West]);
  let list = (await t.request('GET', '/api/admin/riders', { token: admin })).body.data;
  assert.deepEqual(list.find((r) => r.id === rider.id).zones.map((z) => z.name), ['West']);

  const bad = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { zoneIds: [zone.West, 9999] } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error.details.zoneIds);
  const notList = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { zoneIds: 'West' } });
  assert.equal(notList.status, 400);

  const both = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { zoneIds: [zone.East, zone.West, zone.West] } });
  assert.equal(both.status, 200, both.text);
  assert.deepEqual(both.body.data.zones.map((z) => z.name), ['East', 'West']);

  const none = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { zoneIds: [] } });
  assert.deepEqual(none.body.data.zones, []);
  list = (await t.request('GET', '/api/admin/riders', { token: admin })).body.data;
  assert.deepEqual(list.find((r) => r.id === rider.id).zones, []);
  await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { isActive: false } });
});

test('orders go to the zone riders, then neighbours, then everyone on duty', async () => {
  const west = await newRider('West rider', [zone.West]);
  const east = await newRider('East rider', [zone.East]);
  assert.deepEqual((await board(west)).myZones.map((z) => z.name), ['West']);

  const w = await readyOrder(at(0, -0.02));
  const c = await readyOrder(at(0, 0));
  const e = await readyOrder(at(0, 0.02));
  const f = await readyOrder(at(0.04, 0));

  // Nobody covers Centre: both neighbours see it. Far has no neighbours on duty: everyone sees it.
  assert.deepEqual(await sees(west), { [w]: 'yours', [c]: 'nearby', [f]: 'open' });
  assert.deepEqual(await sees(east), { [e]: 'yours', [c]: 'nearby', [f]: 'open' });

  // Another zone's order cannot be taken, even by asking for it directly.
  const steal = await t.request('POST', `/api/rider/orders/${e}/pickup`, { token: west.token });
  assert.equal(steal.status, 409);
  assert.equal(steal.body.error.code, 'OTHER_ZONE');
  const mixed = await t.request('POST', '/api/rider/trips', { token: west.token, body: { orderIds: [w, e] } });
  assert.equal(mixed.status, 200, mixed.text);
  assert.deepEqual(mixed.body.data.picked, [w]);
  assert.equal(t.db.prepare('SELECT status FROM orders WHERE id = ?').pluck().get(e), 'ready');

  // A Centre rider comes on duty: Centre is theirs alone.
  const centre = await newRider('Centre rider', [zone.Centre]);
  assert.deepEqual(await sees(west), { [f]: 'open' });
  assert.deepEqual(await sees(centre), { [c]: 'yours', [f]: 'open' });

  // The East rider goes off duty: Centre (next door, on duty) covers East; West does not.
  await duty(east, false);
  assert.deepEqual(await sees(centre), { [c]: 'yours', [e]: 'nearby', [f]: 'open' });
  assert.deepEqual(await sees(west), { [f]: 'open' });

  // Centre goes off too: nobody for East or next to it, so it goes to everyone on duty.
  await duty(centre, false);
  assert.deepEqual(await sees(west), { [c]: 'nearby', [e]: 'open', [f]: 'open' });

  // A rider with no zones covers every zone, so nothing is passed on to others.
  const anywhere = await newRider('Anywhere rider', []);
  assert.deepEqual(await sees(anywhere), { [c]: 'yours', [e]: 'yours', [f]: 'yours' });
  assert.deepEqual(await sees(west), {});
  assert.deepEqual((await board(anywhere)).myZones, []);
});
