'use strict';
/**
 * Ordered, append-only schema migrations. Never edit a migration that has been
 * deployed; add a new one instead. Each migration runs inside a transaction
 * and is recorded in schema_migrations.
 *
 * Money is stored as integer paise and quantities as integer half-kilograms,
 * so no floating-point arithmetic ever touches an order total.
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
    db.transaction(() => {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, Date.now());
    })();
    logger?.info('migration applied', { version: migration.version, name: migration.name });
  }
}

module.exports = { MIGRATIONS, runMigrations };
