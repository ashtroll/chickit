'use strict';
// Checkout options: the cash-on-delivery limit, OTP only for pay-on-delivery
// orders, WhatsApp code delivery and the Google map page.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { loadConfig } = require('../src/config');
const { createSmsSender } = require('../src/services/sms');
const { createLogger } = require('../src/lib/logger');

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function server(env) {
  const s = await startServer(env);
  servers.push(s);
  return s;
}

const BASE = {
  NODE_ENV: 'test',
  BUTCHER_PASSWORD: 'butcher-test-password',
  ADMIN_PASSWORD: 'admin-test-password',
  SESSION_SECRET: 's'.repeat(48),
};

let phoneSeq = 0;
const nextPhone = () => `97${String(10000000 + ++phoneSeq).padStart(8, '0')}`;

// ------------------------------------------------------------ Cash limit
test('orders above COD_MAX_ORDER must be paid online', async () => {
  const t = await server({ COD_MAX_ORDER: '300', PAYMENT_GATEWAY: 'simulator' });
  assert.equal((await t.request('GET', '/api/config')).body.data.codMaxAmount, 300);

  const product = (await t.request('GET', '/api/products')).body.data.find((p) => p.id === 2);
  const kgOver = Math.ceil((300 / product.pricePerKg) * 2 + 1) / 2; // first half-kg step above ₹300
  assert.ok(kgOver * product.pricePerKg > 300 && kgOver <= 20, 'test needs a product priced so the limit is reachable');

  for (const paymentMethod of ['cod', 'upi_on_delivery']) {
    const big = await t.placeOrder({ phone: nextPhone(), paymentMethod, items: [{ productId: 2, quantityKg: kgOver }] });
    assert.equal(big.status, 409, big.text);
    assert.equal(big.body.error.code, 'PAY_ONLINE_REQUIRED');
    assert.match(big.body.error.message, /₹300/);
  }
  const online = await t.placeOrder({ phone: nextPhone(), paymentMethod: 'online', items: [{ productId: 2, quantityKg: kgOver }] });
  assert.equal(online.status, 201, online.text);

  const small = await t.placeOrder({ phone: nextPhone(), paymentMethod: 'cod', items: [{ productId: 2, quantityKg: 0.5 }] });
  if (0.5 * product.pricePerKg <= 300) assert.equal(small.status, 201, small.text);
});

test('an order exactly at the limit may still be paid on delivery', async () => {
  const t = await server({ PAYMENT_GATEWAY: 'simulator' });
  const product = (await t.request('GET', '/api/products')).body.data.find((p) => p.id === 2);
  const t2 = await server({ COD_MAX_ORDER: String(product.pricePerKg), PAYMENT_GATEWAY: 'simulator' });
  const res = await t2.placeOrder({ phone: nextPhone(), paymentMethod: 'cod', items: [{ productId: 2, quantityKg: 1 }] });
  assert.equal(res.status, 201, res.text);
});

