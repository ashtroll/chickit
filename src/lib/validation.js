'use strict';
/**
 * Server-side input validation. Every request body is checked here before it
 * reaches the database. Validators collect all field errors so the customer
 * sees every problem at once.
 */
const { badRequest } = require('./errors');
const { isStatus, REQUIRES_REASON } = require('./orderStatus');
const { ATTEMPT_REASONS } = require('./delivery');

const PAYMENT_METHODS = Object.freeze(['online', 'cod', 'upi_on_delivery']);
const MAX_ITEMS_PER_ORDER = 20;
const MAX_HALF_KG_UNITS = 40; // 20 kg of any one product per order
const MAX_PRICE_RUPEES = 100000;
const AREA_MAX = 60;
const MAX_AREAS_PER_ZONE = 100;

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
  // Neighbourhood picked from the shop's list; the order service checks it is served.
  const area = optionalText(errors, 'area', body.area, { max: AREA_MAX, label: 'Area' });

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
  const location = validateLocation(errors, body.location);

  return finish(errors, { customerName, phone, address, landmark, pincode, area, notes, paymentMethod, items, marketingConsent, location });
}

/**
 * Optional exact map pin from the browser: { lat, lng, accuracy } in degrees
 * and metres. Only points inside India's bounding box are accepted.
 */
function validateLocation(errors, value) {
  if (value === undefined || value === null) return null;
  const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
  if (typeof value !== 'object' || !isNum(value.lat) || !isNum(value.lng)) {
    errors.location = 'The map location could not be read. Remove it and try again.';
    return null;
  }
  if (value.lat < 6 || value.lat > 37.5 || value.lng < 68 || value.lng > 97.5) {
    errors.location = 'That location is outside India. Remove it and check your address.';
    return null;
  }
  let accuracy = null;
  if (value.accuracy !== undefined && value.accuracy !== null) {
    if (!isNum(value.accuracy) || value.accuracy < 0) {
      errors.location = 'The map location could not be read. Remove it and try again.';
      return null;
    }
    accuracy = Math.min(Math.round(value.accuracy), 100000);
  }
  // Six decimal places is about 10 cm: plenty for a doorstep.
  const round = (n) => Math.round(n * 1e6) / 1e6;
  return { lat: round(value.lat), lng: round(value.lng), accuracy };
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

const PHONE_ERROR = 'Enter a valid 10-digit Indian mobile number.';

/** Admin adds a rider (all fields) or edits one (partial). */
function validateRiderInput(body, { partial = false } = {}) {
  assertObject(body);
  const errors = {};
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has('name')) {
    out.name = requireText(errors, 'name', body.name, { min: 2, max: 60, label: 'Name' });
    if (out.name && !/\p{L}/u.test(out.name)) errors.name = 'Name must contain letters.';
  }
  if (!partial || has('phone')) {
    out.phone = normalizeIndianMobile(body.phone);
    if (!out.phone) errors.phone = PHONE_ERROR;
  }
  if (!partial || has('password')) {
    if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 200) {
      errors.password = 'Password must be 8 to 200 characters.';
    } else {
      out.password = body.password;
    }
  }
  if (partial && has('isActive')) {
    const v = parseBoolean(body.isActive);
    if (v === null) errors.isActive = 'isActive must be true or false.';
    else out.isActive = v;
  }
  if (partial && !Object.keys(out).length && !Object.keys(errors).length) throw badRequest('Nothing to change.');
  return finish(errors, out);
}

/**
 * Admin adds a zone (all fields) or edits one (partial). `areas` arrives as a
 * list or as text with one neighbourhood per line or comma; duplicates are dropped.
 */
