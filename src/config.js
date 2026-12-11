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
    // Printed on receipts. FSSAI rules require food businesses to print their
    // licence/registration number on bills; GSTIN only if GST-registered.
    shopName: (env.SHOP_NAME || 'Chickit').trim(),
    shopAddress: (env.SHOP_ADDRESS || '').trim(),
    shopFssai: (env.SHOP_FSSAI || '').trim(),
    shopGstin: (env.SHOP_GSTIN || '').trim().toUpperCase(),
    // Shown on the policy pages (/privacy, /terms, /refunds, /delivery, /contact).
    // India's Consumer Protection (E-Commerce) Rules ask for the seller's legal
    // name, address, contact details and a named grievance officer.
    shopLegalName: (env.SHOP_LEGAL_NAME || '').trim(),
    shopEmail: (env.SHOP_EMAIL || '').trim().toLowerCase(),
    grievanceOfficer: (env.GRIEVANCE_OFFICER || '').trim(),
    shopHours: (env.SHOP_HOURS || '').trim(),
    deliveryArea: (env.DELIVERY_AREA || '').trim(),
    policiesUpdated: (env.POLICIES_UPDATED || '').trim(),
    // Where the checkout map opens when the customer's phone can't find them:
    // the shop, or the middle of the delivery area. Empty: the map of India.
    shopLat: env.SHOP_LAT ? Number(env.SHOP_LAT) : null,
    shopLng: env.SHOP_LNG ? Number(env.SHOP_LNG) : null,
    // Phone verification by one-time code (SMS) before an order is accepted.
    // Off by default: online prepayment already proves the customer is real.
    otpRequired: env.OTP_REQUIRED === 'true',
    smsProvider: (env.SMS_PROVIDER || 'console').trim().toLowerCase(),
    msg91AuthKey: (env.MSG91_AUTH_KEY || '').trim(),
    msg91TemplateId: (env.MSG91_TEMPLATE_ID || '').trim(),
    twilioAccountSid: (env.TWILIO_ACCOUNT_SID || '').trim(),
    twilioAuthToken: (env.TWILIO_AUTH_TOKEN || '').trim(),
    twilioFrom: (env.TWILIO_FROM || '').trim(),
    // Hard cap on codes sent per day (IST), protecting the SMS bill against abuse.
    otpDailyLimit: intFromEnv(env, 'OTP_DAILY_LIMIT', 300, { min: 1, max: 100000 }),
    // Codes requested per IP per 15 minutes (each phone also has its own limits).
    otpRateLimit: intFromEnv(env, 'OTP_RATE_LIMIT', 10, { min: 1, max: 10000 }),
    // Payment methods offered at checkout, comma separated: online, cod, upi_on_delivery.
    paymentMethods: (env.PAYMENT_METHODS || 'online')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // razorpay, or simulator (development only: a test button instead of real payment).
    paymentGateway: (env.PAYMENT_GATEWAY || (env.RAZORPAY_KEY_ID ? 'razorpay' : 'simulator')).trim().toLowerCase(),
    razorpayKeyId: (env.RAZORPAY_KEY_ID || '').trim(),
    razorpayKeySecret: (env.RAZORPAY_KEY_SECRET || '').trim(),
    razorpayWebhookSecret: (env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
    // Unpaid online orders are cancelled after this many minutes.
    paymentTimeoutMinutes: intFromEnv(env, 'PAYMENT_TIMEOUT_MINUTES', 30, { min: 5, max: 1440 }),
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
  if (!config.shopName || config.shopName.length > 60) problems.push('SHOP_NAME must be 1-60 characters');
  if (config.shopAddress.length > 200) problems.push('SHOP_ADDRESS must be at most 200 characters');
  if (config.shopFssai && !/^\d{14}$/.test(config.shopFssai)) problems.push('SHOP_FSSAI must be the 14-digit FSSAI number');
  if (config.shopGstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(config.shopGstin)) {
    problems.push('SHOP_GSTIN must be a valid 15-character GSTIN');
  }
  if (config.shopLegalName.length > 120) problems.push('SHOP_LEGAL_NAME must be at most 120 characters');
  if (config.shopEmail && !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(config.shopEmail)) problems.push('SHOP_EMAIL must be an email address');
  if (config.grievanceOfficer.length > 80) problems.push('GRIEVANCE_OFFICER must be at most 80 characters');
  if (config.shopHours.length > 120) problems.push('SHOP_HOURS must be at most 120 characters');
  if (config.deliveryArea.length > 300) problems.push('DELIVERY_AREA must be at most 300 characters');
  if (config.policiesUpdated && !/^\d{4}-\d{2}-\d{2}$/.test(config.policiesUpdated)) problems.push('POLICIES_UPDATED must be a date like 2026-12-11');
  if ((config.shopLat === null) !== (config.shopLng === null)) problems.push('Set both SHOP_LAT and SHOP_LNG, or neither');
  if (config.shopLat !== null && !(config.shopLat >= 6 && config.shopLat <= 37.5 && config.shopLng >= 68 && config.shopLng <= 97.5)) {
    problems.push('SHOP_LAT and SHOP_LNG must be a place in India, e.g. SHOP_LAT=28.3670 SHOP_LNG=79.4304');
  }
  const methods = ['online', 'cod', 'upi_on_delivery'];
  if (!config.paymentMethods.length || config.paymentMethods.some((m) => !methods.includes(m))) {
    problems.push('PAYMENT_METHODS must list one or more of: online, cod, upi_on_delivery');
  }
  if (config.paymentMethods.includes('online')) {
    if (!['razorpay', 'simulator'].includes(config.paymentGateway)) problems.push('PAYMENT_GATEWAY must be razorpay or simulator');
    if (config.paymentGateway === 'razorpay') {
      if (!/^rzp_(test|live)_\w+$/.test(config.razorpayKeyId)) problems.push('RAZORPAY_KEY_ID must look like rzp_test_... or rzp_live_...');
      if (!config.razorpayKeySecret) problems.push('RAZORPAY_KEY_SECRET is required');
      if (!config.razorpayWebhookSecret) problems.push('RAZORPAY_WEBHOOK_SECRET is required (Razorpay dashboard > Webhooks)');
    }
    if (isProduction && config.paymentGateway === 'simulator') {
      problems.push('In production set PAYMENT_GATEWAY=razorpay with your Razorpay keys (the simulator takes no real money)');
    }
  }
  if (!['console', 'msg91', 'twilio'].includes(config.smsProvider)) problems.push('SMS_PROVIDER must be console, msg91 or twilio');
  if (config.smsProvider === 'msg91' && (!config.msg91AuthKey || !config.msg91TemplateId)) {
    problems.push('SMS_PROVIDER=msg91 needs MSG91_AUTH_KEY and MSG91_TEMPLATE_ID');
  }
  if (config.smsProvider === 'twilio' && (!config.twilioAccountSid || !config.twilioAuthToken || !config.twilioFrom)) {
    problems.push('SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM');
  }
  if (isProduction && config.otpRequired && config.smsProvider === 'console') {
    problems.push('In production set SMS_PROVIDER to msg91 or twilio (the console provider only prints codes to the log)');
  }
  if (problems.length) {
    const err = new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }
  return Object.freeze(config);
}

module.exports = { loadConfig };
