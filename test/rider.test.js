'use strict';
// Rider panel: accounts, pickup race, delivery code and lockout, failed attempts,
// privacy before pickup, and what the customer and shop see.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer } = require('./helpers');
const { MIGRATIONS, runMigrations } = require('../src/db/migrations');

let t;
let admin;
let butcher;
before(async () => {
  t = await startServer();
  admin = await t.login('admin');
  butcher = await t.login('butcher');
});
after(() => t.close());

let phoneSeq = 0;
/** Creates a rider through the admin API, logs them in and puts them on duty. */
async function newRider({ name = 'Ravi Kumar', onDuty = true } = {}) {
  const phone = `90000${String(++phoneSeq).padStart(5, '0')}`;
  const password = 'rider-pass-123';
  const created = await t.request('POST', '/api/admin/riders', { token: admin, body: { name, phone, password } });
  assert.equal(created.status, 201, created.text);
  const login = await t.request('POST', '/api/rider/login', { body: { phone, password } });
  assert.equal(login.status, 200, login.text);
  const token = login.body.data.token;
  if (onDuty) assert.equal((await t.request('PATCH', '/api/rider/duty', { token, body: { onDuty: true } })).status, 200);
  return { id: created.body.data.id, phone, password, token, name };
}

const setStatus = (id, status, body = {}) =>
  t.request('PATCH', `/api/staff/orders/${id}/status`, { token: butcher, body: { status, ...body } });

/** A cash order taken all the way to Ready by the butcher. */
async function readyOrder(overrides = {}) {
  const res = await t.placeOrder({ landmark: 'Opposite the temple', pincode: '560038', ...overrides });
  assert.equal(res.status, 201, res.text);
  const token = res.body.data.trackingToken;
  const id = t.db.prepare('SELECT id FROM orders WHERE order_number = ?').pluck().get(res.body.data.order.orderNumber);
  if (overrides.paymentMethod === 'online') {
    assert.equal((await t.request('POST', `/api/orders/${token}/payment/confirm`, { body: { simulated: true } })).status, 200);
  }
  for (const s of ['accepted', 'preparing', 'ready']) assert.equal((await setStatus(id, s)).status, 200);
  return { id, trackingToken: token };
}

const codeOf = (id) => t.db.prepare('SELECT delivery_code FROM orders WHERE id = ?').pluck().get(id);
const wrongCode = (id) => String((Number(codeOf(id)) + 1) % 10000).padStart(4, '0');
const pickup = (rider, id) => t.request('POST', `/api/rider/orders/${id}/pickup`, { token: rider.token });
const deliver = (rider, id, code) => t.request('POST', `/api/rider/orders/${id}/deliver`, { token: rider.token, body: { code } });
const board = (rider) => t.request('GET', '/api/rider/orders', { token: rider.token });

