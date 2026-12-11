'use strict';
// Phone verification by one-time code before an order is accepted.
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { loadConfig } = require('../src/config');

let t;
before(async () => {
  t = await startServer({ OTP_REQUIRED: 'true' });
});
after(() => t.close());

let phoneSeq = 0;
const nextPhone = () => `98${String(70000000 + ++phoneSeq).padStart(8, '0')}`;
const send = (phone) => t.request('POST', '/api/otp/send', { body: { phone } });
const verify = (phone, challengeId, code) => t.request('POST', '/api/otp/verify', { body: { phone, challengeId, code } });

async function verifiedToken(phone) {
  const sent = await send(phone);
  assert.equal(sent.status, 200, sent.text);
  const ok = await verify(phone, sent.body.data.challengeId, sent.body.data.devCode);
  assert.equal(ok.status, 200, ok.text);
  return ok.body.data.verificationToken;
}

test('the shop tells the storefront that verification is required', async () => {
  const res = await t.request('GET', '/api/config');
  assert.equal(res.body.data.otpRequired, true);
});

test('an order without a verified phone is refused', async () => {
  const res = await t.placeOrder({ phone: nextPhone() });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'PHONE_NOT_VERIFIED');
});

test('send, verify, then order: the order and customer are marked verified', async () => {
  const phone = nextPhone();
  const sent = await send(phone);
  assert.equal(sent.status, 200);
  const { challengeId, devCode, expiresAt, resendAfter } = sent.body.data;
  assert.match(devCode, /^\d{6}$/);
  assert.ok(expiresAt > Date.now() + 4 * 60 * 1000 && resendAfter > Date.now());

  const wrong = await verify(phone, challengeId, devCode === '000000' ? '111111' : '000000');
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error.code, 'OTP_INVALID');
  assert.equal(wrong.body.error.details.attemptsLeft, 4);

  const ok = await verify(phone, challengeId, devCode);
  assert.equal(ok.status, 200);
  const token = ok.body.data.verificationToken;

  const order = await t.placeOrder({ phone, phoneVerificationToken: token });
  assert.equal(order.status, 201, order.text);
  const row = t.db.prepare('SELECT phone_verified, customer_id FROM orders WHERE order_number = ?').get(order.body.data.order.orderNumber);
  assert.equal(row.phone_verified, 1);
  assert.ok(t.db.prepare('SELECT phone_verified_at FROM customers WHERE id = ?').pluck().get(row.customer_id));

  // The verification lasts a while, so a second order soon after needs no new code.
  assert.equal((await t.placeOrder({ phone, phoneVerificationToken: token })).status, 201);
});

test('a verification is tied to the phone number it was made for', async () => {
  const token = await verifiedToken(nextPhone());
  const res = await t.placeOrder({ phone: nextPhone(), phoneVerificationToken: token });
  assert.equal(res.status, 403);
  assert.equal((await t.placeOrder({ phone: nextPhone(), phoneVerificationToken: 'x'.repeat(43) })).status, 403);
});

test('codes are single-use, expire, and lock after 5 wrong guesses', async () => {
  // single use
  const phone = nextPhone();
  const sent = (await send(phone)).body.data;
  assert.equal((await verify(phone, sent.challengeId, sent.devCode)).status, 200);
  const reuse = await verify(phone, sent.challengeId, sent.devCode);
  assert.equal(reuse.body.error.code, 'OTP_EXPIRED');

  // wrong phone for the challenge
  const other = (await send(nextPhone())).body.data;
  assert.equal((await verify(nextPhone(), other.challengeId, other.devCode)).body.error.code, 'OTP_EXPIRED');

  // expiry
  const p2 = nextPhone();
  const s2 = (await send(p2)).body.data;
  t.db.prepare('UPDATE otp_challenges SET expires_at = ? WHERE id = ?').run(Date.now() - 1, s2.challengeId);
  assert.equal((await verify(p2, s2.challengeId, s2.devCode)).body.error.code, 'OTP_EXPIRED');

  // lockout: the right code no longer works after 5 wrong ones
  const p3 = nextPhone();
  const s3 = (await send(p3)).body.data;
  const bad = s3.devCode === '123456' ? '654321' : '123456';
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await verify(p3, s3.challengeId, bad)).body.error.code);
  assert.deepEqual(codes, ['OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_LOCKED']);
  assert.equal((await verify(p3, s3.challengeId, s3.devCode)).body.error.code, 'OTP_LOCKED');
});

