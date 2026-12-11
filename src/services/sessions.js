'use strict';
/**
 * Staff authentication. Passwords come from the environment and are compared
 * in constant time. Session tokens are 256-bit random values; only their
 * SHA-256 hash is stored, so a leaked database cannot be used to log in.
 */
const crypto = require('node:crypto');

const ROLES = Object.freeze(['butcher', 'admin']);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Constant-time comparison that does not leak the length of the secret. */
function safeEqual(secret, candidate, key) {
  const a = crypto.createHmac('sha256', key).update(String(secret)).digest();
  const b = crypto.createHmac('sha256', key).update(String(candidate)).digest();
  return crypto.timingSafeEqual(a, b);
}

function createSessionService(db, config) {
  const ttlMs = config.sessionTtlHours * 60 * 60 * 1000;
  const passwords = { butcher: config.butcherPassword, admin: config.adminPassword };

  const insert = db.prepare(
    'INSERT INTO staff_sessions (token_hash, role, rider_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  // A rider session is only valid while the rider's account is switched on.
  const findByHash = db.prepare(`
    SELECT s.id, s.role, s.rider_id, s.expires_at, r.name AS rider_name, r.is_active AS rider_active
      FROM staff_sessions s LEFT JOIN riders r ON r.id = s.rider_id
     WHERE s.token_hash = ?`);
  const touch = db.prepare('UPDATE staff_sessions SET last_seen_at = ? WHERE id = ?');
  const removeByHash = db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?');
  const removeById = db.prepare('DELETE FROM staff_sessions WHERE id = ?');
  const purge = db.prepare('DELETE FROM staff_sessions WHERE expires_at <= ?');

  function open(role, riderId = null) {
    const now = Date.now();
    purge.run(now);
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + ttlMs;
    insert.run(sha256(token), role, riderId, now, expiresAt, now);
    return { token, role, expiresAt };
  }

  return {
    /** Returns { token, role, expiresAt } or null when the password is wrong. */
    login(role, password) {
      if (!ROLES.includes(role) || typeof password !== 'string' || password.length > 200) return null;
      if (!safeEqual(passwords[role], password, config.sessionSecret)) return null;
      return open(role);
    },

    /** Session for a rider whose phone and password were already checked. */
    loginRider(rider) {
      return { ...open('rider', rider.id), riderName: rider.name };
    },

    /** Returns { id, role, riderId, riderName, expiresAt } for a valid, unexpired token, else null. */
    verify(token) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
      const row = findByHash.get(sha256(token));
      if (!row) return null;
      const now = Date.now();
      if (row.expires_at <= now || (row.role === 'rider' && row.rider_active !== 1)) {
        removeById.run(row.id);
        return null;
      }
      touch.run(now, row.id);
      return { id: row.id, role: row.role, riderId: row.rider_id, riderName: row.rider_name, expiresAt: row.expires_at };
    },

    logout(token) {
      if (typeof token === 'string') removeByHash.run(sha256(token));
    },
  };
}

module.exports = { ROLES, createSessionService };
