'use strict';
/**
 * Pages for people who search for one thing, rendered on the server from the
 * shop's own products, prices and settings:
 *   /chicken, /mutton, /fish   every cut of that meat with its prices
 *   /rate-today                the full price list
 *   /cuts/<id>-<name>          one page per cut (Google shows prices only for
 *                              pages about a single product)
 * A meat with no products has no page, and nothing links to it.
 */
const express = require('express');
const { html, SafeHtml } = require('../policies/html');
const { clockLabel } = require('../lib/hours');
const { MAX_ORDER_GRAMS } = require('../lib/pricing');
const { KINDS, HINDI_CITY, kindOf, noteFor } = require('./guide');

const PACKS = [250, 500, 750, 1000];
const RATES_PATH = '/rate-today';
const KIND_KEYS = Object.keys(KINDS);

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', Number.isInteger(n) ? {} : { minimumFractionDigits: 2 })}`;
const weight = (grams) => (grams < 1000 ? `${grams} g` : `${grams / 1000} kg`);
/** "Mutton Kaleji ( Liver)" -> "Mutton Kaleji (Liver)". */
const tidy = (name) => name.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s+/g, ' ').trim();
/** The other names for a cut, leaving out any the product's own name already says. */
function otherNames(p, note) {
  const own = p.name.toLowerCase();
  return (note?.aka || '').split(', ').filter((aka) => aka && !own.includes(aka.toLowerCase())).join(', ');
}
const priceFor = (p, grams) => (grams <= 1000 && p.prices[grams] ? p.prices[grams] : (p.pricePerKg * grams) / 1000);

function slug(name) {
  return tidy(name).normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
}
const cutPath = (p) => `/cuts/${[p.id, slug(p.name)].filter(Boolean).join('-')}`;
const orderHref = (p) => `/?cut=${p ? p.id : 'all'}`;

/** JSON for a <script> tag: "<" escaped so product text can never close the tag. */
const jsonLd = (graph) =>
  new SafeHtml(`<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c')}</script>`);

/** The products grouped by meat, in stock first; only meats the shop lists. */
function shelves(products) {
  const byKind = Object.fromEntries(KIND_KEYS.map((k) => [k, []]));
  for (const p of products) byKind[kindOf(p)]?.push(p);
  return KIND_KEYS.filter((k) => byKind[k].length).map((key) => ({
    key,
    ...KINDS[key],
    products: byKind[key].sort((a, b) => Number(b.isAvailable) - Number(a.isAvailable)),
  }));
}

/** Pages to link to and list in the sitemap: [{ path, label, updatedAt, image }]. */
function cutPages(products) {
  const newest = (list) => Math.max(0, ...list.map((p) => p.updatedAt || 0));
  const all = shelves(products);
  if (!all.length) return [];
  return [
    ...all.map((s) => ({ path: s.path, label: s.label, updatedAt: newest(s.products), group: true })),
    { path: RATES_PATH, label: "Today's rates", updatedAt: newest(products), group: true },
    ...all.flatMap((s) => s.products.map((p) => ({ path: cutPath(p), label: tidy(p.name), updatedAt: p.updatedAt, image: p.imageUrl }))),
  ];
}

function hindiClock(minutes) {
  const h = Math.floor((minutes % 1440) / 60);
  const min = minutes % 60;
  const part = h < 4 ? 'रात' : h < 12 ? 'सुबह' : h < 16 ? 'दोपहर' : h < 19 ? 'शाम' : 'रात';
  return `${part} ${h % 12 || 12}${min ? `:${String(min).padStart(2, '0')}` : ''} बजे`;
}

const istDate = (now, locale, options = { day: 'numeric', month: 'long', year: 'numeric' }) =>
  new Date(now).toLocaleDateString(locale, { ...options, timeZone: 'Asia/Kolkata' });
const istIsoDate = (now) => new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

