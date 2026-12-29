'use strict';
/**
 * Online payments (Razorpay Standard Checkout) and refunds.
 *
 * Flow:
 *  1. POST /api/orders with paymentMethod "online" stores the order with
 *     payment_status "pending". It stays hidden from the butcher and out of
 *     every report until it is paid.
 *  2. checkoutFor() creates a Razorpay order for the exact server-computed total
 *     and returns what the browser needs to open Razorpay Checkout.
 *  3. The payment is confirmed by EITHER
 *       - the browser, sending Razorpay's signature, which is checked with the
 *         key secret (HMAC-SHA256 of "<order_id>|<payment_id>"), or
 *       - Razorpay's webhook (payment.captured / order.paid), checked with the
 *         webhook secret (HMAC-SHA256 of the raw body).
 *     Both paths are idempotent, so whichever arrives first wins. The webhook
 *     covers customers who close the browser right after paying.
 *  4. Paid orders get the next board_seq and appear on the butcher's board.
 *  5. Rejecting or cancelling a paid order refunds it in full. Unpaid orders
 *     are cancelled after PAYMENT_TIMEOUT_MINUTES; a payment that arrives after
 *     that is refunded automatically.
 *
 * The "simulator" gateway (development only) replaces Razorpay with a test
 * button so the whole flow can be tried without an account. Production
 * refuses it (see config.js).
 */
const crypto = require('node:crypto');
const { AppError, conflict, notFound } = require('../lib/errors');

const RAZORPAY_API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 15_000;

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

const weightText = (grams) => (grams < 1000 ? `${grams} g` : `${Number((grams / 1000).toFixed(2))} kg`);

/** "Curry cut 1.5 kg, Whole chicken 500 g": what the customer sees in the payment window instead of the order number. */
function itemsSummary(items, max = 3) {
  const parts = items.map((i) => `${i.product_name} ${weightText(i.quantity_grams)}`);
  const text = parts.length > max ? `${parts.slice(0, max).join(', ')} +${parts.length - max} more` : parts.join(', ');
  return text.length > 250 ? `${text.slice(0, 247)}...` : text;
}

/** Constant-time comparison of two hex signatures. */
function signatureMatches(expectedHex, givenHex) {
  if (typeof givenHex !== 'string' || !/^[0-9a-f]{64}$/i.test(givenHex)) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(givenHex.toLowerCase(), 'hex'));
}

function gatewayError(logger, action, detail) {
  logger.error('payment gateway error', { action, ...detail });
  return new AppError(502, 'PAYMENT_GATEWAY_ERROR', 'The payment service is not responding. Please try again in a minute.');
}