test('the cash limit defaults to ₹1,000, 0 turns it off, and it is ignored without online payment', () => {
  assert.equal(loadConfig({ ...BASE, PAYMENT_METHODS: 'online,cod', PAYMENT_GATEWAY: 'simulator' }).codMaxRupees, 1000);
  assert.equal(loadConfig({ ...BASE, PAYMENT_METHODS: 'online,cod', PAYMENT_GATEWAY: 'simulator', COD_MAX_ORDER: '0' }).codMaxRupees, 0);
  // With no online option a large order would have nowhere to go.
  assert.equal(loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', COD_MAX_ORDER: '500' }).codMaxRupees, 0);
  assert.throws(() => loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', COD_MAX_ORDER: '-5' }), /COD_MAX_ORDER/);
});

// ------------------------------------------------------------ OTP for pay-on-delivery only
test('OTP_REQUIRED=cod asks for a code on pay-on-delivery orders only', async () => {
  const t = await server({ OTP_REQUIRED: 'cod', PAYMENT_GATEWAY: 'simulator' });
  const cfg = (await t.request('GET', '/api/config')).body.data;
  assert.equal(cfg.otpFor, 'cod');
  assert.equal(cfg.otpRequired, true);

  const online = await t.placeOrder({ phone: nextPhone(), paymentMethod: 'online' });
  assert.equal(online.status, 201, online.text);
  for (const paymentMethod of ['cod', 'upi_on_delivery']) {
    const res = await t.placeOrder({ phone: nextPhone(), paymentMethod });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.body.error.code, 'PHONE_NOT_VERIFIED');
  }

  const phone = nextPhone();
  const sent = await t.request('POST', '/api/otp/send', { body: { phone } });
  const ok = await t.request('POST', '/api/otp/verify', { body: { phone, challengeId: sent.body.data.challengeId, code: sent.body.data.devCode } });
  const verified = await t.placeOrder({ phone, paymentMethod: 'cod', phoneVerificationToken: ok.body.data.verificationToken });
  assert.equal(verified.status, 201, verified.text);
});

test('OTP_REQUIRED accepts true, cod or false only', () => {
  const cfg = (v) => loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', OTP_REQUIRED: v });
  assert.equal(cfg('true').otpFor, 'all');
  assert.equal(cfg('COD').otpFor, 'cod');
  assert.equal(cfg('false').otpFor, 'none');
  assert.equal(cfg('false').otpRequired, false);
  assert.equal(loadConfig({ ...BASE, PAYMENT_METHODS: 'cod' }).otpFor, 'none');
  assert.throws(() => cfg('yes'), /OTP_REQUIRED/);
});

// ------------------------------------------------------------ WhatsApp
const WHATSAPP = { SMS_PROVIDER: 'whatsapp', WHATSAPP_TOKEN: 'EAAtesttoken', WHATSAPP_PHONE_NUMBER_ID: '123456789012345' };

test('the WhatsApp provider needs its token and phone number ID', () => {
  const env = { ...BASE, PAYMENT_METHODS: 'cod', OTP_REQUIRED: 'true' };
  assert.throws(() => loadConfig({ ...env, SMS_PROVIDER: 'whatsapp' }), /WHATSAPP_TOKEN/);
  assert.throws(() => loadConfig({ ...env, ...WHATSAPP, WHATSAPP_PHONE_NUMBER_ID: '+91 98765' }), /WHATSAPP_PHONE_NUMBER_ID/);
  assert.throws(() => loadConfig({ ...env, ...WHATSAPP, WHATSAPP_TEMPLATE: 'Bad Name' }), /WHATSAPP_TEMPLATE/);
  const cfg = loadConfig({ ...env, ...WHATSAPP });
  assert.equal(cfg.otpChannel, 'whatsapp');
  assert.equal(cfg.whatsappTemplate, 'chickit_otp');
  // WhatsApp counts as a real provider in production.
  const prod = loadConfig({ ...env, ...WHATSAPP, NODE_ENV: 'production', BUTCHER_PASSWORD: 'butcher-strong-password-1', ADMIN_PASSWORD: 'admin-strong-password-22' });
  assert.equal(prod.smsProvider, 'whatsapp');
});

async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test('a WhatsApp code is sent as the approved authentication template', async () => {
  const config = loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', OTP_REQUIRED: 'true', ...WHATSAPP });
  const sender = createSmsSender(config, createLogger('silent'));
  const calls = [];
  await withFetch(
    async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
    },
    () => sender.sendOtp('9876543210', '482913'),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v23.0/123456789012345/messages');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer EAAtesttoken');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.to, '919876543210');
  assert.equal(body.type, 'template');
  assert.equal(body.template.name, 'chickit_otp');
  assert.deepEqual(body.template.language, { code: 'en' });
  assert.deepEqual(body.template.components, [
    { type: 'body', parameters: [{ type: 'text', text: '482913' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '482913' }] },
  ]);
});

