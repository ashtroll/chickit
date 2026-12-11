'use strict';
// Staff authentication, role separation and API protection.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, PASSWORDS } = require('./helpers');

let t;
before(async () => {
  t = await startServer();
});
after(() => t.close());

const STAFF_ENDPOINTS = [
  ['GET', '/api/staff/orders'],
  ['GET', '/api/staff/orders/1'],
  ['PATCH', '/api/staff/orders/1/status', { status: 'accepted' }],
  ['PATCH', '/api/staff/products/1/availability', { isAvailable: false }],
  ['GET', '/api/session'],
  ['POST', '/api/logout'],
];
const ADMIN_ENDPOINTS = [
  ['GET', '/api/admin/dashboard'],
  ['GET', '/api/admin/orders'],
  ['POST', '/api/products', { name: 'X' }],
  ['PUT', '/api/products/1', { name: 'X' }],
  ['DELETE', '/api/products/1'],
];

test('7. staff and admin APIs reject requests without a valid token', async () => {
  for (const [method, url, body] of [...STAFF_ENDPOINTS, ...ADMIN_ENDPOINTS]) {
    const none = await t.request(method, url, { body });
    assert.equal(none.status, 401, `${method} ${url} without token`);
    assert.equal(none.body.error.code, 'UNAUTHORIZED');
    const bogus = await t.request(method, url, { body, token: crypto.randomBytes(32).toString('base64url') });
    assert.equal(bogus.status, 401, `${method} ${url} with bogus token`);
  }
  // nothing changed
  assert.equal(t.db.prepare('SELECT is_available FROM products WHERE id = 1').pluck().get(), 1);
});

test('login: wrong passwords, wrong roles and malformed bodies are refused', async () => {
  let res = await t.request('POST', '/api/login', { body: { role: 'butcher', password: 'wrong-password' } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
  // the admin password does not open the butcher role, and vice versa
  res = await t.request('POST', '/api/login', { body: { role: 'butcher', password: PASSWORDS.admin } });
  assert.equal(res.status, 401);
  res = await t.request('POST', '/api/login', { body: { role: 'admin', password: PASSWORDS.butcher } });
  assert.equal(res.status, 401);
  res = await t.request('POST', '/api/login', { body: { role: 'superuser', password: PASSWORDS.admin } });
  assert.equal(res.status, 400);
  res = await t.request('POST', '/api/login', { body: { role: 'admin' } });
  assert.equal(res.status, 400);
  // responses never echo secrets
  assert.ok(!res.text.includes(PASSWORDS.admin));
});

test('successful login returns a random token that is stored only as a hash', async () => {
  const res = await t.request('POST', '/api/login', { body: { role: 'butcher', password: PASSWORDS.butcher } });
  assert.equal(res.status, 200);
  const { token, role, expiresAt } = res.body.data;
  assert.equal(role, 'butcher');
  assert.ok(token.length >= 43);
  assert.ok(expiresAt > Date.now());
  assert.ok(!res.text.includes(PASSWORDS.butcher));
  const stored = t.db.prepare('SELECT token_hash FROM staff_sessions').pluck().all();
  assert.ok(!stored.includes(token));
  assert.ok(stored.includes(crypto.createHash('sha256').update(token).digest('hex')));

  const session = await t.request('GET', '/api/session', { token });
  assert.equal(session.status, 200);
  assert.equal(session.body.data.role, 'butcher');
});

test('8. butchers cannot use admin endpoints; admins can supervise butcher endpoints', async () => {
  const butcher = await t.login('butcher');
  const admin = await t.login('admin');
  for (const [method, url, body] of ADMIN_ENDPOINTS) {
    const res = await t.request(method, url, { body, token: butcher });
    assert.equal(res.status, 403, `butcher ${method} ${url}`);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  }
  assert.equal(t.db.prepare('SELECT COUNT(*) FROM products').pluck().get(), 7, 'butcher could not delete');

  assert.equal((await t.request('GET', '/api/staff/orders', { token: butcher })).status, 200);
  assert.equal((await t.request('GET', '/api/staff/orders', { token: admin })).status, 200);
  assert.equal((await t.request('GET', '/api/admin/dashboard', { token: admin })).status, 200);
});

test('logout invalidates the token on the server', async () => {
  const token = await t.login('admin');
  assert.equal((await t.request('POST', '/api/logout', { token })).status, 200);
  assert.equal((await t.request('GET', '/api/admin/dashboard', { token })).status, 401);
});

test('expired sessions are refused', async () => {
  const token = await t.login('butcher');
  t.db.prepare('UPDATE staff_sessions SET expires_at = ?').run(Date.now() - 1000);
  const res = await t.request('GET', '/api/staff/orders', { token });
  assert.equal(res.status, 401);
});

test('cross-site state-changing requests are blocked by the Origin check', async () => {
  const token = await t.login('butcher');
  const res = await t.request('PATCH', '/api/staff/products/1/availability', {
    token,
    body: { isAvailable: false },
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(res.status, 403);
  assert.equal(t.db.prepare('SELECT is_available FROM products WHERE id = 1').pluck().get(), 1);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('security headers are set', async () => {
  const res = await t.request('GET', '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  // Razorpay's bank/OTP pop-up must be able to report back to the checkout.
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  const health = await t.request('GET', '/health');
  assert.deepEqual(health.body, { status: 'ok' });
});

test('login attempts are rate limited', async () => {
  const limited = await startServer({ LOGIN_RATE_LIMIT: '3' });
  try {
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await limited.request('POST', '/api/login', { body: { role: 'admin', password: `nope-${i}` } })).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    // even the right password is refused while limited
    const res = await limited.request('POST', '/api/login', { body: { role: 'admin', password: PASSWORDS.admin } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, 'RATE_LIMITED');
  } finally {
    await limited.close();
  }
});

test('same-host requests pass the Origin check even when a proxy changed the scheme', async () => {
  const token = await t.login('butcher');
  const host = new URL(t.base).host;
  for (const origin of [`http://${host}`, `https://${host}`]) {
    const res = await t.request('PATCH', '/api/staff/products/1/availability', { token, body: { isAvailable: true }, headers: { Origin: origin } });
    assert.equal(res.status, 200, origin);
  }
  for (const origin of [`https://${host}.evil.example`, 'null', 'not a url']) {
    const res = await t.request('PATCH', '/api/staff/products/1/availability', { token, body: { isAvailable: true }, headers: { Origin: origin } });
    assert.equal(res.status, 403, origin);
  }
});
