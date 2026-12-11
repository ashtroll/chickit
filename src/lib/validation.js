'use strict';
/**
 * Server-side input validation. Every request body is checked here before it
 * reaches the database. Validators collect all field errors so the customer
 * sees every problem at once.
 */
const { badRequest } = require('./errors');
const { isStatus, REQUIRES_REASON } = require('./orderStatus');

const PAYMENT_METHODS = Object.freeze(['online', 'cod', 'upi_on_delivery']);
const MAX_ITEMS_PER_ORDER = 20;
const MAX_HALF_KG_UNITS = 40; // 20 kg of any one product per order
const MAX_PRICE_RUPEES = 100000;

/** Collapse whitespace and strip control characters from free text. */
function cleanText(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[ \t]+/g, ' ').trim();
}

/** Like cleanText but keeps line breaks (max two in a row) for addresses. */
function cleanMultiline(value) {
  const text = cleanText(value);
  if (text === null) return null;
  return text.replace(/\r\n?/g, '\n').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Indian mobile numbers: 10 digits starting 6-9, optionally prefixed with
 * +91, 91 or 0, with spaces or dashes. Returns the normalised 10-digit form.
 */
function normalizeIndianMobile(value) {
  if (typeof value !== 'string') return null;
  const compact = value.replace(/[\s-]/g, '');
  const match = /^(?:\+91|91|0)?([6-9]\d{9})$/.exec(compact);
  return match ? match[1] : null;
}

/** Converts kilograms (0.5 kg steps) to an integer count of half-kilograms. */
function kgToHalfUnits(value) {
  const kg = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof kg !== 'number' || !Number.isFinite(kg)) return null;
  const units = kg * 2;
  if (!Number.isInteger(units) || units < 1 || units > MAX_HALF_KG_UNITS) return null;
  return units;
}

function parseId(value) {
  const n = typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function cleanField(value, multiline) {
  return multiline ? cleanMultiline(value) : cleanText(value);
}

function requireText(errors, field, value, { min = 1, max, label, multiline = false }) {
  const text = cleanField(value, multiline);
  if (!text || text.length < min) {
    errors[field] = min > 1 ? `${label} must be at least ${min} characters.` : `${label} is required.`;
    return null;
  }
  if (text.length > max) {
    errors[field] = `${label} must be at most ${max} characters.`;
    return null;
  }
  return text;
}

function optionalText(errors, field, value, { max, label, multiline = false }) {
  if (value === undefined || value === null || value === '') return '';
  const text = cleanField(value, multiline);
  if (text === null) {
    errors[field] = `${label} must be text.`;
    return null;
  }
  if (text.length > max) {
    errors[field] = `${label} must be at most ${max} characters.`;
    return null;
  }
  return text;
}

function assertObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object.');
  }
}

function finish(errors, value) {
  if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
  return value;
}

/** Validates a customer checkout request. Prices are never read from the client. */
function validateOrderInput(body, { paymentMethods = PAYMENT_METHODS } = {}) {
  assertObject(body);
  const errors = {};
  const customerName = requireText(errors, 'customerName', body.customerName, { min: 2, max: 80, label: 'Name' });
  if (customerName && !/\p{L}/u.test(customerName)) errors.customerName = 'Name must contain letters.';

  const phone = normalizeIndianMobile(body.phone);
  if (!phone) errors.phone = 'Enter a valid 10-digit Indian mobile number.';

  const address = requireText(errors, 'address', body.address, {
    min: 10,
    max: 300,
    label: 'Delivery address',
    multiline: true,
  });
  const landmark = optionalText(errors, 'landmark', body.landmark, { max: 100, label: 'Landmark' });
  const notes = optionalText(errors, 'notes', body.notes, { max: 200, label: 'Note', multiline: true });

  let pincode = '';
  if (body.pincode !== undefined && body.pincode !== null && body.pincode !== '') {
    if (typeof body.pincode !== 'string' || !/^[1-9]\d{5}$/.test(body.pincode.trim())) {
      errors.pincode = 'PIN code must be 6 digits.';
    } else {
      pincode = body.pincode.trim();
    }
  }

  const paymentMethod = body.paymentMethod;
  if (!paymentMethods.includes(paymentMethod)) errors.paymentMethod = 'Choose a payment method.';

  const items = [];
  if (!Array.isArray(body.items) || body.items.length === 0) {
    errors.items = 'Your cart is empty.';
  } else if (body.items.length > MAX_ITEMS_PER_ORDER) {
    errors.items = `An order can contain at most ${MAX_ITEMS_PER_ORDER} products.`;
  } else {
    const seen = new Set();
    body.items.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        errors[`items.${index}`] = 'Invalid item.';
        return;
      }
      const productId = parseId(item.productId);
      const halfUnits = kgToHalfUnits(item.quantityKg);
      if (!productId) errors[`items.${index}.productId`] = 'Invalid product.';
      if (!halfUnits) {
        errors[`items.${index}.quantityKg`] = 'Quantity must be between 0.5 kg and 20 kg, in 0.5 kg steps.';
      }
      if (productId && seen.has(productId)) errors[`items.${index}.productId`] = 'Each product may appear only once.';
      if (productId) seen.add(productId);
      if (productId && halfUnits) items.push({ productId, halfUnits });
    });
  }

  if (body.marketingConsent !== undefined && typeof body.marketingConsent !== 'boolean') {
    errors.marketingConsent = 'marketingConsent must be true or false.';
  }
  // Opt-in only: anything but an explicit true means no consent.
  const marketingConsent = body.marketingConsent === true;

  return finish(errors, { customerName, phone, address, landmark, pincode, notes, paymentMethod, items, marketingConsent });
}

