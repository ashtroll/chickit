'use strict';
/**
 * Delivery zones: areas the admin draws on the map.
 *
 *  - The customer's door pin decides the zone: customers never choose one.
 *    Once at least one zone is switched on, the pin is required at checkout,
 *    and a pin outside every zone is refused (the shop does not deliver there).
 *  - With no zones, checkout works exactly as before.
 *  - Where zones overlap, the smaller zone wins (the more specific area).
 *  - Riders see ready orders grouped by zone and take a zone's orders in one
 *    trip, up to the "orders per trip" setting.
 *  - Zones that touch on the map (or nearly: within 150 m) are neighbours.
 *    When a zone has no rider on duty, its orders go to the neighbours' riders.
 */
const { badRequest, conflict, notFound } = require('../lib/errors');
const { parseIstDate, istDayBounds, DAY_MS } = require('../lib/time');
const { pointInPolygon, polygonArea, polygonsNear } = require('../lib/geo');

/** Tag colours the admin chooses from: distinct, and readable with white text. */
const ZONE_COLORS = Object.freeze(['#1d6b4f', '#b4462b', '#2f5d9e', '#8a5a00', '#7b3f8c', '#0f7c86', '#a3324f', '#4d5b1f']);
const TRIP_MAX_DEFAULT = 3;
const TRIP_MAX_RANGE = Object.freeze({ min: 1, max: 5 });

const rupees = (paise) => paise / 100;

