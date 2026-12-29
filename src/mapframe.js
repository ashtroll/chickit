'use strict';
/**
 * GET /map-pick: the Google map for the checkout pin, shown in an iframe
 * inside the map dialog (public/js/mappin.js talks to it with postMessage).
 *
 * Google Maps needs a looser Content-Security-Policy than the rest of the
 * site (inline styles, eval, workers, many Google hosts). Keeping it in its
 * own page means the storefront, the staff panels and the payment step keep
 * the strict policy: this page holds no customer data and no session.
 *
 * Only served when GOOGLE_MAPS_KEY is set; without it checkout uses the
 * OpenStreetMap picker and this route answers 404.
 */
const express = require('express');
const { html } = require('./policies/html');

// Google's "allowlist" policy for the Maps JavaScript API, plus our own files.
// https://developers.google.com/maps/documentation/javascript/content-security-policy
const GOOGLE = ['https://*.googleapis.com', 'https://*.gstatic.com', 'https://*.google.com', 'https://*.ggpht.com', 'https://*.googleusercontent.com'];
const CSP = [
  "default-src 'self'",
  `script-src 'self' ${GOOGLE.join(' ')} 'unsafe-eval' blob:`,
  `img-src 'self' ${GOOGLE.join(' ')} data:`,
  `connect-src 'self' ${GOOGLE.join(' ')} data: blob:`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "frame-src https://*.google.com",
  "worker-src blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  // Only our own checkout may show this page.
  "frame-ancestors 'self'",
].join('; ');

function createMapFrameRouter(config) {
  const router = express.Router();
  if (!config.googleMapsKey) return router;

  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Map</title>
<link rel="stylesheet" href="/css/mapframe.css">
</head>
<body data-key="${config.googleMapsKey}">
<div id="map" role="application" aria-label="Map. Drag to move the pin onto your door."></div>
<script src="/js/mapframe.js"></script>
</body>
</html>
`.toString();

  router.get('/map-pick', (_req, res) => {
    res.set('Content-Security-Policy', CSP);
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(page);
  });
  return router;
}

module.exports = { createMapFrameRouter, MAP_FRAME_CSP: CSP };
