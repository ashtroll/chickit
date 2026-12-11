'use strict';
/**
 * Bearer-token authentication and role checks. Every staff route uses
 * requireRole(); hiding a page in the frontend is never relied upon.
 *
 * Tokens travel in the Authorization header (never cookies), so a malicious
 * site cannot make the browser send them automatically: this is what protects
 * staff actions against CSRF.
 */
const { unauthorized, forbidden } = require('../lib/errors');

function bearerToken(req) {
  const header = req.get('authorization') || '';
  const match = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(header);
  return match ? match[1] : null;
}

function createAuth(sessions) {
  /** Admins may also perform butcher actions (they supervise the shop). Riders have their own routes. */
  function requireRole(...roles) {
    return (req, _res, next) => {
      const session = sessions.verify(bearerToken(req));
      if (!session) return next(unauthorized('Your session has expired. Please log in again.'));
      if (!roles.includes(session.role)) return next(forbidden());
      req.staff = { role: session.role, sessionId: session.id, riderId: session.riderId, riderName: session.riderName, expiresAt: session.expiresAt };
      return next();
    };
  }
  return { requireRole, bearerToken };
}

module.exports = { createAuth };