function createZoneService(db, logger) {
  const stmt = {
    all: db.prepare('SELECT * FROM zones ORDER BY is_active DESC, name COLLATE NOCASE'),
    active: db.prepare('SELECT * FROM zones WHERE is_active = 1'),
    byId: db.prepare('SELECT * FROM zones WHERE id = ?'),
    byName: db.prepare('SELECT * FROM zones WHERE name = ?'),
    insert: db.prepare('INSERT INTO zones (name, color, boundary, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'),
    setName: db.prepare('UPDATE zones SET name = ?, updated_at = ? WHERE id = ?'),
    setColor: db.prepare('UPDATE zones SET color = ?, updated_at = ? WHERE id = ?'),
    setBoundary: db.prepare('UPDATE zones SET boundary = ?, updated_at = ? WHERE id = ?'),
    setActive: db.prepare('UPDATE zones SET is_active = ?, updated_at = ? WHERE id = ?'),
    setting: db.prepare('SELECT value FROM shop_settings WHERE key = ?').pluck(),
    saveSetting: db.prepare(`
      INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    stats: db.prepare(`
      SELECT zone_id,
             COUNT(*)                                                    AS orders,
             COALESCE(SUM(status = 'delivered'), 0)                      AS delivered,
             COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_paise END), 0) AS revenue,
             AVG(CASE WHEN status = 'delivered' AND picked_up_at IS NOT NULL
                      THEN delivered_at - picked_up_at END)              AS avg_ms
        FROM orders
       WHERE zone_id IS NOT NULL AND payment_status NOT IN ('pending', 'expired')
         AND created_at >= @from AND created_at < @to
       GROUP BY zone_id`),
  };

  const boundaryOf = (row) => JSON.parse(row.boundary);

  function get(id) {
    const row = stmt.byId.get(id);
    if (!row) throw notFound('Zone not found.');
    return row;
  }

  function assertNameFree(name, exceptId = null) {
    const other = stmt.byName.get(name);
    if (other && other.id !== exceptId) throw conflict(`There is already a zone called "${other.name}".`, 'ZONE_NAME_TAKEN', { name: 'Choose another name.' });
  }

  const dto = (row) => ({ id: row.id, name: row.name, color: row.color, isActive: row.is_active === 1, boundary: boundaryOf(row) });

  /** Switched-on zones that have a boundary, smallest first (so an overlap goes to the more specific zone). */
  function activeZones() {
    return stmt.active
      .all()
      .map((row) => ({ row, boundary: boundaryOf(row) }))
      .filter((z) => z.boundary.length >= 3)
      .sort((a, b) => polygonArea(a.boundary) - polygonArea(b.boundary));
  }

  function tripMaxOrders() {
    const n = Number(stmt.setting.get('trip_max_orders'));
    return Number.isInteger(n) && n >= TRIP_MAX_RANGE.min && n <= TRIP_MAX_RANGE.max ? n : TRIP_MAX_DEFAULT;
  }

  return {
    COLORS: ZONE_COLORS,

    /** Zone tags for staff screens: Map<zoneId, {id, name, color}>. */
    tags() {
      return new Map(stmt.all.all().map((z) => [z.id, { id: z.id, name: z.name, color: z.color }]));
    },

    /** The shop's delivery area for the checkout map: the switched-on zones' outlines, no names. */
    deliveryArea() {
      return activeZones().map((z) => z.boundary);
    },

    /** True once the shop delivers by zone: the checkout then needs a door pin inside a zone. */
    inUse() {
      return activeZones().length > 0;
    },

    /** The zone a door pin falls in ({ id, name }), or null when it is outside every zone. */
    zoneFor(point) {
      if (!point) return null;
      const hit = activeZones().find((z) => pointInPolygon(point, z.boundary));
      return hit ? { id: hit.row.id, name: hit.row.name } : null;
    },

    tripMaxOrders,

    /** Map<zoneId, Set<zoneId>> of switched-on zones that touch each other on the map. */
    neighbours() {
      const list = activeZones();
      const map = new Map(list.map((z) => [z.row.id, new Set()]));
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          if (polygonsNear(list[i].boundary, list[j].boundary)) {
            map.get(list[i].row.id).add(list[j].row.id);
            map.get(list[j].row.id).add(list[i].row.id);
          }
        }
      }
      return map;
    },

    setTripMaxOrders(n) {
      stmt.saveSetting.run('trip_max_orders', String(n), Date.now());
      logger.info('orders per trip changed', { tripMaxOrders: n });
      return tripMaxOrders();
    },

    create({ name, color, boundary }) {
      const id = db.transaction(() => {
        assertNameFree(name);
        const now = Date.now();
        return Number(stmt.insert.run(name, color, JSON.stringify(boundary), now, now).lastInsertRowid);
      }).immediate();
      logger.info('zone added', { zoneId: id, corners: boundary.length });
      return dto(get(id));
    },

    /** Partial update: name, colour, boundary or switched on/off. */
    update(id, { name, color, boundary, isActive }) {
      db.transaction(() => {
        get(id);
        const now = Date.now();
        if (name) {
          assertNameFree(name, id);
          stmt.setName.run(name, now, id);
        }
        if (color) stmt.setColor.run(color, now, id);
        if (boundary) stmt.setBoundary.run(JSON.stringify(boundary), now, id);
        if (isActive !== undefined) stmt.setActive.run(isActive ? 1 : 0, now, id);
      }).immediate();
      logger.info('zone updated', { zoneId: id, active: isActive, redrawn: Boolean(boundary) });
      return dto(get(id));
    },

    /** Every zone with its outline and its orders between two IST dates (inclusive). */
    listWithStats({ from = '', to = '' } = {}) {
      const today = istDayBounds(Date.now());
      const fromMs = from ? parseIstDate(from) : today.start;
      const toMs = to ? parseIstDate(to) : today.start;
      if (fromMs === null || toMs === null) {
        throw badRequest('Invalid date.', fromMs === null ? { from: 'Use YYYY-MM-DD.' } : { to: 'Use YYYY-MM-DD.' });
      }
      const stats = new Map(stmt.stats.all({ from: fromMs, to: toMs + DAY_MS }).map((s) => [s.zone_id, s]));
      return {
        zones: stmt.all.all().map((z) => {
          const s = stats.get(z.id);
          return {
            ...dto(z),
            orders: s ? s.orders : 0,
            delivered: s ? s.delivered : 0,
            revenue: s ? rupees(s.revenue) : 0,
            avgDeliveryMinutes: s && s.avg_ms !== null ? Math.round(s.avg_ms / 60000) : null,
          };
        }),
        tripMaxOrders: tripMaxOrders(),
        colors: ZONE_COLORS,
      };
    },
  };
}

module.exports = { createZoneService, ZONE_COLORS, TRIP_MAX_RANGE, TRIP_MAX_DEFAULT };
