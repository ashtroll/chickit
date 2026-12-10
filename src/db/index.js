'use strict';
/**
 * Opens the SQLite database inside DATA_DIR, applies pragmas and migrations,
 * and makes sure the uploads directory exists.
 */
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runMigrations } = require('./migrations');

function ensureDataDirs(dataDir) {
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o750 });
  return { uploadsDir, dbFile: path.join(dataDir, 'freshcut.db') };
}

function openDatabase(dataDir, logger) {
  const { uploadsDir, dbFile } = ensureDataDirs(dataDir);
  const db = new Database(dbFile);
  // WAL gives crash safety plus concurrent readers (e.g. the backup script).
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw new Error('SQLite foreign key enforcement could not be enabled');
  }
  runMigrations(db, logger);
  return { db, uploadsDir, dbFile };
}

module.exports = { openDatabase, ensureDataDirs };
