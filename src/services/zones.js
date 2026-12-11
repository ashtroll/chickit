'use strict';
/**
 * Delivery zones: named groups of neighbourhoods, managed by the admin.
 *
 *  - The customer picks their neighbourhood at checkout. Once at least one
 *    active zone has a neighbourhood, picking one is required, and an order
 *    for a neighbourhood that is not listed is refused (not served yet).
 *  - With no zones set up, checkout works exactly as before.
 *  - Riders see ready orders grouped by zone and take a whole zone's orders
 *    in one trip, up to the "orders per trip" setting.
 */
const { badRequest, conflict, notFound } = require('../lib/errors');
const { parseIstDate, istDayBounds, DAY_MS } = require('../lib/time');

/** Tag colours the admin chooses from: distinct, and readable with white text. */
const ZONE_COLORS = Object.freeze(['#1d6b4f', '#b4462b', '#2f5d9e', '#8a5a00', '#7b3f8c', '#0f7c86', '#a3324f', '#4d5b1f']);
const TRIP_MAX_DEFAULT = 3;
const TRIP_MAX_RANGE = Object.freeze({ min: 1, max: 5 });

const rupees = (paise) => paise / 100;

function createZoneService(db, logger) {
  const stmt = {
    all: db.prepare('SELECT * FROM zones ORDER BY is_active DESC, name COLLATE NOCASE'),
    byId: db.prepare('SELECT * FROM zones WHERE id = ?'),
    byName: db.prepare('SELECT * FROM zones WHERE name = ?'),
    areasAll: db.prepare('SELECT zone_id, name FROM zone_areas ORDER BY name COLLATE NOCASE'),
    areaByName: db.prepare(`
      SELECT a.name AS area, z.id AS zone_id, z.name AS zone_name, z.is_active
        FROM zone_areas a JOIN zones z ON z.id = a.zone_id WHERE a.name = ?`),
    servedAreas: db.prepare(`
      SELECT a.name FROM zone_areas a JOIN zones z ON z.id = a.zone_id
       WHERE z.is_active = 1 ORDER BY a.name COLLATE NOCASE`),
    insert: db.prepare('INSERT INTO zones (name, color, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)'),
    setName: db.prepare('UPDATE zones SET name = ?, updated_at = ? WHERE id = ?'),
    setColor: db.prepare('UPDATE zones SET color = ?, updated_at = ? WHERE id = ?'),
    setActive: db.prepare('UPDATE zones SET is_active = ?, updated_at = ? WHERE id = ?'),
    clearAreas: db.prepare('DELETE FROM zone_areas WHERE zone_id = ?'),
    insertArea: db.prepare('INSERT INTO zone_areas (zone_id, name, created_at) VALUES (?, ?, ?)'),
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

  function get(id) {
    const row = stmt.byId.get(id);
    if (!row) throw notFound('Zone not found.');
    return row;
  }

  function assertNameFree(name, exceptId = null) {
    const other = stmt.byName.get(name);
    if (other && other.id !== exceptId) throw conflict(`There is already a zone called "${other.name}".`, 'ZONE_NAME_TAKEN', { name: 'Choose another name.' });
  }

  /** Each neighbourhood may belong to one zone only. */
  function assertAreasFree(areas, exceptZoneId = null) {
    for (const area of areas) {
      const other = stmt.areaByName.get(area);
      if (other && other.zone_id !== exceptZoneId) {
        throw conflict(`"${other.area}" is already in the zone "${other.zone_name}". Remove it there first.`, 'AREA_TAKEN', {
          areas: `"${other.area}" is already in ${other.zone_name}.`,
        });
      }
    }
  }

  function replaceAreas(zoneId, areas, now) {
    stmt.clearAreas.run(zoneId);
    for (const area of areas) stmt.insertArea.run(zoneId, area, now);
  }

  function areasByZone() {
    const map = new Map();
    for (const a of stmt.areasAll.all()) {
      if (!map.has(a.zone_id)) map.set(a.zone_id, []);
      map.get(a.zone_id).push(a.name);
    }
    return map;
  }

  const dto = (row, areas = []) => ({ id: row.id, name: row.name, color: row.color, isActive: row.is_active === 1, areas });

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

    /** Neighbourhoods customers can choose from. Empty list = zones not in use. */
    servedAreas() {
      return stmt.servedAreas.pluck().all();
    },

    /**
     * The zone for a neighbourhood typed or chosen at checkout:
     * { zoneId, areaName } when it is served, or null.
     */
    resolveArea(name) {
      const row = name ? stmt.areaByName.get(name) : null;
      return row && row.is_active === 1 ? { zoneId: row.zone_id, areaName: row.area } : null;
    },

    tripMaxOrders,

    setTripMaxOrders(n) {
      stmt.saveSetting.run('trip_max_orders', String(n), Date.now());
      logger.info('orders per trip changed', { tripMaxOrders: n });
      return tripMaxOrders();
    },

    create({ name, color, areas }) {
      const id = db.transaction(() => {
        assertNameFree(name);
        assertAreasFree(areas);
        const now = Date.now();
        const zoneId = Number(stmt.insert.run(name, color, now, now).lastInsertRowid);
        replaceAreas(zoneId, areas, now);
        return zoneId;
      }).immediate();
      logger.info('zone added', { zoneId: id, areas: areas.length });
      return dto(get(id), areasByZone().get(id) || []);
    },

    /** Partial update; `areas`, when given, replaces the zone's whole list. */
    update(id, { name, color, areas, isActive }) {
      db.transaction(() => {
        get(id);
        const now = Date.now();
        if (name) {
          assertNameFree(name, id);
          stmt.setName.run(name, now, id);
        }
        if (color) stmt.setColor.run(color, now, id);
        if (isActive !== undefined) stmt.setActive.run(isActive ? 1 : 0, now, id);
        if (areas) {
          assertAreasFree(areas, id);
          replaceAreas(id, areas, now);
        }
      }).immediate();
      logger.info('zone updated', { zoneId: id, active: isActive });
      return dto(get(id), areasByZone().get(id) || []);
    },

    /** Every zone with its neighbourhoods and its orders between two IST dates (inclusive). */
    listWithStats({ from = '', to = '' } = {}) {
      const today = istDayBounds(Date.now());
      const fromMs = from ? parseIstDate(from) : today.start;
      const toMs = to ? parseIstDate(to) : today.start;
      if (fromMs === null || toMs === null) {
        throw badRequest('Invalid date.', fromMs === null ? { from: 'Use YYYY-MM-DD.' } : { to: 'Use YYYY-MM-DD.' });
      }
      const stats = new Map(stmt.stats.all({ from: fromMs, to: toMs + DAY_MS }).map((s) => [s.zone_id, s]));
      const areas = areasByZone();
      return {
        zones: stmt.all.all().map((z) => {
          const s = stats.get(z.id);
          return {
            ...dto(z, areas.get(z.id) || []),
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
