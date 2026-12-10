// Customer storefront: catalogue, cart drawer and checkout.
import { el, $, api, ApiError, formatINR, formatKg, uuid, toast, withBusy, showFieldErrors, JUST_PLACED_KEY, telHref } from './lib.js';

const CART_KEY = 'freshcut.cart.v1';
const ORDERS_KEY = 'freshcut.orders.v1';
const MAX_UNITS = 40; // 20 kg in 0.5 kg units, same as the server

const state = {
  products: [],
  byId: new Map(),
  category: 'All',
  cart: new Map(), // productId -> half-kg units
  config: { deliveryFee: 0, shopPhone: '' },
  loaded: false,
  idempotencyKey: null,
  cards: new Map(), // productId -> { root, action, line }
};

let refreshTimer = null;
let started = false;

// ---------------- Cart persistence ----------------
function loadCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || '{}');
    for (const [id, units] of Object.entries(raw)) {
      const n = Number(units);
      if (/^\d+$/.test(id) && Number.isInteger(n) && n >= 1 && n <= MAX_UNITS) state.cart.set(Number(id), n);
    }
  } catch {
    localStorage.removeItem(CART_KEY);
  }
}
function saveCart() {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(Object.fromEntries(state.cart)));
  } catch {
    /* storage full or blocked: cart still works for this visit */
  }
}

function savedOrders() {
  try {
    const list = JSON.parse(localStorage.getItem(ORDERS_KEY) || '[]');
    return Array.isArray(list) ? list.filter((o) => typeof o?.token === 'string') : [];
  } catch {
    return [];
  }
}
function rememberOrder(order, token) {
  const list = savedOrders().filter((o) => o.token !== token);
  list.unshift({ token, orderNumber: order.orderNumber, createdAt: order.createdAt });
  localStorage.setItem(ORDERS_KEY, JSON.stringify(list.slice(0, 5)));
}

// ---------------- Cart operations ----------------
function setUnits(productId, units) {
  const product = state.byId.get(productId);
  if (units <= 0) state.cart.delete(productId);
  else if (product && (product.isAvailable || state.cart.has(productId))) state.cart.set(productId, Math.min(units, MAX_UNITS));
  state.idempotencyKey = null; // cart changed: this is a new checkout attempt
  saveCart();
  updateCard(productId);
  renderCart();
}

function addToCart(productId) {
  const product = state.byId.get(productId);
  if (!product?.isAvailable) {
    toast(`${product?.name || 'This item'} is sold out today.`, 'error');
    return;
  }
  setUnits(productId, (state.cart.get(productId) || 0) + 1);
  const btn = $('#cart-open');
  btn.classList.remove('bump');
  void btn.offsetWidth; // restart the animation
  btn.classList.add('bump');
}

function cartLines() {
  const lines = [];
  for (const [productId, units] of state.cart) {
    const product = state.byId.get(productId);
    if (!product) continue;
    lines.push({ product, units, kg: units / 2, lineTotal: (product.pricePerKg * units) / 2 });
  }
  return lines;
}

function totals() {
  const lines = cartLines();
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const deliveryFee = lines.length ? state.config.deliveryFee : 0;
  return { lines, subtotal, deliveryFee, total: subtotal + deliveryFee, units: lines.reduce((s, l) => s + l.units, 0) };
}

// ---------------- Catalogue ----------------
function stepper(productId, units, { small = false, context = 'card' } = {}) {
  const product = state.byId.get(productId);
  const atMin = units <= 1;
  const minusLabel = atMin && context === 'card' ? `Remove ${product.name} from cart` : `Remove 0.5 kg of ${product.name}`;
  return el(
    'div',
    { class: `stepper${small ? ' stepper--sm' : ''}`, role: 'group', 'aria-label': `Quantity of ${product.name}` },
    el('button', {
      type: 'button',
      'aria-label': minusLabel,
      disabled: context === 'cart' && atMin,
      onclick: () => setUnits(productId, units - 1),
      dataset: { step: 'minus' },
      text: '−',
    }),
    el('output', { 'aria-live': 'polite' }, formatKg(units / 2)),
    el('button', {
      type: 'button',
      'aria-label': `Add 0.5 kg of ${product.name}`,
      disabled: units >= MAX_UNITS || !product.isAvailable,
      onclick: () => setUnits(productId, units + 1),
      dataset: { step: 'plus' },
      text: '+',
    }),
  );
}

