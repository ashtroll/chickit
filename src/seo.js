'use strict';
/**
 * Search engines: /robots.txt, /sitemap.xml (with the meat pages of src/cuts), and the storefront page with what
 * a crawler needs filled in on the server (the page itself builds the counter
 * with JavaScript):
 *   - a canonical link, so every copy of the page counts for one address;
 *   - structured data for the site and the shop (name, city, hours, contact, today's cuts);
 *   - a plain-text "fresh meat delivery in <city>" section with the shop's real facts.
 * Everything comes from the shop's settings and products, never made-up claims.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const { clockLabel } = require('./lib/hours');
const { MAX_ORDER_GRAMS } = require('./lib/pricing');
const { cutPages, cutPath, shelves, tidy } = require('./cuts');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');
const POLICY_SLUGS = ['delivery', 'refunds', 'contact', 'terms', 'privacy'];
const MAX_KG = MAX_ORDER_GRAMS / 1000;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** JSON inside <script>: "<" escaped so text can never close the tag. */
const scriptJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
const hhmm = (minutes) => {
  const m = Math.min(minutes, 23 * 60 + 59); // "24:00" is 23:59 in schema.org
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

function listWords(items, joiner = 'and') {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${joiner} ${items[items.length - 1]}`;
}

function paymentWords(config) {
  const m = config.paymentMethods;
  const parts = [];
  if (m.includes('online')) parts.push('online by UPI, card or netbanking');
  const onDelivery = [m.includes('cod') && 'cash', m.includes('upi_on_delivery') && 'UPI'].filter(Boolean);
  if (onDelivery.length) {
    parts.push(`in ${onDelivery.join(' or ')} when the order arrives${config.codMaxRupees ? ` (orders up to ${rupees(config.codMaxRupees)})` : ''}`);
  }
  return parts.join(', or ');
}

function structuredData(config, base, products) {
  const shop = {
    '@type': 'GroceryStore', // schema.org has no butcher type; this is the closest one Google knows
    '@id': `${base}/#shop`,
    name: config.shopName,
    url: `${base}/`,
    logo: `${base}/img/logo-192.png`,
    image: `${base}/img/og-image.jpg`,
    description: `Fresh chicken, mutton and fish in ${config.shopCity}, cleaned and cut by hand after you order and delivered to your door.`,
    address: {
      '@type': 'PostalAddress',
      ...(config.shopAddress ? { streetAddress: config.shopAddress } : {}),
      addressLocality: config.shopCity,
      addressRegion: config.shopRegion,
      addressCountry: 'IN',
    },
    areaServed: { '@type': 'City', name: config.shopCity },
    currenciesAccepted: 'INR',
    paymentAccepted: [
      config.paymentMethods.includes('online') && 'UPI, Credit Card, Debit Card, Netbanking',
      config.paymentMethods.includes('cod') && 'Cash',
    ]
      .filter(Boolean)
      .join(', '),
    openingHoursSpecification: [
      { '@type': 'OpeningHoursSpecification', dayOfWeek: DAYS, opens: hhmm(config.orderHours.open), closes: hhmm(config.orderHours.close) },
    ],
  };
  if (config.shopPhone) shop.telephone = config.shopPhone;
  if (config.shopEmail) shop.email = config.shopEmail;
  if (config.shopLat !== null) shop.geo = { '@type': 'GeoCoordinates', latitude: config.shopLat, longitude: config.shopLng };
  const offers = products
    .filter((p) => p.isAvailable)
    .map((p) => ({
      '@type': 'Offer',
      url: `${base}${cutPath(p)}`,
      itemOffered: { '@type': 'Product', name: tidy(p.name), ...(p.description ? { description: p.description } : {}) },
      priceSpecification: { '@type': 'UnitPriceSpecification', price: p.pricePerKg, priceCurrency: 'INR', unitCode: 'KGM' },
      availability: 'https://schema.org/InStock',
    }));
  const perKg = products.filter((p) => p.isAvailable).map((p) => p.pricePerKg);
  if (perKg.length) shop.priceRange = `${rupees(Math.min(...perKg))} to ${rupees(Math.max(...perKg))} a kg`;
  if (offers.length) shop.hasOfferCatalog = { '@type': 'OfferCatalog', name: 'Fresh meat', itemListElement: offers };
  // The site's name as Google should show it above the results.
  const site = { '@type': 'WebSite', '@id': `${base}/#site`, name: config.shopName, alternateName: `${config.shopName} ${config.shopCity}`, url: `${base}/`, publisher: { '@id': shop['@id'] } };
  return { '@context': 'https://schema.org', '@graph': [shop, site] };
}

