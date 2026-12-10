'use strict';
/**
 * Minimal structured (JSON lines) logger. Never pass customer data or secrets
 * to it: callers log identifiers (order id, status) only.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function createLogger(level = 'info', stream = process.stdout) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  function write(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    const entry = { ts: new Date().toISOString(), level: lvl, msg, ...fields };
    stream.write(`${JSON.stringify(entry)}\n`);
  }
  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}

module.exports = { createLogger };
