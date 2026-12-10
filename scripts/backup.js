'use strict';
/**
 * Consistent online backup of the database and product photos, safe while the
 * server is running (uses SQLite's backup API, not a raw file copy).
 *
 *   npm run backup                 -> DATA_DIR/backups/freshcut-<timestamp>/
 *   npm run backup -- /some/dir    -> /some/dir/freshcut-<timestamp>/
 *
 * Keeps the newest BACKUP_KEEP (default 14) backups in the target folder.
 * Restore steps are in README.md ("Backup and restore").
 */
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

async function main() {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const dbFile = path.join(dataDir, 'freshcut.db');
  if (!fs.existsSync(dbFile)) throw new Error(`No database found at ${dbFile}`);

  const targetRoot = path.resolve(process.argv[2] || path.join(dataDir, 'backups'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = path.join(targetRoot, `freshcut-${stamp}`);
  fs.mkdirSync(target, { recursive: true, mode: 0o750 });

  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  await db.backup(path.join(target, 'freshcut.db'));
  db.close();

  // Switch the copy out of WAL mode so the backup is one self-contained file.
  const check = new Database(path.join(target, 'freshcut.db'));
  check.pragma('journal_mode = DELETE');
  const integrity = check.pragma('integrity_check', { simple: true });
  check.close();
  if (integrity !== 'ok') throw new Error(`Backup integrity check failed: ${integrity}`);

  const uploads = path.join(dataDir, 'uploads');
  if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(target, 'uploads'), { recursive: true });

  const keep = Number(process.env.BACKUP_KEEP) || 14;
  const old = fs
    .readdirSync(targetRoot)
    .filter((n) => /^freshcut-\d{4}-/.test(n))
    .sort()
    .reverse()
    .slice(keep);
  for (const name of old) fs.rmSync(path.join(targetRoot, name), { recursive: true, force: true });

  process.stdout.write(`Backup written to ${target} (integrity ok, ${old.length} old backup(s) pruned)\n`);
}

main().catch((err) => {
  process.stderr.write(`Backup failed: ${err.message}\n`);
  process.exit(1);
});
