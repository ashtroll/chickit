'use strict';
/**
 * The rider's part of an order: pick up a ready order, deliver it with the
 * customer's 4-digit code, or report that it could not be delivered.
 *
 * Rules enforced here (the rider panel only mirrors them):
 *  - Before pickup a rider sees the area (PIN code, landmark) and the items,
 *    never the customer's name, phone or address.
 *  - Pickup is a compare-and-set on status = 'ready', so two riders tapping
 *    at once cannot both get the order.
 *  - A rider can only finish their own orders, and only with the right code.
 *    After MAX_CODE_ATTEMPTS wrong codes the order is flagged to the shop.
 *  - A rider never cancels. A failed attempt goes to the shop, which sends
 *    the order again (back to Ready) or cancels it (with the automatic refund).
 */
const crypto = require('node:crypto');
const { conflict, notFound, AppError } = require('../lib/errors');
const { istDayBounds } = require('../lib/time');
const { ATTEMPT_REASONS, MAX_CODE_ATTEMPTS } = require('../lib/delivery');

const VISIBLE = "payment_status NOT IN ('pending', 'expired')";
const rupees = (paise) => paise / 100;

function createDeliveryService(db, logger, orders, riders) {
  const stmt = {
    rider: db.prepare('SELECT id, is_active, on_duty FROM riders WHERE id = ?'),
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    readyRows: db.prepare(`SELECT * FROM orders WHERE status = 'ready' AND ${VISIBLE} ORDER BY updated_at, id LIMIT 100`),
    mineRows: db.prepare("SELECT * FROM orders WHERE status = 'out_for_delivery' AND rider_id = ? ORDER BY picked_up_at, id"),
    itemsFor: db.prepare(
      'SELECT order_id, product_name, quantity_half_kg FROM order_items WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, id',
    ),
    pickup: db.prepare(`
      UPDATE orders SET status = 'out_for_delivery', rider_id = @riderId, picked_up_at = @now, code_attempts = 0, updated_at = @now
       WHERE id = @id AND status = 'ready' AND ${VISIBLE}`),
    deliver: db.prepare(`
      UPDATE orders SET status = 'delivered', status_reason = '', delivered_at = @now, closed_at = @now, updated_at = @now
       WHERE id = @id AND status = 'out_for_delivery' AND rider_id = @riderId`),
    wrongCode: db.prepare('UPDATE orders SET code_attempts = code_attempts + 1, updated_at = ? WHERE id = ?'),
    sendAgain: db.prepare(`
      UPDATE orders SET status = 'ready', status_reason = '', rider_id = NULL, picked_up_at = NULL, code_attempts = 0, updated_at = @now
       WHERE id = @id AND status = 'out_for_delivery'`),
    history: db.prepare(`
      INSERT INTO order_status_history (order_id, from_status, to_status, reason, actor_role, session_id, rider_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    openAttempt: db.prepare('SELECT * FROM delivery_attempts WHERE order_id = ? AND resolved_at IS NULL'),
    insertAttempt: db.prepare(
      'INSERT INTO delivery_attempts (order_id, rider_id, reason, note, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    resolveAttempt: db.prepare(
      'UPDATE delivery_attempts SET resolved_at = ?, resolution = ? WHERE order_id = ? AND resolved_at IS NULL',
    ),
    todayDelivered: db.prepare(`
      SELECT order_number, payment_method, total_paise, picked_up_at, delivered_at FROM orders
       WHERE rider_id = ? AND status = 'delivered' AND delivered_at >= ? AND delivered_at < ?
       ORDER BY delivered_at DESC`),
    todayAttempts: db.prepare(`
      SELECT a.reason, a.created_at, a.resolution, o.order_number FROM delivery_attempts a JOIN orders o ON o.id = a.order_id
       WHERE a.rider_id = ? AND a.created_at >= ? AND a.created_at < ? ORDER BY a.created_at DESC`),
  };

  /** The rider must exist, be switched on and (to take new orders) be on duty. */
  function activeRider(riderId, { needDuty = false } = {}) {
    const rider = stmt.rider.get(riderId);
    if (!rider || rider.is_active !== 1) throw new AppError(401, 'UNAUTHORIZED', 'Your rider account is switched off. Please contact the shop.');
    if (needDuty && rider.on_duty !== 1) throw conflict('Go on duty to pick up orders.', 'OFF_DUTY');
    return rider;
  }

  /** One of this rider's orders on the way, or a 404 (other riders' orders do not exist for them). */
  function ownOrder(riderId, orderId) {
    const row = stmt.order.get(orderId);
    if (!row || row.rider_id !== riderId) throw notFound('This order is not one of your deliveries.');
    if (row.status !== 'out_for_delivery') {
      throw conflict(`This order is already "${row.status.replace(/_/g, ' ')}".`, 'STATUS_CHANGED', { currentStatus: row.status });
    }
    return row;
  }

  /** Ready-for-pickup card: area and bag contents only, no personal details. */
  function queueDto(rows) {
    if (!rows.length) return [];
    const items = new Map();
    for (const item of stmt.itemsFor.all(JSON.stringify(rows.map((r) => r.id)))) {
      if (!items.has(item.order_id)) items.set(item.order_id, []);
      items.get(item.order_id).push({ name: item.product_name, quantityKg: item.quantity_half_kg / 2 });
    }
    return rows.map((row) => {
      const list = items.get(row.id) || [];
      return {
        id: row.id,
        orderNumber: row.order_number,
        pincode: row.pincode,
        landmark: row.landmark,
        items: list,
        totalKg: list.reduce((sum, i) => sum + i.quantityKg, 0),
        readyAt: row.updated_at,
      };
    });
  }

  /** Full delivery card for the rider who has the order. */
  function riderOrderDto(detail) {
    const o = orders.staffDto(detail);
    const collect = o.paymentMethod === 'online' ? 0 : o.total;
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      customerName: o.customerName,
      phone: o.phone,
      address: o.address,
      landmark: o.landmark,
      pincode: o.pincode,
      notes: o.notes,
      location: o.location,
      items: o.items.map((i) => ({ name: i.name, quantityKg: i.quantityKg })),
      total: o.total,
      paymentMethod: o.paymentMethod,
      collect,
      pickedUpAt: o.pickedUpAt,
      openAttempt: o.openAttempt,
      codeLocked: o.codeLocked,
      codeTriesLeft: Math.max(0, MAX_CODE_ATTEMPTS - detail.row.code_attempts),
    };
  }

  const mine = (riderId) => orders.detailsFor(stmt.mineRows.all(riderId)).map(riderOrderDto);
  const one = (orderId) => riderOrderDto(orders.detailsFor([stmt.order.get(orderId)])[0]);

  return {
    /** Ready queue, this rider's deliveries and duty status (one poll for the whole panel). */
    board(riderId) {
      const rider = activeRider(riderId);
      return { onDuty: rider.on_duty === 1, ready: queueDto(stmt.readyRows.all()), mine: mine(riderId) };
    },

    setDuty(riderId, onDuty) {
      activeRider(riderId);
      return riders.setDuty(riderId, onDuty);
    },

    pickup(riderId, orderId, actor) {
      db.transaction(() => {
        activeRider(riderId, { needDuty: true });
        const now = Date.now();
        if (stmt.pickup.run({ id: orderId, riderId, now }).changes !== 1) {
          const row = stmt.order.get(orderId);
          if (row && row.rider_id === riderId && row.status === 'out_for_delivery') {
            throw conflict('You already have this order.', 'ALREADY_YOURS');
          }
          throw conflict(
            row && row.status === 'out_for_delivery' ? 'Another rider has picked up this order.' : 'This order is no longer ready for pickup.',
            'NOT_READY',
          );
        }
        stmt.history.run(orderId, 'ready', 'out_for_delivery', '', 'rider', actor.sessionId, riderId, now);
      }).immediate();
      logger.info('order picked up', { orderId, riderId });
      return one(orderId);
    },

    /** Finishes a delivery with the customer's code. Wrong codes count towards the lockout. */
    deliver(riderId, orderId, code, actor) {
      const outcome = db.transaction(() => {
        activeRider(riderId);
        const row = ownOrder(riderId, orderId);
        if (row.code_attempts >= MAX_CODE_ATTEMPTS) return { locked: true };
        const right =
          row.delivery_code.length === 4 && crypto.timingSafeEqual(Buffer.from(row.delivery_code), Buffer.from(code));
        const now = Date.now();
        if (!right) {
          stmt.wrongCode.run(now, orderId);
          return { wrong: true, left: MAX_CODE_ATTEMPTS - row.code_attempts - 1 };
        }
        stmt.deliver.run({ id: orderId, riderId, now });
        stmt.history.run(orderId, 'out_for_delivery', 'delivered', '', 'rider', actor.sessionId, riderId, now);
        stmt.resolveAttempt.run(now, 'delivered', orderId);
        return { delivered: true };
      }).immediate();
      if (outcome.locked) {
        throw conflict('Too many wrong codes. The shop has been told: call them to finish this delivery.', 'CODE_LOCKED');
      }
      if (outcome.wrong) {
        logger.warn('wrong delivery code', { orderId, riderId, left: outcome.left });
        if (outcome.left <= 0) {
          throw conflict('Wrong code again. The shop has been told: call them to finish this delivery.', 'CODE_LOCKED');
        }
        throw new AppError(422, 'WRONG_CODE', `That code is not right. ${outcome.left} ${outcome.left === 1 ? 'try' : 'tries'} left.`, {
          triesLeft: outcome.left,
        });
      }
      logger.info('order delivered', { orderId, riderId });
      return one(orderId);
    },

    /** "Couldn't deliver": recorded for the shop to decide. The rider keeps the order until then. */
    reportAttempt(riderId, orderId, { reason, note }) {
      db.transaction(() => {
        activeRider(riderId);
        ownOrder(riderId, orderId);
        if (stmt.openAttempt.get(orderId)) throw conflict('You have already reported this order. The shop will decide.', 'ATTEMPT_OPEN');
        stmt.insertAttempt.run(orderId, riderId, reason, note, Date.now());
      }).immediate();
      logger.info('delivery attempt failed', { orderId, riderId, reason });
      return one(orderId);
    },

    /** The rider's own day (IST): deliveries, failed attempts and cash to hand over. */
    today(riderId, now = Date.now()) {
      activeRider(riderId);
      const { start, end } = istDayBounds(now);
      const delivered = stmt.todayDelivered.all(riderId, start, end);
      const attempts = stmt.todayAttempts.all(riderId, start, end);
      const timed = delivered.filter((d) => d.picked_up_at);
      return {
        delivered: delivered.length,
        failedAttempts: attempts.length,
        cashCollected: rupees(delivered.filter((d) => d.payment_method !== 'online').reduce((sum, d) => sum + d.total_paise, 0)),
        avgDeliveryMinutes: timed.length
          ? Math.round(timed.reduce((sum, d) => sum + (d.delivered_at - d.picked_up_at), 0) / timed.length / 60000)
          : null,
        deliveries: delivered.map((d) => ({
          orderNumber: d.order_number,
          deliveredAt: d.delivered_at,
          minutes: d.picked_up_at ? Math.round((d.delivered_at - d.picked_up_at) / 60000) : null,
          collected: d.payment_method === 'online' ? 0 : rupees(d.total_paise),
        })),
        attempts: attempts.map((a) => ({
          orderNumber: a.order_number,
          reasonLabel: ATTEMPT_REASONS[a.reason],
          at: a.created_at,
          resolution: a.resolution,
        })),
      };
    },

    /**
     * The shop's answer to a failed attempt: 'retry' puts the order back in
     * Ready for any rider; 'cancel' cancels it, which refunds a paid order.
     */
    async resolveAttempt(orderId, { resolution, reason }, actor) {
      const noAttempt = () => conflict('There is no failed delivery to decide on for this order.', 'NO_OPEN_ATTEMPT');
      if (resolution === 'cancel') {
        const open = stmt.openAttempt.get(orderId);
        if (!open) throw noAttempt();
        return orders.changeStatus(
          orderId,
          { status: 'cancelled', reason: reason || `Could not deliver: ${ATTEMPT_REASONS[open.reason]}`, expectedStatus: 'out_for_delivery' },
          actor,
          // Checked again inside the change, in case another phone already decided.
          { inTx: () => { if (!stmt.openAttempt.get(orderId)) throw noAttempt(); } },
        );
      }
      db.transaction(() => {
        const row = stmt.order.get(orderId);
        if (!row) throw notFound('Order not found.');
        const attempt = stmt.openAttempt.get(orderId);
        if (!attempt || row.status !== 'out_for_delivery') throw noAttempt();
        const now = Date.now();
        if (stmt.sendAgain.run({ id: orderId, now }).changes !== 1) throw conflict('This order was changed by someone else. Please refresh.', 'STATUS_CHANGED');
        stmt.history.run(orderId, 'out_for_delivery', 'ready', `Send again: ${ATTEMPT_REASONS[attempt.reason]}`, actor.role, actor.sessionId, null, now);
        stmt.resolveAttempt.run(now, 'retry', orderId);
      }).immediate();
      logger.info('failed delivery sent again', { orderId, by: actor.role });
      return orders.getStaff(orderId);
    },
  };
}

module.exports = { createDeliveryService };