/** The visible section: questions people search for, answered with the shop's own settings. */
function localSection(config, products) {
  const city = escapeHtml(config.shopCity);
  const link = (path, text) => `<a href="${escapeHtml(path)}">${escapeHtml(text)}</a>`;
  const all = shelves(products);
  const kinds = all.map((s) => link(s.path, s.noun));
  const names = all.flatMap((s) => s.products.filter((p) => p.isAvailable).map((p) => link(cutPath(p), tidy(p.name))));
  const fee = config.deliveryFeeRupees ? `Delivery costs ${rupees(config.deliveryFeeRupees)}.` : 'Delivery is free.';
  const bulk = config.bulkOrderPhone
    ? ` For more than ${MAX_KG} kg (parties, functions, caterers and restaurants), call or WhatsApp ${escapeHtml(config.bulkOrderPhone)} for a bulk order.`
    : '';
  const qa = [
    [
      `Do you deliver fresh meat in ${city}?`,
      `Yes. ${escapeHtml(config.shopName)} is a meat shop in ${city} selling ${kinds.length ? listWords(kinds) : 'chicken, mutton and fish'}. Order here and we clean and cut it by hand after you order, then bring it to your door. ${fee}`,
    ],
    names.length
      ? [
          'Which cuts can I order?',
          `On the counter today: ${listWords(names)}. Each has its own price for 250 g, 500 g, 750 g and 1 kg packs: see ${link('/rate-today', "today's rates")}.`,
        ]
      : null,
    [
      'How much can I order?',
      `Anything from a 250 g pack up to ${MAX_KG} kg online.${bulk}`,
    ],
    [
      'When can I order?',
      config.orderHours.close - config.orderHours.open >= 24 * 60
        ? 'Any time of day, every day.'
        : `We take orders from ${clockLabel(config.orderHours.open)} to ${clockLabel(config.orderHours.close)}, every day. You can fill your cart at any time.`,
    ],
    ['How do I pay?', `Pay ${escapeHtml(paymentWords(config))}.`],
    [
      'Is the meat cut in advance?',
      'No. Nothing is cut before you order: your chicken, mutton or fish is cleaned and cut by hand for your order, the way you ask for it in the special instructions.',
    ],
  ].filter(Boolean);
  return `<section class="local wrap" id="local" aria-labelledby="local-title">
        <div class="local__head">
          <p class="eyebrow">${city}</p>
          <h2 class="section-title" id="local-title">Fresh meat delivery in ${city}</h2>
        </div>
        <dl class="local__list">
          ${qa.map(([q, a]) => `<div class="local__item"><dt>${q}</dt><dd>${a}</dd></div>`).join('\n          ')}
        </dl>
      </section>`;
}

function createSeoRouter(config, services) {
  const router = express.Router();
  const base = config.publicUrl;
  let template = null;
  const readTemplate = () => {
    if (!template || !config.isProduction) template = fs.readFileSync(INDEX_FILE, 'utf8');
    return template;
  };

  router.get('/robots.txt', (_req, res) => {
    res.type('text/plain').set('Cache-Control', 'public, max-age=3600');
    // Google draws the page like a browser does, so it needs the product list and
    // the shop settings; product photos stay open for image search.
    res.send(['User-agent: *', 'Allow: /api/products', 'Allow: /api/config', 'Disallow: /api/', '', `Sitemap: ${base}/sitemap.xml`, ''].join('\n'));
  });

  router.get('/sitemap.xml', (_req, res) => {
    const pages = cutPages(services.products.list());
    const newest = Math.max(0, ...pages.map((p) => p.updatedAt || 0));
    const urls = [{ path: '/', updatedAt: newest }, ...pages, ...POLICY_SLUGS.map((s) => ({ path: `/${s}` }))];
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600');
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls
        .map((u) => {
          const lastmod = u.updatedAt ? `<lastmod>${new Date(u.updatedAt).toISOString()}</lastmod>` : '';
          const image = u.image ? `<image:image><image:loc>${escapeHtml(base + u.image)}</image:loc></image:image>` : '';
          return `  <url><loc>${escapeHtml(base + u.path)}</loc>${lastmod}${image}</url>`;
        })
        .join('\n')}\n</urlset>\n`,
    );
  });

  // The customer's thank-you page, which Google Ads counts as a sale. Same page as the
  // storefront; public/js/main.js shows the new order. Search engines must not list it:
  // a visitor arriving here from a search would look like a purchase.
  router.get('/order-confirmed', (_req, res, next) => {
    let page;
    try {
      page = readTemplate();
    } catch (err) {
      return next(err);
    }
    page = page
      .replace('</head>', '  <meta name="robots" content="noindex">\n</head>')
      .replace(/<title>[^<]*<\/title>/, '<title>Thank you for your order | Chickit</title>')
      .replace(/<!--seo:\w+-->/g, '');
    res.set({ 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' }).type('html').send(page);
  });

  router.get(['/', '/index.html'], (req, res, next) => {
    let products = [];
    try {
      products = services.products.list();
    } catch {
      /* the page still works without the extras */
    }
    let page;
    try {
      page = readTemplate();
    } catch (err) {
      return next(err);
    }
    const head = `  <link rel="canonical" href="${escapeHtml(base)}/">\n  <script type="application/ld+json">${scriptJson(structuredData(config, base, products))}</script>\n</head>`;
    const links = cutPages(products)
      .filter((p) => p.group)
      .map((p) => `<li><a href="${p.path}">${escapeHtml(p.label)}</a></li>`)
      .join('');
    // Functions, not strings: "$" in a product name must stay a plain character.
    page = page
      .replace('</head>', () => head)
      .replace('<!--seo:local-->', () => localSection(config, products))
      .replace('<!--seo:links-->', () => links);
    res.set('Cache-Control', 'no-cache').type('html').send(page);
  });

  return router;
}

module.exports = { createSeoRouter, structuredData, localSection, paymentWords };