/** POST /api/otp/send body. */
function validateOtpSend(body) {
  assertObject(body);
  const phone = normalizeIndianMobile(body.phone);
  if (!phone) throw badRequest('Enter a valid 10-digit Indian mobile number.', { phone: 'Enter a valid 10-digit Indian mobile number.' });
  return { phone };
}

/** POST /api/otp/verify body. */
function validateOtpVerify(body) {
  assertObject(body);
  const errors = {};
  const phone = normalizeIndianMobile(body.phone);
  if (!phone) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) errors.otp = 'Enter the 6-digit code.';
  const challengeId = typeof body.challengeId === 'string' && /^[A-Za-z0-9_-]{10,40}$/.test(body.challengeId) ? body.challengeId : null;
  if (!challengeId) errors.otp = errors.otp || 'Request a code first.';
  return finish(errors, { phone, code, challengeId });
}

/** Idempotency keys are client-generated UUIDs (one per checkout attempt). */
function validateIdempotencyKey(value) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F-]{16,64}$/.test(value)) {
    throw badRequest('A valid Idempotency-Key header is required.');
  }
  return value.toLowerCase();
}

function parseBoolean(value) {
  if (value === true || value === 'true' || value === '1' || value === 1) return true;
  if (value === false || value === 'false' || value === '0' || value === 0) return false;
  return null;
}

/** Validates admin product create/update form fields (multipart strings). */
function validateProductInput(body, { partial = false } = {}) {
  assertObject(body);
  const errors = {};
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has('name')) out.name = requireText(errors, 'name', body.name, { min: 2, max: 60, label: 'Product name' });
  if (!partial || has('category')) {
    out.category = requireText(errors, 'category', body.category, { min: 2, max: 30, label: 'Category' });
  }
  if (!partial || has('description')) {
    out.description = optionalText(errors, 'description', body.description, { max: 240, label: 'Description' });
  }
  if (!partial || has('pricePerKg')) {
    const raw = typeof body.pricePerKg === 'string' ? body.pricePerKg.trim() : body.pricePerKg;
    const price = typeof raw === 'string' && /^\d{1,6}$/.test(raw) ? Number(raw) : raw;
    if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE_RUPEES) {
      errors.pricePerKg = `Price must be a whole number of rupees between 1 and ${MAX_PRICE_RUPEES}.`;
    } else {
      out.pricePerKgPaise = price * 100;
    }
  }
  if (!partial || has('isAvailable')) {
    const v = has('isAvailable') ? parseBoolean(body.isAvailable) : true;
    if (v === null) errors.isAvailable = 'Availability must be true or false.';
    else out.isAvailable = v;
  }
  if (has('removeImage')) {
    const v = parseBoolean(body.removeImage);
    if (v === null) errors.removeImage = 'removeImage must be true or false.';
    else out.removeImage = v;
  }
  return finish(errors, out);
}

function validateStatusChange(body) {
  assertObject(body);
  const errors = {};
  if (!isStatus(body.status)) errors.status = 'Unknown status.';
  let reason = '';
  if (REQUIRES_REASON.includes(body.status)) {
    reason = requireText(errors, 'reason', body.reason, { min: 3, max: 200, label: 'Reason' });
  } else if (body.reason !== undefined) {
    reason = optionalText(errors, 'reason', body.reason, { max: 200, label: 'Reason' });
  }
  let expectedStatus = null;
  if (body.expectedStatus !== undefined) {
    if (!isStatus(body.expectedStatus)) errors.expectedStatus = 'Unknown status.';
    else expectedStatus = body.expectedStatus;
  }
  return finish(errors, { status: body.status, reason: reason || '', expectedStatus });
}

module.exports = {
  cleanText,
  normalizeIndianMobile,
  kgToHalfUnits,
  parseId,
  parseBoolean,
  validateOrderInput,
  validateOtpSend,
  validateOtpVerify,
  validateIdempotencyKey,
  validateProductInput,
  validateStatusChange,
};
