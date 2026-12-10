'use strict';
/**
 * Creates DATA_DIR, the SQLite database and the uploads folder, applies all
 * migrations and seeds the starting catalogue. Safe to run repeatedly.
 * The server does the same on startup; this script lets you verify a
 * deployment's storage before going live.
 */
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { seedProducts } = require('../src/db/seed');
const { createLogger } = require('../src/lib/logger');

(async () => {
  const config = loadConfig();
  const logger = createLogger('info');
  const { db, dbFile, uploadsDir } = openDatabase(config.dataDir, logger);
  if (config.seedDemoProducts) await seedProducts(db, uploadsDir, logger);
  const integrity = db.pragma('integrity_check', { simple: true });
  const products = db.prepare('SELECT COUNT(*) FROM products').pluck().get();
  const orders = db.prepare('SELECT COUNT(*) FROM orders').pluck().get();
  db.close();
  logger.info('database ready', { dbFile, uploadsDir, integrity, products, orders });
  if (integrity !== 'ok') process.exit(1);
})().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