function productImage(product, className = '') {
  if (!product.imageUrl) return el('div', { class: 'product__placeholder', 'aria-hidden': 'true' }, product.name);
  return el('img', { src: product.imageUrl, alt: '', loading: 'lazy', decoding: 'async', width: 600, height: 450, class: className });
}

function buildCard(product) {
  const action = el('div', { class: 'product__action' });
  const line = el('p', { class: 'product__line', 'aria-live': 'polite' });
  const root = el(
    'li',
    { class: `product${product.isAvailable ? '' : ' is-soldout'}` },
    el(
      'div',
      { class: 'product__media' },
      productImage(product),
      el('span', { class: 'price-tag' }, formatINR(product.pricePerKg), el('small', {}, '/kg')),
      product.isAvailable ? null : el('span', { class: 'soldout-label' }, 'Sold out today'),
    ),
    el(
      'div',
      { class: 'product__body' },
      el('h3', { class: 'product__name' }, product.name),
      product.description ? el('p', { class: 'product__desc' }, product.description) : null,
      el('p', { class: 'product__avail' }, product.isAvailable ? 'Available today' : 'Not available today'),
      action,
      line,
    ),
  );
  state.cards.set(product.id, { root, action, line });
  updateCard(product.id);
  return root;
}

function updateCard(productId) {
  const card = state.cards.get(productId);
  const product = state.byId.get(productId);
  if (!card || !product) return;
  const units = state.cart.get(productId) || 0;
  const hadFocus = card.action.contains(document.activeElement) ? document.activeElement.dataset.step || 'add' : null;

  if (!product.isAvailable) {
    card.action.replaceChildren(el('button', { type: 'button', class: 'btn btn--outline btn--block', disabled: true }, 'Sold out today'));
  } else if (units === 0) {
    card.action.replaceChildren(
      el('button', {
        type: 'button',
        class: 'btn btn--primary btn--block',
        onclick: () => addToCart(productId),
        'aria-label': `Add 0.5 kg of ${product.name} to cart`,
        dataset: { step: 'add' },
        text: 'Add 0.5 kg',
      }),
    );
  } else {
    card.action.replaceChildren(stepper(productId, units));
  }
  card.line.textContent = units ? `${formatKg(units / 2)} in cart, ${formatINR((product.pricePerKg * units) / 2)}` : '';

  // Keep keyboard focus on the matching control after re-rendering.
  if (hadFocus) {
    // querySelector returns document order for selector lists, so try each preference in turn.
    const target = [`[data-step="${hadFocus}"]:not(:disabled)`, '[data-step="plus"]:not(:disabled)', '[data-step="add"]', 'button:not(:disabled)']
      .map((selector) => card.action.querySelector(selector))
      .find(Boolean);
    target?.focus();
  }
}

function renderChips() {
  const categories = ['All', ...new Set(state.products.map((p) => p.category))];
  if (!categories.includes(state.category)) state.category = 'All';
  $('#category-chips').replaceChildren(
    ...categories.map((c) =>
      el('button', {
        type: 'button',
        class: 'chip',
        'aria-pressed': String(c === state.category),
        onclick: () => {
          state.category = c;
          renderChips();
          renderGrid();
        },
        text: c,
      }),
    ),
  );
}

function renderGrid() {
  state.cards.clear();
  const visible = state.products.filter((p) => state.category === 'All' || p.category === state.category);
  // Available products first, then sold out.
  visible.sort((a, b) => Number(b.isAvailable) - Number(a.isAvailable));
  $('#product-grid').replaceChildren(...visible.map(buildCard));
  const status = $('#product-status');
  if (!state.products.length) status.replaceChildren(el('p', {}, 'The counter is being set up. Please check back soon.'));
  else status.replaceChildren();
}

