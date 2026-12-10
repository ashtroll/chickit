'use strict';
/**
 * Builds the Express application. Kept separate from server.js so tests can
 * create isolated instances with their own DATA_DIR.
 */
const path = require('node:path');
const express = require('express');
const { openDatabase } = require('./db');
const { seedProducts } = require('./db/seed');
const { createLogger } = require('./lib/logger');
const { createSessionService } = require('./services/sessions');
const { createProductService } = require('./services/products');
const { createOrderService } = require('./services/orders');
const { createAuth } = require('./middleware/auth');
const { securityHeaders, corsAndOriginGuard } = require('./middleware/security');
const { requestLogger, apiNotFound, errorHandler } = require('./middleware/errors');
const { createApiRouter } = require('./routes');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

async function createApp(config, { logger = createLogger(config.logLevel) } = {}) {
  const { db, uploadsDir } = openDatabase(config.dataDir, logger);
  if (config.seedDemoProducts) await seedProducts(db, uploadsDir, logger);

  const services = {
    uploadsDir,
    sessions: createSessionService(db, config),
    products: createProductService(db, uploadsDir, logger),
    orders: createOrderService(db, config, logger),
  };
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

  app.use(
    '/api',
    corsAndOriginGuard(config),
    express.json({ limit: '20kb', strict: true }),
    createApiRouter({ config, services, auth }),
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

  app.use(
    express.static(PUBLIC_DIR, {
      index: 'index.html',
      maxAge: config.isProduction ? '1h' : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
        if (filePath.endsWith('.woff2')) res.set('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );

  app.use(errorHandler(logger));

  return { app, db, logger, services };
}

module.exports = { createApp };
