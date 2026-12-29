'use strict';
/**
 * Ordered, append-only schema migrations. Never edit a migration that has been
 * deployed; add a new one instead. Each migration runs inside a transaction
 * and is recorded in schema_migrations.
 *
 * Money is stored as integer paise and quantities as integer grams (250 g
 * steps), so no floating-point arithmetic ever touches an order total.
 * Timestamps are UTC epoch milliseconds.
 */
const MIGRATIONS = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
      CREATE TABLE products (
        id                       INTEGER PRIMARY KEY,
        name                     TEXT    NOT NULL COLLATE NOCASE UNIQUE,
        category                 TEXT    NOT NULL,
        description              TEXT    NOT NULL DEFAULT '',
        price_per_kg_paise       INTEGER NOT NULL CHECK (price_per_kg_paise > 0),
        image_filename           TEXT,
        is_available             INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
        sort_order               INTEGER NOT NULL DEFAULT 0,
        availability_updated_at  INTEGER,
        availability_updated_by  TEXT,
        created_at               INTEGER NOT NULL,
        updated_at               INTEGER NOT NULL
      );
      CREATE INDEX idx_products_image ON products (image_filename);

      CREATE TABLE orders (
        id                   INTEGER PRIMARY KEY,
        order_number         TEXT    NOT NULL UNIQUE,
        tracking_salt        TEXT    NOT NULL,
        idempotency_key      TEXT    NOT NULL UNIQUE,
        request_fingerprint  TEXT    NOT NULL,
        customer_name        TEXT    NOT NULL,
        phone                TEXT    NOT NULL,
        address              TEXT    NOT NULL,
        landmark             TEXT    NOT NULL DEFAULT '',
        pincode              TEXT    NOT NULL DEFAULT '',
        notes                TEXT    NOT NULL DEFAULT '',
        payment_method       TEXT    NOT NULL CHECK (payment_method IN ('cod', 'upi_on_delivery')),
        status               TEXT    NOT NULL DEFAULT 'placed' CHECK (status IN
                               ('placed','accepted','preparing','ready','out_for_delivery','delivered','rejected','cancelled')),
        status_reason        TEXT    NOT NULL DEFAULT '',
        subtotal_paise       INTEGER NOT NULL CHECK (subtotal_paise >= 0),
        delivery_fee_paise   INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_paise >= 0),
        total_paise          INTEGER NOT NULL CHECK (total_paise >= 0),
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        delivered_at         INTEGER,
        closed_at            INTEGER
      );
      CREATE INDEX idx_orders_status_created ON orders (status, created_at);
      CREATE INDEX idx_orders_created ON orders (created_at);
      CREATE INDEX idx_orders_delivered ON orders (delivered_at) WHERE delivered_at IS NOT NULL;
      CREATE INDEX idx_orders_phone ON orders (phone);

      -- Line items keep a snapshot of name, category and price at purchase time,
      -- so deleting or repricing a product never changes a historical order.
      CREATE TABLE order_items (
        id                  INTEGER PRIMARY KEY,
        order_id            INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
        product_id          INTEGER REFERENCES products (id) ON DELETE SET NULL,
        product_name        TEXT    NOT NULL,
        category            TEXT    NOT NULL,
        price_per_kg_paise  INTEGER NOT NULL CHECK (price_per_kg_paise > 0),
        quantity_half_kg    INTEGER NOT NULL CHECK (quantity_half_kg BETWEEN 1 AND 40),
        line_total_paise    INTEGER NOT NULL CHECK (line_total_paise > 0)
      );
      CREATE INDEX idx_order_items_order ON order_items (order_id);
      CREATE INDEX idx_order_items_product ON order_items (product_id);

      -- Audit trail of every status change and who (which role/session) made it.
      CREATE TABLE order_status_history (
        id           INTEGER PRIMARY KEY,
        order_id     INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
        from_status  TEXT,
        to_status    TEXT    NOT NULL,
        reason       TEXT    NOT NULL DEFAULT '',
        actor_role   TEXT    NOT NULL CHECK (actor_role IN ('customer', 'butcher', 'admin')),
        session_id   INTEGER,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX idx_status_history_order ON order_status_history (order_id, created_at);

      -- Only a SHA-256 hash of each session token is stored.
      CREATE TABLE staff_sessions (
        id            INTEGER PRIMARY KEY,
        token_hash    TEXT    NOT NULL UNIQUE,
        role          TEXT    NOT NULL CHECK (role IN ('butcher', 'admin')),
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_staff_sessions_expires ON staff_sessions (expires_at);

      -- Small key/value store for one-off facts such as "demo catalogue seeded".
      CREATE TABLE app_meta (
        key    TEXT PRIMARY KEY,
        value  TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'customers, marketing consent and phone verification',
    sql: `
      -- One row per phone number: the customer record behind every order.
      CREATE TABLE customers (
        id                  INTEGER PRIMARY KEY,
        phone               TEXT    NOT NULL UNIQUE,
        name                TEXT    NOT NULL,
        phone_verified_at   INTEGER,
        marketing_consent   INTEGER NOT NULL DEFAULT 0 CHECK (marketing_consent IN (0, 1)),
        consent_updated_at  INTEGER,
        first_order_at      INTEGER NOT NULL,
        last_order_at       INTEGER NOT NULL,
        created_at          INTEGER NOT NULL,
        updated_at          INTEGER NOT NULL
      );
      CREATE INDEX idx_customers_last_order ON customers (last_order_at);
      CREATE INDEX idx_customers_consent ON customers (marketing_consent, last_order_at);

      -- Proof of consent (DPDP Act 2023): every grant and withdrawal, with its source.
      CREATE TABLE consent_events (
        id           INTEGER PRIMARY KEY,
        customer_id  INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
        granted      INTEGER NOT NULL CHECK (granted IN (0, 1)),
        source       TEXT    NOT NULL CHECK (source IN ('checkout', 'tracking_page', 'admin')),
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX idx_consent_events_customer ON consent_events (customer_id, created_at);

      ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers (id);
      ALTER TABLE orders ADD COLUMN phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1));
      CREATE INDEX idx_orders_customer ON orders (customer_id, created_at);

      -- Existing orders: one customer per phone, named as on their latest order.
      INSERT INTO customers (phone, name, first_order_at, last_order_at, created_at, updated_at)
        SELECT o.phone,
               (SELECT o2.customer_name FROM orders o2 WHERE o2.phone = o.phone ORDER BY o2.created_at DESC, o2.id DESC LIMIT 1),
               MIN(o.created_at), MAX(o.created_at), MIN(o.created_at), MAX(o.created_at)
          FROM orders o GROUP BY o.phone;
      UPDATE orders SET customer_id = (SELECT c.id FROM customers c WHERE c.phone = orders.phone);

      -- One-time codes. Only an HMAC of the code is stored.
      CREATE TABLE otp_challenges (
        id           TEXT    PRIMARY KEY,
        phone        TEXT    NOT NULL,
        code_hash    TEXT    NOT NULL,
        attempts     INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        verified_at  INTEGER
      );
      CREATE INDEX idx_otp_phone_created ON otp_challenges (phone, created_at);
      CREATE INDEX idx_otp_created ON otp_challenges (created_at);

      -- Proof that a phone was verified, valid for a short time (hash of a random token).
      CREATE TABLE phone_verifications (
        token_hash  TEXT    PRIMARY KEY,
        phone       TEXT    NOT NULL,
        created_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_phone_verifications_expires ON phone_verifications (expires_at);
    `,
  },
  {
    version: 3,
    name: 'online payments',
    foreignKeysOff: true,
    sql: `
      -- Rebuild orders to allow payment_method 'online' (SQLite cannot alter a
      -- CHECK constraint), adding payment_status and board_seq.
      CREATE TABLE orders_new (
        id                   INTEGER PRIMARY KEY,
        order_number         TEXT    NOT NULL UNIQUE,
        tracking_salt        TEXT    NOT NULL,
        idempotency_key      TEXT    NOT NULL UNIQUE,
        request_fingerprint  TEXT    NOT NULL,
        customer_name        TEXT    NOT NULL,
        phone                TEXT    NOT NULL,
        address              TEXT    NOT NULL,
        landmark             TEXT    NOT NULL DEFAULT '',
        pincode              TEXT    NOT NULL DEFAULT '',
        notes                TEXT    NOT NULL DEFAULT '',
        payment_method       TEXT    NOT NULL CHECK (payment_method IN ('cod', 'upi_on_delivery', 'online')),
        status               TEXT    NOT NULL DEFAULT 'placed' CHECK (status IN
                               ('placed','accepted','preparing','ready','out_for_delivery','delivered','rejected','cancelled')),
        status_reason        TEXT    NOT NULL DEFAULT '',
        subtotal_paise       INTEGER NOT NULL CHECK (subtotal_paise >= 0),
        delivery_fee_paise   INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_paise >= 0),
        total_paise          INTEGER NOT NULL CHECK (total_paise >= 0),
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        delivered_at         INTEGER,
        closed_at            INTEGER,
        customer_id          INTEGER REFERENCES customers (id),
        phone_verified       INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
        -- not_required: pay on delivery. pending: waiting for online payment (hidden from staff).
        -- expired: never paid, auto-cancelled. refund_*: paid, then rejected or cancelled.
        payment_status       TEXT    NOT NULL DEFAULT 'not_required' CHECK (payment_status IN
                               ('not_required','pending','paid','expired','refund_pending','refunded','refund_failed')),
        -- Order in which orders reached the shop (on payment, for online orders).
        -- The butcher panel uses it to announce new orders.
        board_seq            INTEGER UNIQUE
      );
      INSERT INTO orders_new
        SELECT id, order_number, tracking_salt, idempotency_key, request_fingerprint, customer_name, phone, address,
               landmark, pincode, notes, payment_method, status, status_reason, subtotal_paise, delivery_fee_paise,
               total_paise, created_at, updated_at, delivered_at, closed_at, customer_id, phone_verified,
               'not_required', id
          FROM orders;
      DROP TABLE orders;
      ALTER TABLE orders_new RENAME TO orders;
      CREATE INDEX idx_orders_status_created ON orders (status, created_at);
      CREATE INDEX idx_orders_created ON orders (created_at);
      CREATE INDEX idx_orders_delivered ON orders (delivered_at) WHERE delivered_at IS NOT NULL;
      CREATE INDEX idx_orders_phone ON orders (phone);
      CREATE INDEX idx_orders_customer ON orders (customer_id, created_at);
      CREATE INDEX idx_orders_payment ON orders (payment_status, created_at);

      -- One online payment per order (the gateway's order, payment and refund ids).
      CREATE TABLE payments (
        id                   INTEGER PRIMARY KEY,
        order_id             INTEGER NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE,
        gateway              TEXT    NOT NULL CHECK (gateway IN ('razorpay', 'simulator')),
        gateway_order_id     TEXT    NOT NULL UNIQUE,
        gateway_payment_id   TEXT    UNIQUE,
        amount_paise         INTEGER NOT NULL CHECK (amount_paise > 0),
        status               TEXT    NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid')),
        paid_at              INTEGER,
        last_error           TEXT    NOT NULL DEFAULT '',
        refund_id            TEXT,
        refund_status        TEXT    CHECK (refund_status IN ('pending', 'processed', 'failed')),
        refund_error         TEXT    NOT NULL DEFAULT '',
        refunded_at          INTEGER,
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: 'riders and delivery',
    foreignKeysOff: true,
    sql: `
      -- One login per rider. Only a scrypt hash of the password is stored.
      CREATE TABLE riders (
        id             INTEGER PRIMARY KEY,
        name           TEXT    NOT NULL,
        phone          TEXT    NOT NULL UNIQUE,
        password_hash  TEXT    NOT NULL,
        is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        on_duty        INTEGER NOT NULL DEFAULT 0 CHECK (on_duty IN (0, 1)),
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      -- Rebuild staff_sessions to allow the 'rider' role (SQLite cannot alter a
      -- CHECK constraint); a rider session belongs to exactly one rider.
      CREATE TABLE staff_sessions_new (
        id            INTEGER PRIMARY KEY,
        token_hash    TEXT    NOT NULL UNIQUE,
        role          TEXT    NOT NULL CHECK (role IN ('butcher', 'admin', 'rider')),
        rider_id      INTEGER REFERENCES riders (id) ON DELETE CASCADE,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        CHECK ((role = 'rider') = (rider_id IS NOT NULL))
      );
      INSERT INTO staff_sessions_new (id, token_hash, role, rider_id, created_at, expires_at, last_seen_at)
        SELECT id, token_hash, role, NULL, created_at, expires_at, last_seen_at FROM staff_sessions;
      DROP TABLE staff_sessions;
      ALTER TABLE staff_sessions_new RENAME TO staff_sessions;
      CREATE INDEX idx_staff_sessions_expires ON staff_sessions (expires_at);
      CREATE INDEX idx_staff_sessions_rider ON staff_sessions (rider_id) WHERE rider_id IS NOT NULL;

      -- Rebuild order_status_history to allow actor_role 'rider' and record which rider.
      CREATE TABLE order_status_history_new (
        id           INTEGER PRIMARY KEY,
        order_id     INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
        from_status  TEXT,
        to_status    TEXT    NOT NULL,
        reason       TEXT    NOT NULL DEFAULT '',
        actor_role   TEXT    NOT NULL CHECK (actor_role IN ('customer', 'butcher', 'admin', 'rider')),
        session_id   INTEGER,
        rider_id     INTEGER REFERENCES riders (id),
        created_at   INTEGER NOT NULL
      );
      INSERT INTO order_status_history_new (id, order_id, from_status, to_status, reason, actor_role, session_id, rider_id, created_at)
        SELECT id, order_id, from_status, to_status, reason, actor_role, session_id, NULL, created_at FROM order_status_history;
      DROP TABLE order_status_history;
      ALTER TABLE order_status_history_new RENAME TO order_status_history;
      CREATE INDEX idx_status_history_order ON order_status_history (order_id, created_at);

      -- Delivery: who has the order, since when, the customer's 4-digit code
      -- (wrong entries are counted for the lockout) and the exact map pin.
      ALTER TABLE orders ADD COLUMN rider_id INTEGER REFERENCES riders (id);
      ALTER TABLE orders ADD COLUMN picked_up_at INTEGER;
      ALTER TABLE orders ADD COLUMN delivery_code TEXT NOT NULL DEFAULT '';
      ALTER TABLE orders ADD COLUMN code_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders ADD COLUMN location_lat REAL;
      ALTER TABLE orders ADD COLUMN location_lng REAL;
      ALTER TABLE orders ADD COLUMN location_accuracy_m INTEGER;
      UPDATE orders SET delivery_code = printf('%04d', abs(random()) % 10000);
      CREATE INDEX idx_orders_rider ON orders (rider_id, status) WHERE rider_id IS NOT NULL;

      -- A rider's "couldn't deliver" report; the shop resolves it.
      CREATE TABLE delivery_attempts (
        id           INTEGER PRIMARY KEY,
        order_id     INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
        rider_id     INTEGER NOT NULL REFERENCES riders (id),
        reason       TEXT    NOT NULL CHECK (reason IN
                       ('not_answering', 'wrong_address', 'refused', 'come_later', 'other')),
        note         TEXT    NOT NULL DEFAULT '',
        created_at   INTEGER NOT NULL,
        resolved_at  INTEGER,
        resolution   TEXT    CHECK (resolution IN ('retry', 'cancelled', 'delivered')),
        CHECK ((resolved_at IS NULL) = (resolution IS NULL))
      );
      CREATE INDEX idx_attempts_order ON delivery_attempts (order_id, created_at);
      CREATE INDEX idx_attempts_rider ON delivery_attempts (rider_id, created_at);
      CREATE UNIQUE INDEX idx_attempts_one_open ON delivery_attempts (order_id) WHERE resolved_at IS NULL;
    `,
  },
  {
    version: 5,
    name: 'drop_map_pins_of_closed_orders',
    // The privacy notice says a map pin is deleted once the order is delivered
    // or cancelled; status changes now do that, and this clears older orders.
    sql: `
      UPDATE orders SET location_lat = NULL, location_lng = NULL, location_accuracy_m = NULL
       WHERE closed_at IS NOT NULL AND location_lat IS NOT NULL;
    `,
  },
  {
    version: 6,
    name: 'customer erasure',
    // Set when the shop erases a customer's personal data on request (DPDP Act):
    // the record stays so order totals still add up, without name or phone.
    sql: `
      ALTER TABLE customers ADD COLUMN erased_at INTEGER;
    `,
  },
  {
    version: 7,
    name: 'delivery zones and rider trips',
    // Zones are named groups of neighbourhoods. The customer picks their
    // neighbourhood at checkout; the order keeps the zone and the name as typed
    // then. A trip is the set of orders one rider takes out together.
    sql: `
      CREATE TABLE zones (
        id          INTEGER PRIMARY KEY,
        name        TEXT    NOT NULL COLLATE NOCASE UNIQUE,
        color       TEXT    NOT NULL,
        is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      -- Each neighbourhood belongs to exactly one zone.
      CREATE TABLE zone_areas (
        id          INTEGER PRIMARY KEY,
        zone_id     INTEGER NOT NULL REFERENCES zones (id) ON DELETE CASCADE,
        name        TEXT    NOT NULL COLLATE NOCASE UNIQUE,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_zone_areas_zone ON zone_areas (zone_id);

      CREATE TABLE rider_trips (
        id          INTEGER PRIMARY KEY,
        rider_id    INTEGER NOT NULL REFERENCES riders (id),
        zone_id     INTEGER REFERENCES zones (id),
        started_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_trips_rider ON rider_trips (rider_id, started_at);

      -- Shop-wide settings the admin can change (for now: orders per trip).
      CREATE TABLE shop_settings (
        key         TEXT    PRIMARY KEY,
        value       TEXT    NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      ALTER TABLE orders ADD COLUMN zone_id INTEGER REFERENCES zones (id);
      ALTER TABLE orders ADD COLUMN area_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE orders ADD COLUMN trip_id INTEGER REFERENCES rider_trips (id);
      CREATE INDEX idx_orders_zone ON orders (zone_id, created_at) WHERE zone_id IS NOT NULL;
      CREATE INDEX idx_orders_trip ON orders (trip_id) WHERE trip_id IS NOT NULL;
    `,
  },
  {
    version: 8,
    name: 'zone boundaries drawn on the map',
    // Zones are now areas drawn on the map: the customer's door pin decides the
    // zone, so customers no longer choose a neighbourhood from a list.
    // boundary: JSON [[lat, lng], ...], the corners of the zone in order.
    sql: `
      ALTER TABLE zones ADD COLUMN boundary TEXT NOT NULL DEFAULT '[]';
      DROP TABLE zone_areas;
      ALTER TABLE orders DROP COLUMN area_name;
    `,
  },
  {
    version: 9,
    name: 'riders assigned to zones',
    // The zones each rider covers. A rider with no rows covers every zone.
    sql: `
      CREATE TABLE rider_zones (
        rider_id INTEGER NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
        zone_id  INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
        PRIMARY KEY (rider_id, zone_id)
      ) WITHOUT ROWID;
      CREATE INDEX idx_rider_zones_zone ON rider_zones (zone_id);
    `,
  },
  {
    version: 10,
    name: 'weights in 250 g steps and set prices up to 1 kg',
    // Customers can now buy 250 g, 500 g and 750 g. The admin sets those three
    // prices by hand (price_per_kg_paise stays the 1 kg price and the rate above
    // 1 kg). Existing products start from their per-kg price, rounded to whole
    // rupees. Order lines move from half-kilograms to grams; the table is
    // rebuilt because SQLite cannot change a CHECK constraint in place.
    foreignKeysOff: true,
    sql: `
      ALTER TABLE products ADD COLUMN price_250g_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN price_500g_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE products ADD COLUMN price_750g_paise INTEGER NOT NULL DEFAULT 0;
      UPDATE products SET
        price_250g_paise = MAX(100, CAST(ROUND(price_per_kg_paise * 0.25 / 100.0) AS INTEGER) * 100),
        price_500g_paise = MAX(100, CAST(ROUND(price_per_kg_paise * 0.50 / 100.0) AS INTEGER) * 100),
        price_750g_paise = MAX(100, CAST(ROUND(price_per_kg_paise * 0.75 / 100.0) AS INTEGER) * 100);

      CREATE TABLE order_items_new (
        id                  INTEGER PRIMARY KEY,
        order_id            INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
        product_id          INTEGER REFERENCES products (id) ON DELETE SET NULL,
        product_name        TEXT    NOT NULL,
        category            TEXT    NOT NULL,
        price_per_kg_paise  INTEGER NOT NULL CHECK (price_per_kg_paise > 0),
        quantity_grams      INTEGER NOT NULL CHECK (quantity_grams BETWEEN 250 AND 20000 AND quantity_grams % 250 = 0),
        line_total_paise    INTEGER NOT NULL CHECK (line_total_paise > 0)
      );
      INSERT INTO order_items_new (id, order_id, product_id, product_name, category, price_per_kg_paise, quantity_grams, line_total_paise)
        SELECT id, order_id, product_id, product_name, category, price_per_kg_paise, quantity_half_kg * 500, line_total_paise
          FROM order_items;
      DROP TABLE order_items;
      ALTER TABLE order_items_new RENAME TO order_items;
      CREATE INDEX idx_order_items_order ON order_items (order_id);
      CREATE INDEX idx_order_items_product ON order_items (product_id);
    `,
  },
  {
    version: 11,
    name: 'web push subscriptions for new-order alerts',
    // One row per phone or browser that turned on alerts in the butcher panel.
    // The endpoint is the push service address for that device; p256dh and auth
    // are the device's public keys (the message is encrypted to them).
    sql: `
      CREATE TABLE push_subscriptions (
        id               INTEGER PRIMARY KEY,
        role             TEXT    NOT NULL CHECK (role IN ('butcher', 'admin')),
        endpoint         TEXT    NOT NULL UNIQUE,
        p256dh           TEXT    NOT NULL,
        auth             TEXT    NOT NULL,
        user_agent       TEXT    NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        last_success_at  INTEGER,
        failures         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_push_role ON push_subscriptions (role);
    `,
  },
];

function runMigrations(db, logger) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').pluck().all());
  const record = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    // Rebuilding a table (SQLite's way to change a CHECK constraint) needs
    // foreign keys off; the pragma cannot change inside a transaction.
    if (migration.foreignKeysOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(migration.sql);
        if (migration.foreignKeysOff) {
          const broken = db.pragma('foreign_key_check');
          if (broken.length) throw new Error(`Migration ${migration.version} broke ${broken.length} foreign key reference(s)`);
        }
        record.run(migration.version, migration.name, Date.now());
      })();
    } finally {
      if (migration.foreignKeysOff) db.pragma('foreign_keys = ON');
    }
    logger?.info('migration applied', { version: migration.version, name: migration.name });
  }
}

module.exports = { MIGRATIONS, runMigrations };
