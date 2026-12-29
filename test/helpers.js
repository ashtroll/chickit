'use strict';
/**
 * Test helpers: each test file gets its own server on a random port with a
 * fresh temporary DATA_DIR, so tests never touch real data.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { createLogger } = require('../src/lib/logger');

const PASSWORDS = { butcher: 'butcher-test-password', admin: 'admin-test-password' };

async function startServer(env = {}, { fetchImpl, pushSender, clock } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chickit-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dataDir,
    BUTCHER_PASSWORD: PASSWORDS.butcher,
    ADMIN_PASSWORD: PASSWORDS.admin,
    SESSION_SECRET: 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
    LOGIN_RATE_LIMIT: '1000',
    ORDER_RATE_LIMIT: '1000',
    OTP_REQUIRED: 'false',
    OTP_RATE_LIMIT: '1000',
    PAYMENT_METHODS: 'online,cod,upi_on_delivery',
    // The cash-on-delivery limit has its own tests (checkout-options.test.js).
    COD_MAX_ORDER: '0',
    // Open all day, so tests pass at any hour; hours.test.js covers closing time.
    ORDER_HOURS: '00:00-24:00',
    ...env,
  });
  const { app, db, services, stop } = await createApp(config, {
    logger: createLogger('silent'),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(pushSender ? { pushSender } : {}),
    ...(clock ? { clock } : {}),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(method, url, { body, token, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(base + url, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, body: json, headers: res.headers, text };
  }

  async function login(role) {
    const res = await request('POST', '/api/login', { body: { role, password: PASSWORDS[role] } });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
    return res.body.data.token;
  }

  function placeOrder(overrides = {}, key = crypto.randomUUID()) {
    const body = {
      customerName: 'Asha Rao',
      phone: '9876543210',
      address: '12, Lake View Apartments, MG Road, Indiranagar',
      paymentMethod: 'cod',
      items: [{ productId: 2, quantityKg: 1 }],
      ...overrides,
    };
    return request('POST', '/api/orders', { body, headers: { 'Idempotency-Key': key } });
  }

  async function close() {
    stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { base, request, login, placeOrder, close, db, dataDir, uploadsDir: services.uploadsDir, config, services };
}

/** A real PNG image generated in memory. */
function pngBuffer(color = { r: 228, g: 0, b: 43 }) {
  return sharp({ create: { width: 40, height: 30, channels: 3, background: color } }).png().toBuffer();
}
function jpegBuffer() {
  return sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 120, b: 60 } } }).jpeg().toBuffer();
}

function productForm(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, String(v));
  if (file) fd.set('image', new Blob([file.buffer], { type: file.type }), file.name);
  return fd;
}

module.exports = { startServer, pngBuffer, jpegBuffer, productForm, PASSWORDS };
