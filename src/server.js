'use strict';
/**
 * Process entry point: loads config, starts HTTP and shuts down gracefully on
 * SIGTERM/SIGINT (Render and PM2 send SIGTERM on redeploy/restart) so
 * in-flight requests finish and SQLite is closed cleanly.
 */
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const { createLogger } = require('./lib/logger');
const { missingPolicyDetails } = require('./policies');

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    process.stderr.write(`${err.message}\nCopy .env.example to .env and fill in real values.\n`);
    process.exit(1);
  }
  const logger = createLogger(config.logLevel);
  const { app, db, stop } = await createApp(config, { logger });

  if (config.isProduction && config.trustProxy === 0) {
    logger.warn('TRUST_PROXY is 0: behind Render or Nginx set TRUST_PROXY=1, or every visitor shares one rate-limit bucket');
  }
  const missing = missingPolicyDetails(config);
  if (config.isProduction && missing.length) {
    logger.warn('policy pages are missing shop details: set these in .env before taking real orders', { missing });
  }
  const server = app.listen(config.port, () => {
    logger.info('Chickit listening', { port: server.address().port, env: config.nodeEnv, dataDir: config.dataDir });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });
    const force = setTimeout(() => {
      logger.error('forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
    force.unref();
    stop();
    server.close(() => {
      try {
        db.close();
      } finally {
        logger.info('shutdown complete');
        process.exit(0);
      }
    });
    server.closeIdleConnections();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { message: reason instanceof Error ? reason.message : String(reason) });
  });
}

main().catch((err) => {
  process.stderr.write(`Failed to start: ${err.stack || err.message}\n`);
  process.exit(1);
});