async function loadProducts({ quiet = false } = {}) {
  const status = $('#product-status');
  if (!quiet && !state.loaded) status.replaceChildren(el('p', {}, 'Loading today\'s cuts…'));
  try {
    const products = await api('/api/products');
    const changed = JSON.stringify(products) !== JSON.stringify(state.products);
    state.products = products;
    state.byId = new Map(products.map((p) => [p.id, p]));
    // Drop cart lines for products that no longer exist.
    let cartChanged = false;
    for (const id of [...state.cart.keys()]) {
      if (!state.byId.has(id)) {
        state.cart.delete(id);
        cartChanged = true;
      }
    }
    if (cartChanged) saveCart();
    state.loaded = true;
    if (changed || cartChanged) {
      renderChips();
      renderGrid();
      renderCart();
    }
  } catch (err) {
    if (quiet && state.loaded) return;
    status.replaceChildren(
      el('p', {}, err.message || 'Could not load products.'),
      el('button', { type: 'button', class: 'btn btn--dark', onclick: () => loadProducts(), text: 'Try again' }),
    );
  }
}

// ---------------- Cart drawer ----------------
function renderCart() {
  const { lines, subtotal, deliveryFee, total, units } = totals();
  $('#cart-count').textContent = String(lines.length);
  $('#cart-open').setAttribute('aria-label', `Open cart, ${lines.length} item${lines.length === 1 ? '' : 's'}`);
  $('#cart-subtotal').textContent = formatINR(subtotal);
  $('#cart-delivery').textContent = deliveryFee ? formatINR(deliveryFee) : 'Free';
  $('#cart-total').textContent = formatINR(total);
  const empty = units === 0;
  $('#cart-empty').hidden = !empty;
  $('#cart-foot').hidden = empty && $('#checkout-form').hidden;
  const hasSoldOut = lines.some((l) => !l.product.isAvailable);
  $('#cart-checkout').disabled = empty || hasSoldOut;

  $('#cart-lines').replaceChildren(
    ...lines.map(({ product, units: u, lineTotal }) =>
      el(
        'li',
        { class: `cart-line${product.isAvailable ? '' : ' is-soldout'}` },
        product.imageUrl
          ? el('img', { class: 'cart-line__img', src: product.imageUrl, alt: '', width: 64, height: 64, loading: 'lazy' })
          : el('div', { class: 'cart-line__img', 'aria-hidden': 'true' }),
        el(
          'div',
          {},
          el('div', { class: 'cart-line__top' }, el('span', { class: 'cart-line__name' }, product.name), el('span', { class: 'cart-line__total' }, formatINR(lineTotal))),
          el('p', { class: 'cart-line__unit' }, `${formatINR(product.pricePerKg)} per kg`),
          product.isAvailable ? null : el('p', { class: 'cart-line__warn' }, 'Sold out today. Remove it to check out.'),
          el(
            'div',
            { class: 'cart-line__controls' },
            stepper(product.id, u, { small: true, context: 'cart' }),
            el('button', { type: 'button', class: 'link-btn', onclick: () => setUnits(product.id, 0), 'aria-label': `Remove ${product.name}`, text: 'Remove' }),
          ),
        ),
      ),
    ),
  );
  if (empty && !$('#checkout-form').hidden) showCartStep();
}

let lastFocus = null;
function trapFocus(event) {
  const drawer = $('#cart-drawer');
  if (event.key === 'Escape') {
    closeCart();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = [...drawer.querySelectorAll('button, [href], input, textarea, select')].filter(
    (n) => !n.disabled && n.offsetParent !== null,
  );
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    last.focus();
    event.preventDefault();
  } else if (!event.shiftKey && document.activeElement === last) {
    first.focus();
    event.preventDefault();
  }
}

