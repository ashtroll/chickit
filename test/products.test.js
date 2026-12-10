'use strict';
// Admin product management: create/edit, image validation, deletion, history preservation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { startServer, pngBuffer, jpegBuffer, productForm } = require('./helpers');

let t;
let admin;
before(async () => {
  t = await startServer();
  admin = await t.login('admin');
});
after(() => t.close());

const uploads = () => fs.readdirSync(t.uploadsDir).filter((f) => !f.endsWith('.tmp'));
const create = (fields, file) => t.request('POST', '/api/products', { token: admin, body: productForm(fields, file) });
const update = (id, fields, file) => t.request('PUT', `/api/products/${id}`, { token: admin, body: productForm(fields, file) });
const base = { name: 'Drumsticks', category: 'Bone-in pieces', pricePerKg: 320, description: 'Skinless drumsticks.' };

test('10. admin can create and edit a product', async () => {
  const res = await create(base, { buffer: await pngBuffer(), type: 'image/png', name: 'drumsticks.png' });
  assert.equal(res.status, 201);
  const p = res.body.data;
  assert.equal(p.name, 'Drumsticks');
  assert.equal(p.pricePerKg, 320);
  assert.equal(p.isAvailable, true);
  assert.match(p.imageUrl, /^\/uploads\/[0-9a-f-]{36}\.webp$/);

  // the stored image is served, re-encoded as WebP with safe headers
  const img = await fetch(t.base + p.imageUrl);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  const meta = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
  assert.equal(meta.format, 'webp');

  const edited = await update(p.id, { pricePerKg: '340', description: 'Juicy skinless drumsticks.', isAvailable: 'false' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.pricePerKg, 340);
  assert.equal(edited.body.data.isAvailable, false);
  assert.equal(edited.body.data.name, 'Drumsticks', 'untouched fields are kept');
  assert.equal(edited.body.data.imageUrl, p.imageUrl, 'image kept when none uploaded');

  const listed = await t.request('GET', '/api/products');
  assert.equal(listed.body.data.find((x) => x.id === p.id).pricePerKg, 340);
});

test('product validation: names, prices and duplicates', async () => {
  let res = await create({ ...base, name: 'X', pricePerKg: '0' });
  assert.equal(res.status, 400);
  assert.ok(res.body.error.details.name && res.body.error.details.pricePerKg);
  res = await create({ ...base, pricePerKg: '99.5' });
  assert.equal(res.status, 400);
  res = await create({ ...base, name: 'curry CUT' });
  assert.equal(res.status, 409, 'names are unique, case-insensitively');
  res = await update(999999, { pricePerKg: '100' });
  assert.equal(res.status, 404);
});

test('11. image uploads are validated by extension, MIME type and real content', async () => {
  const before = uploads().length;
  const png = await pngBuffer();
  const cases = [
    { buffer: Buffer.from('<?php echo "hi"; ?> not an image at all'), type: 'image/png', name: 'shell.png', why: 'text pretending to be PNG' },
    { buffer: png, type: 'image/png', name: 'photo.gif', why: 'disallowed extension' },
    { buffer: png, type: 'image/gif', name: 'photo.png', why: 'disallowed MIME type' },
    { buffer: png, type: 'image/jpeg', name: 'photo.jpg', why: 'PNG bytes declared as JPEG' },
    { buffer: png, type: 'image/png', name: 'photo.svg', why: 'SVG extension' },
    { buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]), type: 'image/jpeg', name: 'broken.jpg', why: 'JPEG signature but corrupt' },
    { buffer: png, type: 'image/png', name: '../../etc/passwd.png', why: 'path traversal name (must be ignored, still OK)', ok: true },
  ];
  for (const c of cases) {
    const res = await create({ ...base, name: `Test ${c.why.slice(0, 40)}` }, c);
    if (c.ok) {
      assert.equal(res.status, 201, c.why);
      assert.match(res.body.data.imageUrl, /^\/uploads\/[0-9a-f-]{36}\.webp$/);
      await t.request('DELETE', `/api/products/${res.body.data.id}`, { token: admin });
    } else {
      assert.equal(res.status, 400, c.why);
      assert.ok(res.body.error.details?.image || /image/i.test(res.body.error.message), c.why);
    }
  }
  // oversize file (> 5 MB)
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 + 10)]);
  const res = await create({ ...base, name: 'Too big' }, { buffer: big, type: 'image/png', name: 'big.png' });
  assert.equal(res.status, 400);
  assert.match(res.body.error.message, /5 MB/);
  assert.equal(uploads().length, before, 'no files left behind by rejected uploads');
  assert.equal(t.db.prepare("SELECT COUNT(*) FROM products WHERE name LIKE 'Test %' OR name = 'Too big'").pluck().get(), 0);
});

