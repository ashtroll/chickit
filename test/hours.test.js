'use strict';
// Ordering hours: no new orders between 9 pm and 6 am (India time).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('./helpers');
const { parseOrderHours, orderingStatus, closedMessage, clockLabel } = require('../src/lib/hours');
const { loadConfig } = require('../src/config');

/** Epoch ms for an India-time wall clock on 2026-12-29. */
const ist = (hh, mm = 0, day = 29) => Date.UTC(2026, 11, day, hh, mm) - 330 * 60 * 1000;
const HOURS = parseOrderHours('06:00-21:00');

test('ordering hours: parsing and labels', () => {
  assert.deepEqual(parseOrderHours('06:00-21:00'), { open: 360, close: 1260 });
  assert.deepEqual(parseOrderHours(' 6:30 - 22:15 '), { open: 390, close: 1335 });
  assert.deepEqual(parseOrderHours('00:00-24:00'), { open: 0, close: 1440 });
  for (const bad of ['', '21:00-06:00', '06:00-06:00', '6-21', '06:60-21:00', '25:00-26:00', null]) {
    assert.equal(parseOrderHours(bad), null, String(bad));
  }
  assert.equal(clockLabel(360), '6 am');
  assert.equal(clockLabel(1260), '9 pm');
  assert.equal(clockLabel(1290), '9:30 pm');
  assert.equal(clockLabel(720), '12 noon');
  assert.equal(closedMessage(HOURS), 'We take orders from 6 am to 9 pm. Please order again after 6 am.');
});

test('ordering hours: open from 6 am, closed from 9 pm, India time', () => {
  assert.equal(orderingStatus(HOURS, ist(5, 59)).isOpen, false);
  assert.equal(orderingStatus(HOURS, ist(5, 59)).opensAt, ist(6, 0)); // later the same morning
  assert.equal(orderingStatus(HOURS, ist(6, 0)).isOpen, true);
  assert.equal(orderingStatus(HOURS, ist(20, 59)).isOpen, true);
  assert.equal(orderingStatus(HOURS, ist(20, 59)).closesAt, ist(21, 0));
  assert.equal(orderingStatus(HOURS, ist(21, 0)).isOpen, false);
  assert.equal(orderingStatus(HOURS, ist(23, 30)).opensAt, ist(6, 0, 30)); // next morning
});

test('config: ORDER_HOURS defaults to 6 am to 9 pm and is checked', () => {
  const base = { BUTCHER_PASSWORD: 'butcher-pass-1', ADMIN_PASSWORD: 'admin-pass-12', SESSION_SECRET: 'x'.repeat(40) };
  assert.deepEqual(loadConfig(base).orderHours, { open: 360, close: 1260 });
  assert.throws(() => loadConfig({ ...base, ORDER_HOURS: '21:00-06:00' }), /ORDER_HOURS/);
});

test('the shop refuses new orders after 9 pm and takes them again from 6 am', async (tt) => {
  let now = ist(22, 15);
  const t = await startServer({ ORDER_HOURS: '06:00-21:00' }, { clock: () => now });
  tt.after(() => t.close());

  const cfg = await t.request('GET', '/api/config');
  assert.equal(cfg.body.data.orderHours.isOpen, false);
  assert.equal(cfg.body.data.orderHours.opensAt, ist(6, 0, 30));
  assert.equal(cfg.body.data.orderHours.openLabel, '6 am');
  assert.equal(cfg.body.data.orderHours.closeLabel, '9 pm');
  assert.equal(cfg.body.data.serverTime, now);

  const closed = await t.placeOrder();
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error.code, 'SHOP_CLOSED');
  assert.match(closed.body.error.message, /6 am to 9 pm/);
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM orders').pluck().get(), 0);

  now = ist(6, 0, 30);
  const key = crypto.randomUUID();
  const open = await t.placeOrder({}, key);
  assert.equal(open.status, 201);

  // A retry of that order that arrives after closing still gets its answer.
  now = ist(21, 5, 30);
  const retry = await t.placeOrder({}, key);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.order.orderNumber, open.body.data.order.orderNumber);
  assert.equal((await t.placeOrder()).status, 409);
});

test('the admin switch opens the shop at night until 6 am, and closes it by day until 9 pm', async (tt) => {
  let now = ist(22, 15);
  const t = await startServer({ ORDER_HOURS: '06:00-21:00' }, { clock: () => now });
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const butcher = await t.login('butcher');
  const config = async () => (await t.request('GET', '/api/config')).body.data.orderHours;
  const flip = (open, token = admin) => t.request('POST', '/api/admin/ordering', { token, body: { open } });

  // Only the admin can flip it.
  assert.equal((await t.request('POST', '/api/admin/ordering', { body: { open: true } })).status, 401);
  assert.equal((await flip(true, butcher)).status, 403);
  assert.equal((await flip('yes')).status, 400);

  // 10:15 pm: closed by the hours. Switch on: orders work until the morning.
  const on = await flip(true);
  assert.equal(on.status, 200);
  assert.equal(on.body.data.isOpen, true);
  assert.equal(on.body.data.override.open, true);
  assert.equal(on.body.data.override.until, ist(6, 0, 30));
  assert.equal(on.body.data.closesAt, ist(21, 0, 30), 'it then stays open through the normal day');
  assert.equal((await config()).isOpen, true);
  assert.equal((await t.placeOrder()).status, 201);
  const dash = await t.request('GET', '/api/admin/dashboard', { token: admin });
  assert.equal(dash.body.data.ordering.override.open, true);

  // 6 am: the switch has run out; the normal hours carry on (open).
  now = ist(6, 0, 30);
  let h = await config();
  assert.equal(h.isOpen, true);
  assert.equal(h.override, null);

  // 10 am: switch off. Customers get a plain "not right now" message.
  now = ist(10, 0, 30);
  const off = await flip(false);
  assert.equal(off.body.data.isOpen, false);
  assert.equal(off.body.data.override.until, ist(21, 0, 30));
  assert.equal(off.body.data.opensAt, ist(6, 0, 31), 'next opening is the following morning');
  const refused = await t.placeOrder();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.message, 'We are not taking orders right now. Please order again after 6 am.');

  // Back to normal hours at once.
  const normal = await flip(null);
  assert.equal(normal.body.data.isOpen, true);
  assert.equal(normal.body.data.override, null);
  assert.equal((await t.placeOrder()).status, 201);

  // Flipping to what the hours already say changes nothing.
  assert.equal((await flip(true)).body.data.override, null);

  // Switched off in the evening: at 9 pm the night closing simply carries on.
  now = ist(20, 0, 30);
  await flip(false);
  now = ist(21, 0, 30);
  h = await config();
  assert.equal(h.isOpen, false);
  assert.equal(h.override, null);
  assert.equal((await t.placeOrder()).body.error.message, 'We take orders from 6 am to 9 pm. Please order again after 6 am.');
});