function createPaymentService(db, config, logger, { fetchImpl = fetch, events = null } = {}) {
  const simulator = config.paymentGateway === 'simulator';

  const stmt = {
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    items: db.prepare('SELECT product_name, quantity_grams FROM order_items WHERE order_id = ? ORDER BY id'),
    cartItems: db.prepare('SELECT product_id, quantity_grams FROM order_items WHERE order_id = ? AND product_id IS NOT NULL ORDER BY id'),
    byOrder: db.prepare('SELECT * FROM payments WHERE order_id = ?'),
    byId: db.prepare('SELECT * FROM payments WHERE id = ?'),
    byGatewayOrder: db.prepare('SELECT * FROM payments WHERE gateway_order_id = ?'),
    byGatewayPayment: db.prepare('SELECT * FROM payments WHERE gateway_payment_id = ?'),
    byRefund: db.prepare('SELECT * FROM payments WHERE refund_id = ?'),
    insert: db.prepare(`
      INSERT INTO payments (order_id, gateway, gateway_order_id, amount_paise, created_at, updated_at)
      VALUES (@orderId, @gateway, @gatewayOrderId, @amount, @now, @now)`),
    markPaid: db.prepare(`
      UPDATE payments SET status = 'paid', gateway_payment_id = @paymentId, paid_at = @now, updated_at = @now
       WHERE id = @id AND status = 'created'`),
    setError: db.prepare('UPDATE payments SET last_error = ?, updated_at = ? WHERE id = ?'),
    orderPaid: db.prepare(`
      UPDATE orders SET payment_status = 'paid', updated_at = @now,
             board_seq = (SELECT COALESCE(MAX(board_seq), 0) + 1 FROM orders)
       WHERE id = @id AND payment_status = 'pending'`),
    claimRefund: db.prepare(`
      UPDATE payments SET refund_status = 'pending', refund_error = '', updated_at = @now
       WHERE id = @id AND status = 'paid' AND (refund_status IS NULL OR refund_status = 'failed')`),
    refundResult: db.prepare(`
      UPDATE payments SET refund_id = COALESCE(@refundId, refund_id), refund_status = @status, refund_error = @error,
             refunded_at = CASE WHEN @status = 'processed' THEN @now ELSE refunded_at END, updated_at = @now
       WHERE id = @id`),
    orderPaymentStatus: db.prepare('UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?'),
    unpaidBefore: db.prepare(`
      SELECT id FROM orders WHERE payment_status = 'pending' AND status = 'placed' AND created_at < ?`),
    expire: db.prepare(`
      UPDATE orders SET status = 'cancelled', status_reason = @reason, payment_status = 'expired',
             closed_at = @now, updated_at = @now, location_lat = NULL, location_lng = NULL, location_accuracy_m = NULL
       WHERE id = @id AND payment_status = 'pending' AND status = 'placed'`),
    history: db.prepare(`
      INSERT INTO order_status_history (order_id, from_status, to_status, reason, actor_role, session_id, created_at)
      VALUES (?, 'placed', 'cancelled', ?, 'customer', NULL, ?)`),
  };

  async function razorpay(method, path, body) {
    const auth = Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64');
    let res;
    try {
      res = await fetchImpl(`${RAZORPAY_API}${path}`, {
        method,
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw gatewayError(logger, path, { reason: err.name });
    }
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      const description = String(payload?.error?.description || '').slice(0, 200);
      const err = gatewayError(logger, path, { status: res.status, code: payload?.error?.code, description });
      err.gatewayDescription = description;
      throw err;
    }
    return payload;
  }

  function checkoutParams(order, payment) {
    return {
      gateway: payment.gateway,
      keyId: simulator ? null : config.razorpayKeyId,
      gatewayOrderId: payment.gateway_order_id,
      amount: payment.amount_paise,
      currency: 'INR',
      name: config.shopName,
      description: itemsSummary(stmt.items.all(order.id)) || 'Your Chickit order', // the order number stays in Razorpay's receipt field
      prefill: { name: order.customer_name, contact: `+91${order.phone}` },
    };
  }

  /**
   * Records a successful payment. Safe to call twice (browser and webhook).
   * Returns { orderId, late } where late=true means the order had already
   * expired and the money must go back.
   */
  const recordPaid = db.transaction((paymentRowId, paymentId, amount, now) => {
    const payment = stmt.byId.get(paymentRowId); // re-read inside the transaction
    if (amount !== undefined && amount !== payment.amount_paise) {
      stmt.setError.run(`amount mismatch: got ${amount}`, now, payment.id);
      logger.error('payment amount mismatch', { orderId: payment.order_id, expected: payment.amount_paise, got: amount });
      throw new AppError(400, 'PAYMENT_MISMATCH', 'The payment amount does not match the order. Please contact the shop.');
    }
    if (payment.status === 'paid') {
      if (payment.gateway_payment_id !== paymentId) {
        logger.error('second payment for an already paid order', { orderId: payment.order_id });
      }
      return { orderId: payment.order_id, late: false, duplicate: true };
    }
    stmt.markPaid.run({ id: payment.id, paymentId, now });
    const paidNow = stmt.orderPaid.run({ id: payment.order_id, now }).changes === 1;
    const order = stmt.order.get(payment.order_id);
    return { orderId: payment.order_id, late: !paidNow && order.payment_status === 'expired', duplicate: false, paidNow };
  });

  async function settle(payment, paymentId, amount) {
    const result = recordPaid.immediate(payment.id, paymentId, amount, Date.now());
    if (!result.duplicate) logger.info('payment received', { orderId: result.orderId, gateway: payment.gateway });
    if (result.paidNow) events?.emit('order:visible', result.orderId); // now on the butcher's board
    if (result.late) {
      logger.warn('payment arrived after the order expired; refunding', { orderId: result.orderId });
      await refund(result.orderId, 'Payment arrived after the order was cancelled').catch(() => {});
    }
    return result;
  }

  async function refund(orderId, reason = '') {
    const payment = stmt.byOrder.get(orderId);
    if (!payment || payment.status !== 'paid') return null;
    const now = Date.now();
    if (stmt.claimRefund.run({ id: payment.id, now }).changes !== 1) return stmt.byOrder.get(orderId); // already refunding
    stmt.orderPaymentStatus.run('refund_pending', now, orderId);
    const order = stmt.order.get(orderId);
    try {
      let refundId;
      let status;
      if (payment.gateway === 'simulator') {
        refundId = `sim_rfnd_${crypto.randomBytes(7).toString('hex')}`;
        status = 'processed';
      } else {
        const res = await razorpay('POST', `/payments/${encodeURIComponent(payment.gateway_payment_id)}/refund`, {
          speed: 'normal',
          notes: { order_number: order.order_number, reason: String(reason).slice(0, 200) },
        });
        refundId = res.id;
        status = res.status === 'processed' ? 'processed' : 'pending';
      }
      stmt.refundResult.run({ id: payment.id, refundId, status, error: '', now: Date.now() });
      stmt.orderPaymentStatus.run(status === 'processed' ? 'refunded' : 'refund_pending', Date.now(), orderId);
      logger.info('refund started', { orderId, status });
    } catch (err) {
      const message = err.gatewayDescription || err.message;
      stmt.refundResult.run({ id: payment.id, refundId: null, status: 'failed', error: message.slice(0, 200), now: Date.now() });
      stmt.orderPaymentStatus.run('refund_failed', Date.now(), orderId);
      logger.error('refund failed', { orderId, message });
    }
    return stmt.byOrder.get(orderId);
  }

  return {
    simulator,

    /** Payment details for order DTOs (no secrets). */
    summaryFor(orderId) {
      const p = stmt.byOrder.get(orderId);
      if (!p) return null;
      return {
        gateway: p.gateway,
        paymentId: p.gateway_payment_id,
        paidAt: p.paid_at,
        refundStatus: p.refund_status,
        refundId: p.refund_id,
        refundError: p.refund_error,
        refundedAt: p.refunded_at,
      };
    },

    /** Creates (once) the gateway order for an unpaid order and returns Checkout options. */
    async checkoutFor(orderId) {
      const order = stmt.order.get(orderId);
      if (!order) throw notFound('Order not found.');
      if (order.payment_status !== 'pending' || order.status !== 'placed') {
        throw conflict('This order does not need a payment.', 'PAYMENT_NOT_NEEDED');
      }
      let payment = stmt.byOrder.get(orderId);
      if (!payment) {
        const gatewayOrderId = simulator
          ? `sim_order_${crypto.randomBytes(7).toString('hex')}`
          : (
              await razorpay('POST', '/orders', {
                amount: order.total_paise,
                currency: 'INR',
                receipt: order.order_number,
                notes: { order_number: order.order_number },
              })
            ).id;
        try {
          stmt.insert.run({ orderId, gateway: config.paymentGateway, gatewayOrderId, amount: order.total_paise, now: Date.now() });
        } catch (err) {
          if (!String(err.message).includes('UNIQUE')) throw err; // a parallel request created it first
        }
        payment = stmt.byOrder.get(orderId);
      }
      return checkoutParams(order, payment);
    },

    /** Browser confirmation after Razorpay Checkout's success handler (or the simulator button). */
    async confirm(orderId, { gatewayOrderId, paymentId, signature, simulated }) {
      const payment = stmt.byOrder.get(orderId);
      if (!payment) throw conflict('Start the payment first.', 'PAYMENT_NOT_STARTED');
      if (payment.gateway === 'simulator') {
        if (!simulated) throw new AppError(400, 'PAYMENT_INVALID', 'Invalid payment confirmation.');
        await settle(payment, payment.gateway_payment_id || `sim_pay_${crypto.randomBytes(7).toString('hex')}`);
        return;
      }
      const valid =
        gatewayOrderId === payment.gateway_order_id &&
        typeof paymentId === 'string' &&
        /^pay_\w{6,40}$/.test(paymentId) &&
        signatureMatches(hmacHex(config.razorpayKeySecret, `${payment.gateway_order_id}|${paymentId}`), signature);
      if (!valid) {
        logger.warn('payment signature rejected', { orderId });
        throw new AppError(400, 'PAYMENT_INVALID', 'We could not confirm this payment. If money was taken, it will be confirmed or refunded automatically.');
      }
      await settle(payment, paymentId);
    },

    /** Razorpay webhook. Returns a short description of what was done (for logs and tests). */
    async handleWebhook(rawBody, signature) {
      if (!config.razorpayWebhookSecret || !signatureMatches(hmacHex(config.razorpayWebhookSecret, rawBody), signature)) {
        throw new AppError(400, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid JSON.');
      }
      const paymentEntity = event?.payload?.payment?.entity;
      const refundEntity = event?.payload?.refund?.entity;
      switch (event?.event) {
        case 'payment.captured':
        case 'order.paid': {
          const payment = paymentEntity && stmt.byGatewayOrder.get(paymentEntity.order_id);
          if (!payment) return 'ignored: unknown order';
          await settle(payment, paymentEntity.id, paymentEntity.amount);
          return 'paid';
        }
        case 'payment.failed': {
          const payment = paymentEntity && stmt.byGatewayOrder.get(paymentEntity.order_id);
          if (payment) stmt.setError.run(String(paymentEntity.error_description || 'payment failed').slice(0, 200), Date.now(), payment.id);
          return 'failure noted';
        }
        case 'refund.processed':
        case 'refund.failed': {
          const payment =
            refundEntity && (stmt.byRefund.get(refundEntity.id) || stmt.byGatewayPayment.get(refundEntity.payment_id));
          if (!payment) return 'ignored: unknown refund';
          const ok = event.event === 'refund.processed';
          stmt.refundResult.run({
            id: payment.id,
            refundId: refundEntity.id,
            status: ok ? 'processed' : 'failed',
            error: ok ? '' : 'Refund failed at the bank. Retry from the admin panel.',
            now: Date.now(),
          });
          stmt.orderPaymentStatus.run(ok ? 'refunded' : 'refund_failed', Date.now(), payment.order_id);
          return ok ? 'refunded' : 'refund failed';
        }
        default:
          return 'ignored';
      }
    },

    refund,

    /**
     * The customer closed the payment window: the order is cancelled at once, so
     * it never looks placed. A payment that still arrives later (a slow UPI
     * approval) is refunded automatically, like any payment after expiry.
     * Returns 'cancelled', or 'paid' if the payment already went through.
     */
    abandon(orderId, now = Date.now()) {
      return db.transaction(() => {
        const order = stmt.order.get(orderId);
        if (!order) throw notFound('Order not found.');
        if (order.payment_status === 'not_required') throw conflict('This order is not paid online.', 'PAYMENT_NOT_NEEDED');
        if (order.payment_status !== 'pending' && order.payment_status !== 'expired') return 'paid'; // paid, or refunded since
        if (stmt.expire.run({ id: orderId, reason: 'Payment cancelled', now }).changes === 1) {
          stmt.history.run(orderId, 'Payment cancelled', now);
        }
        return 'cancelled';
      }).immediate();
    },

    /** What a cancelled unpaid order held, so the customer can put it back in the cart and pay another way. */
    cartItems(orderId) {
      return stmt.cartItems.all(orderId).map((i) => ({ productId: i.product_id, grams: i.quantity_grams }));
    },

    /** Cancels online orders left unpaid for longer than the timeout. */
    expireUnpaid(now = Date.now()) {
      const cutoff = now - config.paymentTimeoutMinutes * 60 * 1000;
      const reason = 'Payment not completed';
      let expired = 0;
      for (const { id } of stmt.unpaidBefore.all(cutoff)) {
        db.transaction(() => {
          if (stmt.expire.run({ id, reason, now }).changes === 1) {
            stmt.history.run(id, reason, now);
            expired += 1;
          }
        }).immediate();
      }
      if (expired) logger.info('unpaid orders expired', { count: expired });
      return expired;
    },
  };
}

module.exports = { createPaymentService, signatureMatches, hmacHex, itemsSummary };
