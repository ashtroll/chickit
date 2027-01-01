// Customer storefront: catalogue, cart drawer and checkout.
import { takePayment } from './pay.js';
import { pickLocation } from './mappin.js';
import { insideAny } from './geo.js';
import { el, $, api, ApiError, formatINR, formatKg, uuid, toast, withBusy, showFieldErrors, expectPayment, openThankYou, telHref, whatsappHref, orderSummary } from './lib.js';

const CART_KEY = 'chickit.cart.v2'; // productId -> grams
const OLD_CART_KEY = 'chickit.cart.v1'; // productId -> half-kg units, from before 250 g packs
const ORDERS_KEY = 'chickit.orders.v1';
const CHANGE_PAYMENT_KEY = 'chickit.changePayment'; // order page -> counter: { token, items: { productId: grams }, payOnDelivery }
const VERIFIED_KEY = 'chickit.phoneVerification';
const LAST_ORDER_KEY = 'chickit.lastOrder.v2'; // productId -> grams of the last order placed here
const DETAILS_KEY = 'chickit.details.v1'; // delivery details, only if the customer chose to save them
const STEP = 250; // grams; every weight is a multiple of this
const WEIGHTS = [250, 500, 750, 1000]; // the set-price packs shown on each card
const DEFAULT_PICK = 500;
const maxGrams = () => (state.config.maxOrderKg || 10) * 1000; // same limit as the server; above it, a bulk order
const validGrams = (g) => Number.isInteger(g) && g >= STEP && g % STEP === 0 && g <= 20000;

/**
 * Same rule as the server (src/lib/pricing.js): up to 1 kg each pack has its
 * own price set by the shop; above 1 kg the price rises at the 1 kg rate.
 */
function priceFor(product, grams) {
  if (grams <= 1000 && product.prices?.[grams]) return product.prices[grams];
  return (product.pricePerKg * grams) / 1000;
}

const state = {
  products: [],
  byId: new Map(),
  category: 'All',
  cart: new Map(), // productId -> grams
  pick: new Map(), // productId -> grams chosen on the card before adding
  config: { deliveryFee: 0, shopPhone: '', bulkOrderPhone: '', maxOrderKg: 10, otpRequired: false, paymentMethods: ['online'] },
  otp: null, // { phone, challengeId, resendAfter } while a code is pending
  loaded: false,
  idempotencyKey: null,
  cards: new Map(), // productId -> { root, action, line }
  location: null, // { lat, lng, accuracy } once the customer shares an exact pin
  clockOffset: 0, // server time minus this phone's time, so a wrong phone clock can't open the shop
};

let refreshTimer = null;
let hoursTimer = null;
let started = false;

