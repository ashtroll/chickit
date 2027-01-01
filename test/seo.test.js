'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

test('robots.txt and sitemap.xml point search engines at the shop pages', async (tt) => {
  const t = await startServer({ PUBLIC_URL: 'https://shop.example' });
  tt.after(() => t.close());

  const robots = await t.request('GET', '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /text\/plain/);
  assert.match(robots.text, /^User-agent: \*$/m);
  assert.match(robots.text, /^Disallow: \/api\/$/m);
  // Without these Google sees an empty counter and no product photos.
  assert.match(robots.text, /^Allow: \/api\/products$/m);
  assert.match(robots.text, /^Allow: \/api\/config$/m);
  assert.ok(!robots.text.includes('/uploads'));
  assert.match(robots.text, /^Sitemap: https:\/\/shop\.example\/sitemap\.xml$/m);

  const sitemap = await t.request('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /xml/);
  for (const url of ['https://shop.example/', 'https://shop.example/chicken', 'https://shop.example/rate-today', 'https://shop.example/cuts/2-curry-cut', 'https://shop.example/delivery', 'https://shop.example/contact']) {
    assert.ok(sitemap.text.includes(`<loc>${url}</loc>`), url);
  }
  // Every page listed in the sitemap exists.
  for (const [, loc] of sitemap.text.matchAll(/<loc>https:\/\/shop\.example(\/[^<]*)<\/loc>/g)) {
    assert.equal((await t.request('GET', loc)).status, 200, loc);
  }
});

test('the storefront carries a canonical link, shop data and the local section with real facts', async (tt) => {
  const t = await startServer({
    PUBLIC_URL: 'https://shop.example',
    SHOP_PHONE: '+91 98765 43210',
    SHOP_LAT: '28.3670',
    SHOP_LNG: '79.4304',
    ORDER_HOURS: '06:00-21:00',
    PAYMENT_METHODS: 'online,cod',
    COD_MAX_ORDER: '500',
  });
  tt.after(() => t.close());
  const admin = await t.login('admin');
  const { data } = (await t.request('GET', '/api/products')).body;
  const products = Array.isArray(data) ? data : data.products;
  const soldOut = products[0];
  assert.equal((await t.request('PUT', `/api/products/${soldOut.id}`, { token: admin, body: { isAvailable: false } })).status, 200);

  for (const path of ['/', '/index.html']) {
    const page = await t.request('GET', path);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.ok(page.text.includes('<link rel="canonical" href="https://shop.example/">'));
    assert.ok(!page.text.includes('<!--seo:'));
    assert.ok(page.text.includes('<li><a href="/chicken">Chicken</a></li>'));

    const json = page.text.match(/<script type="application\/ld\+json">([^<]*)<\/script>/);
    assert.ok(json, 'structured data present');
    const [shop, site] = JSON.parse(json[1])['@graph'];
    assert.equal(shop['@type'], 'GroceryStore'); // a type schema.org really has
    assert.equal(site['@type'], 'WebSite');
    assert.match(shop.priceRange, /^₹\d+ to ₹\d+ a kg$/);
    assert.equal(shop.url, 'https://shop.example/');
    assert.equal(shop.address.addressLocality, 'Bareilly');
    assert.equal(shop.telephone, '+91 98765 43210');
    assert.deepEqual(shop.geo, { '@type': 'GeoCoordinates', latitude: 28.367, longitude: 79.4304 });
    assert.equal(shop.openingHoursSpecification[0].opens, '06:00');
    assert.equal(shop.openingHoursSpecification[0].closes, '21:00');
    const offered = shop.hasOfferCatalog.itemListElement.map((o) => o.itemOffered.name);
    assert.ok(offered.length > 0);
    assert.ok(!offered.includes(soldOut.name), 'sold-out items are not offered');

    assert.match(page.text, /<h2 class="section-title" id="local-title">Fresh meat delivery in Bareilly<\/h2>/);
    assert.match(page.text, /We take orders from 6 am to 9 pm, every day\./);
    assert.match(page.text, /in cash when the order arrives \(orders up to ₹500\)/);
    assert.match(page.text, /up to 10 kg online/);
  }
});

test('no phone or address is invented when the shop has not set them', async (tt) => {
  const t = await startServer({ SHOP_PHONE: '', SHOP_ADDRESS: '' });
  tt.after(() => t.close());
  const page = await t.request('GET', '/');
  const shop = JSON.parse(page.text.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)[1])['@graph'][0];
  assert.equal(shop.telephone, undefined);
  assert.equal(shop.address.streetAddress, undefined);
  assert.equal(shop.url, 'https://chickit.app/'); // the default public address
});

test('the thank-you page opens for customers but never appears in search results', async (tt) => {
  const t = await startServer({ PUBLIC_URL: 'https://shop.example' });
  tt.after(() => t.close());

  const page = await t.request('GET', '/order-confirmed');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex');
  assert.ok(page.text.includes('<meta name="robots" content="noindex">'));
  assert.ok(page.text.includes('<title>Thank you for your order | Chickit</title>'));
  assert.ok(page.text.includes('id="view-track"'));
  assert.ok(!page.text.includes('rel="canonical"'));
  assert.ok(!page.text.includes('application/ld+json'));
  assert.ok(!page.text.includes('<!--seo:'));

  assert.ok(!(await t.request('GET', '/sitemap.xml')).text.includes('order-confirmed'));
  assert.equal((await t.request('GET', '/')).headers.get('x-robots-tag'), null);
});
