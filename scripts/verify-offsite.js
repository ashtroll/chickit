'use strict';
/**
 * Proves the off-server database copy can actually be restored.
 *
 *   npm run verify-offsite
 *
 * Asks Litestream to restore the latest copy from the S3 bucket into a
 * temporary file (the live database is never touched), runs SQLite's
 * integrity check on it and compares it with the live database: how many
 * orders each has, and when the newest order in the copy was placed.
 * Run it once after setting up backups, then now and again (monthly is fine).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CONFIG = path.resolve(process.env.LITESTREAM_CONFIG || path.join(__dirname, '..', 'deploy', 'litestream-vps.yml'));
const LITESTREAM = process.env.LITESTREAM_BIN || 'litestream';

function summary(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return {
      integrity: db.pragma('integrity_check', { simple: true }),
      orders: db.prepare('SELECT COUNT(*) FROM orders').pluck().get(),
      newestOrderAt: db.prepare('SELECT MAX(created_at) FROM orders').pluck().get(),
    };
  } finally {
    db.close();
  }
}

const when = (ms) => (ms ? new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'no orders yet');

function main() {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const live = path.join(dataDir, 'chickit.db');
  if (!fs.existsSync(CONFIG)) throw new Error(`Litestream config not found: ${CONFIG}`);
  if (!process.env.LITESTREAM_BUCKET) throw new Error('LITESTREAM_BUCKET is empty in .env: off-server backups are not set up.');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chickit-verify-'));
  const restored = path.join(dir, 'chickit.db');
  try {
    // The config names the live database path; -o writes the copy elsewhere.
    execFileSync(LITESTREAM, ['restore', '-config', CONFIG, '-o', restored, live], { stdio: ['ignore', 'inherit', 'inherit'] });
    const copy = summary(restored);
    if (copy.integrity !== 'ok') throw new Error(`The restored copy is damaged: ${copy.integrity}`);
    const lines = [`Off-server copy restored and checked: integrity ok, ${copy.orders} orders, newest placed ${when(copy.newestOrderAt)}.`];
    if (fs.existsSync(live)) {
      const now = summary(live);
      lines.push(`Live database: ${now.orders} orders, newest placed ${when(now.newestOrderAt)}.`);
      if (now.orders !== copy.orders) {
        lines.push('The counts differ: fine if an order came in during the last few seconds; if not, check `systemctl status chickit-litestream`.');
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  const missing = err.code === 'ENOENT' ? ' (is Litestream installed? See README section 7, step 10)' : '';
  process.stderr.write(`Off-server backup check FAILED: ${err.message}${missing}\n`);
  process.exit(1);
}
