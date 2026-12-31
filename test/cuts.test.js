'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');
const { kindOf, noteFor } = require('../src/cuts/guide');

const ENV = { PUBLIC_URL: 'https://shop.example', ORDER_HOURS: '06:00-21:00', PAYMENT_METHODS: 'online,cod', COD_MAX_ORDER: '500' };
const graphOf = (page) => {
  const json = page.text.match(/<script type="application\/ld\+json">([^<]*)<\/script>/);
  assert.ok(json, 'structured data present');
  return JSON.parse(json[1])['@graph'];
};
const add = async (t, token, body) => {
  const res = await t.request('POST', '/api/products', { token, body: { category: 'Test', description: '', ...body } });
  assert.equal(res.status, 201, res.text);
  return res.body.data;
};

test('cuts are sorted into chicken, mutton and fish by name', () => {
  const kind = (name, category = 'Other') => kindOf({ name, category });
  assert.equal(kind('Boneless breast chopped'), 'chicken');
  assert.equal(kind('Mutton Paya ( Legs )', 'Mince & liver'), 'mutton');
  assert.equal(kind('Whole Pangasius/Basa (single bone fish )'), 'fish');
  assert.equal(kind('Curry cut', 'Fish'), 'fish');
  assert.equal(kind('Farm eggs'), null);
  // The notes follow the cut, not just a word in the name.
  assert.match(noteFor({ name: 'Mutton Paya ( Legs )', category: '' }).aka, /paye/);
  assert.match(noteFor({ name: 'Chicken Leg Quarter (Full Leg)', category: '' }).aka, /full leg/);
  assert.match(noteFor({ name: 'Pota (Chicken Gizzard)', category: '' }).aka, /pota/);
});

test('a meat page lists its cuts at the shop\'s own prices; a meat not sold has no page or link', async (tt) => {
  const t = await startServer(ENV);
  tt.after(() => t.close());
  const products = (await t.request('GET', '/api/products')).body.data;

  const page = await t.request('GET', '/chicken');
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1>Fresh chicken delivery in Bareilly<\/h1>/);
  assert.ok(page.text.includes('<link rel="canonical" href="https://shop.example/chicken">'));
  for (const p of products) {
    assert.ok(page.text.includes(`>${p.name}</a></h3>`), p.name);
    for (const grams of [250, 500, 750, 1000]) assert.ok(page.text.includes(`<dd>₹${p.prices[grams]}</dd>`), `${p.name} ${grams}`);
  }
  assert.ok(!page.text.includes('Also called chicken wings'), 'a cut is not "also called" its own name');
  assert.match(page.text, /6 am to 9 pm, every day/);
  assert.match(page.text, /lang="hi"[\s\S]*बरेली में चिकन की होम डिलीवरी[\s\S]*सुबह 6 बजे से रात 9 बजे तक/);

  assert.equal((await t.request('GET', '/mutton')).status, 404);
  for (const path of ['/', '/chicken', '/rate-today', '/sitemap.xml']) {
    const { text } = await t.request('GET', path);
    assert.ok(!text.includes('/mutton'), `${path} must not link to a page that is not there`);
    assert.ok(!text.includes('/fish'), path);
  }

  const admin = await t.login('admin');
  await add(t, admin, { name: 'Mutton Curry Cut (Bone-in)', pricePerKg: 880 });
  const mutton = await t.request('GET', '/mutton');
  assert.equal(mutton.status, 200);
  assert.match(mutton.text, /₹880/);
  assert.ok(!mutton.text.includes('Chicken wings</a></h3>'));
  assert.ok((await t.request('GET', '/')).text.includes('<a href="/mutton">Mutton</a>'));
});

test('a cut has its own page with Product data, and says so when it is sold out', async (tt) => {
  const t = await startServer(ENV);
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const p = (await t.request('GET', '/api/products')).body.data.find((x) => x.id === 2);
  const path = '/cuts/2-curry-cut';

  const page = await t.request('GET', path);
  assert.equal(page.status, 200);
  assert.match(page.text, /href="\/\?cut=2"/);
  const product = graphOf(page).find((n) => n['@type'] === 'Product');
  assert.equal(product.name, 'Curry cut');
  assert.equal(product.offers.price, p.pricePerKg);
  assert.equal(product.offers.priceCurrency, 'INR');
  assert.equal(product.offers.availability, 'https://schema.org/InStock');
  assert.equal(product.offers.url, `https://shop.example${path}`);
  assert.deepEqual(product.image, [`https://shop.example${p.imageUrl}`]);

  await t.request('PUT', '/api/products/2', { token: admin, body: { isAvailable: false } });
  const soldOut = await t.request('GET', path);
  assert.equal(graphOf(soldOut).find((n) => n['@type'] === 'Product').offers.availability, 'https://schema.org/OutOfStock');
  assert.match(soldOut.text, /Sold out today/);
  assert.ok(!soldOut.text.includes('/?cut=2"'), 'no order button for a sold-out cut');

  // Old and shortened links move to the current address; unknown cuts are not found.
  for (const old of ['/cuts/2', '/cuts/2-old-name']) {
    const res = await fetch(t.base + old, { redirect: 'manual' });
    assert.equal(res.status, 301, old);
    assert.equal(res.headers.get('location'), path);
  }
  for (const none of ['/cuts/9999-nothing', '/cuts/abc', '/cuts/2abc']) assert.equal((await t.request('GET', none)).status, 404, none);
});

test('the rate list shows today\'s date in India and every price', async (tt) => {
  // 31 Dec 2026, 00:30 in India is still 30 Dec in UTC.
  const t = await startServer(ENV, { clock: () => Date.parse('2026-12-30T19:00:00Z') });
  tt.after(() => t.close());
  const page = await t.request('GET', '/rate-today');
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1>Chicken rate today in Bareilly<\/h1>/);
  assert.match(page.text, /<time datetime="2026-12-31">31 December 2026<\/time>/);
  for (const p of (await t.request('GET', '/api/products')).body.data) assert.ok(page.text.includes(`<td>₹${p.prices[250]}</td>`), p.name);
});

test('product text cannot break out of the pages', async (tt) => {
  const t = await startServer(ENV);
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const nasty = 'Chicken </script><b>$& "x"';
  const p = await add(t, admin, { name: nasty, description: '<img src=x onerror=1> $1', pricePerKg: 300 });
  for (const path of ['/', '/chicken', '/rate-today', `/cuts/${p.id}`, '/sitemap.xml']) {
    const page = await t.request('GET', path);
    assert.equal(page.status, 200, path);
    assert.ok(!page.text.includes('</script><b>'), path);
    assert.ok(!page.text.includes('<img src=x'), path);
  }
  const product = graphOf(await t.request('GET', `/cuts/${p.id}`)).find((n) => n['@type'] === 'Product');
  assert.equal(product.name, nasty);
});