function createCutsRouter(config, services, { paymentWords, clock = Date.now }) {
  const router = express.Router();
  const base = config.publicUrl;
  const city = config.shopCity;
  const hindiCity = HINDI_CITY[city];
  const allDay = config.orderHours.close - config.orderHours.open >= 24 * 60;
  const hours = allDay ? 'any time, every day' : `${clockLabel(config.orderHours.open)} to ${clockLabel(config.orderHours.close)}, every day`;
  const fee = config.deliveryFeeRupees ? `${rupees(config.deliveryFeeRupees)} an order` : 'Free';

  // ------------------------------------------------------------ Shared parts
  const crumbs = (trail) => html`<nav class="crumbs" aria-label="Breadcrumb"><ol>${trail.map(([label, path], i) =>
    i === trail.length - 1 ? html`<li aria-current="page">${label}</li>` : html`<li><a href="${path}">${label}</a></li>`)}</ol></nav>`;
  const crumbData = (trail) => ({
    '@type': 'BreadcrumbList',
    itemListElement: trail.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: `${base}${path}` })),
  });

  const orderFacts = () => html`<dl class="cut-facts">
          <div><dt>Order</dt><dd>${hours}</dd></div>
          <div><dt>Delivery in ${city}</dt><dd>${fee}</dd></div>
          <div><dt>Weight</dt><dd>${weight(PACKS[0])} to ${weight(MAX_ORDER_GRAMS)} an order${config.bulkOrderPhone ? html`. For more, call or WhatsApp <a href="tel:${config.bulkOrderPhone.replace(/[^\d+]/g, '')}">${config.bulkOrderPhone}</a>` : ''}</dd></div>
          <div><dt>Payment</dt><dd>Pay ${paymentWords(config)}</dd></div>
          <div><dt>If we can't deliver</dt><dd>You get a <a href="/refunds">full refund</a></dd></div>
        </dl>`;

  function layout({ path, title, description, image, graph, body, all, index = true }) {
    const url = `${base}${path}`;
    const fullTitle = `${title} | ${config.shopName}`;
    return html`<!doctype html>
<html lang="en-IN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${fullTitle}</title>
  <meta name="description" content="${description}">
  ${index ? html`<link rel="canonical" href="${url}">` : html`<meta name="robots" content="noindex">`}
  <meta name="theme-color" content="#FBF7EF">
  <link rel="icon" href="/favicon.ico" sizes="48x48">
  <link rel="icon" href="/img/favicon-96.png" type="image/png" sizes="96x96">
  <link rel="icon" href="/img/favicon-192.png" type="image/png" sizes="192x192">
  <link rel="apple-touch-icon" href="/img/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${config.shopName}">
  <meta property="og:locale" content="en_IN">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="${base}${image || '/img/og-image.jpg'}">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="preload" href="/fonts/bricolage-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/archivo-latin-wdth.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/css/app.css">
  <link rel="stylesheet" href="/css/cuts.css">
  ${jsonLd(graph)}
</head>
<body class="cuts-page">
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="wrap site-header__inner">
      <a class="brand" href="/" aria-label="${config.shopName} home">
        <img class="brand__mark" src="/img/logo-96.png" srcset="/img/logo-96.png 96w, /img/logo-192.png 192w" sizes="40px" alt="" width="40" height="40">
        <span class="brand__name" aria-hidden="true">Chickit</span>
      </a>
      <nav class="kinds" aria-label="Meat">
        <ul>
          ${all.map((s) => html`<li><a href="${s.path}"${s.path === path ? html` aria-current="page"` : ''}>${s.label}</a></li>`)}
          <li><a href="${RATES_PATH}"${path === RATES_PATH ? html` aria-current="page"` : ''}>Rates</a></li>
        </ul>
      </nav>
    </div>
  </header>

  <main id="main" class="wrap cuts" tabindex="-1">
    ${body}
  </main>

  <footer class="site-footer">
    <div class="wrap site-footer__inner">
      <img class="site-footer__brand" src="/img/chickit-sticker.webp" alt="Chickit: Fresh Cut. Delivered." width="320" height="117" loading="lazy">
      <p>Fresh meat from your local butcher in ${city}, cut after you order and delivered to your door.</p>
      ${config.shopPhone ? html`<p>Questions? Call <a href="tel:${config.shopPhone.replace(/[^\d+]/g, '')}">${config.shopPhone}</a></p>` : ''}
      <nav class="site-footer__links" aria-label="Shop and policies">
        <ul>
          <li><a href="/">Order online</a></li>
          ${all.map((s) => html`<li><a href="${s.path}">${s.label}</a></li>`)}
          <li><a href="${RATES_PATH}">Today's rates</a></li>
          <li><a href="/delivery">Delivery</a></li>
          <li><a href="/refunds">Refunds and cancellations</a></li>
          <li><a href="/contact">Contact and grievances</a></li>
        </ul>
      </nav>
    </div>
  </footer>
</body>
</html>
`.toString();
  }

  const packList = (p) => html`<dl class="packs">${PACKS.map((g) => html`<div><dt>${weight(g)}</dt><dd>${rupees(priceFor(p, g))}</dd></div>`)}</dl>`;

  // ------------------------------------------------------------ One meat
  function kindPage(shelf, all) {
    const { products, noun, label, path } = shelf;
    const inStock = products.filter((p) => p.isAvailable);
    const from = inStock.length ? rupees(Math.min(...inStock.map((p) => p.pricePerKg))) : '';
    const trail = [[config.shopName, '/'], [label, path]];
    // The everyday choice for "how much": the curry cut if there is one, else the first cut.
    const usual = inStock.find((p) => /curry/i.test(p.name)) || inStock[0];

    const rows = products.map((p, i) => {
      const note = noteFor(p, shelf.key);
      const aka = otherNames(p, note);
      return html`
        <li class="cut-row${p.isAvailable ? '' : ' is-soldout'}">
          <a class="cut-row__photo" href="${cutPath(p)}" tabindex="-1" aria-hidden="true">${p.imageUrl
            ? html`<img src="${p.imageUrl}" alt="${tidy(p.name)}" width="600" height="450"${i < 2 ? '' : html` loading="lazy"`} decoding="async">`
            : ''}</a>
          <div class="cut-row__what">
            <h3><a href="${cutPath(p)}">${tidy(p.name)}</a></h3>
            ${note ? html`${aka ? html`<p class="cut-row__aka">Also called ${aka}</p>` : ''}<p>Good for ${note.use}.</p>` : p.description ? html`<p>${p.description}</p>` : ''}
          </div>
          ${packList(p)}
          ${p.isAvailable
            ? html`<a class="btn btn--outline btn--sm cut-row__go" href="${orderHref(p)}" aria-label="Order ${tidy(p.name)}">Order</a>`
            : html`<p class="cut-row__go cut-row__out">Sold out today</p>`}
        </li>`;
    });

    const body = html`
    ${crumbs(trail)}
    <header class="cuts__head">
      <h1>${shelf.heading(city)}</h1>
      <div class="cuts__intro">
        <p>${shelf.lede}</p>
        ${inStock.length
          ? html`<a class="btn btn--primary btn--lg" href="${orderHref(null)}">Order now, from ${from} a kg</a>`
          : html`<p class="cuts__none">${label} is not on the counter right now. The prices below are for when it is back. <a href="/">See what is in stock today</a></p>`}
      </div>
    </header>

    <section aria-labelledby="cuts-title">
      <h2 id="cuts-title" class="section-title">${label} cuts and prices</h2>
      <ul class="cut-rows">${rows}
      </ul>
    </section>

    <div class="cuts__pair">
      <section aria-labelledby="amount-title">
        <h2 id="amount-title" class="section-title">How much ${noun} to order</h2>
        <p>${shelf.portion}</p>
        ${usual ? html`<table class="amount">
          <caption>With bone, at today's price of ${tidy(usual.name)}</caption>
          <thead><tr><th scope="col">People</th><th scope="col">Weight</th><th scope="col">Price</th></tr></thead>
          <tbody>${[2, 4, 6, 10].map((n) => html`<tr><th scope="row">${n}</th><td>${weight(n * shelf.gramsEach)}</td><td>${rupees(priceFor(usual, n * shelf.gramsEach))}</td></tr>`)}</tbody>
        </table>` : ''}
      </section>
      <section aria-labelledby="how-title">
        <h2 id="how-title" class="section-title">Ordering and delivery</h2>
        ${orderFacts()}
      </section>
    </div>

    ${hindiCity ? html`<section class="cuts__hindi" lang="hi" aria-labelledby="hindi-title">
      <h2 id="hindi-title">${shelf.hindi.title(hindiCity)}</h2>
      <p>${shelf.hindi.text} ${allDay ? 'ऑर्डर किसी भी समय, हर दिन।' : `ऑर्डर का समय: ${hindiClock(config.orderHours.open)} से ${hindiClock(config.orderHours.close)} तक, हर दिन।`}
      ${from ? `आज का रेट ${from} प्रति किलो से।` : `${shelf.hindi.name} आज काउंटर पर उपलब्ध नहीं है।`}</p>
    </section>` : ''}`;

    return layout({
      path,
      title: shelf.title(city),
      description: shelf.describe(city, from),
      all,
      body,
      graph: [
        crumbData(trail),
        { '@type': 'ItemList', name: `${label} cuts`, itemListElement: products.map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: `${base}${cutPath(p)}`, name: tidy(p.name) })) },
      ],
    });
  }

  // ------------------------------------------------------------ Price list
  function ratesPage(all) {
    const now = clock();
    const names = all.map((s) => s.noun);
    const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    const headline = names.slice(0, 2).join(' and ');
    const cap = (s) => s[0].toUpperCase() + s.slice(1);
    const trail = [[config.shopName, '/'], ["Today's rates", RATES_PATH]];
    const body = html`
    ${crumbs(trail)}
    <header class="cuts__head">
      <h1>${cap(headline)} rate today in ${city}</h1>
      <div class="cuts__intro">
        <p>What ${config.shopName} charges for ${listed} on <time datetime="${istIsoDate(now)}">${istDate(now, 'en-IN')}</time>, cleaned and cut. This list reads the shop's counter, so it is the price you pay at checkout.</p>
        <a class="btn btn--primary btn--lg" href="${orderHref(null)}">Order at these rates</a>
      </div>
    </header>

    <section class="board" aria-label="Price list">
      ${all.map((s) => html`
      <table class="board__table">
        <caption><a href="${s.path}">${s.label}</a></caption>
        <thead><tr><th scope="col">Cut</th>${PACKS.map((g) => html`<th scope="col">${weight(g)}</th>`)}</tr></thead>
        <tbody>${s.products.map((p) => html`
          <tr${p.isAvailable ? '' : html` class="is-soldout"`}><th scope="row"><a href="${cutPath(p)}">${tidy(p.name)}</a>${p.isAvailable ? '' : html` <small>Sold out today</small>`}</th>${PACKS.map((g) => html`<td>${rupees(priceFor(p, g))}</td>`)}</tr>`)}
        </tbody>
      </table>`)}
    </section>

    <div class="cuts__pair">
      <section aria-labelledby="live-title">
        <h2 id="live-title" class="section-title">Why a live-bird rate looks cheaper</h2>
        <p>Rates in the news are often for the live bird. Feathers, head, feet and insides are weighed too, and they come off when the bird is cleaned. So a kilo of cleaned chicken costs more than a kilo of live chicken.</p>
        <p>When you compare two shops, check that both prices are for cleaned, cut meat, and whether delivery is extra. Our delivery charge: ${fee.toLowerCase()}.</p>
      </section>
      <section aria-labelledby="how-title">
        <h2 id="how-title" class="section-title">Ordering and delivery</h2>
        ${orderFacts()}
      </section>
    </div>

    ${hindiCity ? html`<section class="cuts__hindi" lang="hi" aria-labelledby="hindi-title">
      <h2 id="hindi-title">${hindiCity} में आज का ${all.map((s) => s.hindi.name).slice(0, 2).join(' और ')} रेट</h2>
      <p>${istDate(now, 'hi-IN')} के रेट, साफ़ किए और कटे हुए मांस के, प्रति किलो:
      ${all.map((s) => {
        const inStock = s.products.filter((p) => p.isAvailable);
        return inStock.length ? `${s.hindi.name} ${rupees(Math.min(...inStock.map((p) => p.pricePerKg)))} से। ` : `${s.hindi.name} आज उपलब्ध नहीं। `;
      })}</p>
    </section>` : ''}`;
    return layout({
      path: RATES_PATH,
      title: `${headline.split(' and ').map(cap).join(' & ')} Rate Today in ${city}, per kg`,
      description: `Today's ${listed} prices in ${city} from ${config.shopName}: 250 g, 500 g, 750 g and 1 kg rates for every cut, cleaned, cut and delivered.`,
      all,
      body,
      graph: [crumbData(trail)],
    });
  }

  // ------------------------------------------------------------ One cut
  function cutPage(p, shelf, all) {
    const name = tidy(p.name);
    const note = noteFor(p, shelf.key);
    const aka = otherNames(p, note);
    const path = cutPath(p);
    const trail = [[config.shopName, '/'], [shelf.label, shelf.path], [name, path]];
    const others = shelf.products.filter((o) => o.id !== p.id);
    const body = html`
    ${crumbs(trail)}
    <article class="cut">
      <div class="cut__photo${p.isAvailable ? '' : ' is-soldout'}">${p.imageUrl ? html`<img src="${p.imageUrl}" alt="${name}, raw" width="600" height="450" fetchpriority="high">` : ''}</div>
      <div class="cut__main">
        <h1>${name}</h1>
        ${aka ? html`<p class="cut-row__aka">Also called ${aka}</p>` : ''}
        ${p.description ? html`<p class="cut__desc">${p.description}</p>` : ''}
        ${packList(p)}
        ${p.isAvailable
          ? html`<a class="btn btn--primary btn--lg" href="${orderHref(p)}">Order ${name}</a>`
          : html`<p class="cuts__none">Sold out today. <a href="${shelf.path}">See the other ${shelf.noun} cuts</a></p>`}
        ${note ? html`<dl class="cut__notes">
          <div><dt>Good for</dt><dd>${note.use}</dd></div>
          <div><dt>Cooking tip</dt><dd>${note.tip}</dd></div>
        </dl>` : ''}
      </div>
    </article>

    <div class="cuts__pair">
      <section aria-labelledby="how-title">
        <h2 id="how-title" class="section-title">Delivery in ${city}</h2>
        ${orderFacts()}
      </section>
      ${others.length ? html`<section aria-labelledby="more-title">
        <h2 id="more-title" class="section-title">Other ${shelf.noun} cuts</h2>
        <ul class="cut-links">${others.map((o) => html`<li><a href="${cutPath(o)}">${tidy(o.name)}</a><span>${o.isAvailable ? `${rupees(o.pricePerKg)}/kg` : 'Sold out'}</span></li>`)}</ul>
      </section>` : ''}
    </div>`;
    const url = `${base}${path}`;
    const product = {
      '@type': 'Product',
      '@id': `${url}#product`,
      name,
      description: p.description || (note ? `${name}, good for ${note.use}.` : `${name}, cut after you order.`),
      ...(p.imageUrl ? { image: [`${base}${p.imageUrl}`] } : {}),
      sku: `cut-${p.id}`,
      category: shelf.label,
      brand: { '@type': 'Brand', name: config.shopName },
      offers: {
        '@type': 'Offer',
        url,
        price: p.pricePerKg,
        priceCurrency: 'INR',
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          price: p.pricePerKg,
          priceCurrency: 'INR',
          referenceQuantity: { '@type': 'QuantitativeValue', value: 1, unitCode: 'KGM' },
        },
        availability: `https://schema.org/${p.isAvailable ? 'InStock' : 'OutOfStock'}`,
        seller: { '@id': `${base}/#shop` },
      },
    };
    return layout({
      path,
      title: `${name}: Price & Delivery in ${city}`,
      description: `${name} in ${city}: ${rupees(p.pricePerKg)} a kg, ${rupees(priceFor(p, 250))} for 250 g. Cut after you order and delivered to your door.`,
      image: p.imageUrl,
      all,
      body,
      graph: [product, crumbData(trail)],
    });
  }

  // ------------------------------------------------------------ Routes
  const send = (res, page) => res.set('Cache-Control', 'no-cache').type('html').send(page);
  const stock = () => shelves(services.products.list());

  for (const key of KIND_KEYS) {
    router.get(KINDS[key].path, (_req, res, next) => {
      const all = stock();
      const shelf = all.find((s) => s.key === key);
      return shelf ? send(res, kindPage(shelf, all)) : next();
    });
  }
  router.get(RATES_PATH, (_req, res, next) => {
    const all = stock();
    return all.length ? send(res, ratesPage(all)) : next();
  });
  router.get('/cuts', (_req, res) => res.redirect(301, RATES_PATH));
  router.get('/cuts/:ref', (req, res, next) => {
    const id = /^(\d{1,9})(?:-|$)/.exec(req.params.ref)?.[1];
    const all = stock();
    const shelf = id && all.find((s) => s.products.some((p) => p.id === Number(id)));
    if (!shelf) return next();
    const product = shelf.products.find((p) => p.id === Number(id));
    // A renamed cut keeps its old links working: they move to the new name.
    if (`/cuts/${req.params.ref}` !== cutPath(product)) return res.redirect(301, cutPath(product));
    return send(res, cutPage(product, shelf, all));
  });

  return router;
}

module.exports = { createCutsRouter, cutPages, cutPath, shelves, tidy };
