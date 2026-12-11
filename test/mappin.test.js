'use strict';
// Checkout map pin: start point setting, map pictures allowed by the CSP,
// the map library served locally, and a pinned spot (no accuracy) accepted.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { loadConfig } = require('../src/config');

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function server(env) {
  const s = await startServer(env);
  servers.push(s);
  return s;
}

test('the map start point comes from SHOP_LAT/SHOP_LNG', async () => {
  const t = await server({ SHOP_LAT: '28.3670', SHOP_LNG: '79.4304' });
  const res = await t.request('GET', '/api/config');
  assert.deepEqual(res.body.data.mapCenter, { lat: 28.367, lng: 79.4304 });
  const none = await server({});
  assert.equal((await none.request('GET', '/api/config')).body.data.mapCenter, null);
});

test('config refuses half or foreign map start points', () => {
  const base = { BUTCHER_PASSWORD: 'butcher-pass-1', ADMIN_PASSWORD: 'admin-pass-12', SESSION_SECRET: 'x'.repeat(40) };
  assert.throws(() => loadConfig({ ...base, SHOP_LAT: '28.36' }), /SHOP_LAT and SHOP_LNG/);
  assert.throws(() => loadConfig({ ...base, SHOP_LAT: '51.5', SHOP_LNG: '-0.12' }), /place in India/);
  assert.throws(() => loadConfig({ ...base, SHOP_LAT: 'abc', SHOP_LNG: '79' }), /place in India/);
});

test('map pictures are allowed and the map library is served from the shop', async () => {
  const t = await server({});
  const home = await t.request('GET', '/');
  assert.match(home.headers.get('content-security-policy'), /img-src[^;]*https:\/\/tile\.openstreetmap\.org/);
  assert.match(home.text, /id="map-dialog"/);
  for (const file of ['/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css', '/js/mappin.js']) {
    assert.equal((await t.request('GET', file)).status, 200, file);
  }
});

test('a spot pinned on the map (no accuracy radius) is accepted and reaches the shop', async () => {
  const t = await server({});
  const res = await t.placeOrder({ location: { lat: 28.3672149, lng: 79.4301877, accuracy: null } });
  assert.equal(res.status, 201, res.text);
  const row = t.db.prepare('SELECT location_lat, location_lng, location_accuracy_m FROM orders ORDER BY id DESC LIMIT 1').get();
  assert.deepEqual(row, { location_lat: 28.367215, location_lng: 79.430188, location_accuracy_m: null });
});
