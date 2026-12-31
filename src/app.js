'use strict';
/**
 * Builds the Express application. Kept separate from server.js so tests can
 * create isolated instances with their own DATA_DIR.
 */
const path = require('node:path');
const { EventEmitter } = require('node:events');
const express = require('express');
const { openDatabase } = require('./db');
const { seedProducts } = require('./db/seed');
const { createLogger } = require('./lib/logger');
const { createSessionService } = require('./services/sessions');
const { createProductService } = require('./services/products');
const { createOrderService } = require('./services/orders');
const { createCustomerService } = require('./services/customers');
const { createOtpService } = require('./services/otp');
const { createSmsSender } = require('./services/sms');
const { createPaymentService } = require('./services/payments');
const { createRiderService } = require('./services/riders');
const { createDeliveryService } = require('./services/delivery');
const { createZoneService } = require('./services/zones');
const { createPushService } = require('./services/push');
const { createOrderingService } = require('./services/ordering');
const { createAuth } = require('./middleware/auth');
const { securityHeaders, corsAndOriginGuard } = require('./middleware/security');
const { requestLogger, apiNotFound, errorHandler } = require('./middleware/errors');
const { createApiRouter } = require('./routes');
const { createPolicyRouter } = require('./policies');
const { createSeoRouter, paymentWords } = require('./seo');
const { createCutsRouter } = require('./cuts');
const { createMapFrameRouter } = require('./mapframe');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/**
 * Options for tests: fetchImpl (Razorpay calls), pushSender (web-push stand-in),
 * clock (returns the current time in ms; ordering hours use it).
 */
async function createApp(config, { logger = createLogger(config.logLevel), fetchImpl = fetch, pushSender, clock = Date.now } = {}) {
  const { db, uploadsDir } = openDatabase(config.dataDir, logger);
  if (config.seedDemoProducts) await seedProducts(db, uploadsDir, logger);

  // 'order:visible' fires when an order reaches the shop (placed on delivery, or paid online).
  const events = new EventEmitter();
  const push = createPushService(db, config, logger, pushSender ? { sender: pushSender } : {});
  events.on('order:visible', (orderId) => {
    push.newOrder(orderId).catch((err) => logger.error('new-order push failed', { message: err.message }));
  });

  const customers = createCustomerService(db, logger);
  const payments = createPaymentService(db, config, logger, { fetchImpl, events });
  const zones = createZoneService(db, logger);
  const services = {
    uploadsDir,
    sessions: createSessionService(db, config),
    products: createProductService(db, uploadsDir, logger),
    customers,
    payments,
    zones,
    push,
    ordering: createOrderingService(db, config, logger, { clock }),
    orders: createOrderService(db, config, logger, customers, payments, zones, events),
    otp: createOtpService(db, config, createSmsSender(config, logger), logger),
    riders: createRiderService(db, logger),
  };
  services.delivery = createDeliveryService(db, config, logger, services.orders, services.riders, zones);
  const auth = createAuth(services.sessions);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestLogger(logger));
  app.use(securityHeaders(config));

  app.get('/health', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.set('Cache-Control', 'no-store').json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // Razorpay webhook: needs the raw body for the signature, and is called
  // server-to-server (no Origin header), so it sits before the API guards.
  app.post(
    '/api/payments/razorpay/webhook',
    express.raw({ type: 'application/json', limit: '100kb' }),
    (req, res, next) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      payments
        .handleWebhook(body, req.get('x-razorpay-signature'))
        .then((result) => {
          logger.info('razorpay webhook', { result });
          res.json({ data: { result } });
        })
        .catch(next);
    },
  );

  // Cancel online orders that were never paid.
  const expiryTimer = setInterval(() => {
    try {
      payments.expireUnpaid();
    } catch (err) {
      logger.error('payment expiry failed', { message: err.message });
    }
  }, 60_000);
  expiryTimer.unref();

  app.use(
    '/api',
    corsAndOriginGuard(config),
    express.json({ limit: '20kb', strict: true }),
    createApiRouter({ config, services, auth, clock }),
    apiNotFound,
  );

  // Uploaded product photos: random names, immutable, never directory-listed.
  app.use(
    '/uploads',
    express.static(uploadsDir, {
      dotfiles: 'deny',
      index: false,
      redirect: false,
      immutable: true,
      maxAge: '30d',
      setHeaders: (res) => res.set('X-Content-Type-Options', 'nosniff'),
    }),
    (_req, res) => res.status(404).end(),
  );

  // Refunds, delivery, privacy, terms and contact pages (server-rendered).
  app.use(createPolicyRouter(config));
  app.use(createMapFrameRouter(config));
  // robots.txt, sitemap.xml and the storefront page with its search-engine extras.
  app.use(createSeoRouter(config, services));
  // One page per meat and per cut, and today's price list.
  app.use(createCutsRouter(config, services, { paymentWords, clock }));

  app.use(
    express.static(PUBLIC_DIR, {
      index: 'index.html',
      maxAge: config.isProduction ? '1h' : 0,
      setHeaders(res, filePath) {
        // Pages, scripts and styles are re-checked on every visit (a cheap 304 when
        // unchanged), so a deploy shows up at once and never mixes old and new code.
        if (/\.(html|js|css)$/.test(filePath)) res.set('Cache-Control', 'no-cache');
        if (filePath.endsWith('.woff2')) res.set('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );

  app.use(errorHandler(logger));

  return { app, db, logger, services, stop: () => clearInterval(expiryTimer) };
}

module.exports = { createApp };
