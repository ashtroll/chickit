// Shared frontend helpers. All DOM is created with createElement/textContent:
// untrusted text (customer names, addresses, product names) is never parsed as HTML.

/**
 * el('div', { class: 'x', onclick: fn, dataset: {...} }, child, 'text', ...)
 * Children may be nodes, strings (inserted as text), arrays, null or false.
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'text') node.textContent = value;
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(node, child);
    else node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export const $ = (selector, root = document) => root.querySelector(selector);

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2, minimumFractionDigits: 0 });
export const formatINR = (rupees) => inr.format(rupees);
/** Weights under 1 kg read as grams ("250 g"); from 1 kg up as kilograms ("1.25 kg"). */
export const formatKg = (kg) => {
  const n = Number(kg);
  if (n > 0 && n < 1) return `${Math.round(n * 1000)} g`;
  return `${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })} kg`;
};

/**
 * What the customer ordered, in words: "Curry cut 1.5 kg, Whole chicken 500 g".
 * Customers see this instead of the order number (which stays on receipts and
 * staff screens). Long orders end with "+2 more".
 */
export function orderSummary(items = [], max = 3) {
  const parts = items.map((i) => `${i.name} ${formatKg(i.quantityKg)}`);
  return parts.length > max ? `${parts.slice(0, max).join(', ')} +${parts.length - max} more` : parts.join(', ');
}

const dateTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const timeOnly = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
export const formatDateTime = (ms) => dateTime.format(new Date(ms));
export const formatTime = (ms) => timeOnly.format(new Date(ms));

export function timeAgo(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} h ${mins % 60} min ago` : formatDateTime(ms);
}

export const PAYMENT_LABELS = { online: 'Paid online', cod: 'Cash on delivery', upi_on_delivery: 'UPI on delivery' };
export const PAYMENT_STATUS_LABELS = {
  pending: 'Awaiting payment',
  paid: 'Paid',
  expired: 'Not paid',
  refund_pending: 'Refund in progress',
  refunded: 'Refunded',
  refund_failed: 'Refund failed',
};/** Method plus, for online orders, where the money is. */
export function paymentSummary(order) {
  if (order.paymentMethod !== 'online') return PAYMENT_LABELS[order.paymentMethod] || order.paymentMethod;
  if (order.paymentStatus === 'paid') return 'Paid online';
  return `Online: ${PAYMENT_STATUS_LABELS[order.paymentStatus] || order.paymentStatus}`;
}

// ---------------- Thank-you page ----------------
// Google Ads counts a sale when /order-confirmed opens, so it must open once per
// order, and only when the order is placed: at once for pay on delivery, after the
// money arrives for online orders. It only reads the order, it never changes it.
export const THANK_YOU_PATH = '/order-confirmed';
const THANKS_KEY = 'chickit.justPlaced'; // sessionStorage: token of the order to thank for
const UNPAID_KEY = 'chickit.unpaid.v1'; // localStorage: tokens of online orders not seen paid yet

function unpaidOrders() {
  try {
    const list = JSON.parse(localStorage.getItem(UNPAID_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveUnpaid(list) {
  try {
    localStorage.setItem(UNPAID_KEY, JSON.stringify(list.slice(0, 5)));
    return true;
  } catch {
    return false; // storage blocked
  }
}
/** An online order was made here: it gets its thank-you page once it is paid. */
export const expectPayment = (token) => saveUnpaid([token, ...unpaidOrders().filter((t) => t !== token)]);
export const isExpectingPayment = (token) => unpaidOrders().includes(token);

/**
 * Opens the thank-you page for a placed order. The token travels in sessionStorage,
 * never in the address, because it opens the customer's order. Returns false when
 * storage is blocked: the caller then shows the order page instead.
 */
export function openThankYou(token, { replace = false } = {}) {
  if (!saveUnpaid(unpaidOrders().filter((t) => t !== token))) return false;
  try {
    sessionStorage.setItem(THANKS_KEY, token);
  } catch {
    return false;
  }
  if (replace) location.replace(THANK_YOU_PATH);
  else location.assign(THANK_YOU_PATH);
  return true;
}
/** The order to thank for, handed out once; null on any other visit to the page. */
export function takeThankYou() {
  try {
    const token = sessionStorage.getItem(THANKS_KEY);
    sessionStorage.removeItem(THANKS_KEY);
    return token;
  } catch {
    return null;
  }
}

/** tel: link for a free-form shop phone number (keeps only digits and +). */
export const telHref = (phone) => `tel:${phone.replace(/[^\d+]/g, '')}`;
/** WhatsApp chat link; `intlDigits` is the number with country code and no "+" (e.g. 919876543210). */
export const whatsappHref = (intlDigits, text = '') => `https://wa.me/${intlDigits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;

/** RFC 4122 v4 UUID; works on plain-HTTP LAN addresses where crypto.randomUUID is unavailable. */
export function uuid() {
  if (window.crypto?.randomUUID && window.isSecureContext) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------- API client ----------------
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
  get isNetwork() {
    return this.status === 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch wrapper: JSON in/out, 15 s timeout, normalised errors.
 * `retries` re-sends only when it is safe: GETs, or requests carrying an
 * Idempotency-Key, and only after network errors or 5xx responses.
 */
export async function api(path, { method = 'GET', body, token, headers = {}, retries = method === 'GET' ? 2 : 0 } = {}) {
  const init = { method, headers: { Accept: 'application/json', ...headers }, credentials: 'same-origin' };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
      res = await fetch(path, { ...init, signal: controller.signal });
    } catch {
      if (attempt < retries) {
        await sleep(600 * 2 ** attempt);
        continue;
      }
      throw new ApiError(0, 'NETWORK', 'No connection. Check your internet and try again.');
    } finally {
      clearTimeout(timer);
    }
    const payload = await res.json().catch(() => null);
    if (res.ok) return payload?.data;
    if (res.status >= 500 && attempt < retries) {
      await sleep(600 * 2 ** attempt);
      continue;
    }
    const err = payload?.error || {};
    throw new ApiError(res.status, err.code || 'HTTP_ERROR', err.message || `Request failed (${res.status}).`, err.details);
  }
}

