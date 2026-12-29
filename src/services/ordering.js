'use strict';
/**
 * Whether the shop is taking orders right now: the daily hours (ORDER_HOURS),
 * unless the admin flipped the "Taking orders" switch.
 *
 * The switch only lasts until the next scheduled change: opened at night, it
 * stays open until the morning opening time, then the normal hours carry on;
 * closed during the day, it stays closed until the evening closing time. So a
 * switch left on by mistake never keeps the shop open all night again.
 */
const { orderingStatus, clockLabel, istMinute } = require('../lib/hours');

const KEY = 'ordering_override';

function createOrderingService(db, config, logger, { clock = Date.now } = {}) {
  const stmt = {
    get: db.prepare('SELECT value FROM shop_settings WHERE key = ?').pluck(),
    save: db.prepare(`
      INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    remove: db.prepare('DELETE FROM shop_settings WHERE key = ?'),
  };

  /** The admin's switch, if it is still in force at `now`: { open, until }. */
  function activeOverride(now) {
    let o = null;
    try {
      o = JSON.parse(stmt.get.get(KEY) || 'null');
    } catch {
      o = null;
    }
    if (!o || typeof o.open !== 'boolean' || !Number.isFinite(o.until) || now >= o.until) return null;
    return { open: o.open, until: o.until };
  }

  function status(now = clock()) {
    const base = orderingStatus(config.orderHours, now);
    const o = activeOverride(now);
    if (!o) return { ...base, override: null };
    // What the normal hours say once the switch runs out.
    const after = orderingStatus(config.orderHours, o.until);
    const untilLabel = o.open ? base.openLabel : base.closeLabel;
    if (o.open) {
      return { ...base, isOpen: true, opensAt: null, closesAt: after.isOpen ? after.closesAt : o.until, override: { open: true, until: o.until, untilLabel } };
    }
    return { ...base, isOpen: false, closesAt: null, opensAt: after.isOpen ? o.until : after.opensAt, override: { open: false, until: o.until, untilLabel } };
  }

  return {
    status,

    /**
     * The admin's switch. `open` true/false: take orders, or not, until the next
     * scheduled change (if that is what the hours say anyway, the switch is
     * cleared). null: back to the normal hours now.
     */
    set(open) {
      const now = clock();
      const base = orderingStatus(config.orderHours, now);
      if (open === null || open === base.isOpen) {
        stmt.remove.run(KEY);
      } else {
        const until = open ? base.opensAt : base.closesAt;
        stmt.save.run(KEY, JSON.stringify({ open, until, setAt: now }), now);
      }
      const result = status(now);
      logger.info('ordering switch', { open, override: Boolean(result.override) });
      return result;
    },

    /** The sentence a customer gets when an order comes in while closed. */
    closedMessage(now = clock()) {
      const s = status(now);
      const opens = s.opensAt ? clockLabel(istMinute(s.opensAt)) : s.openLabel;
      return s.override
        ? `We are not taking orders right now. Please order again after ${opens}.`
        : `We take orders from ${s.openLabel} to ${s.closeLabel}. Please order again after ${opens}.`;
    },
  };
}

module.exports = { createOrderingService };