function openCart() {
  lastFocus = document.activeElement;
  $('#cart-backdrop').hidden = false;
  $('#cart-drawer').hidden = false;
  $('#cart-open').setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
  document.addEventListener('keydown', trapFocus);
  renderCart();
  $('#cart-close').focus();
  loadProducts({ quiet: true }); // re-check stock whenever the cart opens
}

function closeCart() {
  $('#cart-backdrop').hidden = true;
  $('#cart-drawer').hidden = true;
  $('#cart-open').setAttribute('aria-expanded', 'false');
  document.body.style.overflow = '';
  document.removeEventListener('keydown', trapFocus);
  showCartStep();
  if (lastFocus?.isConnected) lastFocus.focus();
}

function showCartStep() {
  $('#cart-step').hidden = false;
  $('#checkout-form').hidden = true;
  $('#cart-checkout').hidden = false;
  $('#place-order').hidden = true;
  $('#cart-title').textContent = 'Your cart';
}

function showCheckoutStep() {
  $('#cart-step').hidden = true;
  $('#checkout-form').hidden = false;
  $('#cart-checkout').hidden = true;
  $('#place-order').hidden = false;
  $('#cart-title').textContent = 'Checkout';
  $('#checkout-alert').hidden = true;
  $('#c-name').focus();
}

// ---------------- Checkout ----------------
function readForm() {
  const form = $('#checkout-form');
  const data = new FormData(form);
  return {
    customerName: String(data.get('customerName') || '').trim(),
    phone: String(data.get('phone') || '').trim(),
    address: String(data.get('address') || '').trim(),
    landmark: String(data.get('landmark') || '').trim(),
    pincode: String(data.get('pincode') || '').trim(),
    notes: String(data.get('notes') || '').trim(),
    paymentMethod: String(data.get('paymentMethod') || ''),
  };
}

/** Mirrors the server rules so customers get instant feedback; the server re-checks everything. */
function validateForm(v) {
  const errors = {};
  if (v.customerName.length < 2) errors.customerName = 'Enter your name.';
  else if (v.customerName.length > 80) errors.customerName = 'Name must be at most 80 characters.';
  if (!/^(?:\+91|91|0)?[6-9]\d{9}$/.test(v.phone.replace(/[\s-]/g, ''))) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  if (v.address.length < 10) errors.address = 'Enter your full address (at least 10 characters).';
  else if (v.address.length > 300) errors.address = 'Address must be at most 300 characters.';
  if (v.landmark.length > 100) errors.landmark = 'Landmark must be at most 100 characters.';
  if (v.pincode && !/^[1-9]\d{5}$/.test(v.pincode)) errors.pincode = 'PIN code must be 6 digits.';
  if (v.notes.length > 200) errors.notes = 'Note must be at most 200 characters.';
  if (!['cod', 'upi_on_delivery'].includes(v.paymentMethod)) errors.paymentMethod = 'Choose a payment method.';
  return errors;
}