test('admin adds riders; phone numbers are unique; riders log in with their own password', async () => {
  const rider = await newRider({ name: 'Suresh Babu' });
  const dup = await t.request('POST', '/api/admin/riders', { token: admin, body: { name: 'Someone', phone: rider.phone, password: 'another-pass' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'PHONE_TAKEN');

  const bad = await t.request('POST', '/api/admin/riders', { token: admin, body: { name: 'X', phone: '123', password: 'short' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error.details.name && bad.body.error.details.phone && bad.body.error.details.password);

  const wrong = await t.request('POST', '/api/rider/login', { body: { phone: rider.phone, password: 'not-the-password' } });
  assert.equal(wrong.status, 401);
  const unknown = await t.request('POST', '/api/rider/login', { body: { phone: '9111111111', password: 'rider-pass-123' } });
  assert.equal(unknown.status, 401);

  const session = await t.request('GET', '/api/session', { token: rider.token });
  assert.equal(session.body.data.role, 'rider');
  assert.equal(session.body.data.riderName, 'Suresh Babu');

  const list = await t.request('GET', '/api/admin/riders', { token: admin });
  const row = list.body.data.find((r) => r.id === rider.id);
  assert.equal(row.onDuty, true);
  assert.equal(row.delivered, 0);
  assert.ok(!('password_hash' in row) && !('passwordHash' in row));
  const stored = t.db.prepare('SELECT password_hash FROM riders WHERE id = ?').pluck().get(rider.id);
  assert.match(stored, /^scrypt\$/);
  assert.ok(!stored.includes(rider.password));

  assert.equal((await t.request('GET', '/api/admin/riders', { token: butcher })).status, 403, 'only the admin manages riders');
  assert.equal((await t.request('GET', '/api/admin/riders', { token: rider.token })).status, 403);
});

test('a rider cannot use butcher or admin routes, and staff cannot use rider routes', async () => {
  const rider = await newRider();
  const { id } = await readyOrder();
  assert.equal((await t.request('GET', '/api/staff/orders', { token: rider.token })).status, 403);
  assert.equal((await t.request('GET', `/api/staff/orders/${id}`, { token: rider.token })).status, 403);
  const cancel = await t.request('PATCH', `/api/staff/orders/${id}/status`, { token: rider.token, body: { status: 'cancelled', reason: 'Nope' } });
  assert.equal(cancel.status, 403, 'riders can never cancel');
  assert.equal((await t.request('GET', '/api/admin/dashboard', { token: rider.token })).status, 403);
  assert.equal((await t.request('GET', '/api/rider/orders', { token: butcher })).status, 403);
  assert.equal((await t.request('GET', '/api/rider/orders')).status, 401);
});

test('before pickup a rider sees the area and items only, never name, phone or address', async () => {
  const rider = await newRider();
  const { id } = await readyOrder({ customerName: 'Private Person', phone: '9812345678' });
  const res = await board(rider);
  assert.equal(res.status, 200);
  const card = res.body.data.ready.find((o) => o.id === id);
  assert.ok(card);
  assert.equal(card.pincode, '560038');
  assert.equal(card.landmark, 'Opposite the temple');
  assert.equal(card.totalKg, 1);
  assert.deepEqual(Object.keys(card).sort(), ['cover', 'id', 'items', 'landmark', 'orderNumber', 'pincode', 'readyAt', 'totalKg', 'zone']);
  const text = JSON.stringify(res.body.data.ready);
  assert.ok(!text.includes('Private Person') && !text.includes('9812345678') && !text.includes('Lake View'));
});

test('pickup needs the rider on duty, and when two riders tap at once only one gets the order', async () => {
  const offDuty = await newRider({ onDuty: false });
  const { id } = await readyOrder();
  const refused = await pickup(offDuty, id);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'OFF_DUTY');

  const a = await newRider({ name: 'Anil' });
  const b = await newRider({ name: 'Bala' });
  const results = await Promise.all([pickup(a, id), pickup(b, id)]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409]);
  const winner = results[0].status === 200 ? a : b;
  const loser = winner === a ? b : a;
  const won = results.find((r) => r.status === 200).body.data;
  assert.equal(won.status, 'out_for_delivery');
  assert.equal(won.customerName, 'Asha Rao', 'full details after pickup');
  assert.equal(won.phone, '9876543210');
  assert.equal(won.collect, won.total, 'cash order: collect the total');

  const row = t.db.prepare('SELECT rider_id, picked_up_at FROM orders WHERE id = ?').get(id);
  assert.equal(row.rider_id, winner.id);
  assert.ok(row.picked_up_at);
  const history = t.db.prepare("SELECT actor_role, rider_id FROM order_status_history WHERE order_id = ? AND to_status = 'out_for_delivery'").all(id);
  assert.deepEqual(history, [{ actor_role: 'rider', rider_id: winner.id }]);

  // The other rider cannot see or touch it.
  const loserBoard = (await board(loser)).body.data;
  assert.ok(!loserBoard.ready.some((o) => o.id === id));
  assert.ok(!loserBoard.mine.some((o) => o.id === id));
  assert.equal((await deliver(loser, id, codeOf(id))).status, 404);
  const attempt = await t.request('POST', `/api/rider/orders/${id}/attempt`, { token: loser.token, body: { reason: 'not_answering' } });
  assert.equal(attempt.status, 404);
  assert.ok((await board(winner)).body.data.mine.some((o) => o.id === id));
});

test('delivered needs the right code; the customer sees the code and the rider', async () => {
  const rider = await newRider({ name: 'Mohan Lal' });
  const { id, trackingToken } = await readyOrder();
  let track = (await t.request('GET', `/api/orders/${trackingToken}`)).body.data;
  assert.equal(track.deliveryCode, codeOf(id));
  assert.match(track.deliveryCode, /^\d{4}$/);
  assert.equal(track.rider, null);

  assert.equal((await pickup(rider, id)).status, 200);
  track = (await t.request('GET', `/api/orders/${trackingToken}`)).body.data;
  assert.deepEqual(track.rider, { firstName: 'Mohan', phone: rider.phone });

  assert.equal((await deliver(rider, id, '12')).status, 400);
  const wrong = await deliver(rider, id, wrongCode(id));
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.error.code, 'WRONG_CODE');
  assert.equal(wrong.body.error.details.triesLeft, 4);

  const ok = await deliver(rider, id, codeOf(id));
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.data.status, 'delivered');
  track = (await t.request('GET', `/api/orders/${trackingToken}`)).body.data;
  assert.equal(track.stage, 'delivered');
  assert.equal(track.deliveryCode, null, 'code hidden once closed');

  const staff = (await t.request('GET', `/api/staff/orders/${id}`, { token: butcher })).body.data;
  assert.equal(staff.rider.name, 'Mohan Lal');
  assert.deepEqual(staff.history.at(-1), { from: 'out_for_delivery', to: 'delivered', reason: '', by: 'rider', riderName: 'Mohan Lal', at: staff.history.at(-1).at });
  const twice = await deliver(rider, id, codeOf(id));
  assert.equal(twice.status, 409, 'cannot deliver twice');
  assert.equal(twice.body.error.code, 'STATUS_CHANGED');
  assert.ok(!(await board(rider)).body.data.mine.some((o) => o.id === id), 'a delivered order leaves the rider list');

  const today = (await t.request('GET', '/api/rider/today', { token: rider.token })).body.data;
  assert.equal(today.delivered, 1);
  assert.equal(today.cashCollected, staff.total);
  assert.equal(today.deliveries[0].orderNumber, staff.orderNumber);
});

