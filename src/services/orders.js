'use strict';
/**
 * Orders: creation, customer tracking, staff workflow and admin reporting.
 *
 * Integrity rules enforced here:
 *  - Prices, names and availability are always read from the database; the
 *    browser only sends product ids and quantities.
 *  - An order and its line items are written in one IMMEDIATE transaction.
 *  - Each checkout attempt carries an Idempotency-Key; retrying the same
 *    request returns the original order instead of creating a duplicate.
 *  - Status changes follow the state machine in lib/orderStatus.js and use a
 *    compare-and-set update, so two staff phones cannot both apply a change.
 */
const crypto = require('node:crypto');
const { badRequest, notFound, conflict } = require('../lib/errors');
const { canTransition, ACTIVE, TERMINAL, CUSTOMER_STAGE } = require('../lib/orderStatus');
const { istDayBounds, parseIstDate, DAY_MS } = require('../lib/time');
const { ATTEMPT_REASONS, MAX_CODE_ATTEMPTS, newDeliveryCode } = require('../lib/delivery');
const { linePricePaise } = require('../lib/pricing');

const ORDER_NUMBER_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomOrderNumber() {
  let out = 'CK-';
  for (let i = 0; i < 6; i++) out += ORDER_NUMBER_ALPHABET[crypto.randomInt(ORDER_NUMBER_ALPHABET.length)];
  return out;
}

const fingerprint = (input) => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
const rupees = (paise) => paise / 100;
const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

/** Groups rows that carry an order_id into Map<orderId, rows[]>. */
function groupByOrderId(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.order_id)) groups.set(row.order_id, []);
    groups.get(row.order_id).push(row);
  }
  return groups;
}

/** Orders the shop can see: paid online, or paid on delivery. */
const VISIBLE = "payment_status NOT IN ('pending', 'expired')";

/**
 * `events` (optional EventEmitter) gets 'order:visible' with the order id when a
 * pay-on-delivery order is placed; payments.js emits it when an online order is paid.
 */