async function submitOrder(event) {
  event.preventDefault();
  const form = $('#checkout-form');
  const alertBox = $('#checkout-alert');
  alertBox.hidden = true;
  const values = readForm();
  const errors = validateForm(values);
  const first = showFieldErrors(form, errors, 'c-');
  if (first) {
    first.focus();
    return;
  }
  const { lines } = totals();
  if (!lines.length) return showCartStep();

  // One key per checkout attempt: retries after a dropped connection reuse it,
  // so the server returns the same order instead of creating a duplicate.
  if (!state.idempotencyKey) state.idempotencyKey = uuid();
  const body = { ...values, items: lines.map((l) => ({ productId: l.product.id, quantityKg: l.kg })) };

  await withBusy($('#place-order'), async () => {
    try {
      const result = await api('/api/orders', {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': state.idempotencyKey },
        retries: 2,
      });
      rememberOrder(result.order, result.trackingToken);
      sessionStorage.setItem(JUST_PLACED_KEY, result.trackingToken);
      state.cart.clear();
      state.idempotencyKey = null;
      saveCart();
      form.reset();
      closeCart();
      renderCart();
      for (const id of state.cards.keys()) updateCard(id);
      location.hash = `#track/${result.trackingToken}`;
    } catch (err) {
      if (!(err instanceof ApiError) || err.isNetwork || err.status >= 500) {
        alertBox.textContent = `${err.message} Your order was not confirmed yet. Tap "Place order" again; you will not be charged twice.`;
      } else {
        state.idempotencyKey = null; // definitive rejection: the next try is a new attempt
        if (err.code === 'PRODUCT_UNAVAILABLE' || err.details?.missingProductIds) {
          await loadProducts({ quiet: true });
          showCartStep();
          toast(err.message, 'error', 6000);
          return;
        }
        if (err.code === 'VALIDATION_ERROR' && err.details) showFieldErrors(form, err.details, 'c-')?.focus();
        alertBox.textContent = err.message;
      }
      alertBox.hidden = false;
      alertBox.scrollIntoView({ block: 'nearest' });
    }
  });
}

// ---------------- Active order banner ----------------
async function renderActiveOrderBanner() {
  const host = $('#active-order-banner');
  const latest = savedOrders()[0];
  if (!latest) {
    host.hidden = true;
    return;
  }
  try {
    const order = await api(`/api/orders/${encodeURIComponent(latest.token)}`, { retries: 0 });
    if (order.isClosed) {
      host.hidden = true;
      return;
    }
    host.replaceChildren(
      el(
        'div',
        { class: 'order-banner' },
        el('span', {}, `Order ${order.orderNumber} is in progress.`),
        el('a', { href: `#track/${latest.token}` }, 'Track your order'),
      ),
    );
    host.hidden = false;
  } catch {
    host.hidden = true;
  }
}

// ---------------- Lifecycle ----------------
function onVisibility() {
  if (!document.hidden) loadProducts({ quiet: true });
}

/** One-time setup: DOM listeners for the static storefront markup, cart and shop config. */
async function initStore() {
  loadCart();
  $('#cart-open').addEventListener('click', openCart);
  $('#cart-close').addEventListener('click', closeCart);
  $('#cart-backdrop').addEventListener('click', closeCart);
  $('#cart-browse').addEventListener('click', () => {
    closeCart();
    $('#menu').scrollIntoView();
  });
  $('#cart-checkout').addEventListener('click', showCheckoutStep);
  $('#checkout-back').addEventListener('click', showCartStep);
  $('#checkout-form').addEventListener('submit', submitOrder);
  $('#checkout-form').addEventListener('input', () => {
    state.idempotencyKey = null; // details changed: treat as a new attempt
  });
  $('#hero-shop').addEventListener('click', () => $('#menu').scrollIntoView());
  const heroImg = $('#hero-img');
  const markNoImage = () => heroImg.parentElement.classList.add('no-image');
  heroImg.addEventListener('error', markNoImage);
  if (heroImg.complete && heroImg.naturalWidth === 0) markNoImage();
  try {
    state.config = await api('/api/config');
  } catch {
    /* defaults are fine */
  }
  if (state.config.shopPhone) {
    $('#footer-phone').replaceChildren('Questions or changes to an order? Call ', el('a', { href: telHref(state.config.shopPhone) }, state.config.shopPhone));
  }
}

export async function startStore() {
  if (!started) {
    started = true;
    await initStore();
  }
  document.addEventListener('visibilitychange', onVisibility);
  // Stock can change during the day: refresh the counter every minute.
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => !document.hidden && loadProducts({ quiet: true }), 60000);
  renderCart();
  renderActiveOrderBanner();
  await loadProducts();
}

export function stopStore() {
  clearInterval(refreshTimer);
  document.removeEventListener('visibilitychange', onVisibility);
  if (!$('#cart-drawer').hidden) closeCart();
}

export function getShopPhone() {
  return state.config.shopPhone;
}