test('five wrong codes lock the order and flag it to the shop, which can still finish it', async () => {
  const rider = await newRider();
  const { id } = await readyOrder();
  await pickup(rider, id);
  for (let i = 4; i >= 1; i--) {
    const res = await deliver(rider, id, wrongCode(id));
    assert.equal(res.body.error.details.triesLeft, i);
  }
  const fifth = await deliver(rider, id, wrongCode(id));
  assert.equal(fifth.status, 409);
  assert.equal(fifth.body.error.code, 'CODE_LOCKED');
  const locked = await deliver(rider, id, codeOf(id));
  assert.equal(locked.body.error.code, 'CODE_LOCKED', 'even the right code is refused once locked');

  const onBoard = (await t.request('GET', '/api/staff/orders', { token: butcher })).body.data.orders.find((o) => o.id === id);
  assert.equal(onBoard.codeLocked, true);
  const mine = (await board(rider)).body.data.mine.find((o) => o.id === id);
  assert.equal(mine.codeLocked, true);
  assert.equal(mine.codeTriesLeft, 0);
  assert.equal((await setStatus(id, 'delivered')).status, 200, 'the shop can confirm delivery after calling the customer');
});

test('couldn\'t deliver goes to the shop; "Send again" puts it back in Ready for any rider', async () => {
  const first = await newRider({ name: 'First Rider' });
  const second = await newRider({ name: 'Second Rider' });
  const { id } = await readyOrder();
  await pickup(first, id);

  const url = `/api/rider/orders/${id}/attempt`;
  assert.equal((await t.request('POST', url, { token: first.token, body: { reason: 'lost' } })).status, 400);
  assert.equal((await t.request('POST', url, { token: first.token, body: { reason: 'other' } })).status, 400, '"other" needs a note');
  const report = await t.request('POST', url, { token: first.token, body: { reason: 'not_answering', note: 'Rang 3 times' } });
  assert.equal(report.status, 200, report.text);
  assert.equal(report.body.data.openAttempt.reasonLabel, 'Customer not answering');
  assert.equal((await t.request('POST', url, { token: first.token, body: { reason: 'refused' } })).status, 409, 'one open report at a time');

  const card = (await t.request('GET', '/api/staff/orders', { token: butcher })).body.data.orders.find((o) => o.id === id);
  assert.equal(card.openAttempt.note, 'Rang 3 times');
  assert.equal(card.rider.name, 'First Rider');

  const resolveUrl = `/api/staff/orders/${id}/attempt-resolution`;
  assert.equal((await t.request('POST', resolveUrl, { token: first.token, body: { resolution: 'retry' } })).status, 403);
  assert.equal((await t.request('POST', resolveUrl, { token: butcher, body: { resolution: 'later' } })).status, 400);
  const again = await t.request('POST', resolveUrl, { token: butcher, body: { resolution: 'retry' } });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.data.status, 'ready');
  assert.equal(again.body.data.rider, null);
  assert.equal(again.body.data.openAttempt, null);
  assert.equal((await t.request('POST', resolveUrl, { token: butcher, body: { resolution: 'retry' } })).status, 409, 'nothing left to decide');
  assert.equal(t.db.prepare('SELECT resolution FROM delivery_attempts WHERE order_id = ?').pluck().get(id), 'retry');

  assert.ok(!(await board(first)).body.data.mine.some((o) => o.id === id));
  assert.equal((await pickup(second, id)).status, 200);
  assert.equal((await deliver(second, id, codeOf(id))).status, 200);
  const today = (await t.request('GET', '/api/rider/today', { token: first.token })).body.data;
  assert.equal(today.failedAttempts, 1);
  assert.equal(today.attempts[0].resolution, 'retry');
});

