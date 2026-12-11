'use strict';
/**
 * Security middleware: Helmet headers with a strict Content-Security-Policy,
 * same-origin CORS, and an Origin check on state-changing requests.
 */
const helmet = require('helmet');
const { forbidden } = require('../lib/errors');

// Map pictures for the checkout map pin (OpenStreetMap's standard tiles).
const MAP_TILES = ['https://tile.openstreetmap.org'];

const RAZORPAY = {
  script: ['https://checkout.razorpay.com'],
  frame: ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
  connect: ['https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
  img: ['https://*.razorpay.com'],
};

function securityHeaders(config) {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        // Razorpay Checkout loads its script from checkout.razorpay.com and
        // runs the payment form in an iframe served by api.razorpay.com.
        'script-src': ["'self'", ...RAZORPAY.script],
        'style-src': ["'self'"],
        'style-src-attr': ["'unsafe-inline'"], // checkout.js positions its overlay with inline styles
        'img-src': ["'self'", 'data:', 'blob:', ...RAZORPAY.img, ...MAP_TILES],
        'font-src': ["'self'"],
        'connect-src': ["'self'", ...RAZORPAY.connect],
        // 'self': the Google checkout map runs in its own page, /map-pick (src/mapframe.js).
        'frame-src': ["'self'", ...RAZORPAY.frame],
        'object-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'form-action': ["'self'"],
        'base-uri': ["'self'"],
        // Only upgrade sub-requests when actually served over HTTPS in production.
        'upgrade-insecure-requests': config.isProduction ? [] : null,
      },
    },
    strictTransportSecurity: config.isProduction ? { maxAge: 15552000, includeSubDomains: false } : false,
    // Razorpay checks the referring site against the website registered with it;
    // only the origin is sent cross-site, never paths (tracking tokens are in the hash anyway).
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginEmbedderPolicy: false,
    // Razorpay Checkout opens the bank / OTP page in a pop-up and waits for it
    // to report back. Helmet's default "same-origin" cuts that link, so every
    // card payment that needs a bank step looks failed. This still stops other
    // sites from reaching into our window.
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  });
}

/**
 * The API is same-origin. Cross-origin access is allowed only for origins
 * listed in CORS_ORIGINS. Unsafe requests that carry a foreign Origin header
 * are refused outright (defence in depth against CSRF).
 */
function corsAndOriginGuard(config) {
  const allowed = new Set(config.corsOrigins);
  return (req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next();
    // Compare hosts only: behind a TLS-terminating proxy without TRUST_PROXY the
    // scheme would differ even for our own pages, and the host alone is what an
    // attacker's site cannot forge.
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    const sameOrigin = originHost !== null && originHost === req.get('host');
    if (!sameOrigin && allowed.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
      res.set('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') return res.status(204).end();
    }
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (unsafe && !sameOrigin && !allowed.has(origin)) return next(forbidden('Cross-site request blocked.'));
    return next();
  };
}

module.exports = { securityHeaders, corsAndOriginGuard };