// ---------------- Cart persistence ----------------
function loadCart() {
  try {
    let raw = JSON.parse(localStorage.getItem(CART_KEY) || 'null');
    if (!raw) {
      // A cart saved before 250 g packs counted half-kilos: carry it over once.
      const old = JSON.parse(localStorage.getItem(OLD_CART_KEY) || '{}');
      raw = Object.fromEntries(Object.entries(old).map(([id, units]) => [id, Number(units) * 500]));
      localStorage.removeItem(OLD_CART_KEY);
    }
    for (const [id, grams] of Object.entries(raw)) {
      const g = Number(grams);
      if (/^\d+$/.test(id) && validGrams(g)) state.cart.set(Number(id), g);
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
function forgetOrder(token) {
  try {
    localStorage.setItem(ORDERS_KEY, JSON.stringify(savedOrders().filter((o) => o.token !== token)));
  } catch {
    /* storage blocked */
  }
}

// ---------------- Cart operations ----------------
const cartGrams = () => [...state.cart.values()].reduce((sum, g) => sum + g, 0);
/** Grams this product can still go up to without the whole cart passing the online limit. */
const roomFor = (productId) => maxGrams() - (cartGrams() - (state.cart.get(productId) || 0));

function setGrams(productId, grams) {
  const product = state.byId.get(productId);
  if (grams <= 0) state.cart.delete(productId);
  else if (product && (product.isAvailable || state.cart.has(productId))) {
    const room = roomFor(productId);
    if (grams > room) {
      grams = Math.floor(room / STEP) * STEP;
      toast(`Online orders are up to ${formatKg(maxGrams() / 1000)}. For more, ask for a bulk order.`, 'error', 6000);
    }
    if (grams >= STEP) state.cart.set(productId, grams);
    else if (!state.cart.has(productId)) return;
  }
  state.idempotencyKey = null; // cart changed: this is a new checkout attempt
  saveCart();
  updateCard(productId);
  renderCart();
}

function addToCart(productId, grams = STEP) {
  const product = state.byId.get(productId);
  if (!product?.isAvailable) {
    toast(`${product?.name || 'This item'} is sold out today.`, 'error');
    return;
  }
  setGrams(productId, (state.cart.get(productId) || 0) + grams);
  const btn = $('#cart-open');
  btn.classList.remove('bump');
  void btn.offsetWidth; // restart the animation
  btn.classList.add('bump');
}

function cartLines() {
  const lines = [];
  for (const [productId, grams] of state.cart) {
    const product = state.byId.get(productId);
    if (!product) continue;
    lines.push({ product, grams, kg: grams / 1000, lineTotal: priceFor(product, grams) });
  }
  return lines;
}

function totals() {
  const lines = cartLines();
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const deliveryFee = lines.length ? state.config.deliveryFee : 0;
  return { lines, subtotal, deliveryFee, total: subtotal + deliveryFee, grams: lines.reduce((s, l) => s + l.grams, 0) };
}

// ---------------- Catalogue ----------------
function stepper(productId, grams, { small = false, context = 'card' } = {}) {
  const product = state.byId.get(productId);
  const atMin = grams <= STEP;
  const minusLabel = atMin && context === 'card' ? `Remove ${product.name} from cart` : `Remove 250 g of ${product.name}`;
  return el(
    'div',
    { class: `stepper${small ? ' stepper--sm' : ''}`, role: 'group', 'aria-label': `Quantity of ${product.name}` },
    el('button', {
      type: 'button',
      'aria-label': minusLabel,
      disabled: context === 'cart' && atMin,
      onclick: () => setGrams(productId, grams - STEP),
      dataset: { step: 'minus' },
      text: '−',
    }),
    el('output', { 'aria-live': 'polite' }, formatKg(grams / 1000)),
    el('button', {
      type: 'button',
      'aria-label': `Add 250 g of ${product.name}`,
      disabled: grams + STEP > roomFor(productId) || !product.isAvailable,
      onclick: () => setGrams(productId, grams + STEP),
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
  const price = el('p', { class: 'product__price', 'aria-live': 'polite' });
  const root = el(
    'li',
    { class: `product${product.isAvailable ? '' : ' is-soldout'}` },
    el(
      'div',
      { class: 'product__media' },
      productImage(product),
      product.isAvailable ? null : el('span', { class: 'soldout-label' }, 'Sold out'),
    ),
    el(
      'div',
      { class: 'product__body' },
      el(
        'div',
        { class: 'product__top' },
        el('h3', { class: 'product__name' }, product.name),
        price,
      ),
      product.description ? el('p', { class: 'product__desc' }, product.description) : null,
      action,
      line,
    ),
  );
  state.cards.set(product.id, { root, action, line, price });
  updateCard(product.id);
  return root;
}

function updateCard(productId) {
  const card = state.cards.get(productId);
  const product = state.byId.get(productId);
  if (!card || !product) return;
  const grams = state.cart.get(productId) || 0;
  const pick = state.pick.get(productId) || DEFAULT_PICK;
  const hadFocus = card.action.contains(document.activeElement) ? document.activeElement.dataset.step || 'add' : null;

  // The price follows the weight: the pack chosen on the card, or what is in the cart.
  const shown = grams || pick;
  card.price.replaceChildren(formatINR(priceFor(product, shown)), el('small', {}, ` for ${formatKg(shown / 1000)}`));

  if (!product.isAvailable) {
    card.action.replaceChildren(el('p', { class: 'product__line' }, 'Sold out today. Back soon.'));
  } else if (grams === 0) {
    // Choose a pack (each shows its price), then add it; the stepper takes over once it is in the cart.
    card.action.replaceChildren(
      el(
        'div',
        { class: 'weights', role: 'group', 'aria-label': `Choose a weight of ${product.name}` },
        WEIGHTS.map((g) =>
          el(
            'button',
            {
              type: 'button',
              'aria-pressed': String(g === pick),
              onclick: () => {
                state.pick.set(productId, g);
                updateCard(productId);
              },
              'aria-label': `${formatKg(g / 1000)}, ${formatINR(priceFor(product, g))}`,
              dataset: { step: `w-${g}` },
            },
            el('span', { class: 'weights__kg' }, formatKg(g / 1000)),
            el('span', { class: 'weights__price' }, formatINR(priceFor(product, g))),
          ),
        ),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn--primary btn--block product__add',
        onclick: () => addToCart(productId, pick),
        dataset: { step: 'add' },
        text: `Add ${formatKg(pick / 1000)}`,
      }),
    );
  } else {
    card.action.replaceChildren(stepper(productId, grams));
  }
  card.line.textContent = grams ? `${formatKg(grams / 1000)} in cart.${grams >= 1000 ? ` ${formatINR(product.pricePerKg)}/kg above 1 kg.` : ''}` : '';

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
  // The first rows are on screen at load: fetch their photos straight away.
  for (const img of [...document.querySelectorAll('#product-grid img')].slice(0, 3)) img.loading = 'eager';
  const status = $('#product-status');
  if (!state.products.length) status.replaceChildren(el('p', {}, 'The counter is being set up. Please check back soon.'));
  else status.replaceChildren();
  const available = state.products.filter((p) => p.isAvailable).length;
  $('#menu-count').textContent = state.products.length ? `${available} of ${state.products.length} cuts in stock` : '';
  renderReorder();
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

// ---------------- The scale ----------------
/** Same text with every digit as an unlit "8", drawn behind the real readout. */
const ghost = (text) => text.replace(/\d/g, '8');
let lastScale = '';
function setReadout(node, text) {
  if (node.textContent === text) return;
  node.textContent = text;
  node.dataset.ghost = ghost(text);
  node.classList.remove('is-tick');
  void node.offsetWidth; // restart the flash
  node.classList.add('is-tick');
}
function renderScale(kg, total) {
  const bar = $('#scale');
  const show = kg > 0;
  const wasHidden = bar.hidden;
  bar.hidden = !show;
  $('#view-store').classList.toggle('has-scale', show);
  if (!show) return;
  if (wasHidden) {
    bar.classList.remove('is-arriving');
    void bar.offsetWidth;
    bar.classList.add('is-arriving');
  }
  const weight = `${kg.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kg`;
  const amount = formatINR(total);
  if (weight + amount === lastScale) return;
  lastScale = weight + amount;
  setReadout($('#scale-weight'), weight);
  setReadout($('#scale-total'), amount);
  $('#scale-open').setAttribute('aria-label', `Cart: ${weight}, ${amount}. Open cart`);
}

// ---------------- Order again ----------------
function lastOrderGrams() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_ORDER_KEY) || '{}');
    return Object.entries(raw)
      .map(([id, g]) => [Number(id), Number(g)])
      .filter(([id, g]) => Number.isInteger(id) && validGrams(g));
  } catch {
    return [];
  }
}
function renderReorder() {
  const host = $('#reorder');
  // Only items still on the counter today, and only when the cart is empty.
  const lines = lastOrderGrams().filter(([id]) => state.byId.get(id)?.isAvailable);
  if (!lines.length || state.cart.size) {
    host.hidden = true;
    return;
  }
  const summary = lines.map(([id, g]) => `${state.byId.get(id).name} ${formatKg(g / 1000)}`).join(', ');
  host.className = 'reorder';
  host.replaceChildren(
    el('p', { class: 'reorder__title' }, 'Order again'),
    el('p', { class: 'reorder__items' }, summary),
    el('button', {
      type: 'button',
      class: 'btn btn--primary btn--sm',
      text: 'Add to cart',
      onclick: () => {
        for (const [id, g] of lines) setGrams(id, g);
        renderReorder();
        toast('Your last order is in the cart.', 'success');
      },
    }),
  );
  host.hidden = false;
}

// ---------------- Saved delivery details ----------------
const SAVED_FIELDS = ['customerName', 'phone', 'address', 'landmark', 'pincode'];
function restoreDetails() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(DETAILS_KEY) || 'null');
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') return;
  const form = $('#checkout-form');
  for (const name of SAVED_FIELDS) {
    if (typeof saved[name] === 'string' && !form.elements[name].value) form.elements[name].value = saved[name].slice(0, 300);
  }
  if (saved.landmark || saved.pincode) $('#more-fields').open = true;
}
function storeDetails(values) {
  try {
    if ($('#c-remember').checked) {
      localStorage.setItem(DETAILS_KEY, JSON.stringify(Object.fromEntries(SAVED_FIELDS.map((k) => [k, values[k]]))));
    } else {
      localStorage.removeItem(DETAILS_KEY);
    }
  } catch {
    /* storage blocked: nothing to remember */
  }
}