// ---------------- Toasts ----------------
export function toast(message, type = 'info', ms = 3500) {
  const host = $('#toasts');
  const node = el('div', { class: `toast toast--${type}`, role: type === 'error' ? 'alert' : 'status' }, message);
  host.append(node);
  setTimeout(() => node.remove(), ms);
}

// ---------------- Modal dialog ----------------
/**
 * Accessible confirm dialog built on <dialog>. `body` is a node or text.
 * `onConfirm` may return a string error to keep the dialog open.
 * Resolves true when confirmed, false when cancelled.
 */
export function confirmDialog({ title, body, confirmLabel = 'Confirm', danger = false, onConfirm }) {
  const dialog = $('#modal');
  const confirmBtn = $('#modal-confirm');
  const cancelBtn = $('#modal-cancel');
  $('#modal-title').textContent = title;
  const bodyHost = $('#modal-body');
  bodyHost.replaceChildren(typeof body === 'string' ? el('p', {}, body) : body);
  // A previous validation message goes away as soon as the user changes the input.
  // (Assigned, not added: the same element is reused for every dialog.)
  bodyHost.oninput = () => bodyHost.querySelector('.field__error')?.remove();
  bodyHost.onclick = (e) => e.target.closest('.chip') && bodyHost.querySelector('.field__error')?.remove();
  confirmBtn.textContent = confirmLabel;
  confirmBtn.className = `btn ${danger ? 'btn--dark' : 'btn--primary'}`;
  const opener = document.activeElement;

  return new Promise((resolve) => {
    const form = $('#modal-form');
    function cleanup(result) {
      form.removeEventListener('submit', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      if (opener && opener.isConnected) opener.focus();
      resolve(result);
    }
    async function onSubmit(event) {
      event.preventDefault();
      if (onConfirm) {
        confirmBtn.disabled = true;
        const problem = await onConfirm();
        confirmBtn.disabled = false;
        if (problem) {
          let errorNode = bodyHost.querySelector('.field__error');
          if (!errorNode) bodyHost.append((errorNode = el('p', { class: 'field__error', role: 'alert' })));
          errorNode.textContent = problem;
          return;
        }
      }
      cleanup(true);
    }
    function onCancel(event) {
      event?.preventDefault();
      cleanup(false);
    }
    form.addEventListener('submit', onSubmit);
    cancelBtn.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
    (bodyHost.querySelector('textarea, input') || confirmBtn).focus();
  });
}

// ---------------- Polling ----------------
/**
 * Calls `task` every `interval` ms (never overlapping). Pauses while the tab is
 * hidden, backs off up to 30 s after failures, and reports connection state.
 */
export function createPoller(task, { interval = 5000, onStatus = () => {} } = {}) {
  let timer = null;
  let running = false;
  let failures = 0;

  async function tick() {
    timer = null;
    if (!running) return;
    try {
      await task();
      if (failures) onStatus('online');
      failures = 0;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        onStatus('unauthorized', err);
        running = false;
        return;
      }
      failures += 1;
      onStatus('offline', err);
    }
    schedule();
  }
  function schedule() {
    if (!running || document.hidden || timer) return;
    const delay = failures ? Math.min(30000, interval * 2 ** Math.min(failures, 3)) : interval;
    timer = setTimeout(tick, delay);
  }
  function onVisibility() {
    if (!running) return;
    if (document.hidden) {
      clearTimeout(timer);
      timer = null;
    } else if (!timer) {
      tick();
    }
  }
  return {
    start() {
      if (running) return;
      running = true;
      document.addEventListener('visibilitychange', onVisibility);
      tick();
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = null;
      document.removeEventListener('visibilitychange', onVisibility);
    },
    refresh() {
      if (!running) return Promise.resolve();
      clearTimeout(timer);
      return tick();
    },
  };
}

/** Disable a button and show a spinner while `fn` runs. */
export async function withBusy(button, fn) {
  button.disabled = true;
  button.classList.add('is-busy');
  button.setAttribute('aria-busy', 'true');
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
  }
}

/** Show per-field server validation errors on a form. Returns the first invalid element. */
export function showFieldErrors(form, details = {}, idPrefix = '') {
  // Once a field is edited, its old error is cleared (wired up once per form).
  if (!form.dataset.clearsErrors) {
    form.dataset.clearsErrors = '1';
    form.addEventListener('input', (event) => {
      const name = event.target.name;
      if (!name) return;
      const errorNode = document.getElementById(`${idPrefix}${name}-error`);
      if (errorNode) errorNode.textContent = '';
      if (event.target.type !== 'radio') event.target.setAttribute('aria-invalid', 'false');
    });
  }
  let first = null;
  for (const input of form.querySelectorAll('[name]')) {
    const message = details[input.name] || '';
    const errorNode = document.getElementById(`${idPrefix}${input.name}-error`);
    if (errorNode) errorNode.textContent = message;
    if (input.type !== 'radio') input.setAttribute('aria-invalid', message ? 'true' : 'false');
    if (message && !first) first = input;
  }
  return first;
}