test('WhatsApp failures become clear messages, without leaking the code', async () => {
  const config = loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', OTP_REQUIRED: 'true', ...WHATSAPP });
  const logged = [];
  const logger = { ...createLogger('silent'), error: (msg, detail) => logged.push({ msg, detail }) };
  const sender = createSmsSender(config, logger);
  const reply = (status, payload) => async () => new Response(JSON.stringify(payload), { status });

  await assert.rejects(
    withFetch(reply(400, { error: { code: 131026, message: 'Message undeliverable' } }), () => sender.sendOtp('9876543210', '111222')),
    (err) => err.status === 422 && err.code === 'NOT_ON_WHATSAPP',
  );
  await assert.rejects(
    withFetch(reply(500, { error: { code: 1, message: 'Unknown error' } }), () => sender.sendOtp('9876543210', '333444')),
    (err) => err.status === 502 && err.code === 'SMS_FAILED',
  );
  await assert.rejects(
    withFetch(async () => {
      throw new TypeError('network down');
    }, () => sender.sendOtp('9876543210', '555666')),
    (err) => err.code === 'SMS_FAILED',
  );
  const text = JSON.stringify(logged);
  for (const code of ['111222', '333444', '555666', 'EAAtesttoken']) assert.ok(!text.includes(code), `log leaked ${code}`);
});

test('the storefront is told codes come by WhatsApp', async () => {
  const t = await server({ OTP_REQUIRED: 'true', ...WHATSAPP });
  assert.equal((await t.request('GET', '/api/config')).body.data.otpChannel, 'whatsapp');
  const res = await t.placeOrder({ phone: nextPhone() });
  assert.equal(res.status, 403);
  assert.match(res.body.error.message, /WhatsApp/);
});

// ------------------------------------------------------------ Google map page
test('without a Google key the checkout uses OpenStreetMap and /map-pick does not exist', async () => {
  const t = await server({});
  assert.equal((await t.request('GET', '/api/config')).body.data.mapProvider, 'osm');
  assert.equal((await t.request('GET', '/map-pick')).status, 404);
});

test('with a Google key, /map-pick serves the map with its own policy and the shop stays strict', async () => {
  const key = 'AIzaSyTest_key-0123456789abcdefghijk';
  const t = await server({ GOOGLE_MAPS_KEY: key });
  assert.equal((await t.request('GET', '/api/config')).body.data.mapProvider, 'google');

  const page = await t.request('GET', '/map-pick');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes(`data-key="${key}"`));
  assert.ok(page.text.includes('<script src="/js/mapframe.js"></script>'));
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /script-src 'self' https:\/\/\*\.googleapis\.com/);
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');

  // The storefront may frame its own pages, and keeps the strict script policy.
  const home = await t.request('GET', '/');
  const mainCsp = home.headers.get('content-security-policy');
  assert.match(mainCsp, /frame-src 'self'/);
  assert.doesNotMatch(mainCsp, /unsafe-eval/);
  assert.doesNotMatch(mainCsp, /googleapis/);
});

test('a malformed Google key is refused at startup', () => {
  assert.throws(() => loadConfig({ ...BASE, PAYMENT_METHODS: 'cod', GOOGLE_MAPS_KEY: 'not a key <script>' }), /GOOGLE_MAPS_KEY/);
});

test('the privacy policy names WhatsApp and Google only when they are switched on', async () => {
  const plain = await server({});
  const p1 = (await plain.request('GET', '/privacy')).text;
  assert.match(p1, /OpenStreetMap/);
  assert.doesNotMatch(p1, /Meta \(WhatsApp\)/);
  assert.doesNotMatch(p1, /Google Maps/);

  const both = await server({ OTP_REQUIRED: 'cod', ...WHATSAPP, GOOGLE_MAPS_KEY: 'AIzaSyTest_key-0123456789abcdefghijk' });
  const p2 = (await both.request('GET', '/privacy')).text;
  assert.match(p2, /Meta \(WhatsApp\)/);
  assert.match(p2, /Google Maps/);
  assert.match(p2, /code sent on WhatsApp/);
});

test('pages, scripts and styles are re-checked on every visit so a deploy shows at once', async () => {
  const t = await server({});
  for (const url of ['/', '/js/store.js', '/js/mappin.js', '/css/app.css']) {
    const res = await t.request('GET', url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('cache-control'), 'no-cache', url);
  }
  const font = await t.request('GET', '/fonts/archivo-latin-ext-wdth.woff2');
  assert.match(font.headers.get('cache-control'), /immutable/);
});
