'use strict';
/**
 * All /api routes. Authorization summary:
 *   public    : GET /api/config, GET /api/products, POST /api/otp/send, POST /api/otp/verify, POST /api/orders,
 *               GET /api/orders/:trackingToken[/receipt], POST /api/orders/:trackingToken/marketing,
 *               POST /api/orders/:trackingToken/pay, POST /api/orders/:trackingToken/payment/confirm,
 *               POST /api/orders/:trackingToken/payment/cancel
 *   webhook   : POST /api/payments/razorpay/webhook (signed by Razorpay; mounted in app.js)
 *   any staff : POST /api/logout, GET /api/session (riders too)
 *   rider     : POST /api/rider/login (public, rate-limited), /api/rider/* (own deliveries only)
 *   butcher+  : /api/staff/*   (admins may also use these), including order receipts and push alerts
 *   admin     : POST/PUT/DELETE /api/products, /api/admin/* (including customers, erasure, riders, zones, settings, the
 *               "Taking orders" switch and audience exports)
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
  validateOtpSend,
  validateOtpVerify,
  validateIdempotencyKey,
  validateProductInput,
  validateStatusChange,
  validateRiderInput,
  validateRiderLogin,
  validateDeliveryCode,
  validateAttempt,
  validateAttemptResolution,
  validateZoneInput,
  validateSettings,
  validateTripPickup,
} = require('../lib/validation');
const { TRIP_MAX_RANGE } = require('../services/zones');
const { MAX_ORDER_GRAMS } = require('../lib/pricing');
const { productImageUpload } = require('../middleware/upload');
const { storeUploadedImage } = require('../services/images');
const { ROLES } = require('../services/sessions');
const { renderReceipt, receiptFilename } = require('../services/receipts');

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

async function sendReceipt(res, config, order, copy) {
  const shop = {
    name: config.shopName,
    address: config.shopAddress,
    phone: config.shopPhone,
    fssai: config.shopFssai,
    gstin: config.shopGstin,
  };
  const pdf = await renderReceipt(order, copy, shop);
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${receiptFilename(order.row.order_number, copy)}"`,
    'Content-Length': String(pdf.length),
    'Cache-Control': 'no-store',
  });
  res.end(pdf);
}

function createApiRouter({ config, services, auth, clock = Date.now }) {
  const { sessions, products, orders, otp, customers, payments, riders, delivery, zones, push, ordering } = services;
  const router = express.Router();
  const staffOnly = auth.requireRole('butcher', 'admin');
  const adminOnly = auth.requireRole('admin');
  const riderOnly = auth.requireRole('rider');
  const anySession = auth.requireRole('butcher', 'admin', 'rider');

  const loginLimiter = limiter(15 * 60 * 1000, config.loginRateLimit, 'Too many login attempts. Wait 15 minutes and try again.', {
    skipSuccessfulRequests: true,
  });
  const orderLimiter = limiter(10 * 60 * 1000, config.orderRateLimit, 'Too many orders from this network. Please call the shop.');
  const trackLimiter = limiter(60 * 1000, 120, 'Too many requests. Please slow down.');
  const otpSendLimiter = limiter(15 * 60 * 1000, config.otpRateLimit, 'Too many codes requested from this network. Please try again later or call the shop.');
  const otpVerifyLimiter = limiter(15 * 60 * 1000, 40, 'Too many attempts from this network. Please try again later.');
  const payLimiter = limiter(10 * 60 * 1000, 60, 'Too many payment attempts. Please wait a few minutes.');

  /** Checkout options for an unpaid online order, or null if the gateway is down (the customer can retry from the order page). */
  async function checkoutOrNull(orderId) {
    try {
      return await payments.checkoutFor(orderId);
    } catch (err) {
      if (err.code === 'PAYMENT_GATEWAY_ERROR') return null;
      throw err;
    }
  }

  // ---------- Public ----------
  router.get('/config', (_req, res) => {
    res.json({
      data: {
        businessName: config.shopName,
        deliveryFee: config.deliveryFeeRupees,
        shopPhone: config.shopPhone,
        bulkOrderPhone: config.bulkOrderPhone,
        maxOrderKg: MAX_ORDER_GRAMS / 1000,
        otpRequired: config.otpRequired,
        otpFor: config.otpFor,
        otpChannel: config.otpChannel,
        codMaxAmount: config.codMaxRupees,
        paymentMethods: config.paymentMethods,
        paymentGateway: config.paymentGateway,
        paymentTimeoutMinutes: config.paymentTimeoutMinutes,
        mapCenter: config.shopLat === null ? null : { lat: config.shopLat, lng: config.shopLng },
        mapProvider: config.googleMapsKey ? 'google' : 'osm',
        // Outlines of the zones the shop delivers to (no names). Empty: zones are not in use.
        deliveryArea: zones.deliveryArea(),
        // Orders are taken only inside these hours (India time), or when the admin switches ordering on.
        orderHours: ordering.status(),
        serverTime: clock(),
      },
    });
  });

  router.get('/products', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: products.list() });
  });

  router.post(
    '/orders',
    orderLimiter,
    handle(async (req, res) => {
      const idempotencyKey = validateIdempotencyKey(req.get('idempotency-key'));
      const input = validateOrderInput(req.body, { paymentMethods: config.paymentMethods, bulkOrderPhone: config.bulkOrderPhone });
      const phoneVerified = otp.isVerified(req.body.phoneVerificationToken, input.phone);
      // A retry of an order that was already created is answered from the
      // original even if the verification has expired in the meantime.
      const otpNeeded = config.otpFor === 'all' || (config.otpFor === 'cod' && input.paymentMethod !== 'online');
      if (otpNeeded && !phoneVerified && !orders.hasIdempotencyKey(idempotencyKey)) {
        throw new AppError(403, 'PHONE_NOT_VERIFIED', `Please verify your mobile number with the code we send by ${config.otpChannel === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`);
      }
      // Closed for the night: no new orders. A retry of an order created just
      // before closing still gets its original answer.
      const hours = ordering.status();
      if (!hours.isOpen && !orders.hasIdempotencyKey(idempotencyKey)) {
        throw new AppError(409, 'SHOP_CLOSED', ordering.closedMessage(), { opensAt: hours.opensAt });
      }
      const result = orders.create(input, idempotencyKey, { phoneVerified });
      if (result.order.paymentStatus === 'pending') {
        result.payment = await checkoutOrNull(orders.idForTrackingToken(result.trackingToken));
      }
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

  // ---------- Online payment (the tracking token is the credential) ----------
  router.post(
    '/orders/:trackingToken/pay',
    payLimiter,
    handle(async (req, res) => {
      const payment = await payments.checkoutFor(orders.idForTrackingToken(req.params.trackingToken));
      res.json({ data: payment });
    }),
  );

  router.post(
    '/orders/:trackingToken/payment/confirm',
    payLimiter,
    handle(async (req, res) => {
      const id = orders.idForTrackingToken(req.params.trackingToken);
      const body = req.body || {};
      await payments.confirm(id, {
        gatewayOrderId: body.razorpay_order_id,
        paymentId: body.razorpay_payment_id,
        signature: body.razorpay_signature,
        simulated: body.simulated === true,
      });
      res.json({ data: orders.getByTrackingToken(req.params.trackingToken) });
    }),
  );

  // The customer closed the payment window without paying: cancel the order so
  // it never looks placed. Answers { result: 'cancelled' | 'paid' }.
  router.post(
    '/orders/:trackingToken/payment/cancel',
    payLimiter,
    handle((req, res) => {
      const orderId = orders.idForTrackingToken(req.params.trackingToken);
      const result = payments.abandon(orderId);
      // The items come back so the order page can refill the cart (customers never see product ids otherwise).
      res.json({ data: { result, items: result === 'cancelled' ? payments.cartItems(orderId) : [] } });
    }),
  );

  // ---------- Phone verification (OTP) ----------
  router.post(
    '/otp/send',
    otpSendLimiter,
    handle(async (req, res) => {
      const { phone } = validateOtpSend(req.body);
      res.json({ data: await otp.send(phone) });
    }),
  );

  router.post(
    '/otp/verify',
    otpVerifyLimiter,
    handle((req, res) => {
      const { phone, code, challengeId } = validateOtpVerify(req.body);
      res.json({ data: otp.verify(challengeId, phone, code) });
    }),
  );

  // Customer turns offers on or off from their order page (the token is the credential).
  router.post(
    '/orders/:trackingToken/marketing',
    trackLimiter,
    handle((req, res) => {
      const granted = parseBoolean(req.body?.marketingConsent);
      if (granted === null) throw badRequest('marketingConsent must be true or false.');
      res.json({ data: orders.setMarketingConsentByToken(req.params.trackingToken, granted) });
    }),
  );

  // Customer copy of the receipt. The signed tracking token is the credential,
  // exactly as for the tracking page, so a plain link can download it.
  router.get(
    '/orders/:trackingToken/receipt',
    trackLimiter,
    handle(async (req, res) => {
      await sendReceipt(res, config, orders.receiptByTrackingToken(req.params.trackingToken), 'customer');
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

  router.post(
    '/rider/login',
    loginLimiter,
    handle(async (req, res) => {
      const { phone, password } = validateRiderLogin(req.body);
      const rider = await riders.authenticate(phone, password);
      if (!rider) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong phone number or password.');
      res.json({ data: sessions.loginRider(rider) });
    }),
  );

  router.post('/logout', anySession, (req, res) => {
    sessions.logout(auth.bearerToken(req));
    res.json({ data: { loggedOut: true } });
  });

  router.get('/session', anySession, (req, res) => {
    res.json({ data: { role: req.staff.role, riderName: req.staff.riderName || undefined, expiresAt: req.staff.expiresAt } });
  });

  // ---------- Rider (own deliveries only) ----------
  router.get(
    '/rider/orders',
    riderOnly,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: { riderName: req.staff.riderName, ...delivery.board(req.staff.riderId) } });
    }),
  );

  router.patch(
    '/rider/duty',
    riderOnly,
    handle((req, res) => {
      const onDuty = parseBoolean(req.body?.onDuty);
      if (onDuty === null) throw badRequest('onDuty must be true or false.');
      res.json({ data: delivery.setDuty(req.staff.riderId, onDuty) });
    }),
  );

  router.post(
    '/rider/orders/:id/pickup',
    riderOnly,
    handle((req, res) => {
      res.json({ data: delivery.pickup(req.staff.riderId, idParam(req), req.staff) });
    }),
  );

  router.post(
    '/rider/trips',
    riderOnly,
    handle((req, res) => {
      res.json({ data: delivery.pickupTrip(req.staff.riderId, validateTripPickup(req.body), req.staff) });
    }),
  );

  router.post(
    '/rider/orders/:id/deliver',
    riderOnly,
    handle((req, res) => {
      const code = validateDeliveryCode(req.body);
      res.json({ data: delivery.deliver(req.staff.riderId, idParam(req), code, req.staff) });
    }),
  );

  router.post(
    '/rider/orders/:id/attempt',
    riderOnly,
    handle((req, res) => {
      res.json({ data: delivery.reportAttempt(req.staff.riderId, idParam(req), validateAttempt(req.body)) });
    }),
  );

  router.get(
    '/rider/today',
    riderOnly,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: delivery.today(req.staff.riderId) });
    }),
  );

  // ---------- Butcher (and admin) ----------
  // New-order alerts on this phone, even when the panel is closed (Web Push).
  router.get('/staff/push/key', staffOnly, (_req, res) => {
    res.json({ data: { publicKey: push.publicKey() } });
  });

  router.post(
    '/staff/push/subscribe',
    staffOnly,
    handle((req, res) => {
      res.json({ data: push.subscribe('butcher', req.body, req.get('user-agent')) });
    }),
  );

  router.post(
    '/staff/push/unsubscribe',
    staffOnly,
    handle((req, res) => {
      res.json({ data: push.unsubscribe(req.body) });
    }),
  );

  router.post(
    '/staff/push/test',
    staffOnly,
    limiter(60 * 1000, 5, 'Wait a minute before sending another test.'),
    handle(async (_req, res) => {
      res.json({ data: { delivered: await push.test('butcher') } });
    }),
  );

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

  // Shop copy: full phone, delivery note and status history.
  router.get(
    '/staff/orders/:id/receipt',
    staffOnly,
    handle(async (req, res) => {
      await sendReceipt(res, config, orders.receiptById(idParam(req)), 'shop');
    }),
  );

  router.patch(
    '/staff/orders/:id/status',
    staffOnly,
    handle(async (req, res) => {
      const change = validateStatusChange(req.body);
      const order = await orders.changeStatus(idParam(req), change, req.staff);
      res.json({ data: order });
    }),
  );

  // The shop decides what happens after a rider could not deliver.
  router.post(
    '/staff/orders/:id/attempt-resolution',
    staffOnly,
    handle(async (req, res) => {
      const decision = validateAttemptResolution(req.body);
      res.json({ data: await delivery.resolveAttempt(idParam(req), decision, req.staff) });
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
      res.json({ data: { ...orders.dashboard(), ordering: ordering.status() } });
    }),
  );

  // The "Taking orders" switch: { open: true | false } until the next scheduled
  // opening or closing, or { open: null } for the normal hours now.
  router.post(
    '/admin/ordering',
    adminOnly,
    handle((req, res) => {
      const open = req.body?.open;
      if (open !== true && open !== false && open !== null) throw badRequest('open must be true, false or null.');
      res.json({ data: ordering.set(open) });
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

  // Retry a refund that failed (for example the bank rejected it).
  router.post(
    '/admin/orders/:id/refund',
    adminOnly,
    handle(async (req, res) => {
      const id = idParam(req);
      const order = orders.getStaff(id);
      if (order.paymentStatus !== 'refund_failed') {
        throw new AppError(409, 'REFUND_NOT_NEEDED', 'Only a failed refund can be retried.');
      }
      await payments.refund(id, order.statusReason || 'Order cancelled');
      res.json({ data: orders.getStaff(id) });
    }),
  );

  // ---------- Admin: riders ----------
  router.get(
    '/admin/riders',
    adminOnly,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: riders.listWithStats({ from: queryString(req, 'from'), to: queryString(req, 'to') }) });
    }),
  );

  router.post(
    '/admin/riders',
    adminOnly,
    handle(async (req, res) => {
      res.status(201).json({ data: await riders.create(validateRiderInput(req.body)) });
    }),
  );

  router.patch(
    '/admin/riders/:id',
    adminOnly,
    handle(async (req, res) => {
      const id = idParam(req);
      res.json({ data: await riders.update(id, validateRiderInput(req.body, { partial: true })) });
    }),
  );

  // ---------- Admin: delivery zones and orders per trip ----------
  router.get(
    '/admin/zones',
    adminOnly,
    handle((req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json({ data: zones.listWithStats({ from: queryString(req, 'from'), to: queryString(req, 'to') }) });
    }),
  );

  router.post(
    '/admin/zones',
    adminOnly,
    handle((req, res) => {
      res.status(201).json({ data: zones.create(validateZoneInput(req.body, { colors: zones.COLORS })) });
    }),
  );

  router.patch(
    '/admin/zones/:id',
    adminOnly,
    handle((req, res) => {
      res.json({ data: zones.update(idParam(req), validateZoneInput(req.body, { partial: true, colors: zones.COLORS })) });
    }),
  );

  router.patch(
    '/admin/settings',
    adminOnly,
    handle((req, res) => {
      const { tripMaxOrders } = validateSettings(req.body, { tripMax: TRIP_MAX_RANGE });
      res.json({ data: { tripMaxOrders: zones.setTripMaxOrders(tripMaxOrders) } });
    }),
  );

  // ---------- Admin: customers and advertising audiences ----------
  router.get(
    '/admin/customers',
    adminOnly,
    handle((req, res) => {
      const filters = customers.validateFilters(req.query);
      const page = parseId(req.query.page) || 1;
      const pageSize = Math.min(parseId(req.query.pageSize) || 25, 100);
      res.set('Cache-Control', 'no-store');
      res.json({ data: customers.list(filters, { page, pageSize }) });
    }),
  );

  router.get(
    '/admin/customers/export',
    adminOnly,
    handle((req, res) => {
      const format = queryString(req, 'format') || 'full';
      const { csv } = customers.exportCsv(customers.validateFilters(req.query), format);
      const day = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="chickit-customers-${format}-${day}.csv"`,
        'Cache-Control': 'no-store',
      });
      // Excel needs a byte-order mark to read UTF-8; ad platforms do not want one.
      res.send(format === 'full' ? String.fromCharCode(0xfeff) + csv : csv);
    }),
  );

  router.post(
    '/admin/customers/:id/withdraw-consent',
    adminOnly,
    handle((req, res) => {
      res.json({ data: customers.withdrawConsent(idParam(req)) });
    }),
  );

  // Right to erasure: removes the customer's personal data, keeps the sales records.
  router.post(
    '/admin/customers/:id/erase',
    adminOnly,
    handle((req, res) => {
      res.json({ data: customers.erase(idParam(req)) });
    }),
  );

  return router;
}

module.exports = { createApiRouter };