// ---------------- Cart drawer ----------------
function renderCart() {
  const { lines, subtotal, deliveryFee, total, grams } = totals();
  $('#cart-count').textContent = String(lines.length);
  $('#cart-open').setAttribute('aria-label', `Open cart, ${lines.length} item${lines.length === 1 ? '' : 's'}`);
  $('#cart-subtotal').textContent = formatINR(subtotal);
  $('#cart-delivery').textContent = deliveryFee ? formatINR(deliveryFee) : 'Free';
  $('#cart-total').textContent = formatINR(total);
  applyPayLimit(total);
  const empty = grams === 0;
  renderScale(grams / 1000, total);
  renderBulkNote($('#cart-bulk'), grams >= maxGrams());
  if (state.loaded) renderReorder();
  const onlineOnly = state.config.paymentMethods.length === 1 && state.config.paymentMethods[0] === 'online';
  $('#place-order').textContent = onlineOnly && total ? `Pay ${formatINR(total)}` : 'Place order';
  $('#cart-empty').hidden = !empty;
  $('#cart-foot').hidden = empty && $('#checkout-form').hidden;
  const hasSoldOut = lines.some((l) => !l.product.isAvailable);
  const closed = !ordersOpenNow();
  $('#cart-checkout').disabled = empty || hasSoldOut || closed;
  $('#cart-closed').hidden = !closed || empty;
  if (closed) $('#cart-closed').textContent = closedText();

  $('#cart-lines').replaceChildren(
    ...lines.map(({ product, grams: g, lineTotal }) =>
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
          el('p', { class: 'cart-line__unit' }, g <= 1000 ? `${formatKg(g / 1000)} pack price` : `${formatINR(product.pricePerKg)} per kg`),
          product.isAvailable ? null : el('p', { class: 'cart-line__warn' }, 'Sold out today. Remove it to check out.'),
          el(
            'div',
            { class: 'cart-line__controls' },
            stepper(product.id, g, { small: true, context: 'cart' }),
            el('button', { type: 'button', class: 'link-btn', onclick: () => setGrams(product.id, 0), 'aria-label': `Remove ${product.name}`, text: 'Remove' }),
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
  // The map window sits above the drawer and handles its own keys (Escape closes only the map).
  if ($('#map-dialog').open) return;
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
  $('#cart-notice').hidden = true;
  showCartStep();
  if (lastFocus?.isConnected) lastFocus.focus();
}

function showCartStep() {
  $('#cart-step').hidden = false;
  $('#checkout-form').hidden = true;
  $('#cart-checkout').hidden = false;
  $('#place-order').hidden = true;
  $('#cart-title').textContent = 'Your cart';
  $('#cart-drawer').classList.remove('is-checkout');
}

function showCheckoutStep() {
  $('#cart-step').hidden = true;
  $('#checkout-form').hidden = false;
  $('#cart-checkout').hidden = true;
  $('#place-order').hidden = false;
  $('#cart-title').textContent = 'Checkout';
  $('#cart-drawer').classList.add('is-checkout');
  $('#cart-notice').hidden = true;
  $('#checkout-alert').hidden = true;
  const form = $('#checkout-form');
  const firstEmpty = ['customerName', 'phone', 'address'].map((n) => form.elements[n]).find((f) => !f.value.trim());
  (firstEmpty || $('#place-order')).focus();
}

// ---------------- Checkout ----------------
// Delivery zones: the shop draws them on the map and the door pin decides which
// one an order belongs to. With no zones, the pin stays optional.
const zonesInUse = () => (state.config.deliveryArea || []).length > 0;
const delivers = (location) => insideAny(location, state.config.deliveryArea || []);
const notServedMessage = () =>
  `Sorry, we don't deliver to this spot yet.${state.config.shopPhone ? ` Call ${state.config.shopPhone} to check.` : ''}`;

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
    marketingConsent: $('#c-marketing').checked,
    location: state.location,
  };
}

// ---------------- Exact location (map pin for the rider) ----------------
const LOCATE_HINT = 'Optional. The rider gets directions to your exact door. Used only for this delivery.';
const LOCATE_NEEDED = 'Needed to check we deliver to you. The rider gets directions to your exact door. Used only for this delivery.';

function renderLocate() {
  const box = $('#locate');
  const loc = state.location;
  box.classList.toggle('is-set', Boolean(loc));
  $('#locate-btn').textContent = loc ? 'Move the pin' : 'Pin your door on the map';
  const row = box.querySelector('.locate__row');
  // replaceChildren would print a null as the text "null": add the Remove link only when there is a pin.
  const remove = loc
    ? el('button', {
        type: 'button',
        class: 'link-btn',
        text: 'Remove',
        onclick: () => setLocation(null, zonesInUse() ? 'Pin removed. Pin your door again to place the order.' : 'Pin removed. The rider will use your address.'),
      })
    : null;
  row.replaceChildren(...[$('#locate-btn'), remove].filter(Boolean));
  const outside = loc && zonesInUse() && !delivers(loc);
  box.classList.toggle('is-outside', Boolean(outside));
  $('#c-location-error').textContent = outside ? notServedMessage() : '';
  $('#locate-btn').setAttribute('aria-describedby', 'locate-status c-location-error');
  if (outside) $('#locate-status').textContent = 'Pin set. Move it if this is not your door.';
  else if (loc) $('#locate-status').textContent = zonesInUse() ? 'We deliver here. The rider gets directions to this exact spot.' : 'Pin set on your door. The rider gets directions to this exact spot.';
  else $('#locate-status').textContent = zonesInUse() ? LOCATE_NEEDED : LOCATE_HINT;
}

function setLocation(location, message) {
  state.location = location;
  state.idempotencyKey = null; // details changed: a new checkout attempt
  renderLocate();
  if (message) $('#locate-status').textContent = message;
}

async function pinOnMap() {
  const picked = await pickLocation({
    current: state.location,
    areaCenter: state.config?.mapCenter || null,
    provider: state.config?.mapProvider || 'osm',
    serviceArea: state.config?.deliveryArea || [],
  });
  if (picked) setLocation(picked);
  $('#locate-btn').focus(); // the row was redrawn: keep keyboard users where they were
}

/** Mirrors the server rules so customers get instant feedback; the server re-checks everything. */
function validateForm(v) {
  const errors = {};
  if (v.customerName.length < 2) errors.customerName = 'Enter your name.';
  else if (v.customerName.length > 80) errors.customerName = 'Name must be at most 80 characters.';
  if (!/^(?:\+91|91|0)?[6-9]\d{9}$/.test(v.phone.replace(/[\s-]/g, ''))) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  if (v.address.length < 10) errors.address = 'Enter your full address (at least 10 characters).';
  else if (v.address.length > 300) errors.address = 'Address must be at most 300 characters.';
  if (zonesInUse()) {
    if (!v.location) errors.location = 'Pin your door on the map so we can check we deliver to you.';
    else if (!delivers(v.location)) errors.location = notServedMessage();
  }
  if (v.landmark.length > 100) errors.landmark = 'Landmark must be at most 100 characters.';
  if (v.pincode && !/^[1-9]\d{5}$/.test(v.pincode)) errors.pincode = 'PIN code must be 6 digits.';
  if (v.notes.length > 300) errors.notes = 'Special instructions must be at most 300 characters.';
  if (!state.config.paymentMethods.includes(v.paymentMethod)) errors.paymentMethod = 'Choose a payment method.';
  return errors;
}

// ---------------- Phone verification (OTP) ----------------
/** Same rule as the server: the 10-digit number without +91, 91 or 0. */
function normalizePhone(value) {
  const match = /^(?:\+91|91|0)?([6-9]\d{9})$/.exec(String(value).replace(/[\s-]/g, ''));
  return match ? match[1] : null;
}

/** A verification lasts 30 minutes, so a second order soon after needs no new code. */
function verifiedTokenFor(phone) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(VERIFIED_KEY) || 'null');
    if (saved && saved.phone === phone && saved.expiresAt > Date.now() + 60000) return saved.token;
  } catch {
    /* ignore */
  }
  return null;
}

