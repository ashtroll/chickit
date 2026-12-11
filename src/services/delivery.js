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
 *  - A rider carries at most "orders per trip" (admin setting) at a time and
 *    can take a whole zone's ready orders in one tap. Orders taken while the
 *    rider still has some on the way join the same trip.
 *  - The rider's stops are listed nearest-first from the shop, using the
 *    customers' map pins; orders without a pin come last.
 *  - Riders see and take only the orders of the zones they cover (a rider with
 *    no zones covers every zone). When nobody covering a zone is on duty, its
 *    orders go to on-duty riders of the neighbouring zones; when those are off
 *    too, to every on-duty rider, so no order is left waiting. Orders with no
 *    zone go to everyone.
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

/** Straight-line distance in metres (enough to put a handful of stops in order). */
function distance(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** Nearest stop first, starting at the shop (or the first pinned stop); unpinned stops last, in pickup order. */
function routeOrder(stops, start) {
  const left = stops.filter((o) => o.location);
  const route = [];
  let here = start;
  while (left.length) {
    let best = 0;
    if (here) {
      for (let i = 1; i < left.length; i++) if (distance(here, left[i].location) < distance(here, left[best].location)) best = i;
    }
    const next = left.splice(best, 1)[0];
    route.push(next);
    here = next.location;
  }
  return [...route, ...stops.filter((o) => !o.location)];
}

function createDeliveryService(db, config, logger, orders, riders, zones) {
  const shop = config.shopLat === null ? null : { lat: config.shopLat, lng: config.shopLng };
  const stmt = {
    rider: db.prepare('SELECT id, is_active, on_duty FROM riders WHERE id = ?'),
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    readyRows: db.prepare(`SELECT * FROM orders WHERE status = 'ready' AND ${VISIBLE} ORDER BY updated_at, id LIMIT 100`),
    mineRows: db.prepare("SELECT * FROM orders WHERE status = 'out_for_delivery' AND rider_id = ? ORDER BY picked_up_at, id"),
    itemsFor: db.prepare(
      'SELECT order_id, product_name, quantity_half_kg FROM order_items WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, id',
    ),
    pickup: db.prepare(`
      UPDATE orders SET status = 'out_for_delivery', rider_id = @riderId, trip_id = @tripId, picked_up_at = @now,
                        code_attempts = 0, updated_at = @now
       WHERE id = @id AND status = 'ready' AND ${VISIBLE}`),
    carrying: db.prepare("SELECT COUNT(*) FROM orders WHERE status = 'out_for_delivery' AND rider_id = ?").pluck(),
    openTrip: db.prepare(`
      SELECT trip_id FROM orders WHERE status = 'out_for_delivery' AND rider_id = ? AND trip_id IS NOT NULL
       ORDER BY picked_up_at DESC LIMIT 1`).pluck(),
    myZones: db.prepare(`
      SELECT z.id, z.name, z.color FROM rider_zones rz JOIN zones z ON z.id = rz.zone_id
       WHERE rz.rider_id = ? ORDER BY z.name COLLATE NOCASE`),
    onDutyZones: db.prepare(`
      SELECT (SELECT json_group_array(zone_id) FROM rider_zones WHERE rider_id = r.id) FROM riders r
       WHERE r.is_active = 1 AND r.on_duty = 1`).pluck(),
    insertTrip: db.prepare('INSERT INTO rider_trips (rider_id, zone_id, started_at) VALUES (?, ?, ?)'),
    todayTrips: db.prepare('SELECT COUNT(*) FROM rider_trips WHERE rider_id = ? AND started_at >= ? AND started_at < ?').pluck(),
    deliver: db.prepare(`
      UPDATE orders SET status = 'delivered', status_reason = '', delivered_at = @now, closed_at = @now, updated_at = @now
       WHERE id = @id AND status = 'out_for_delivery' AND rider_id = @riderId`),
    wrongCode: db.prepare('UPDATE orders SET code_attempts = code_attempts + 1, updated_at = ? WHERE id = ?'),
    sendAgain: db.prepare(`
      UPDATE orders SET status = 'ready', status_reason = '', rider_id = NULL, trip_id = NULL, picked_up_at = NULL, code_attempts = 0, updated_at = @now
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

  /**
   * Who may take a zone's orders, as seen by one rider. Returns a function of
   * zone id: 'yours' (a zone they cover), 'nearby' (a neighbouring zone with
   * nobody on duty), 'open' (no zone, or nobody nearby either) or null (another
   * rider's zone).
   */
  function coverFor(riderId) {
    const own = new Set(stmt.myZones.all(riderId).map((z) => z.id));
    const onDuty = stmt.onDutyZones.all().map((json) => new Set(JSON.parse(json)));
    const covers = (set, zoneId) => set.size === 0 || set.has(zoneId);
    const neighbours = own.size ? zones.neighbours() : null;
    const seen = new Map();
    return (zoneId) => {
      if (!zoneId || covers(own, zoneId)) return zoneId ? 'yours' : 'open';
      if (!seen.has(zoneId)) {
        let cover = null;
        if (!onDuty.some((set) => covers(set, zoneId))) {
          const near = [...(neighbours.get(zoneId) || [])];
          if (near.some((id) => own.has(id))) cover = 'nearby';
          else if (!onDuty.some((set) => near.some((id) => set.has(id)))) cover = 'open';
        }
        seen.set(zoneId, cover);
      }
      return seen.get(zoneId);
    };
  }

  /** Ready-for-pickup card: area and bag contents only, no personal details. */
  function queueDto(rows, cover) {
    if (!rows.length) return [];
    const zoneTags = zones.tags();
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
        zone: row.zone_id ? zoneTags.get(row.zone_id) || null : null,
        cover: cover(row.zone_id),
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
      zone: o.zone,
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

  const mine = (riderId) => routeOrder(orders.detailsFor(stmt.mineRows.all(riderId)).map(riderOrderDto), shop);
  const one = (orderId) => riderOrderDto(orders.detailsFor([stmt.order.get(orderId)])[0]);

  const service = {
    /** Ready queue, this rider's deliveries and duty status (one poll for the whole panel). */
    board(riderId) {
      const rider = activeRider(riderId);
      const cover = coverFor(riderId);
      return {
        onDuty: rider.on_duty === 1,
        tripMaxOrders: zones.tripMaxOrders(),
        myZones: stmt.myZones.all(riderId),
        ready: queueDto(stmt.readyRows.all().filter((row) => cover(row.zone_id)), cover),
        mine: mine(riderId),
      };
    },

    setDuty(riderId, onDuty) {
      activeRider(riderId);
      return riders.setDuty(riderId, onDuty);
    },

    /** One ready order. */
    pickup(riderId, orderId, actor) {
      service.pickupTrip(riderId, [orderId], actor);
      return one(orderId);
    },

    /**
     * Several ready orders in one go (a zone's trip). Orders another rider got
     * first are skipped; the rest are taken together or, if they would go over
     * the per-trip limit, not at all.
     */
    pickupTrip(riderId, orderIds, actor) {
      const result = db.transaction(() => {
        activeRider(riderId, { needDuty: true });
        const cover = coverFor(riderId);
        const max = zones.tripMaxOrders();
        const carrying = stmt.carrying.get(riderId);
        if (carrying + orderIds.length > max) {
          const room = Math.max(0, max - carrying);
          throw conflict(
            room
              ? `You can carry ${max} orders at a time. You have room for ${room} more.`
              : `You can carry ${max} orders at a time. Deliver one before taking more.`,
            'TRIP_FULL',
            { tripMaxOrders: max, room },
          );
        }
        const now = Date.now();
        let tripId = stmt.openTrip.get(riderId) ?? null;
        const picked = [];
        const skipped = [];
        for (const id of orderIds) {
          const row = stmt.order.get(id);
          if (row && row.rider_id === riderId && row.status === 'out_for_delivery') {
            if (orderIds.length === 1) throw conflict('You already have this order.', 'ALREADY_YOURS');
            continue;
          }
          if (!row || row.status !== 'ready' || row.payment_status === 'pending' || row.payment_status === 'expired') {
            skipped.push({ id, orderNumber: row?.order_number || '', takenByOther: row?.status === 'out_for_delivery' });
            continue;
          }
          if (!cover(row.zone_id)) {
            skipped.push({ id, orderNumber: row.order_number, otherZone: true });
            continue;
          }
          if (tripId === null) tripId = Number(stmt.insertTrip.run(riderId, row.zone_id, now).lastInsertRowid);
          if (stmt.pickup.run({ id, riderId, tripId, now }).changes !== 1) {
            skipped.push({ id, orderNumber: row.order_number, takenByOther: true });
            continue;
          }
          stmt.history.run(id, 'ready', 'out_for_delivery', '', 'rider', actor.sessionId, riderId, now);
          picked.push(id);
        }
        if (!picked.length) {
          if (skipped.every((s) => s.otherZone)) {
            throw conflict(
              orderIds.length === 1
                ? "This order is for another zone's rider."
                : "These orders are for another zone's rider.",
              'OTHER_ZONE',
            );
          }
          throw conflict(
            skipped.length === 1 && skipped[0].takenByOther
              ? 'Another rider has picked up this order.'
              : orderIds.length === 1
                ? 'This order is no longer ready for pickup.'
                : 'These orders are no longer ready. Another rider may have taken them.',
            'NOT_READY',
          );
        }
        return { picked, skipped, tripId };
      }).immediate();
      logger.info('orders picked up', { riderId, tripId: result.tripId, orders: result.picked.length, skipped: result.skipped.length });
      return {
        picked: result.picked,
        skipped: result.skipped.map((s) => s.orderNumber).filter(Boolean),
        mine: mine(riderId),
      };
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
        trips: stmt.todayTrips.get(riderId, start, end),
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
  return service;
}

module.exports = { createDeliveryService };
