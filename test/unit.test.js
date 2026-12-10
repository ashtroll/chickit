'use strict';
// Unit tests for pure helpers: validation, image signatures, config.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeIndianMobile, kgToHalfUnits, parseId, cleanText } = require('../src/lib/validation');
const { detectImageType, safeUploadPath } = require('../src/services/images');
const { loadConfig } = require('../src/config');

test('Indian mobile normalisation', () => {
  assert.equal(normalizeIndianMobile('9876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('+91 98765-43210'), '9876543210');
  assert.equal(normalizeIndianMobile('09876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('5876543210'), null);
  assert.equal(normalizeIndianMobile('+92 9876543210'), null);
  assert.equal(normalizeIndianMobile(9876543210), null);
});

test('kg to half-kg units', () => {
  assert.equal(kgToHalfUnits(0.5), 1);
  assert.equal(kgToHalfUnits('2.5'), 5);
  assert.equal(kgToHalfUnits(20), 40);
  for (const bad of [0, -0.5, 0.3, 20.5, '', ' ', 'x', NaN, true, [1]]) assert.equal(kgToHalfUnits(bad), null, String(bad));
});

test('id parsing and text cleaning', () => {
  assert.equal(parseId('12'), 12);
  assert.equal(parseId(3), 3);
  for (const bad of ['0', '-1', '1.5', '1e3', 'abc', '', null, 2 ** 60]) assert.equal(parseId(bad), null);
  assert.equal(cleanText('  Asha\u0000   Rao \u0007 '), 'Asha Rao');
});

test('image signature detection', () => {
  assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpeg');
  assert.equal(detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'png');
  assert.equal(detectImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(detectImageType(Buffer.from('GIF89a......')), null);
  assert.equal(detectImageType(Buffer.from('<svg></svg>  ')), null);
});

test('upload paths only accept generated names', () => {
  assert.ok(safeUploadPath('/data/uploads', '0b9c3a5e-1d2f-4a6b-8c7d-9e0f1a2b3c4d.webp'));
  for (const bad of ['../freshcut.db', '/etc/passwd', 'x.webp', '0b9c3a5e-1d2f-4a6b-8c7d-9e0f1a2b3c4d.webp/../../x', '']) {
    assert.equal(safeUploadPath('/data/uploads', bad), null, bad);
  }
});

test('config refuses weak or reused secrets', () => {
  const good = { BUTCHER_PASSWORD: 'butcher-pass-123', ADMIN_PASSWORD: 'admin-pass-1234', SESSION_SECRET: 'x'.repeat(40) };
  assert.ok(loadConfig(good));
  assert.throws(() => loadConfig({ ...good, SESSION_SECRET: 'short' }), /SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...good, ADMIN_PASSWORD: good.BUTCHER_PASSWORD }), /must be different/);
  assert.throws(() => loadConfig({ ...good, NODE_ENV: 'production', BUTCHER_PASSWORD: 'short-pass' }), /12 characters/);
  assert.throws(
    () => loadConfig({ ...good, NODE_ENV: 'production', BUTCHER_PASSWORD: 'change-me-butcher-pass', ADMIN_PASSWORD: 'change-me-admin-pass' }),
    /example values/,
  );
});

test('request log never contains tracking tokens, whatever the path casing', async () => {
  const { requestLogger } = require('../src/middleware/errors');
  const { EventEmitter } = require('node:events');
  const lines = [];
  const logger = { info: (msg, fields) => lines.push(JSON.stringify(fields)) };
  for (const url of ['/api/orders/FC-ABCDEF.secretsig', '/API/Orders/FC-ABCDEF.secretsig/', '/api/orders/FC-ABCDEF.secretsig?x=1']) {
    const res = new EventEmitter();
    res.statusCode = 200;
    requestLogger(logger)({ originalUrl: url, method: 'GET' }, res, () => {});
    res.emit('finish');
  }
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => !l.includes('secretsig') && l.includes('/api/orders/:token')));
});