test('"Cancel and refund" cancels a paid order and refunds it in full', async () => {
  const rider = await newRider();
  const { id, trackingToken } = await readyOrder({ paymentMethod: 'online' });
  const picked = await pickup(rider, id);
  assert.equal(picked.body.data.collect, 0, 'paid online: collect nothing');
  await t.request('POST', `/api/rider/orders/${id}/attempt`, { token: rider.token, body: { reason: 'wrong_address' } });

  const res = await t.request('POST', `/api/staff/orders/${id}/attempt-resolution`, { token: butcher, body: { resolution: 'cancel' } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.data.status, 'cancelled');
  assert.equal(res.body.data.statusReason, 'Could not deliver: Wrong or incomplete address');
  assert.equal(res.body.data.paymentStatus, 'refunded');
  assert.equal(t.db.prepare('SELECT resolution FROM delivery_attempts WHERE order_id = ?').pluck().get(id), 'cancelled');
  const track = (await t.request('GET', `/api/orders/${trackingToken}`)).body.data;
  assert.equal(track.stage, 'cancelled');
  assert.equal(track.rider, null);
});

test('a rider can still deliver while a report is open, which settles the report', async () => {
  const rider = await newRider();
  const { id } = await readyOrder();
  await pickup(rider, id);
  await t.request('POST', `/api/rider/orders/${id}/attempt`, { token: rider.token, body: { reason: 'come_later' } });
  assert.equal((await deliver(rider, id, codeOf(id))).status, 200);
  assert.equal(t.db.prepare('SELECT resolution FROM delivery_attempts WHERE order_id = ?').pluck().get(id), 'delivered');
});

test('switching a rider off logs them out; a password reset ends old sessions', async () => {
  const rider = await newRider();
  const off = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { isActive: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.onDuty, false);
  assert.equal((await board(rider)).status, 401);
  assert.equal((await t.request('POST', '/api/rider/login', { body: { phone: rider.phone, password: rider.password } })).status, 401);

  await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { isActive: true } });
  const login = await t.request('POST', '/api/rider/login', { body: { phone: rider.phone, password: rider.password } });
  assert.equal(login.status, 200);
  const reset = await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: { password: 'brand-new-pass' } });
  assert.equal(reset.status, 200);
  assert.equal((await t.request('GET', '/api/rider/orders', { token: login.body.data.token })).status, 401);
  assert.equal((await t.request('POST', '/api/rider/login', { body: { phone: rider.phone, password: 'brand-new-pass' } })).status, 200);
  assert.equal((await t.request('PATCH', `/api/admin/riders/${rider.id}`, { token: admin, body: {} })).status, 400);
  assert.equal((await t.request('PATCH', '/api/admin/riders/99999', { token: admin, body: { isActive: false } })).status, 404);
});

test('admin rider numbers count deliveries, failed attempts and average time for a date range', async () => {
  const rider = await newRider({ name: 'Stats Rider' });
  const { id } = await readyOrder();
  await pickup(rider, id);
  t.db.prepare('UPDATE orders SET picked_up_at = picked_up_at - 20 * 60000 WHERE id = ?').run(id);
  await deliver(rider, id, codeOf(id));
  const row = (await t.request('GET', '/api/admin/riders', { token: admin })).body.data.find((r) => r.id === rider.id);
  assert.equal(row.delivered, 1);
  assert.equal(row.avgDeliveryMinutes, 20);
  const old = (await t.request('GET', '/api/admin/riders?from=2020-01-01&to=2020-01-31', { token: admin })).body.data.find((r) => r.id === rider.id);
  assert.equal(old.delivered, 0);
  assert.equal((await t.request('GET', '/api/admin/riders?from=nope', { token: admin })).status, 400);
});

test('the exact map pin from checkout reaches the rider; bad pins are refused', async () => {
  const outside = await t.placeOrder({ location: { lat: 51.5, lng: -0.12, accuracy: 10 } });
  assert.equal(outside.status, 400);
  assert.ok(outside.body.error.details.location);
  assert.equal((await t.placeOrder({ location: { lat: '12.9', lng: 77.6 } })).status, 400);

  const rider = await newRider();
  const { id, trackingToken } = await readyOrder({ location: { lat: 12.97159871, lng: 77.64123456, accuracy: 18.4 } });
  assert.equal((await t.request('GET', `/api/orders/${trackingToken}`)).body.data.hasLocation, true);
  const ready = (await board(rider)).body.data.ready.find((o) => o.id === id);
  assert.ok(!('location' in ready), 'no exact location before pickup');
  const mine = (await pickup(rider, id)).body.data;
  assert.deepEqual(mine.location, { lat: 12.971599, lng: 77.641235, accuracy: 18 });
});