test('resend cooldown, hourly limit per phone and daily cap', async () => {
  const phone = nextPhone();
  assert.equal((await send(phone)).status, 200);
  const again = await send(phone);
  assert.equal(again.status, 429);
  assert.equal(again.body.error.code, 'OTP_COOLDOWN');
  assert.ok(again.body.error.details.retryAfterSeconds > 0);

  // Five codes in the last hour (spaced past the cooldown) block a sixth.
  t.db.prepare('DELETE FROM otp_challenges WHERE phone = ?').run(phone);
  const insert = t.db.prepare('INSERT INTO otp_challenges (id, phone, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= 5; i++) insert.run(crypto.randomUUID(), phone, 'x', Date.now() - i * 5 * 60 * 1000, Date.now());
  assert.equal((await send(phone)).body.error.code, 'OTP_LIMIT');

  const capped = await startServer({ OTP_REQUIRED: 'true', OTP_DAILY_LIMIT: '1' });
  try {
    assert.equal((await capped.request('POST', '/api/otp/send', { body: { phone: nextPhone() } })).status, 200);
    const over = await capped.request('POST', '/api/otp/send', { body: { phone: nextPhone() } });
    assert.equal(over.status, 503);
    assert.equal(over.body.error.code, 'OTP_UNAVAILABLE');
  } finally {
    await capped.close();
  }
});

test('codes and tokens are never stored in plain text', async () => {
  const phone = nextPhone();
  const sent = (await send(phone)).body.data;
  const token = (await verify(phone, sent.challengeId, sent.devCode)).body.data.verificationToken;
  const challenge = t.db.prepare('SELECT * FROM otp_challenges WHERE id = ?').get(sent.challengeId);
  assert.ok(!Object.values(challenge).some((v) => String(v) === sent.devCode));
  assert.notEqual(challenge.code_hash, sent.devCode);
  const stored = t.db.prepare('SELECT token_hash FROM phone_verifications').pluck().all();
  assert.ok(!stored.includes(token));
});

test('a retried checkout still succeeds after its verification expired', async () => {
  const phone = nextPhone();
  const token = await verifiedToken(phone);
  const key = crypto.randomUUID();
  assert.equal((await t.placeOrder({ phone, phoneVerificationToken: token }, key)).status, 201);
  t.db.prepare('DELETE FROM phone_verifications').run();
  const retry = await t.placeOrder({ phone, phoneVerificationToken: token }, key);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.replayed, true);
});

test('bad OTP requests are rejected cleanly', async () => {
  assert.equal((await send('12345')).status, 400);
  assert.equal((await t.request('POST', '/api/otp/verify', { body: { phone: nextPhone(), challengeId: 'abc', code: '12' } })).status, 400);
});

test('production refuses the console SMS provider while OTP is required', () => {
  const base = {
    NODE_ENV: 'production',
    BUTCHER_PASSWORD: 'butcher-strong-password-1',
    ADMIN_PASSWORD: 'admin-strong-password-22',
    SESSION_SECRET: 'p'.repeat(48),
    OTP_REQUIRED: 'true',
    PAYMENT_METHODS: 'cod',
  };
  assert.throws(() => loadConfig(base), /SMS_PROVIDER/);
  assert.throws(() => loadConfig({ ...base, SMS_PROVIDER: 'msg91' }), /MSG91_AUTH_KEY/);
  assert.equal(loadConfig({ ...base, SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k', MSG91_TEMPLATE_ID: 't' }).smsProvider, 'msg91');
  assert.equal(loadConfig({ ...base, OTP_REQUIRED: 'false' }).otpRequired, false);
});
