'use strict';
/**
 * Shop policy pages: /refunds, /delivery, /privacy, /terms, /contact.
 *
 * Rendered on the server (no JavaScript needed) so that customers, search
 * engines and Razorpay's website review all see the full text, with the
 * shop's own details filled in from .env.
 */
const express = require('express');
const { html } = require('./html');
const { PAGES, facts } = require('./pages');

/** Shown when POLICIES_UPDATED is not set: the date this wording was written. */
const WORDING_DATE = '2026-12-31';

function formatDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function layout(config, page, factsObj) {
  const updated = config.policiesUpdated || WORDING_DATE;
  const short = page.short(config, factsObj);
  const legal = config.shopLegalName || config.shopName;
  return html`<!doctype html>
<html lang="en-IN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${page.metaTitle ? page.metaTitle(config) : page.title} | ${config.shopName}</title>
  <meta name="description" content="${page.description(config)}">
  <link rel="canonical" href="${config.publicUrl}/${page.slug}">
  <meta name="theme-color" content="#FBF7EF">
  <link rel="icon" href="/favicon.ico" sizes="48x48">
  <link rel="icon" href="/img/favicon-96.png" type="image/png" sizes="96x96">
  <link rel="icon" href="/img/favicon-192.png" type="image/png" sizes="192x192">
  <link rel="apple-touch-icon" href="/img/apple-touch-icon.png">
  <link rel="preload" href="/fonts/bricolage-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/archivo-latin-wdth.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/css/app.css">
  <link rel="stylesheet" href="/css/policy.css">
</head>
<body class="policy-page">
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="wrap site-header__inner">
      <a class="brand" href="/" aria-label="${config.shopName} home">
        <img class="brand__mark" src="/img/logo-96.png" srcset="/img/logo-96.png 96w, /img/logo-192.png 192w" sizes="40px" alt="" width="40" height="40">
        <span class="brand__name" aria-hidden="true">Chickit</span>
      </a>
      <a class="btn btn--outline btn--sm" href="/">Back to the shop</a>
    </div>
  </header>

  <div class="wrap policy">
    <nav class="policy__nav" aria-label="Shop policies">
      <p class="policy__nav-label">Shop policies</p>
      <ul>
        ${PAGES.map((p) => html`<li><a href="/${p.slug}"${p.slug === page.slug ? html` aria-current="page"` : ''}>${p.nav}</a></li>`)}
      </ul>
    </nav>

    <main id="main" class="policy__doc" tabindex="-1">
      <p class="policy__meta">Last updated <time datetime="${updated}">${formatDate(updated)}</time></p>
      <h1 class="policy__title">${page.title}</h1>

      <section class="policy__short" aria-labelledby="short-version">
        <h2 id="short-version" class="policy__short-title">In short</h2>
        <ol>
          ${short.map((line) => html`<li><span>${line}</span></li>`)}
        </ol>
      </section>

      <div class="policy__body">
        ${page.body(config, factsObj)}
      </div>
    </main>
  </div>

  <footer class="policy-footer">
    <div class="wrap policy-footer__inner">
      <p>${legal}${config.shopAddress ? html` · ${config.shopAddress}` : ''}</p>
      ${config.shopFssai ? html`<p>FSSAI ${config.shopFssai}</p>` : ''}
    </div>
  </footer>
</body>
</html>
`;
}

function createPolicyRouter(config) {
  const router = express.Router();
  for (const page of PAGES) {
    const body = layout(config, page, facts(config)).toString();
    router.get(`/${page.slug}`, (_req, res) => {
      res.set('Cache-Control', 'no-cache').type('html').send(body);
    });
  }
  return router;
}

/** Details the policy pages need before the shop goes live. */
function missingPolicyDetails(config) {
  const needed = {
    SHOP_LEGAL_NAME: config.shopLegalName,
    SHOP_ADDRESS: config.shopAddress,
    SHOP_PHONE: config.shopPhone,
    SHOP_EMAIL: config.shopEmail,
    SHOP_FSSAI: config.shopFssai,
    GRIEVANCE_OFFICER: config.grievanceOfficer,
    DELIVERY_AREA: config.deliveryArea,
    SHOP_HOURS: config.shopHours,
  };
  return Object.keys(needed).filter((key) => !needed[key]);
}

module.exports = { createPolicyRouter, missingPolicyDetails, POLICY_SLUGS: PAGES.map((p) => p.slug) };