function createOrderService(db, config, logger, customers, payments, zones, events = null) {
  const deliveryFeePaise = config.deliveryFeeRupees * 100;
  const codMaxPaise = (config.codMaxRupees || 0) * 100;
  const rupeeText = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

  // Tracking tokens: "<order number>.<HMAC>". The HMAC uses the server secret
  // plus a random per-order salt, so tokens cannot be guessed or forged from
  // the order number alone.
  function trackingToken(orderNumber, salt) {
    const sig = crypto
      .createHmac('sha256', config.sessionSecret)
      .update(`track|${orderNumber}|${salt}`)
      .digest('base64url');
    return `${orderNumber}.${sig}`;
  }

  const stmt = {
    byIdempotencyKey: db.prepare('SELECT id, request_fingerprint FROM orders WHERE idempotency_key = ?'),
    orderNumberExists: db.prepare('SELECT 1 FROM orders WHERE order_number = ?'),
    product: db.prepare(
      'SELECT id, name, category, price_per_kg_paise, price_250g_paise, price_500g_paise, price_750g_paise, is_available FROM products WHERE id = ?',
    ),
    insertOrder: db.prepare(`
      INSERT INTO orders (order_number, tracking_salt, idempotency_key, request_fingerprint, customer_name, phone,
                          address, landmark, pincode, notes, payment_method, status, subtotal_paise,
                          delivery_fee_paise, total_paise, created_at, updated_at, customer_id, phone_verified,
                          payment_status, board_seq, delivery_code, location_lat, location_lng, location_accuracy_m,
                          zone_id)
      VALUES (@orderNumber, @salt, @idempotencyKey, @fingerprint, @customerName, @phone, @address, @landmark,
              @pincode, @notes, @paymentMethod, 'placed', @subtotal, @deliveryFee, @total, @now, @now, @customerId,
              @phoneVerified, @paymentStatus,
              CASE WHEN @paymentStatus = 'not_required' THEN (SELECT COALESCE(MAX(board_seq), 0) + 1 FROM orders) END,
              @deliveryCode, @lat, @lng, @accuracy, @zoneId)`),
    insertItem: db.prepare(`
      INSERT INTO order_items (order_id, product_id, product_name, category, price_per_kg_paise, quantity_grams,
                               line_total_paise)
      VALUES (?, ?, ?, ?, ?, ?, ?)`),
    insertHistory: db.prepare(`
      INSERT INTO order_status_history (order_id, from_status, to_status, reason, actor_role, session_id, rider_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    orderById: db.prepare('SELECT * FROM orders WHERE id = ?'),
    orderByNumber: db.prepare('SELECT * FROM orders WHERE order_number = ?'),
    itemsFor: db.prepare(
      'SELECT * FROM order_items WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, id',
    ),
    historyFor: db.prepare(
      'SELECT * FROM order_status_history WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, created_at, id',
    ),
    openAttemptsFor: db.prepare(
      'SELECT * FROM delivery_attempts WHERE resolved_at IS NULL AND order_id IN (SELECT value FROM json_each(?))',
    ),
    ridersFor: db.prepare('SELECT id, name, phone FROM riders WHERE id IN (SELECT value FROM json_each(?))'),
    resolveAttempt: db.prepare(
      'UPDATE delivery_attempts SET resolved_at = ?, resolution = ? WHERE order_id = ? AND resolved_at IS NULL',
    ),
    casStatus: db.prepare(`
      UPDATE orders
         SET status = @to, status_reason = @reason, updated_at = @now,
             delivered_at = CASE WHEN @to = 'delivered' THEN @now ELSE delivered_at END,
             closed_at = CASE WHEN @terminal = 1 THEN @now ELSE closed_at END,
             -- The map pin is only for this delivery (privacy notice): drop it once the order closes.
             location_lat = CASE WHEN @terminal = 1 THEN NULL ELSE location_lat END,
             location_lng = CASE WHEN @terminal = 1 THEN NULL ELSE location_lng END,
             location_accuracy_m = CASE WHEN @terminal = 1 THEN NULL ELSE location_accuracy_m END
       WHERE id = @id AND status = @from`),
    latestSeq: db.prepare('SELECT COALESCE(MAX(board_seq), 0) FROM orders').pluck(),
    boardRows: db.prepare(`
      SELECT * FROM orders
       WHERE ${VISIBLE} AND (status IN (${placeholders(ACTIVE.length)}) OR (closed_at IS NOT NULL AND closed_at >= ?))
       ORDER BY created_at DESC LIMIT 300`),
    dashboardTotals: db.prepare(`
      SELECT
        COUNT(*)                                                                        AS totalOrders,
        COALESCE(SUM(created_at >= @start AND created_at < @end), 0)                    AS todayOrders,
        COALESCE(SUM(CASE WHEN status = 'delivered' AND delivered_at >= @start AND delivered_at < @end
                          THEN total_paise END), 0)                                     AS todayRevenue,
        COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_paise END), 0)          AS allTimeRevenue,
        COALESCE(SUM(status = 'delivered'), 0)                                          AS deliveredOrders,
        COALESCE(SUM(status = 'delivered' AND delivered_at >= @start AND delivered_at < @end), 0) AS todayDelivered,
        COALESCE(SUM(status IN ('rejected', 'cancelled')), 0)                           AS rejectedOrCancelled
      FROM orders WHERE ${VISIBLE}`),
    pendingTotals: db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_paise), 0) AS value FROM orders WHERE ${VISIBLE} AND status IN (${placeholders(ACTIVE.length)})`,
    ),
  };

  /**
   * Adds line items, status history, the open "couldn't deliver" report and
   * the riders involved (riders: Map<riderId, {id, name, phone}>).
   */
  function attachDetails(rows, { history = true } = {}) {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const itemsByOrder = groupByOrderId(stmt.itemsFor.all(ids));
    const historyByOrder = history ? groupByOrderId(stmt.historyFor.all(ids)) : new Map();
    const attempts = new Map(stmt.openAttemptsFor.all(ids).map((a) => [a.order_id, a]));
    const riderIds = new Set(rows.map((r) => r.rider_id));
    for (const list of historyByOrder.values()) for (const h of list) riderIds.add(h.rider_id);
    riderIds.delete(null);
    const riders = riderIds.size ? new Map(stmt.ridersFor.all(JSON.stringify([...riderIds])).map((r) => [r.id, r])) : new Map();
    const zoneTags = zones.tags();
    return rows.map((row) => ({
      row,
      zone: row.zone_id ? zoneTags.get(row.zone_id) || null : null,
      items: itemsByOrder.get(row.id) || [],
      history: historyByOrder.get(row.id) || [],
      openAttempt: attempts.get(row.id) || null,
      riders,
    }));
  }

  const attemptDto = (a) =>
    a && { id: a.id, reason: a.reason, reasonLabel: ATTEMPT_REASONS[a.reason], note: a.note, riderId: a.rider_id, createdAt: a.created_at };

  const locationDto = (row) =>
    row.location_lat === null ? null : { lat: row.location_lat, lng: row.location_lng, accuracy: row.location_accuracy_m };

  const itemDto = (item) => ({
    productId: item.product_id,
    name: item.product_name,
    category: item.category,
    pricePerKg: rupees(item.price_per_kg_paise),
    quantityKg: item.quantity_grams / 1000,
    lineTotal: rupees(item.line_total_paise),
  });

  /** Customer view of a line item: no product id or category. */
  const customerItemDto = (item) => ({
    name: item.product_name,
    quantityKg: item.quantity_grams / 1000,
    pricePerKg: rupees(item.price_per_kg_paise),
    lineTotal: rupees(item.line_total_paise),
  });

  /** Full order for staff screens (includes contact details and audit trail). */
  function staffDto({ row, zone, items, history, openAttempt, riders }) {
    const rider = row.rider_id ? riders.get(row.rider_id) : null;
    return {
      id: row.id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
      phoneVerified: row.phone_verified === 1,
      status: row.status,
      statusReason: row.status_reason,
      customerName: row.customer_name,
      phone: row.phone,
      address: row.address,
      landmark: row.landmark,
      pincode: row.pincode,
      zone: zone || null,
      notes: row.notes,
      paymentMethod: row.payment_method,
      paymentStatus: row.payment_status,
      payment: row.payment_method === 'online' ? payments.summaryFor(row.id) : null,
      boardSeq: row.board_seq,
      items: items.map(itemDto),
      subtotal: rupees(row.subtotal_paise),
      deliveryFee: rupees(row.delivery_fee_paise),
      total: rupees(row.total_paise),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deliveredAt: row.delivered_at,
      location: locationDto(row),
      rider: rider ? { id: rider.id, name: rider.name, phone: rider.phone } : null,
      pickedUpAt: row.picked_up_at,
      openAttempt: attemptDto(openAttempt),
      codeLocked: row.status === 'out_for_delivery' && row.code_attempts >= MAX_CODE_ATTEMPTS,
      history: history.map((h) => ({
        from: h.from_status,
        to: h.to_status,
        reason: h.reason,
        by: h.actor_role,
        riderName: h.rider_id ? riders.get(h.rider_id)?.name || '' : '',
        at: h.created_at,
      })),
    };
  }

  /** Customer tracking view: simplified stages, masked phone, no internal ids. */
  function customerDto({ row, items, history, riders }) {
    const stageTimes = {};
    for (const h of history) {
      const stage = CUSTOMER_STAGE[h.to_status];
      if (!(stage in stageTimes)) stageTimes[stage] = h.created_at;
    }
    const paid = row.payment_status !== 'pending' && row.payment_status !== 'expired';
    const rider = row.status === 'out_for_delivery' && row.rider_id ? riders.get(row.rider_id) : null;
    return {
      orderNumber: row.order_number,
      stage: CUSTOMER_STAGE[row.status],
      isClosed: TERMINAL.includes(row.status),
      cancelReason: CUSTOMER_STAGE[row.status] === 'cancelled' ? row.status_reason : '',
      stageTimes,
      customerName: row.customer_name,
      phoneMasked: `******${row.phone.slice(-4)}`,
      marketingConsent: customers.consentOf(row.customer_id),
      address: row.address,
      landmark: row.landmark,
      hasLocation: row.location_lat !== null,
      // The customer gives this to the rider at the door; shown while the order is paid and open.
      deliveryCode: paid && !TERMINAL.includes(row.status) ? row.delivery_code : null,
      rider: rider ? { firstName: rider.name.split(/\s+/)[0], phone: rider.phone } : null,
      paymentMethod: row.payment_method,
      paymentStatus: row.payment_status,
      items: items.map(customerItemDto),
      subtotal: rupees(row.subtotal_paise),
      deliveryFee: rupees(row.delivery_fee_paise),
      total: rupees(row.total_paise),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Resolves a tracking token to { row, items, history }, or throws 404.
   * "CK-" is the current order prefix; "FC-" links from before the rename still work.
   */
  function verifyTrackingToken(token) {
    const match = typeof token === 'string' ? /^((?:CK|FC)-[A-Z0-9]{6})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
    if (!match) throw notFound('Order not found. Check your tracking link.');
    const row = stmt.orderByNumber.get(match[1]);
    // Both strings are "XX-XXXXXX." + 43 base64url chars, so lengths always match.
    const valid =
      row && crypto.timingSafeEqual(Buffer.from(trackingToken(row.order_number, row.tracking_salt)), Buffer.from(token));
    if (!valid) throw notFound('Order not found. Check your tracking link.');
    return attachDetails([row])[0];
  }

  function loadOne(id) {
    const row = stmt.orderById.get(id);
    if (!row) throw notFound('Order not found.');
    return attachDetails([row])[0];
  }

  const createTx = db.transaction((input, idempotencyKey, { phoneVerified = false } = {}) => {
    const fp = fingerprint(input);
    const existing = stmt.byIdempotencyKey.get(idempotencyKey);
    if (existing) {
      if (existing.request_fingerprint !== fp) {
        throw conflict('This checkout was already submitted with different details. Please refresh and try again.', 'IDEMPOTENCY_KEY_REUSED');
      }
      return { id: existing.id, replayed: true };
    }

    // Once the shop delivers by zone, the door pin decides the zone; the customer never picks one.
    let zone = null;
    if (zones.inUse()) {
      if (!input.location) {
        throw badRequest('Pin your door on the map so we can check we deliver to you.', { location: 'Pin your door on the map.' });
      }
      zone = zones.zoneFor(input.location);
      if (!zone) {
        const call = config.shopPhone ? ` Call ${config.shopPhone} to check.` : '';
        throw badRequest(`Sorry, we don't deliver to this spot yet.${call}`, { location: `Sorry, we don't deliver here yet.${call}` });
      }
    }

    const lines = [];
    const unavailable = [];
    const missing = [];
    for (const { productId, grams } of input.items) {
      const product = stmt.product.get(productId);
      if (!product) missing.push(productId);
      else if (product.is_available !== 1) unavailable.push({ productId, name: product.name });
      else lines.push({ product, grams, lineTotal: linePricePaise(product, grams) });
    }
    if (missing.length) {
      throw badRequest('Some products in your cart no longer exist. Please review your cart.', { missingProductIds: missing });
    }
    if (unavailable.length) {
      throw conflict(
        `Sold out today: ${unavailable.map((u) => u.name).join(', ')}. Remove it from your cart to continue.`,
        'PRODUCT_UNAVAILABLE',
        { unavailable },
      );
    }

    const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
    // Large orders are paid online only: the rider never carries a big sum,
    // and the shop is never left with a large unpaid order at the door.
    if (input.paymentMethod !== 'online' && codMaxPaise && subtotal + deliveryFeePaise > codMaxPaise) {
      throw conflict(
        `Orders above ${rupeeText(codMaxPaise)} must be paid online. Please choose "Pay online".`,
        'PAY_ONLINE_REQUIRED',
        { codMaxRupees: config.codMaxRupees },
      );
    }
    let orderNumber = randomOrderNumber();
    while (stmt.orderNumberExists.get(orderNumber)) orderNumber = randomOrderNumber();
    const now = Date.now();
    const customerId = customers.upsertForOrder(
      { phone: input.phone, name: input.customerName, phoneVerified, marketingConsent: input.marketingConsent },
      now,
    );
    const info = stmt.insertOrder.run({
      orderNumber,
      salt: crypto.randomBytes(16).toString('hex'),
      idempotencyKey,
      fingerprint: fp,
      customerName: input.customerName,
      phone: input.phone,
      address: input.address,
      landmark: input.landmark,
      pincode: input.pincode,
      notes: input.notes,
      paymentMethod: input.paymentMethod,
      subtotal,
      deliveryFee: deliveryFeePaise,
      total: subtotal + deliveryFeePaise,
      now,
      customerId,
      phoneVerified: phoneVerified ? 1 : 0,
      paymentStatus: input.paymentMethod === 'online' ? 'pending' : 'not_required',
      deliveryCode: newDeliveryCode(),
      lat: input.location ? input.location.lat : null,
      lng: input.location ? input.location.lng : null,
      accuracy: input.location ? input.location.accuracy : null,
      zoneId: zone ? zone.id : null,
    });
    const orderId = Number(info.lastInsertRowid);
    for (const l of lines) {
      stmt.insertItem.run(orderId, l.product.id, l.product.name, l.product.category, l.product.price_per_kg_paise, l.grams, l.lineTotal);
    }
    stmt.insertHistory.run(orderId, null, 'placed', '', 'customer', null, null, now);
    return { id: orderId, replayed: false };
  });

  function buildFilters({ status, q, from, to }) {
    // Online orders that were never paid are not orders yet: the admin list
    // leaves them out, like the dashboard and the butcher board.
    const where = [VISIBLE];
    const params = [];
    if (status === 'active' || status === 'closed') {
      const group = status === 'active' ? ACTIVE : TERMINAL;
      where.push(`status IN (${placeholders(group.length)})`);
      params.push(...group);
    } else if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const digits = q.replace(/\D/g, '');
      const clauses = ["order_number LIKE ? ESCAPE '\\'", "customer_name LIKE ? ESCAPE '\\'", "address LIKE ? ESCAPE '\\'"];
      params.push(like, like, like);
      if (digits.length >= 3) {
        clauses.push('phone LIKE ?');
        params.push(`%${digits}%`);
      }
      where.push(`(${clauses.join(' OR ')})`);
    }
    if (from !== null) {
      where.push('created_at >= ?');
      params.push(from);
    }
    if (to !== null) {
      where.push('created_at < ?');
      params.push(to);
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  return {
    /** True when this checkout attempt already created an order (a retry). */
    hasIdempotencyKey(idempotencyKey) {
      return Boolean(stmt.byIdempotencyKey.get(idempotencyKey));
    },

    create(input, idempotencyKey, flags = {}) {
      const { id, replayed } = createTx.immediate(input, idempotencyKey, flags);
      const detail = loadOne(id);
      if (!replayed) logger.info('order placed', { orderId: id, items: detail.items.length });
      if (!replayed && detail.row.payment_status === 'not_required') events?.emit('order:visible', id);
      return {
        replayed,
        order: customerDto(detail),
        trackingToken: trackingToken(detail.row.order_number, detail.row.tracking_salt),
      };
    },

    /** Returns the order only when the token's signature matches. */
    getByTrackingToken(token) {
      return customerDto(verifyTrackingToken(token));
    },

    /** Internal order id for a valid tracking token (404 otherwise). */
    idForTrackingToken(token) {
      return verifyTrackingToken(token).row.id;
    },

    /** Customer turns marketing messages on or off from their order page. */
    setMarketingConsentByToken(token, granted) {
      const { row } = verifyTrackingToken(token);
      if (!row.customer_id) throw notFound('Order not found. Check your tracking link.');
      customers.recordConsent(row.customer_id, granted, 'tracking_page');
      return { marketingConsent: customers.consentOf(row.customer_id) };
    },

    /** Raw order, items and history for the customer copy of the receipt. */
    receiptByTrackingToken(token) {
      const order = verifyTrackingToken(token);
      return { ...order, payment: payments.summaryFor(order.row.id) };
    },

    /** Raw order, items and history for the shop copy of the receipt. */
    receiptById(id) {
      return { ...loadOne(id), payment: payments.summaryFor(id) };
    },

    getStaff(id) {
      return staffDto(loadOne(id));
    },

    /** Building blocks for the delivery service, which shares this order view. */
    detailsFor: (rows) => attachDetails(rows),
    staffDto,

    /**
     * Butcher board: every open order plus orders closed in the last 18 hours,
     * newest first. Unpaid online orders are not shown. latestSeq (board_seq of\n     * the newest order to reach the shop) lets the panel detect new orders.
     */
    listBoard() {
      const since = Date.now() - 18 * 60 * 60 * 1000;
      const rows = stmt.boardRows.all(...ACTIVE, since);
      return { orders: attachDetails(rows).map(staffDto), latestSeq: stmt.latestSeq.get() };
    },

    /**
     * Staff status change. `inTx(row)` runs inside the same transaction first,
     * for extra checks that must not race with the change.
     */
    async changeStatus(id, { status, reason, expectedStatus }, actor, { inTx } = {}) {
      const fromStatus = db.transaction(() => {
        const row = stmt.orderById.get(id);
        if (!row) throw notFound('Order not found.');
        if (row.payment_status === 'pending' || row.payment_status === 'expired') {
          throw conflict('This order has not been paid, so the shop cannot act on it.', 'PAYMENT_PENDING');
        }
        if (expectedStatus && row.status !== expectedStatus) {
          throw conflict(`This order is already "${row.status.replace(/_/g, ' ')}". The list has been refreshed.`, 'STATUS_CHANGED', {
            currentStatus: row.status,
          });
        }
        inTx?.(row);
        if (!canTransition(row.status, status)) {
          throw conflict(`Cannot change an order from "${row.status}" to "${status}".`, 'INVALID_TRANSITION', {
            currentStatus: row.status,
          });
        }
        const now = Date.now();
        const changed = stmt.casStatus.run({
          id,
          from: row.status,
          to: status,
          reason,
          now,
          terminal: TERMINAL.includes(status) ? 1 : 0,
        }).changes;
        if (changed !== 1) throw conflict('This order was changed by someone else. Please refresh.', 'STATUS_CHANGED');
        stmt.insertHistory.run(id, row.status, status, reason, actor.role, actor.sessionId, actor.riderId || null, now);
        // A closed order settles any open "couldn't deliver" report.
        if (TERMINAL.includes(status)) stmt.resolveAttempt.run(now, status === 'delivered' ? 'delivered' : 'cancelled', id);
        return row.status;
      }).immediate();
      logger.info('order status changed', { orderId: id, from: fromStatus, to: status, by: actor.role });
      // A paid order that the shop rejects or cancels is refunded in full.
      if ((status === 'rejected' || status === 'cancelled') && stmt.orderById.get(id).payment_status === 'paid') {
        await payments.refund(id, reason);
      }
      return staffDto(loadOne(id));
    },

    /** Searchable, paginated order list for the admin panel. */
    listAdmin({ status = '', q = '', from = '', to = '', page = 1, pageSize = 25 }) {
      const fromMs = from ? parseIstDate(from) : null;
      const toMs = to ? parseIstDate(to) : null;
      if (from && fromMs === null) throw badRequest('Invalid "from" date.', { from: 'Use YYYY-MM-DD.' });
      if (to && toMs === null) throw badRequest('Invalid "to" date.', { to: 'Use YYYY-MM-DD.' });
      const filters = buildFilters({ status, q, from: fromMs, to: toMs === null ? null : toMs + DAY_MS });
      const total = db.prepare(`SELECT COUNT(*) FROM orders ${filters.sql}`).pluck().get(...filters.params);
      const rows = db
        .prepare(`SELECT * FROM orders ${filters.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
        .all(...filters.params, pageSize, (page - 1) * pageSize);
      return {
        orders: attachDetails(rows, { history: false }).map(staffDto),
        total,
        page,
        pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
      };
    },

    /**
     * Revenue definitions:
     *  - realised revenue = totals of DELIVERED orders only (today = delivered today, IST);
     *  - pending value    = totals of orders still in progress;
     *  - rejected / cancelled orders never count as revenue.
     */
    dashboard(now = Date.now()) {
      const { start, end } = istDayBounds(now);
      const row = stmt.dashboardTotals.get({ start, end });
      const pending = stmt.pendingTotals.get(...ACTIVE);
      return {
        totalOrders: row.totalOrders,
        todayOrders: row.todayOrders,
        todayRevenue: rupees(row.todayRevenue),
        todayDelivered: row.todayDelivered,
        allTimeRevenue: rupees(row.allTimeRevenue),
        inProgressOrders: pending.n,
        inProgressValue: rupees(pending.value),
        deliveredOrders: row.deliveredOrders,
        rejectedOrCancelledOrders: row.rejectedOrCancelled,
        dayStart: start,
      };
    },
  };
}

module.exports = { createOrderService };