function validateZoneInput(body, { partial = false, colors = [] } = {}) {
  assertObject(body);
  const errors = {};
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has('name')) {
    out.name = requireText(errors, 'name', body.name, { min: 2, max: 40, label: 'Zone name' });
    if (out.name && !/\p{L}/u.test(out.name)) errors.name = 'Zone name must contain letters.';
  }
  if (!partial || has('color')) {
    if (!colors.includes(body.color)) errors.color = 'Choose a colour.';
    else out.color = body.color;
  }
  if (!partial || has('areas')) {
    const raw = Array.isArray(body.areas) ? body.areas : typeof body.areas === 'string' ? body.areas.split(/[\n,]/) : null;
    if (!raw) {
      errors.areas = 'List the neighbourhoods in this zone.';
    } else {
      const seen = new Map();
      for (const item of raw) {
        const name = typeof item === 'string' ? cleanText(item) : null;
        if (!name) continue;
        if (name.length < 2 || name.length > AREA_MAX || !/\p{L}/u.test(name)) {
          errors.areas = `"${String(item).trim().slice(0, AREA_MAX)}" is not a neighbourhood name (2 to ${AREA_MAX} characters, with letters).`;
          break;
        }
        if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
      }
      if (!errors.areas && !seen.size) errors.areas = 'Add at least one neighbourhood.';
      else if (seen.size > MAX_AREAS_PER_ZONE) errors.areas = `A zone can have at most ${MAX_AREAS_PER_ZONE} neighbourhoods.`;
      out.areas = [...seen.values()];
    }
  }
  if (partial && has('isActive')) {
    const v = parseBoolean(body.isActive);
    if (v === null) errors.isActive = 'isActive must be true or false.';
    else out.isActive = v;
  }
  if (partial && !Object.keys(out).length && !Object.keys(errors).length) throw badRequest('Nothing to change.');
  return finish(errors, out);
}

/** Shop settings the admin can change. */
function validateSettings(body, { tripMax }) {
  assertObject(body);
  const n = typeof body.tripMaxOrders === 'string' ? Number(body.tripMaxOrders) : body.tripMaxOrders;
  if (!Number.isInteger(n) || n < tripMax.min || n > tripMax.max) {
    throw badRequest(`Orders per trip must be between ${tripMax.min} and ${tripMax.max}.`, { tripMaxOrders: 'Choose a number.' });
  }
  return { tripMaxOrders: n };
}

/** Rider takes several ready orders at once: { orderIds: [ids] }. */
function validateTripPickup(body) {
  assertObject(body);
  const ids = Array.isArray(body.orderIds) ? body.orderIds.map(parseId) : [];
  if (!ids.length || ids.length > 10 || ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw badRequest('Choose the orders to take.');
  }
  return ids;
}

function validateRiderLogin(body) {
  assertObject(body);
  const phone = normalizeIndianMobile(body.phone);
  const password = typeof body.password === 'string' && body.password.length <= 200 ? body.password : '';
  if (!phone || !password) throw badRequest('Enter your phone number and password.');
  return { phone, password };
}

function validateDeliveryCode(body) {
  assertObject(body);
  const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '') : '';
  if (!/^\d{4}$/.test(code)) throw badRequest('Enter the 4-digit code from the customer.', { code: 'Enter 4 digits.' });
  return code;
}

function validateAttempt(body) {
  assertObject(body);
  const errors = {};
  if (!Object.hasOwn(ATTEMPT_REASONS, body.reason)) errors.reason = 'Choose what went wrong.';
  const note = optionalText(errors, 'note', body.note, { max: 200, label: 'Note', multiline: true });
  if (body.reason === 'other' && (!note || note.length < 3)) errors.note = 'Say what went wrong (at least 3 characters).';
  return finish(errors, { reason: body.reason, note: note || '' });
}

function validateAttemptResolution(body) {
  assertObject(body);
  const errors = {};
  if (!['retry', 'cancel'].includes(body.resolution)) errors.resolution = 'Choose "Send again" or "Cancel and refund".';
  const reason = optionalText(errors, 'reason', body.reason, { max: 200, label: 'Reason' });
  if (reason && reason.length < 3) errors.reason = 'Reason must be at least 3 characters.';
  return finish(errors, { resolution: body.resolution, reason: reason || '' });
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
  validateRiderInput,
  validateZoneInput,
  validateSettings,
  validateTripPickup,
  validateRiderLogin,
  validateDeliveryCode,
  validateAttempt,
  validateAttemptResolution,
};
