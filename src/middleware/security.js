'use strict';
/**
 * Security middleware: Helmet headers with a strict Content-Security-Policy,
 * same-origin CORS, and an Origin check on state-changing requests.
 */
const helmet = require('helmet');
const { forbidden } = require('../lib/errors');

function securityHeaders(config) {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'font-src': ["'self'"],
        'connect-src': ["'self'"],
        'object-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'form-action': ["'self'"],
        'base-uri': ["'self'"],
        // Only upgrade sub-requests when actually served over HTTPS in production.
        'upgrade-insecure-requests': config.isProduction ? [] : null,
      },
    },
    strictTransportSecurity: config.isProduction ? { maxAge: 15552000, includeSubDomains: false } : false,
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginEmbedderPolicy: false,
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