let resendTimer = null;
function setPlaceLabel() {
  $('#place-order').textContent = $('#otp-box').hidden ? 'Place order' : 'Verify and place order';
}

function showOtpError(message) {
  $('#c-otp-error').textContent = message;
  $('#c-otp').setAttribute('aria-invalid', message ? 'true' : 'false');
}

function tickResend() {
  const button = $('#otp-resend');
  const wait = state.otp ? Math.ceil((state.otp.resendAfter - Date.now()) / 1000) : 0;
  button.disabled = wait > 0;
  button.textContent = wait > 0 ? `Send a new code (${wait} s)` : 'Send a new code';
  if (wait <= 0) {
    clearInterval(resendTimer);
    resendTimer = null;
  }
}

function resetOtp() {
  state.otp = null;
  clearInterval(resendTimer);
  resendTimer = null;
  $('#otp-box').hidden = true;
  $('#c-otp').value = '';
  showOtpError('');
  setPlaceLabel();
}

/** How the code reaches the customer, for the words on screen. */
const onWhatsApp = () => state.config.otpChannel === 'whatsapp';
const otpBy = () => (onWhatsApp() ? 'on WhatsApp' : 'by SMS');

async function sendCode(phone) {
  const alertBox = $('#checkout-alert');
  try {
    const result = await api('/api/otp/send', { method: 'POST', body: { phone }, retries: 0 });
    state.otp = { phone, challengeId: result.challengeId, resendAfter: result.resendAfter };
    $('#otp-label').textContent = `Enter the 6-digit code we sent ${otpBy()} to +91 ${phone.replace(/(\d{5})(\d{5})/, '$1 $2')}`;
    $('#c-otp-hint').textContent = result.devCode
      ? `Development mode, nothing is sent. Your code is ${result.devCode}.`
      : 'This confirms your mobile number so the rider can reach you.';
    $('#c-otp').value = '';
    showOtpError('');
    $('#otp-box').hidden = false;
    setPlaceLabel();
    clearInterval(resendTimer);
    resendTimer = setInterval(tickResend, 1000);
    tickResend();
    $('#otp-box').scrollIntoView({ block: 'nearest' });
    $('#c-otp').focus();
    toast(`We sent you a code ${otpBy()}.`, 'success');
  } catch (err) {
    if (err.code === 'OTP_COOLDOWN' && state.otp?.phone === phone) {
      $('#otp-box').hidden = false;
      showOtpError(err.message);
      return;
    }
    alertBox.textContent = err.message;
    alertBox.hidden = false;
    alertBox.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * Returns a verification token for the phone, or null when the customer still
 * has to enter a code (which this function has just asked for).
 */
async function ensureVerified(phone) {
  const saved = verifiedTokenFor(phone);
  if (saved) return saved;
  if (!state.otp || state.otp.phone !== phone) {
    await sendCode(phone);
    return null;
  }
  const input = $('#c-otp');
  const code = input.value.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) {
    showOtpError(`Enter the 6-digit code from the ${onWhatsApp() ? 'WhatsApp message' : 'SMS'}.`);
    input.focus();
    return null;
  }
  try {
    const result = await api('/api/otp/verify', { method: 'POST', body: { phone, challengeId: state.otp.challengeId, code }, retries: 0 });
    sessionStorage.setItem(VERIFIED_KEY, JSON.stringify({ phone, token: result.verificationToken, expiresAt: result.expiresAt }));
    resetOtp();
    return result.verificationToken;
  } catch (err) {
    showOtpError(err.message);
    if (err.code === 'OTP_EXPIRED' || err.code === 'OTP_LOCKED') {
      state.otp.resendAfter = 0;
      tickResend();
    }
    input.select();
    return null;
  }
}

async function submitOrder(event) {
  event.preventDefault();
  const form = $('#checkout-form');
  const alertBox = $('#checkout-alert');
  alertBox.hidden = true;
  const values = readForm();
  const errors = validateForm(values);
  if (errors.landmark || errors.pincode) $('#more-fields').open = true;
  const first = showFieldErrors(form, errors, 'c-');
  if (first) {
    // The pin's field is hidden: send keyboard and screen-reader users to its button.
    (first.type === 'hidden' ? $('#locate-btn') : first).focus();
    return;
  }
  const { lines } = totals();
  if (!lines.length) return showCartStep();
  if (!ordersOpenNow()) {
    alertBox.textContent = closedText();
    alertBox.hidden = false;
    alertBox.scrollIntoView({ block: 'nearest' });
    return;
  }

  // One key per checkout attempt: retries after a dropped connection reuse it,
  // so the server returns the same order instead of creating a duplicate.
  if (!state.idempotencyKey) state.idempotencyKey = uuid();
  const body = { ...values, items: lines.map((l) => ({ productId: l.product.id, quantityKg: l.kg })) };

  await withBusy($('#place-order'), async () => {
    const otpFor = state.config.otpFor || (state.config.otpRequired ? 'all' : 'none');
    if (otpFor === 'all' || (otpFor === 'cod' && values.paymentMethod !== 'online')) {
      const phone = normalizePhone(values.phone);
      const token = await ensureVerified(phone);
      if (!token) return;
      body.phoneVerificationToken = token;
    }
    try {
      const result = await api('/api/orders', {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': state.idempotencyKey },
        retries: 2,
      });
      rememberOrder(result.order, result.trackingToken);
      storeDetails(values);
      try {
        localStorage.setItem(LAST_ORDER_KEY, JSON.stringify(Object.fromEntries(state.cart)));
      } catch {
        /* storage blocked */
      }
      let placed = true;
      if (result.order.paymentStatus === 'pending') {
        expectPayment(result.trackingToken);
        // The order is saved but unpaid, and the shop cannot see it yet.
        // Paid: go to the order page. Closed the payment window, or the payment
        // page would not open: cancel the order, keep the cart, stay here.
        let outcome = 'unavailable';
        let problem = 'The payment service is not responding. Please try again in a minute.';
        if (result.payment) {
          try {
            outcome = await takePayment(result.trackingToken, result.payment);
          } catch (err) {
            outcome = err.afterPayment ? 'check' : 'unavailable';
            problem = err.message;
            if (err.afterPayment) toast(err.message, 'error', 6000);
          }
        }
        if ((outcome === 'dismissed' || outcome === 'unavailable') && (await cancelUnpaid(result.trackingToken)) !== 'paid') {
          forgetOrder(result.trackingToken);
          state.idempotencyKey = null; // the next tap is a new order
          alertBox.textContent =
            outcome === 'dismissed'
              ? 'Payment cancelled. Your order was not placed and nothing was charged. Your cart is still here: tap the button below to pay and place it.'
              : `${problem} Your order was not placed and nothing was charged.`;
          alertBox.hidden = false;
          alertBox.scrollIntoView({ block: 'nearest' });
          return;
        }
        placed = outcome !== 'check'; // still being checked: the order page thanks them once it is paid
      }
      state.cart.clear();
      state.idempotencyKey = null;
      saveCart();
      form.reset();
      setLocation(null);
      restoreDetails();
      resetOtp();
      closeCart();
      renderCart();
      for (const id of state.cards.keys()) updateCard(id);
      if (!placed || !openThankYou(result.trackingToken)) location.hash = `#track/${result.trackingToken}`;
    } catch (err) {
      if (!(err instanceof ApiError) || err.isNetwork || err.status >= 500) {
        alertBox.textContent = `${err.message} Your order was not confirmed yet. Tap "Place order" again; you will not be charged twice.`;
      } else {
        state.idempotencyKey = null; // definitive rejection: the next try is a new attempt
        if (err.code === 'PHONE_NOT_VERIFIED') {
          sessionStorage.removeItem(VERIFIED_KEY);
          resetOtp();
          await sendCode(normalizePhone(values.phone));
          return;
        }
        if (err.code === 'SHOP_CLOSED') refreshHours(); // the phone's clock disagreed with the shop's
        if (err.code === 'PRODUCT_UNAVAILABLE' || err.details?.missingProductIds) {
          await loadProducts({ quiet: true });
          showCartStep();
          toast(err.message, 'error', 6000);
          return;
        }
        if (err.code === 'VALIDATION_ERROR' && err.details) {
          const field = showFieldErrors(form, err.details, 'c-');
          (field?.type === 'hidden' ? $('#locate-btn') : field)?.focus();
        }
        alertBox.textContent = err.message;
      }
      alertBox.hidden = false;
      alertBox.scrollIntoView({ block: 'nearest' });
    }
  });
}

// ---------------- Bulk orders ----------------
/** Call and WhatsApp links for orders above the online limit; WhatsApp opens with a ready message. */
function bulkLinks() {
  const phone = state.config.bulkOrderPhone;
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  const intl = digits.length === 10 ? `91${digits}` : digits;
  const pretty = digits.length === 10 ? `+91 ${digits.slice(0, 5)} ${digits.slice(5)}` : phone;
  const message = `Hi Chickit, I'd like to place a bulk order (more than ${state.config.maxOrderKg || 10} kg).`;
  return el(
    'div',
    { class: 'bulk__actions' },
    el('a', { class: 'btn btn--primary btn--sm', href: telHref(`+${intl}`) }, `Call ${pretty}`),
    el('a', { class: 'btn btn--outline btn--sm', href: whatsappHref(intl, message), target: '_blank', rel: 'noopener' }, 'WhatsApp us'),
  );
}

function renderBulkSection() {
  const host = $('#bulk');
  const links = bulkLinks();
  host.hidden = !links;
  if (!links) return;
  const kg = state.config.maxOrderKg || 10;
  host.replaceChildren(
    el(
      'div',
      { class: 'wrap bulk__inner' },
      el(
        'div',
        { class: 'bulk__copy' },
        el('p', { class: 'eyebrow' }, 'Bulk orders'),
        el('h2', { class: 'bulk__title', id: 'bulk-title' }, `More than ${kg} kg?`),
        el('p', { class: 'bulk__lede' }, 'Parties, functions, caterers and restaurants: tell us the cuts and the date, and we will quote and cut it fresh for you.'),
      ),
      links,
    ),
  );
}

/** Shown in the cart once it reaches the online limit. */
function renderBulkNote(host, show) {
  const links = show && bulkLinks();
  host.hidden = !links;
  if (!links) return;
  host.replaceChildren(
    el('p', { class: 'cart-bulk__title' }, `Online orders are up to ${formatKg(maxGrams() / 1000)}`),
    el('p', {}, 'Need more? Ask us for a bulk order.'),
    links,
  );
}

// ---------------- Special instructions ----------------
const QUICK_INSTRUCTIONS = ['Small pieces', 'Big pieces', 'Skinless', 'With skin', 'Wash well', 'Pack each cut separately'];
function setupInstructions() {
  const input = $('#c-notes');
  $('#notes-quick').replaceChildren(
    ...QUICK_INSTRUCTIONS.map((text) =>
      el('button', {
        type: 'button',
        class: 'chip',
        text,
        onclick: () => {
          const current = input.value.trim();
          if (current.toLowerCase().includes(text.toLowerCase())) return;
          const next = current ? `${current.replace(/[.,;]\s*$/, '')}, ${text.toLowerCase()}` : text;
          if (next.length > 300) return;
          input.value = next;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        },
      }),
    ),
  );
}

// ---------------- Payment cancelled ----------------
/** Cancels an unpaid online order. Resolves 'cancelled', 'paid' (it went through after all) or 'error'. */
async function cancelUnpaid(token) {
  try {
    const { result } = await api(`/api/orders/${encodeURIComponent(token)}/payment/cancel`, { method: 'POST', retries: 2 });
    return result;
  } catch {
    return 'error'; // unpaid orders are cancelled by the server after a while anyway
  }
}

/**
 * Back from an unpaid order that the order page cancelled: its items go back in
 * the cart. If the customer chose pay on delivery and this total is within the
 * shop's limit, checkout opens with it picked; otherwise they stay in the cart.
 */
function resumeChangedPayment() {
  let handoff = null;
  try {
    handoff = JSON.parse(sessionStorage.getItem(CHANGE_PAYMENT_KEY) || 'null');
    sessionStorage.removeItem(CHANGE_PAYMENT_KEY);
  } catch {
    return;
  }
  if (!handoff || typeof handoff.items !== 'object' || !handoff.items) return;
  if (typeof handoff.token === 'string') forgetOrder(handoff.token);
  renderActiveOrderBanner();
  const wanted = Object.entries(handoff.items).filter(([, g]) => validGrams(g));
  if (wanted.length) {
    for (const id of [...state.cart.keys()]) setGrams(id, 0); // the cancelled order replaces the cart
    for (const [id, g] of wanted) setGrams(Number(id), g);
  }
  state.idempotencyKey = null;
  if (!state.cart.size) {
    toast('Those items are not on the counter today. Your earlier order was cancelled and nothing was charged.', 'error', 6000);
    return;
  }
  openCart(); // also applies the limit to the options below, at today's prices
  const onDelivery = ['cod', 'upi_on_delivery']
    .map((m) => document.querySelector(`.pay-option[data-method="${m}"]:not([hidden]) input:not(:disabled)`))
    .find(Boolean);
  // The cart itself says why checkout is off when something is sold out or the shop is closed.
  if (!handoff.payOnDelivery || !onDelivery || $('#cart-checkout').disabled) {
    const notice = $('#cart-notice'); // in the cart, not a toast: a toast would cover the total and Checkout
    notice.textContent = 'Your unpaid order was cancelled and nothing was charged. Your items are back in the cart.';
    notice.hidden = false;
    return;
  }
  showCheckoutStep();
  onDelivery.checked = true;
  const alertBox = $('#checkout-alert');
  alertBox.textContent = 'Pay on delivery is picked. Your unpaid online order was cancelled and nothing was charged. Tap "Place order" to confirm.';
  alertBox.hidden = false;
}

// ---------------- Links to one cut ----------------
/** "/?cut=12" (from the meat pages) opens the counter at that cut; "/?cut=all" at the top of it. */
function showLinkedCut() {
  const wanted = new URLSearchParams(location.search).get('cut');
  if (!wanted) return;
  history.replaceState(null, '', location.pathname + location.hash); // a reload should not jump again
  if (!$('#cart-drawer').hidden) return;
  const card = state.cards.get(Number(wanted))?.root;
  (card || $('#menu')).scrollIntoView({ block: card ? 'center' : 'start' });
  card?.classList.add('is-linked');
}

// ---------------- Ordering hours ----------------
// The shop takes orders only in its hours (6 am to 9 pm). Outside them the
// counter stays open for browsing and filling the cart; checkout waits.
const shopNow = () => Date.now() + state.clockOffset;
const hours = () => state.config.orderHours || null;

function ordersOpenNow() {
  const h = hours();
  if (!h) return true;
  if (h.isOpen) return !h.closesAt || shopNow() < h.closesAt;
  return Boolean(h.opensAt) && shopNow() >= h.opensAt;
}

const istClock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
/** "6 am", "9:30 pm": when ordering opens again, in India time. */
function opensLabel(h) {
  if (!h.opensAt) return h.openLabel;
  return istClock.format(new Date(h.opensAt)).replace(':00', '').replace(/\s?([ap])\.?m\.?/i, (_, x) => ` ${x.toLowerCase()}m`);
}
/** The shop switched ordering off itself (not the normal night closing). */
const pausedByShop = (h) => h?.override && !h.override.open;

function closedText() {
  const h = hours();
  if (!h) return '';
  return pausedByShop(h)
    ? `We are not taking orders right now. Ordering opens again at ${opensLabel(h)}.`
    : `We take orders from ${h.openLabel} to ${h.closeLabel}. Ordering opens again at ${opensLabel(h)}.`;
}

function renderHours() {
  const h = hours();
  const banner = $('#hours-banner');
  if (!h) {
    banner.hidden = true;
    return;
  }
  const open = ordersOpenNow();
  const minutesLeft = open && h.closesAt ? Math.round((h.closesAt - shopNow()) / 60000) : null;
  if (!open) {
    banner.className = 'hours-banner hours-banner--closed';
    banner.replaceChildren(
      pausedByShop(h)
        ? el('p', { class: 'hours-banner__title' }, `We are not taking orders right now. Ordering opens at ${opensLabel(h)}.`)
        : el('p', { class: 'hours-banner__title' }, `Closed for the night. Ordering opens at ${opensLabel(h)}.`),
      el('p', {}, pausedByShop(h) ? 'You can still fill your cart now and place it when we open.' : `We take orders from ${h.openLabel} to ${h.closeLabel}. You can still fill your cart now and place it in the morning.`),
    );
    banner.hidden = false;
  } else if (minutesLeft !== null && minutesLeft <= 30) {
    banner.className = 'hours-banner hours-banner--soon';
    banner.replaceChildren(el('p', { class: 'hours-banner__title' }, `Last orders at ${h.closeLabel}: ${minutesLeft <= 1 ? 'about a minute' : `${minutesLeft} minutes`} left.`));
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
  $('#scale-checkout').disabled = !open;
  renderCart();
}

/** Re-reads the hours from the shop, then re-checks at the next opening or closing (and every 5 minutes). */
async function refreshHours() {
  try {
    const cfg = await api('/api/config', { retries: 0 });
    state.config.orderHours = cfg.orderHours;
    if (cfg.serverTime) state.clockOffset = cfg.serverTime - Date.now();
  } catch {
    /* keep what we had */
  }
  scheduleHours();
}

function scheduleHours() {
  clearTimeout(hoursTimer);
  renderHours();
  const h = hours();
  if (!h) return;
  const boundary = h.isOpen ? h.closesAt : h.opensAt;
  const untilBoundary = boundary ? boundary - shopNow() : Infinity;
  // Re-render every minute in the last half hour (the countdown), else every 5 minutes.
  const tick = h.isOpen && untilBoundary <= 31 * 60000 ? 60000 : 5 * 60000;
  const wait = Math.max(1000, Math.min(untilBoundary + 1000, tick));
  hoursTimer = setTimeout(() => (untilBoundary + 1000 <= tick ? refreshHours() : scheduleHours()), wait);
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
        el('span', {}, `Your order of ${orderSummary(order.items, 2)} is ${order.paymentStatus === 'pending' ? 'waiting for payment' : 'in progress'}.`),
        el('a', { href: `#track/${latest.token}` }, order.paymentStatus === 'pending' ? 'Pay now' : 'Track your order'),
      ),
    );
    host.hidden = false;
  } catch {
    host.hidden = true;
  }
}

