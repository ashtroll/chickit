'use strict';
/**
 * Rider accounts: one login per rider (phone + password), managed by the admin.
 * Passwords are hashed with scrypt and a per-rider random salt.
 */
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { conflict, notFound, badRequest } = require('../lib/errors');
const { parseIstDate, istDayBounds, DAY_MS } = require('../lib/time');

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 32;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltText, keyText] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltText || !keyText) return false;
  const expected = Buffer.from(keyText, 'base64url');
  const actual = await scrypt(password, Buffer.from(saltText, 'base64url'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Compared against when the phone number is unknown, so a wrong phone takes
// as long as a wrong password and does not reveal which numbers are riders.
const DUMMY_HASH = `scrypt$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(KEY_LENGTH).toString('base64url')}`;

function createRiderService(db, logger) {
  const stmt = {
    byId: db.prepare('SELECT * FROM riders WHERE id = ?'),
    byPhone: db.prepare('SELECT * FROM riders WHERE phone = ?'),
    insert: db.prepare(`
      INSERT INTO riders (name, phone, password_hash, is_active, on_duty, created_at, updated_at)
      VALUES (?, ?, ?, 1, 0, ?, ?)`),
    setName: db.prepare('UPDATE riders SET name = ?, updated_at = ? WHERE id = ?'),
    setPhone: db.prepare('UPDATE riders SET phone = ?, updated_at = ? WHERE id = ?'),
    setActive: db.prepare('UPDATE riders SET is_active = ?, on_duty = CASE WHEN ? = 0 THEN 0 ELSE on_duty END, updated_at = ? WHERE id = ?'),
    setPassword: db.prepare('UPDATE riders SET password_hash = ?, updated_at = ? WHERE id = ?'),
    setDuty: db.prepare('UPDATE riders SET on_duty = ?, updated_at = ? WHERE id = ? AND is_active = 1'),
    endSessions: db.prepare("DELETE FROM staff_sessions WHERE role = 'rider' AND rider_id = ?"),
    statsRows: db.prepare(`
      SELECT r.*,
        (SELECT COUNT(*) FROM orders o
          WHERE o.rider_id = r.id AND o.status = 'delivered' AND o.delivered_at >= @from AND o.delivered_at < @to) AS delivered,
        (SELECT AVG(o.delivered_at - o.picked_up_at) FROM orders o
          WHERE o.rider_id = r.id AND o.status = 'delivered' AND o.delivered_at >= @from AND o.delivered_at < @to
            AND o.picked_up_at IS NOT NULL) AS avg_ms,
        (SELECT COUNT(*) FROM delivery_attempts a
          WHERE a.rider_id = r.id AND a.created_at >= @from AND a.created_at < @to) AS failed,
        (SELECT COUNT(*) FROM orders o WHERE o.rider_id = r.id AND o.status = 'out_for_delivery') AS carrying,
        (SELECT COUNT(*) FROM rider_trips t
          WHERE t.rider_id = r.id AND t.started_at >= @from AND t.started_at < @to) AS trips,
        (SELECT COUNT(*) FROM orders o JOIN rider_trips t ON t.id = o.trip_id
          WHERE t.rider_id = r.id AND t.started_at >= @from AND t.started_at < @to) AS trip_orders
      FROM riders r
      ORDER BY r.is_active DESC, r.name COLLATE NOCASE`),
  };

  const dto = (row) => ({
    id: row.id,
    name: row.name,
    phone: row.phone,
    isActive: row.is_active === 1,
    onDuty: row.on_duty === 1,
    createdAt: row.created_at,
  });

  function get(id) {
    const row = stmt.byId.get(id);
    if (!row) throw notFound('Rider not found.');
    return row;
  }

  function assertPhoneFree(phone, exceptId = null) {
    const other = stmt.byPhone.get(phone);
    if (other && other.id !== exceptId) {
      throw conflict(`${other.name} already uses this phone number.`, 'PHONE_TAKEN', { phone: 'Another rider uses this number.' });
    }
  }

  return {
    dto,

    async create({ name, phone, password }) {
      assertPhoneFree(phone);
      const hash = await hashPassword(password);
      assertPhoneFree(phone); // checked again: hashing yields to other requests
      const now = Date.now();
      const id = Number(stmt.insert.run(name, phone, hash, now, now).lastInsertRowid);
      logger.info('rider added', { riderId: id });
      return dto(get(id));
    },

    /** Partial update. Switching a rider off or changing the password ends their sessions. */
    async update(id, { name, phone, isActive, password }) {
      get(id);
      const hash = password ? await hashPassword(password) : null;
      if (phone) assertPhoneFree(phone, id);
      const now = Date.now();
      db.transaction(() => {
        if (name) stmt.setName.run(name, now, id);
        if (phone) stmt.setPhone.run(phone, now, id);
        if (isActive !== undefined) stmt.setActive.run(isActive ? 1 : 0, isActive ? 1 : 0, now, id);
        if (hash) stmt.setPassword.run(hash, now, id);
        if (isActive === false || hash) stmt.endSessions.run(id);
      })();
      logger.info('rider updated', { riderId: id, active: isActive, passwordReset: Boolean(hash) });
      return dto(get(id));
    },

    /** The active rider with this phone and password, or null. */
    async authenticate(phone, password) {
      const row = phone ? stmt.byPhone.get(phone) : null;
      const ok = await verifyPassword(password, row ? row.password_hash : DUMMY_HASH);
      return ok && row && row.is_active === 1 ? row : null;
    },

    setDuty(id, onDuty) {
      if (stmt.setDuty.run(onDuty ? 1 : 0, Date.now(), id).changes !== 1) throw notFound('Rider not found.');
      return dto(get(id));
    },

    get: (id) => dto(get(id)),

    /** Every rider with deliveries, failed attempts and average delivery time between two IST dates (inclusive). */
    listWithStats({ from = '', to = '' } = {}) {
      const today = istDayBounds(Date.now());
      const fromMs = from ? parseIstDate(from) : today.start;
      const toMs = to ? parseIstDate(to) : today.start;
      if (fromMs === null) throw badRequest('Invalid "from" date.', { from: 'Use YYYY-MM-DD.' });
      if (toMs === null) throw badRequest('Invalid "to" date.', { to: 'Use YYYY-MM-DD.' });
      const rows = stmt.statsRows.all({ from: fromMs, to: toMs + DAY_MS });
      return rows.map((r) => ({
        ...dto(r),
        delivered: r.delivered,
        failedAttempts: r.failed,
        carrying: r.carrying,
        trips: r.trips,
        ordersPerTrip: r.trips ? Math.round((r.trip_orders / r.trips) * 10) / 10 : null,
        avgDeliveryMinutes: r.avg_ms === null ? null : Math.round(r.avg_ms / 60000),
      }));
    },
  };
}

module.exports = { createRiderService, hashPassword, verifyPassword };