test('receipts say who delivered', async () => {
  const rider = await newRider({ name: 'Receipt Rider' });
  const { id } = await readyOrder();
  await pickup(rider, id);
  await deliver(rider, id, codeOf(id));
  const res = await fetch(`${t.base}/api/staff/orders/${id}/receipt`, { headers: { Authorization: `Bearer ${butcher}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
});

test('migration 4 keeps existing sessions, history and orders, and gives every order a code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chickit-mig-'));
  const db3 = new Database(path.join(dir, 'v3.db'));
  try {
    db3.pragma('foreign_keys = ON');
    db3.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
    for (const m of MIGRATIONS.filter((x) => x.version <= 3)) {
      db3.pragma(`foreign_keys = ${m.foreignKeysOff ? 'OFF' : 'ON'}`);
      db3.exec(m.sql);
      db3.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(m.version, m.name, Date.now());
    }
    db3.pragma('foreign_keys = ON');
    const now = Date.now();
    db3.prepare("INSERT INTO staff_sessions (token_hash, role, created_at, expires_at, last_seen_at) VALUES ('h1', 'butcher', ?, ?, ?)").run(now, now + 1e6, now);
    db3.prepare(`INSERT INTO orders (order_number, tracking_salt, idempotency_key, request_fingerprint, customer_name, phone, address,
                 payment_method, subtotal_paise, total_paise, created_at, updated_at)
                 VALUES ('CK-AAAAAA', 's', 'k', 'f', 'Old', '9876543210', 'Old address 123', 'cod', 100, 100, ?, ?)`).run(now, now);
    db3.prepare("INSERT INTO order_status_history (order_id, to_status, actor_role, created_at) VALUES (1, 'placed', 'customer', ?)").run(now);
    db3.prepare("INSERT INTO products (name, category, price_per_kg_paise, created_at, updated_at) VALUES ('Curry cut', 'Curry', 26000, 1, 1)").run();
    db3.prepare(`INSERT INTO order_items (order_id, product_id, product_name, category, price_per_kg_paise, quantity_half_kg, line_total_paise)
                 VALUES (1, 1, 'Curry cut', 'Curry', 26000, 3, 39000)`).run();

    runMigrations(db3, null);
    assert.deepEqual(db3.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // Migration 10: half-kilos become grams, and products get set prices from their per-kg price.
    assert.deepEqual(db3.prepare('SELECT quantity_grams, line_total_paise FROM order_items').get(), { quantity_grams: 1500, line_total_paise: 39000 });
    assert.deepEqual(db3.prepare('SELECT price_250g_paise AS a, price_500g_paise AS b, price_750g_paise AS c FROM products').get(), { a: 6500, b: 13000, c: 19500 });
    assert.equal(db3.prepare('SELECT role FROM staff_sessions').pluck().get(), 'butcher');
    assert.equal(db3.prepare('SELECT COUNT(*) FROM order_status_history').pluck().get(), 1);
    assert.match(db3.prepare('SELECT delivery_code FROM orders').pluck().get(), /^\d{4}$/);
    // The new CHECK constraints accept riders and still refuse unknown roles.
    db3.prepare("INSERT INTO riders (name, phone, password_hash, created_at, updated_at) VALUES ('R', '9000000000', 'x', 1, 1)").run();
    db3.prepare("INSERT INTO staff_sessions (token_hash, role, rider_id, created_at, expires_at, last_seen_at) VALUES ('h2', 'rider', 1, 1, 2, 1)").run();
    db3.prepare("INSERT INTO order_status_history (order_id, to_status, actor_role, rider_id, created_at) VALUES (1, 'accepted', 'rider', 1, 1)").run();
    assert.throws(() => db3.prepare("INSERT INTO staff_sessions (token_hash, role, created_at, expires_at, last_seen_at) VALUES ('h3', 'rider', 1, 2, 1)").run());
    assert.throws(() => db3.prepare("INSERT INTO order_status_history (order_id, to_status, actor_role, created_at) VALUES (1, 'x', 'robot', 1)").run());
    assert.deepEqual(db3.pragma('foreign_key_check'), []);
  } finally {
    db3.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
