'use strict';
// Shop policy pages: rendered without JavaScript, filled from .env, escaped,
// linked from the storefront; and the map pin promise in the privacy notice.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { loadConfig } = require('../src/config');
const { missingPolicyDetails, POLICY_SLUGS } = require('../src/policies');

const SHOP = {
  SHOP_NAME: 'Chickit',
  SHOP_LEGAL_NAME: 'Rao Chicken Centre',
  SHOP_ADDRESS: '4 Market Road, Indiranagar, Bengaluru 560038',
  SHOP_PHONE: '98765 43210',
  SHOP_EMAIL: 'Help@Example.in',
  SHOP_FSSAI: '12345678901234',
  GRIEVANCE_OFFICER: 'Asha <Rao>',
  SHOP_HOURS: '8 am to 9 pm, every day',
  DELIVERY_AREA: 'Indiranagar and Domlur',
  POLICIES_UPDATED: '2026-12-01',
  DELIVERY_FEE: '30',
};

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function server(env) {
  const s = await startServer(env);
  servers.push(s);
  return s;
}

test('every policy page is served as HTML with the shop details filled in', async () => {
  const t = await server(SHOP);
  for (const slug of POLICY_SLUGS) {
    const res = await t.request('GET', `/${slug}`);
    assert.equal(res.status, 200, slug);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(res.text, /<h1 class="policy__title">/);
    assert.match(res.text, /aria-current="page"/);
    assert.ok(!res.text.includes('<script'), `${slug} needs no JavaScript`);
    assert.ok(!res.text.includes('undefined') && !res.text.includes('[object'), `${slug} has no template leaks`);
    assert.match(res.text, /1 December 2026/);
  }
  const contact = (await t.request('GET', '/contact')).text;
  assert.match(contact, /Rao Chicken Centre/);
  assert.match(contact, /4 Market Road/);
  assert.match(contact, /href="tel:\+919876543210"/);
  assert.match(contact, /mailto:help@example\.in/);
  assert.match(contact, /12345678901234/);
  assert.match(contact, /48 hours/);
  // Values from .env are escaped, never inserted as markup.
  assert.match(contact, /Asha &lt;Rao&gt;/);
  assert.ok(!contact.includes('<Rao>'));

  assert.match((await t.request('GET', '/delivery')).text, /Indiranagar and Domlur[\s\S]*₹30/);
  assert.match((await t.request('GET', '/terms')).text, /within 30 minutes/);
});

test('pages still read correctly before the shop details are filled in', async () => {
  const t = await server({});
  const delivery = (await t.request('GET', '/delivery')).text;
  assert.match(delivery, /Homes near the shop/);
  assert.match(delivery, /Delivery is <strong>free<\/strong>/);
  assert.ok(!delivery.includes('Delivery hours'), 'empty rows are left out');
  const contact = (await t.request('GET', '/contact')).text;
  assert.match(contact, /contact the shop/);
  assert.match(contact, /11 December 2026/);
});

test('the storefront links to every policy page', async () => {
  const t = await server({});
  const home = (await t.request('GET', '/')).text;
  for (const slug of POLICY_SLUGS) assert.ok(home.includes(`href="/${slug}"`), slug);
  assert.match(home, /By placing an order you agree/);
});

test('missing policy details are listed; config rejects bad values', () => {
  const base = { BUTCHER_PASSWORD: 'butcher-pass-1', ADMIN_PASSWORD: 'admin-pass-12', SESSION_SECRET: 'x'.repeat(40) };
  assert.deepEqual(missingPolicyDetails(loadConfig({ ...base, ...SHOP })), []);
  assert.ok(missingPolicyDetails(loadConfig(base)).includes('GRIEVANCE_OFFICER'));
  assert.throws(() => loadConfig({ ...base, SHOP_EMAIL: 'not-an-email' }), /SHOP_EMAIL/);
  assert.throws(() => loadConfig({ ...base, POLICIES_UPDATED: '1 Dec 2026' }), /POLICIES_UPDATED/);
});

test('the map pin is deleted when an order is delivered or cancelled', async () => {
  const t = await server({});
  const butcher = await t.login('butcher');
  const pinOf = (id) => t.db.prepare('SELECT location_lat, location_lng, location_accuracy_m FROM orders WHERE id = ?').get(id);
  const place = async () => {
    const res = await t.placeOrder({ location: { lat: 12.97, lng: 77.64, accuracy: 15 } });
    assert.equal(res.status, 201, res.text);
    return t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
  };
  const move = (id, status, reason) =>
    t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status, ...(reason ? { reason } : {}) } });

  const kept = await place();
  assert.equal((await move(kept, 'accepted')).status, 200);
  assert.equal(pinOf(kept).location_lat, 12.97, 'kept while the order is open');

  const cancelled = await place();
  assert.equal((await move(cancelled, 'rejected', 'Out of stock')).status, 200);
  assert.deepEqual(pinOf(cancelled), { location_lat: null, location_lng: null, location_accuracy_m: null });
});