test('uploads directory never serves files outside it', async () => {
  for (const url of ['/uploads/../data/freshcut.db', '/uploads/%2e%2e%2ffreshcut.db', '/uploads/', '/uploads/.hidden']) {
    const res = await fetch(t.base + url);
    assert.ok([400, 403, 404].includes(res.status), `${url} -> ${res.status}`);
  }
});

test('12. deleting a product removes its image, unless another product still uses it', async () => {
  const a = (await create({ ...base, name: 'Wing tips' }, { buffer: await jpegBuffer(), type: 'image/jpeg', name: 'w.jpg' })).body.data;
  const b = (await create({ ...base, name: 'Thigh boneless' })).body.data;
  const file = path.basename(a.imageUrl);
  // simulate two products sharing one file (e.g. restored from a backup)
  t.db.prepare('UPDATE products SET image_filename = ? WHERE id = ?').run(file, b.id);

  let res = await t.request('DELETE', `/api/products/${a.id}`, { token: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.imageDeleted, false);
  assert.ok(uploads().includes(file), 'shared image kept');

  res = await t.request('DELETE', `/api/products/${b.id}`, { token: admin });
  assert.equal(res.body.data.imageDeleted, true);
  assert.ok(!uploads().includes(file), 'image removed once unreferenced');
  assert.equal((await t.request('DELETE', `/api/products/${b.id}`, { token: admin })).status, 404);
});

test('replacing or removing a photo deletes the old file', async () => {
  const p = (await create({ ...base, name: 'Gizzard' }, { buffer: await pngBuffer(), type: 'image/png', name: 'g.png' })).body.data;
  const first = path.basename(p.imageUrl);
  const replaced = (await update(p.id, {}, { buffer: await jpegBuffer(), type: 'image/jpeg', name: 'g2.jpeg' })).body.data;
  assert.notEqual(replaced.imageUrl, p.imageUrl);
  assert.ok(!uploads().includes(first));
  const removed = (await update(p.id, { removeImage: 'true' })).body.data;
  assert.equal(removed.imageUrl, null);
  assert.ok(!uploads().includes(path.basename(replaced.imageUrl)));
});

test('13. historical orders keep name, quantity and price after the product is edited or deleted', async () => {
  const p = (await create({ ...base, name: 'Chicken feet', pricePerKg: 120 })).body.data;
  const placed = await t.placeOrder({ items: [{ productId: p.id, quantityKg: 2.5 }] });
  assert.equal(placed.status, 201);
  const { trackingToken, order } = placed.body.data;

  await update(p.id, { pricePerKg: '999', name: 'Renamed feet' });
  assert.equal((await t.request('DELETE', `/api/products/${p.id}`, { token: admin })).status, 200);

  const track = await t.request('GET', `/api/orders/${trackingToken}`);
  assert.equal(track.status, 200);
  assert.deepEqual(track.body.data.items, [{ name: 'Chicken feet', quantityKg: 2.5, pricePerKg: 120, lineTotal: 300 }]);
  assert.equal(track.body.data.total, 300);

  const list = await t.request('GET', `/api/admin/orders?q=${order.orderNumber}`, { token: admin });
  assert.equal(list.body.data.orders[0].items[0].name, 'Chicken feet');
  assert.equal(list.body.data.orders[0].items[0].productId, null);

  // the deleted product can no longer be ordered
  const again = await t.placeOrder({ items: [{ productId: p.id, quantityKg: 1 }] });
  assert.equal(again.status, 400);
});