// ---------------- Lifecycle ----------------
function onVisibility() {
  if (document.hidden) return;
  loadProducts({ quiet: true });
  refreshHours(); // timers stop while a phone is locked
}

/** Shows only the payment options the shop accepts; hides the choice entirely if there is one. */
function applyPaymentMethods() {
  const methods = state.config.paymentMethods?.length ? state.config.paymentMethods : ['online'];
  state.config.paymentMethods = methods;
  for (const option of document.querySelectorAll('.pay-option')) {
    const allowed = methods.includes(option.dataset.method);
    option.hidden = !allowed;
    option.querySelector('input').disabled = !allowed;
  }
  const first = document.querySelector(`.pay-option[data-method="${methods[0]}"] input`);
  if (first) first.checked = true;
  $('.pay-options').classList.toggle('pay-options--single', methods.length === 1);
  $('#cart-total-label').textContent = methods.includes('online') ? 'Total' : 'Total to pay at delivery';
  $('#place-order').textContent = methods.length === 1 && methods[0] === 'online' ? 'Place order and pay' : 'Place order';
  applyPayLimit(totals().total);
}

/**
 * Cash and UPI on delivery are only for orders up to the shop's limit. Above it
 * those options are greyed out with the reason, and online payment is chosen.
 */
function applyPayLimit(total) {
  const max = state.config.codMaxAmount || 0;
  const over = max > 0 && total > max;
  for (const option of document.querySelectorAll('.pay-option[data-method="cod"], .pay-option[data-method="upi_on_delivery"]')) {
    if (option.hidden) continue;
    const input = option.querySelector('input');
    input.disabled = over;
    option.classList.toggle('is-unavailable', over);
    option.querySelector('.pay-option__limit')?.remove();
    if (over) {
      option.querySelector('span').append(el('small', { class: 'pay-option__limit' }, `Only for orders up to ${formatINR(max)}. Please pay online.`));
      if (input.checked) {
        const online = document.querySelector('.pay-option[data-method="online"] input');
        if (online && !online.disabled) online.checked = true;
      }
    }
  }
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
  $('#checkout-form').addEventListener('input', (event) => {
    if (event.target.name === 'otp') {
      // Auto-submit once all six digits are in (also when the phone fills it from the SMS).
      if (/^\d{6}$/.test(event.target.value.trim()) && !$('#place-order').disabled) $('#checkout-form').requestSubmit();
      return;
    }
    state.idempotencyKey = null; // details changed: treat as a new attempt
    if (event.target.name === 'phone' && state.otp && normalizePhone(event.target.value) !== state.otp.phone) resetOtp();
  });
  $('#otp-resend').addEventListener('click', () => state.otp && sendCode(state.otp.phone));
  $('#otp-change').addEventListener('click', () => {
    resetOtp();
    $('#c-phone').focus();
  });
  // The map works everywhere; "Find my location" inside it needs HTTPS (or localhost).
  $('#locate-btn').addEventListener('click', pinOnMap);
  $('#scale-open').addEventListener('click', openCart);
  $('#scale-checkout').addEventListener('click', () => {
    openCart();
    if (!$('#cart-checkout').disabled) showCheckoutStep();
  });
  const heroImg = $('#hero-img');
  const markNoImage = () => heroImg.parentElement.classList.add('no-image');
  heroImg.addEventListener('error', markNoImage);
  if (heroImg.complete && heroImg.naturalWidth === 0) markNoImage();
  try {
    state.config = await api('/api/config');
    if (state.config.serverTime) state.clockOffset = state.config.serverTime - Date.now();
  } catch {
    /* defaults are fine */
  }
  applyPaymentMethods();
  renderBulkSection();
  setupInstructions();
  renderLocate(); // the pin is required once the shop delivers by zone
  restoreDetails();
  const fee = state.config.deliveryFee;
  $('#delivery-note').textContent = fee ? `Delivery ${formatINR(fee)}` : 'Free delivery';
  $('#drawer-note').textContent = `${fee ? `Delivery ${formatINR(fee)}.` : 'Free delivery.'} Full refund if the shop cannot deliver.`;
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
  scheduleHours();
  renderActiveOrderBanner();
  await loadProducts();
  resumeChangedPayment();
  showLinkedCut();
}

export function stopStore() {
  clearInterval(refreshTimer);
  clearTimeout(hoursTimer);
  document.removeEventListener('visibilitychange', onVisibility);
  if (!$('#cart-drawer').hidden) closeCart();
}

export function getShopPhone() {
  return state.config.shopPhone;
}
