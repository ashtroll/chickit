'use strict';
/**
 * Central configuration. Reads environment variables once, validates them and
 * returns a frozen object. The server refuses to start with weak secrets in
 * production so that a misconfigured deployment fails loudly instead of
 * running insecurely.
 */
const path = require('node:path');

function intFromEnv(env, name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';

  const config = {
    nodeEnv,
    isProduction,
    port: intFromEnv(env, 'PORT', 3000, { min: 0, max: 65535 }),
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
    butcherPassword: env.BUTCHER_PASSWORD || '',
    adminPassword: env.ADMIN_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || '',
    sessionTtlHours: intFromEnv(env, 'SESSION_TTL_HOURS', 12, { min: 1, max: 168 }),
    // Number of reverse proxies in front of the app (Render / Nginx = 1).
    trustProxy: intFromEnv(env, 'TRUST_PROXY', 0, { min: 0, max: 5 }),
    // Extra origins allowed to call the API cross-origin (comma separated).
    corsOrigins: (env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    deliveryFeeRupees: intFromEnv(env, 'DELIVERY_FEE', 0, { min: 0, max: 1000 }),
    shopPhone: (env.SHOP_PHONE || '').trim(),
    loginRateLimit: intFromEnv(env, 'LOGIN_RATE_LIMIT', 10, { min: 1, max: 1000 }),
    orderRateLimit: intFromEnv(env, 'ORDER_RATE_LIMIT', 20, { min: 1, max: 10000 }),
    seedDemoProducts: env.SEED_PRODUCTS !== 'false',
    logLevel: env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),
  };

  const problems = [];
  if (config.butcherPassword.length < 8) problems.push('BUTCHER_PASSWORD must be at least 8 characters');
  if (config.adminPassword.length < 8) problems.push('ADMIN_PASSWORD must be at least 8 characters');
  if (config.butcherPassword && config.butcherPassword === config.adminPassword) {
    problems.push('BUTCHER_PASSWORD and ADMIN_PASSWORD must be different');
  }
  if (config.sessionSecret.length < 32) problems.push('SESSION_SECRET must be at least 32 characters');
  if (isProduction) {
    if (config.butcherPassword.length < 12) problems.push('BUTCHER_PASSWORD must be at least 12 characters in production');
    if (config.adminPassword.length < 12) problems.push('ADMIN_PASSWORD must be at least 12 characters in production');
    if (/change[-_ ]?me/i.test(config.sessionSecret + config.adminPassword + config.butcherPassword)) {
      problems.push('Replace the example values from .env.example before running in production');
    }
  }
  if (config.shopPhone && !/^[0-9+\- ]{6,20}$/.test(config.shopPhone)) {
    problems.push('SHOP_PHONE may only contain digits, spaces, + and -');
  }
  if (problems.length) {
    const err = new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }
  return Object.freeze(config);
}

module.exports = { loadConfig };
