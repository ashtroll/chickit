'use strict';
/**
 * Customer records: who ordered what, and marketing consent.
 *
 * Every order is linked to one customer per phone number (orders.customer_id).
 * The admin can search and segment customers (by product bought, number of
 * orders, recency) and export audiences for advertising.
 *
 * Consent rules (India's Digital Personal Data Protection Act, 2023):
 *  - Marketing consent is opt-in at checkout; the box starts unticked.
 *  - Customers can withdraw on their order page; the admin can record a
 *    withdrawal made by phone. Nobody can grant consent on a customer's behalf.
 *  - Every grant and withdrawal is kept in consent_events as proof.
 *  - Exports for marketing include ONLY customers who currently consent,
 *    whatever filters are used. This is enforced here, not in the browser.
 */
const { badRequest, notFound, conflict } = require('../lib/errors');
const { IST_OFFSET_MS, DAY_MS } = require('../lib/time');

// Rejected/cancelled orders, and online orders not yet paid, are not purchases.
const NOT_COUNTED = "('rejected', 'cancelled')";

/** Spreadsheet-safe CSV cell: quoted, and formula-looking text neutralised. */
function csvCell(value, { raw = false } = {}) {
  let text = value === null || value === undefined ? '' : String(value);
  if (!raw && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
const csvRow = (cells) => cells.join(',');

const istDate = (ms) => (ms ? new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10) : '');
const kgText = (kg) => (kg < 1 ? `${Math.round(kg * 1000)} g` : `${kg.toLocaleString('en-IN', { maximumFractionDigits: 2 })} kg`);

function splitName(name) {
  const parts = String(name).trim().split(/\s+/);
  return { first: parts[0] || '', last: parts.length > 1 ? parts[parts.length - 1] : '' };
}

function createCustomerService(db, logger) {
  const stmt = {
    upsert: db.prepare(`
      INSERT INTO customers (phone, name, phone_verified_at, first_order_at, last_order_at, created_at, updated_at)
      VALUES (@phone, @name, @verifiedAt, @now, @now, @now, @now)
      ON CONFLICT (phone) DO UPDATE SET
        name = excluded.name,
        last_order_at = excluded.last_order_at,
        updated_at = excluded.updated_at,
        phone_verified_at = COALESCE(excluded.phone_verified_at, customers.phone_verified_at)
      RETURNING id, marketing_consent`),
    setConsent: db.prepare(`
      UPDATE customers SET marketing_consent = @granted, consent_updated_at = @now, updated_at = @now
       WHERE id = @id AND marketing_consent != @granted`),
    insertEvent: db.prepare('INSERT INTO consent_events (customer_id, granted, source, created_at) VALUES (?, ?, ?, ?)'),
    byId: db.prepare('SELECT * FROM customers WHERE id = ?'),
    openOrders: db.prepare('SELECT COUNT(*) FROM orders WHERE customer_id = ? AND closed_at IS NULL').pluck(),
    eraseCustomer: db.prepare(`
      UPDATE customers SET name = 'Erased customer', phone = 'erased-' || id, phone_verified_at = NULL,
             erased_at = @now, updated_at = @now
       WHERE id = @id`),
    eraseOrders: db.prepare(`
      UPDATE orders SET customer_name = 'Erased customer', phone = '', address = 'Erased on request', landmark = '',
             pincode = '', notes = '', location_lat = NULL, location_lng = NULL, location_accuracy_m = NULL, updated_at = @now
       WHERE customer_id = @id`),
    eraseAttemptNotes: db.prepare(`
      UPDATE delivery_attempts SET note = '' WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)`),
    eraseOtp: db.prepare('DELETE FROM otp_challenges WHERE phone = ?'),
    erasePhoneProofs: db.prepare('DELETE FROM phone_verifications WHERE phone = ?'),
    consentOf: db.prepare('SELECT marketing_consent FROM customers WHERE id = ?').pluck(),
    productNames: db.prepare(`
      SELECT i.product_name AS name FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.status NOT IN ${NOT_COUNTED} AND o.payment_status != 'pending'
       GROUP BY i.product_name COLLATE NOCASE ORDER BY i.product_name COLLATE NOCASE`),
    productsFor: db.prepare(`
      SELECT o.customer_id, i.product_name AS name, SUM(i.quantity_grams) AS grams, COUNT(DISTINCT o.id) AS orders
        FROM orders o JOIN order_items i ON i.order_id = o.id
       WHERE o.customer_id IN (SELECT value FROM json_each(?)) AND o.status NOT IN ${NOT_COUNTED} AND o.payment_status != 'pending'
       GROUP BY o.customer_id, i.product_name
       ORDER BY o.customer_id, grams DESC, name`),
    latestPincode: db.prepare(`
      SELECT customer_id, pincode FROM orders
       WHERE customer_id IN (SELECT value FROM json_each(?)) AND pincode != ''
       ORDER BY created_at DESC`),
  };

  /** Records a consent change and its proof. Returns true when something changed. */
  function recordConsent(customerId, granted, source, now = Date.now()) {
    const value = granted ? 1 : 0;
    const changed = stmt.setConsent.run({ id: customerId, granted: value, now }).changes === 1;
    if (changed) stmt.insertEvent.run(customerId, value, source, now);
    return changed;
  }

  /** Called inside the order transaction. Returns the customer id. */
  function upsertForOrder({ phone, name, phoneVerified, marketingConsent }, now) {
    const row = stmt.upsert.get({ phone, name, verifiedAt: phoneVerified ? now : null, now });
    if (marketingConsent && !row.marketing_consent) recordConsent(row.id, true, 'checkout', now);
    return row.id;
  }

  /**
   * Shared WHERE clause for the list and the exports.
   * Filters: q (name/phone), consent ('yes'|'no'|''), product (name bought),
   * minOrders, activeDays (ordered within N days), inactiveDays (no order for N days).
   */
  function buildFilters({ q = '', consent = '', product = '', minOrders = 0, activeDays = 0, inactiveDays = 0 }, now, { consentedOnly = false } = {}) {
    const where = ['c.erased_at IS NULL'];
    if (consentedOnly) where.push('c.marketing_consent = 1');
    const params = [];
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const digits = q.replace(/\D/g, '');
      const clauses = ["c.name LIKE ? ESCAPE '\\'"];
      params.push(like);
      if (digits.length >= 3) {
        clauses.push('c.phone LIKE ?');
        params.push(`%${digits}%`);
      }
      where.push(`(${clauses.join(' OR ')})`);
    }
    if (consent === 'yes') where.push('c.marketing_consent = 1');
    if (consent === 'no') where.push('c.marketing_consent = 0');
    if (product) {
      where.push(`EXISTS (SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id
                           WHERE o.customer_id = c.id AND o.status NOT IN ${NOT_COUNTED} AND o.payment_status != 'pending'
                             AND i.product_name = ? COLLATE NOCASE)`);
      params.push(product);
    }
    if (minOrders > 0) {
      where.push('s.orders >= ?');
      params.push(minOrders);
    }
    if (activeDays > 0) {
      where.push('c.last_order_at >= ?');
      params.push(now - activeDays * DAY_MS);
    }
    if (inactiveDays > 0) {
      where.push('c.last_order_at < ?');
      params.push(now - inactiveDays * DAY_MS);
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  const BASE = `
    FROM customers c
    JOIN (SELECT customer_id,
                 SUM(status NOT IN ${NOT_COUNTED} AND payment_status != 'pending') AS orders,
                 SUM(CASE WHEN status = 'delivered' THEN total_paise END)   AS spent_paise
            FROM orders WHERE customer_id IS NOT NULL GROUP BY customer_id) s ON s.customer_id = c.id`;

  function productsByCustomer(ids) {
    const map = new Map();
    for (const r of stmt.productsFor.all(JSON.stringify(ids))) {
      if (!map.has(r.customer_id)) map.set(r.customer_id, []);
      map.get(r.customer_id).push({ name: r.name, quantityKg: r.grams / 1000, orders: r.orders });
    }
    return map;
  }

  function query(filters, { limit, offset = 0, now = Date.now(), consentedOnly = false }) {
    const f = buildFilters(filters, now, { consentedOnly });
    const total = db.prepare(`SELECT COUNT(*) ${BASE} ${f.sql}`).pluck().get(...f.params);
    const rows = db
      .prepare(`SELECT c.*, s.orders, COALESCE(s.spent_paise, 0) AS spent_paise ${BASE} ${f.sql}
                ORDER BY c.last_order_at DESC, c.id DESC ${limit ? 'LIMIT ? OFFSET ?' : ''}`)
      .all(...f.params, ...(limit ? [limit, offset] : []));
    return { total, rows };
  }

  function validateFilters(input) {
    const int = (v, name, max) => {
      if (v === undefined || v === '' || v === null) return 0;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > max) throw badRequest(`Invalid "${name}" filter.`);
      return n;
    };
    const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const consent = str(input.consent, 3);
    if (consent && !['yes', 'no'].includes(consent)) throw badRequest('Invalid "consent" filter.');
    return {
      q: str(input.q, 80),
      consent,
      product: str(input.product, 60),
      minOrders: int(input.minOrders, 'minOrders', 1000),
      activeDays: int(input.activeDays, 'activeDays', 3650),
      inactiveDays: int(input.inactiveDays, 'inactiveDays', 3650),
    };
  }

  return {
    upsertForOrder,
    recordConsent,
    validateFilters,
    consentOf: (customerId) => Boolean(customerId && stmt.consentOf.get(customerId)),

    /** Admin list: one page of customers with order stats and products bought. */
    list(filters, { page = 1, pageSize = 25 } = {}) {
      const { total, rows } = query(filters, { limit: pageSize, offset: (page - 1) * pageSize });
      const products = productsByCustomer(rows.map((r) => r.id));
      const consenting = db.prepare('SELECT COUNT(*) FROM customers WHERE marketing_consent = 1 AND erased_at IS NULL').pluck().get();
      return {
        customers: rows.map((r) => ({
          id: r.id,
          name: r.name,
          phone: r.phone,
          phoneVerified: Boolean(r.phone_verified_at),
          orders: r.orders,
          spent: r.spent_paise / 100,
          firstOrderAt: r.first_order_at,
          lastOrderAt: r.last_order_at,
          marketingConsent: Boolean(r.marketing_consent),
          consentUpdatedAt: r.consent_updated_at,
          products: products.get(r.id) || [],
        })),
        total,
        page,
        pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
        consentingCustomers: consenting,
        productOptions: stmt.productNames.all().map((p) => p.name),
      };
    },

    /** Admin records a withdrawal the customer asked for (e.g. by phone). */
    withdrawConsent(id) {
      const row = stmt.byId.get(id);
      if (!row) throw notFound('Customer not found.');
      recordConsent(id, false, 'admin');
      return { id, marketingConsent: false };
    },

    /**
     * Erases a customer's personal data at their request (DPDP Act right to
     * erasure). Name, phone, address, landmark, PIN code, notes and map pins
     * go from the customer record and every one of their orders; what was
     * ordered and paid stays, because tax law requires sales records. Refused
     * while an order is still open, so a delivery never loses its address.
     */
    erase(id, now = Date.now()) {
      const result = db
        .transaction(() => {
          const row = stmt.byId.get(id);
          if (!row) throw notFound('Customer not found.');
          if (row.erased_at) throw conflict("This customer's details have already been erased.", 'ALREADY_ERASED');
          if (stmt.openOrders.get(id) > 0) {
            throw conflict(
              'This customer has an order that is still open. Erase their details after it is delivered or cancelled.',
              'OPEN_ORDERS',
            );
          }
          recordConsent(id, false, 'admin', now);
          stmt.eraseAttemptNotes.run(id);
          const orders = stmt.eraseOrders.run({ id, now }).changes;
          stmt.eraseCustomer.run({ id, now });
          stmt.eraseOtp.run(row.phone);
          stmt.erasePhoneProofs.run(row.phone);
          return { id, erasedOrders: orders };
        })
        .immediate();
      logger.info('customer personal data erased', result);
      return result;
    },

    /**
     * CSV of consenting customers matching the filters.
     *   full:   name, phone, orders, spend, dates and products (for your own SMS/WhatsApp lists)
     *   meta:   Meta (Facebook/Instagram) Custom Audience columns
     *   google: Google Ads Customer Match columns
     * The platforms hash the data in the browser during upload.
     */
    exportCsv(filters, format) {
      // Applied on top of the admin's filters, so no filter can widen the export.
      const { rows } = query(filters, { consentedOnly: true });
      const ids = rows.map((r) => r.id);
      let lines;
      if (format === 'meta') {
        const pins = new Map();
        for (const p of stmt.latestPincode.all(JSON.stringify(ids))) if (!pins.has(p.customer_id)) pins.set(p.customer_id, p.pincode);
        lines = [csvRow(['phone', 'fn', 'ln', 'zip', 'country'].map((h) => csvCell(h)))];
        for (const r of rows) {
          const { first, last } = splitName(r.name);
          lines.push(csvRow([csvCell(`+91${r.phone}`, { raw: true }), csvCell(first), csvCell(last), csvCell(pins.get(r.id) || ''), csvCell('IN')]));
        }
      } else if (format === 'google') {
        lines = [csvRow(['Phone'].map((h) => csvCell(h)))];
        for (const r of rows) lines.push(csvRow([csvCell(`+91${r.phone}`, { raw: true })]));
      } else if (format === 'full') {
        const products = productsByCustomer(ids);
        lines = [
          csvRow(
            ['Name', 'Phone', 'Phone verified', 'Orders', 'Spent (Rs)', 'First order', 'Last order', 'Consent since', 'Products bought'].map((h) =>
              csvCell(h),
            ),
          ),
        ];
        for (const r of rows) {
          const bought = (products.get(r.id) || []).map((p) => `${p.name} ${kgText(p.quantityKg)}`).join('; ');
          lines.push(
            csvRow([
              csvCell(r.name),
              csvCell(`+91${r.phone}`, { raw: true }),
              csvCell(r.phone_verified_at ? 'yes' : 'no'),
              csvCell(r.orders),
              csvCell((r.spent_paise / 100).toFixed(2)),
              csvCell(istDate(r.first_order_at)),
              csvCell(istDate(r.last_order_at)),
              csvCell(istDate(r.consent_updated_at)),
              csvCell(bought),
            ]),
          );
        }
      } else {
        throw badRequest('Unknown export format. Use full, meta or google.');
      }
      logger.info('customer export', { format, rows: rows.length });
      return { csv: `${lines.join('\r\n')}\r\n`, rows: rows.length };
    },
  };
}

module.exports = { createCustomerService, csvCell };
