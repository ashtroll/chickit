'use strict';
/**
 * All /api routes. Authorization summary:
 *   public    : GET /api/config, GET /api/products, POST /api/orders, GET /api/orders/:trackingToken
 *   any staff : POST /api/logout, GET /api/session
 *   butcher+  : /api/staff/*   (admins may also use these)
 *   admin     : POST/PUT/DELETE /api/products, /api/admin/*
 */
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { AppError, badRequest } = require('../lib/errors');
const { STATUSES } = require('../lib/orderStatus');
const {
  parseId,
  parseBoolean,
  cleanText,
  validateOrderInput,
  validateIdempotencyKey,
  validateProductInput,
  validateStatusChange,
} = require('../lib/validation');
const { productImageUpload } = require('../middleware/upload');
const { storeUploadedImage } = require('../services/images');
const { ROLES } = require('../services/sessions');

/** Express 4 does not forward rejected promises; this does. */
const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function limiter(windowMs, limit, message, extra = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', message)),
    ...extra,
  });
}

/** A single query-string value; repeated or nested parameters are ignored. */
function queryString(req, name) {
  const value = req.query[name];
  return typeof value === 'string' ? value : '';
}

function idParam(req) {
  const id = parseId(req.params.id);
  if (!id) throw badRequest('Invalid id.');
  return id;
}

function createApiRouter({ config, services, auth }) {
  const { sessions, products, orders } = services;
  const router = express.Router();
  const staffOnly = auth.requireRole('butcher', 'admin');
  const adminOnly = auth.requireRole('admin');

  const loginLimiter = limiter(15 * 60 * 1000, config.loginRateLimit, 'Too many login attempts. Wait 15 minutes and try again.', {
    skipSuccessfulRequests: true,
  });
  const orderLimiter = limiter(10 * 60 * 1000, config.orderRateLimit, 'Too many orders from this network. Please call the shop.');
  const trackLimiter = limiter(60 * 1000, 120, 'Too many requests. Please slow down.');

  // ---------- Public ----------
  router.get('/config', (_req, res) => {
    res.json({ data: { businessName: 'FreshCut', deliveryFee: config.deliveryFeeRupees, shopPhone: config.shopPhone } });
  });

  router.get('/products', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: products.list() });
  });

  router.post(
    '/orders',
    orderLimiter,
    handle((req, res) => {
      const idempotencyKey = validateIdempotencyKey(req.get('idempotency-key'));
      const input = validateOrderInput(req.body);
      const result = orders.create(input, idempotencyKey);
      res.status(result.replayed ? 200 : 201).json({ data: result });
    }),
  );

  router.get(
    '/orders/:trackingToken',
    trackLimiter,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: orders.getByTrackingToken(req.params.trackingToken) });
    }),
  );

  // ---------- Authentication ----------
  router.post(
    '/login',
    loginLimiter,
    handle((req, res) => {
      const { role, password } = req.body || {};
      if (!ROLES.includes(role) || typeof password !== 'string' || !password) {
        throw badRequest('Choose a role and enter the password.');
      }
      const session = sessions.login(role, password);
      if (!session) throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect password.');
      res.json({ data: session });
    }),
  );

  router.post('/logout', staffOnly, (req, res) => {
    sessions.logout(auth.bearerToken(req));
    res.json({ data: { loggedOut: true } });
  });

  router.get('/session', staffOnly, (req, res) => {
    res.json({ data: { role: req.staff.role, expiresAt: req.staff.expiresAt } });
  });

  // ---------- Butcher (and admin) ----------
  router.get(
    '/staff/orders',
    staffOnly,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: orders.listBoard() });
    }),
  );

  router.get(
    '/staff/orders/:id',
    staffOnly,
    handle((req, res) => {
      res.json({ data: orders.getStaff(idParam(req)) });
    }),
  );

  router.patch(
    '/staff/orders/:id/status',
    staffOnly,
    handle((req, res) => {
      const change = validateStatusChange(req.body);
      const order = orders.changeStatus(idParam(req), change, req.staff);
      res.json({ data: order });
    }),
  );

  router.patch(
    '/staff/products/:id/availability',
    staffOnly,
    handle((req, res) => {
      const isAvailable = parseBoolean(req.body?.isAvailable);
      if (isAvailable === null) throw badRequest('isAvailable must be true or false.');
      res.json({ data: products.setAvailability(idParam(req), isAvailable, req.staff.role) });
    }),
  );

  // ---------- Admin ----------
  router.post(
    '/products',
    adminOnly,
    productImageUpload,
    handle(async (req, res) => {
      const input = validateProductInput(req.body);
      const filename = req.file ? await storeUploadedImage(services.uploadsDir, req.file) : null;
      res.status(201).json({ data: products.create(input, filename, req.staff.role) });
    }),
  );

  router.put(
    '/products/:id',
    adminOnly,
    productImageUpload,
    handle(async (req, res) => {
      const id = idParam(req);
      const input = validateProductInput(req.body, { partial: true });
      products.get(id); // 404 before storing an image for a missing product
      const filename = req.file ? await storeUploadedImage(services.uploadsDir, req.file) : null;
      res.json({ data: products.update(id, input, filename, req.staff.role) });
    }),
  );

  router.delete(
    '/products/:id',
    adminOnly,
    handle((req, res) => {
      res.json({ data: products.delete(idParam(req)) });
    }),
  );

  router.get(
    '/admin/dashboard',
    adminOnly,
    handle((_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: orders.dashboard() });
    }),
  );

  router.get(
    '/admin/orders',
    adminOnly,
    handle((req, res) => {
      const q = cleanText(queryString(req, 'q')) || '';
      const status = queryString(req, 'status');
      if (status && !['active', 'closed', ...STATUSES].includes(status)) throw badRequest('Unknown status filter.');
      const page = parseId(req.query.page) || 1;
      const pageSize = Math.min(parseId(req.query.pageSize) || 25, 100);
      res.set('Cache-Control', 'no-store');
      res.json({
        data: orders.listAdmin({
          status,
          q: q.slice(0, 80),
          from: queryString(req, 'from'),
          to: queryString(req, 'to'),
          page,
          pageSize,
        }),
      });
    }),
  );

  return router;
}

module.exports = { createApiRouter };
