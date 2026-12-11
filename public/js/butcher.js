// Butcher panel (#butcher): live incoming orders with sound alerts, the order
// workflow, and today's stock toggles.
import { el, $, formatINR, formatKg, formatDateTime, timeAgo, createPoller, toast, confirmDialog, withBusy, paymentSummary } from './lib.js';
import {
  getToken,
  staffApi,
  renderLogin,
  setStaffBar,
  logoutButton,
  tabBar,
  statusBadge,
  setConnectionBanner,
  preserveFocus,
  receiptButton,
  STATUS_LABEL,
} from './staff-common.js';

const ROLE = 'butcher';
const LAST_SEEN_KEY = 'chickit.butcher.lastSeenOrderId';
const SOUND_KEY = 'chickit.butcher.sound';
const PANEL_TITLE = 'Butcher panel | Chickit';

/** Next step for each open status. Cancel is offered separately. */
const NEXT_ACTION = {
  placed: { to: 'accepted', label: 'Accept order', done: 'accepted' },
  accepted: { to: 'preparing', label: 'Start preparing', done: 'moved to preparing' },
  preparing: { to: 'ready', label: 'Mark ready', done: 'marked ready for pickup' },
  ready: { to: 'out_for_delivery', label: 'Hand to rider', done: 'handed to the rider' },
  out_for_delivery: { to: 'delivered', label: 'Mark delivered', done: 'marked delivered' },
};
const isPlaced = (o) => o.status === 'placed';
const FILTERS = [
  {
    id: 'new',
    label: 'New',
    match: isPlaced,
    empty: 'No new orders right now. This page checks every 5 seconds and will beep when one arrives.',
  },
  {
    id: 'progress',
    label: 'In progress',
    match: (o) => ['accepted', 'preparing', 'ready', 'out_for_delivery'].includes(o.status),
    empty: 'Nothing in progress. Accepted orders appear here.',
  },
  {
    id: 'done',
    label: 'Done',
    match: (o) => ['delivered', 'rejected', 'cancelled'].includes(o.status),
    empty: 'No completed orders in the last 18 hours.',
  },
];
const REJECT_REASONS = ['Item sold out', 'Outside delivery area', 'Shop closing for the day', 'Could not reach customer'];
const CANCEL_REASONS = ['Customer asked to cancel', 'Could not reach customer', 'Customer not at address', 'Item ran out'];

let active = false;
let awaitingLogin = false;
let poller = null;
let call = null;
const view = { tab: 'orders', filter: 'new' };
let orders = [];
let lastRendered = '';
let freshIds = new Set();
let audioCtx = null;
let tabs = null;
let products = [];

// ---------------- Sound ----------------
const soundEnabled = () => localStorage.getItem(SOUND_KEY) !== 'off';

/** Browsers only allow audio after a user gesture, so the context is created on click. */
function unlockAudio() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = new Ctx();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
}

function beep() {
  if (!soundEnabled() || !audioCtx || audioCtx.state !== 'running') return;
  const now = audioCtx.currentTime;
  [0, 0.22].forEach((offset) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, now + offset);
    gain.gain.exponentialRampToValueAtTime(0.25, now + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now + offset);
    osc.stop(now + offset + 0.18);
  });
}

function soundButton() {
  const btn = el('button', { type: 'button', class: 'btn btn--outline btn--sm', 'aria-pressed': 'false' });
  const sync = () => {
    const on = soundEnabled() && audioCtx?.state === 'running';
    btn.textContent = on ? 'Sound on' : 'Turn sound on';
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('btn--dark', !on);
  };
  btn.addEventListener('click', () => {
    if (soundEnabled() && audioCtx?.state === 'running') {
      localStorage.setItem(SOUND_KEY, 'off');
    } else {
      localStorage.setItem(SOUND_KEY, 'on');
      unlockAudio();
      setTimeout(() => {
        beep();
        sync();
      }, 50);
    }
    sync();
  });
  sync();
  return btn;
}

// ---------------- New-order detection ----------------
/**
 * The highest order id already announced is stored on the device, so a page
 * refresh or a network blip never re-announces old orders.
 * latestSeq is the board position of the newest order to reach the shop
 * (online orders get one only once paid).
 */
function detectNewOrders(latestSeq) {
  const stored = Number(localStorage.getItem(LAST_SEEN_KEY));
  if (!Number.isInteger(stored) || stored <= 0 || stored > latestSeq) {
    localStorage.setItem(LAST_SEEN_KEY, String(latestSeq)); // first run: baseline, no alert
    return;
  }
  const arrived = orders.filter((o) => o.boardSeq > stored && isPlaced(o));
  localStorage.setItem(LAST_SEEN_KEY, String(latestSeq));
  if (!arrived.length) return;
  arrived.forEach((o) => freshIds.add(o.id));
  beep();
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  toast(arrived.length === 1 ? `New order ${arrived[0].orderNumber} from ${arrived[0].customerName}` : `${arrived.length} new orders`, 'success', 6000);
  if (view.tab === 'orders' && view.filter !== 'new') toast('Open the New tab to accept it.', 'info');
}

function updateTitle(waiting) {
  document.title = waiting ? `(${waiting}) New order${waiting > 1 ? 's' : ''} | Chickit` : PANEL_TITLE;
}

// ---------------- Orders ----------------
async function changeStatus(order, to, button, reason = '') {
  try {
    await call(`/api/staff/orders/${order.id}/status`, { method: 'PATCH', body: { status: to, reason, expectedStatus: order.status } });
    freshIds.delete(order.id);
    const label = NEXT_ACTION[order.status]?.to === to ? NEXT_ACTION[order.status].done : STATUS_LABEL[to].toLowerCase();
    toast(`Order ${order.orderNumber} ${label}.`, 'success');
    return null;
  } catch (err) {
    // 401 is handled by staffApi (back to the login screen).
    if (err.status !== 401) toast(err.message, 'error', 5000);
    return err.message;
  } finally {
    if (button?.isConnected) button.disabled = false;
    await poller?.refresh();
  }
}

function reasonDialog(order, to) {
  const isReject = to === 'rejected';
  const textarea = el('textarea', { id: 'reason-input', maxlength: 200, required: true, 'aria-describedby': 'reason-help' });
  const body = el(
    'div',
    {},
    el('p', { id: 'reason-help' }, `The customer will see this reason on their tracking page.`),
    el(
      'div',
      { class: 'quick-reasons' },
      (isReject ? REJECT_REASONS : CANCEL_REASONS).map((r) =>
        el('button', { type: 'button', class: 'chip', text: r, onclick: () => { textarea.value = r; textarea.focus(); } }),
      ),
    ),
    el('label', { for: 'reason-input', class: 'visually-hidden' }, 'Reason'),
    textarea,
  );
  confirmDialog({
    title: `${isReject ? 'Reject' : 'Cancel'} order ${order.orderNumber}?`,
    body,
    confirmLabel: isReject ? 'Reject order' : 'Cancel order',
    danger: true,
    onConfirm: async () => {
      const reason = textarea.value.trim();
      if (reason.length < 3) return 'Give a short reason (at least 3 characters).';
      return changeStatus(order, to, null, reason);
    },
  });
}

function orderCard(order) {
  const next = NEXT_ACTION[order.status];
  const actions = [];
  if (next) {
    actions.push(
      el('button', {
        type: 'button',
        class: 'btn btn--primary btn--lg',
        dataset: { focusKey: `next-${order.id}` },
        text: next.label,
        onclick: (event) => withBusy(event.currentTarget, () => changeStatus(order, next.to, event.currentTarget)),
      }),
    );
  }
  if (order.status === 'placed') {
    actions.push(el('button', { type: 'button', class: 'btn btn--danger-outline', dataset: { focusKey: `rej-${order.id}` }, text: 'Reject', onclick: () => reasonDialog(order, 'rejected') }));
  } else if (next) {
    actions.push(el('button', { type: 'button', class: 'btn btn--ghost btn--sm', dataset: { focusKey: `can-${order.id}` }, text: 'Cancel order', onclick: () => reasonDialog(order, 'cancelled') }));
  }
  actions.push(receiptButton(ROLE, order, { onExpired, className: 'btn btn--ghost btn--sm' }));
  const phoneHref = `tel:+91${order.phone}`;
  return el(
    'article',
    { class: `order-card order-card--${order.status}${freshIds.has(order.id) ? ' is-fresh' : ''}`, 'aria-labelledby': `o-${order.id}` },
    el(
      'header',
      { class: 'order-card__head' },
      el('div', {}, el('h3', { class: 'order-card__num', id: `o-${order.id}` }, order.orderNumber), el('p', { class: 'order-card__time' }, `${formatDateTime(order.createdAt)} (${timeAgo(order.createdAt)})`)),
      statusBadge(order.status),
    ),
    el(
      'div',
      { class: 'order-card__customer' },
      el('p', { class: 'order-card__name' }, order.customerName),
      el('a', { class: 'btn btn--outline btn--sm phone-link', href: phoneHref, 'aria-label': `Call ${order.customerName} on ${order.phone}` }, `Call ${order.phone.replace(/(\d{5})(\d{5})/, '$1 $2')}`),
      el('p', { class: 'pre-line order-card__addr' }, order.address),
      order.landmark ? el('p', {}, el('strong', {}, 'Landmark: '), order.landmark) : null,
      order.pincode ? el('p', {}, el('strong', {}, 'PIN: '), order.pincode) : null,
      order.notes ? el('p', { class: 'order-card__note' }, el('strong', {}, 'Note: '), order.notes) : null,
    ),
    el(
      'table',
      { class: 'items-table' },
      el('caption', { class: 'visually-hidden' }, `Items in order ${order.orderNumber}`),
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Item'), el('th', { scope: 'col' }, 'Qty'), el('th', { scope: 'col' }, 'Rate'), el('th', { scope: 'col' }, 'Amount'))),
      el(
        'tbody',
        {},
        order.items.map((i) =>
          el('tr', {}, el('td', {}, i.name), el('td', { class: 'qty' }, formatKg(i.quantityKg)), el('td', {}, `${formatINR(i.pricePerKg)}/kg`), el('td', {}, formatINR(i.lineTotal))),
        ),
      ),
      el(
        'tfoot',
        {},
        order.deliveryFee ? el('tr', {}, el('td', { colspan: 3 }, 'Delivery'), el('td', {}, formatINR(order.deliveryFee))) : null,
        el('tr', { class: 'grand' }, el('td', { colspan: 3 }, `Total (${paymentSummary(order)})`), el('td', {}, formatINR(order.total))),
      ),
    ),
    order.statusReason ? el('p', { class: 'notice notice--warn' }, `Reason: ${order.statusReason}`) : null,
    el('div', { class: 'order-card__actions' }, actions),
  );
}

function renderOrders() {
  const panel = $('#staff-panel');
  if (!panel || view.tab !== 'orders') return;
  const signature = JSON.stringify([view.filter, orders, [...freshIds]]);
  if (signature === lastRendered && panel.dataset.view === 'orders') return;
  lastRendered = signature;
  panel.dataset.view = 'orders';

  const counts = Object.fromEntries(FILTERS.map((f) => [f.id, orders.filter(f.match).length]));
  const filter = FILTERS.find((f) => f.id === view.filter);
  const list = orders.filter(filter.match);
  if (view.filter === 'progress') list.sort((a, b) => a.createdAt - b.createdAt); // oldest first: cut in order
  tabs.badge('orders', counts.new);

  preserveFocus(panel, () =>
    panel.replaceChildren(
      el(
        'div',
        { class: 'segmented', role: 'group', 'aria-label': 'Show orders' },
        FILTERS.map((f) =>
          el('button', {
            type: 'button',
            class: 'segmented__btn',
            'aria-pressed': String(f.id === view.filter),
            dataset: { focusKey: `filter-${f.id}` },
            onclick: () => {
              view.filter = f.id;
              renderOrders();
            },
          }, `${f.label} (${counts[f.id]})`),
        ),
      ),
      list.length
        ? el('div', { class: 'order-list' }, list.map(orderCard))
        : el('p', { class: 'empty-state' }, filter.empty),
    ),
  );
}

// ---------------- Stock ----------------
async function loadStock() {
  const panel = $('#staff-panel');
  panel.dataset.view = 'stock';
  lastRendered = '';
  panel.replaceChildren(el('p', { class: 'empty-state' }, 'Loading products…'));
  try {
    products = await call('/api/products');
    renderStock();
  } catch (err) {
    panel.replaceChildren(el('p', { class: 'notice notice--error' }, err.message), el('button', { type: 'button', class: 'btn btn--dark', onclick: loadStock, text: 'Try again' }));
  }
}

function renderStock() {
  const panel = $('#staff-panel');
  const available = products.filter((p) => p.isAvailable).length;
  preserveFocus(panel, () =>
    panel.replaceChildren(
      el('h2', { class: 'panel-title' }, 'Today\'s stock'),
      el('p', { class: 'panel-lede' }, `${available} of ${products.length} products are on sale. Changes show on the shop straight away.`),
      products.length
        ? el(
            'ul',
            { class: 'stock-list' },
            products.map((p) =>
              el(
                'li',
                { class: `stock-row${p.isAvailable ? '' : ' is-off'}` },
                p.imageUrl ? el('img', { src: p.imageUrl, alt: '', width: 72, height: 72, loading: 'lazy' }) : el('div', { class: 'stock-row__noimg', 'aria-hidden': 'true' }),
                el('div', { class: 'stock-row__info' }, el('p', { class: 'stock-row__name' }, p.name), el('p', { class: 'stock-row__meta' }, `${formatINR(p.pricePerKg)}/kg`)),
                el(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    class: 'switch',
                    'aria-checked': String(p.isAvailable),
                    'aria-label': `${p.name} available today`,
                    dataset: { focusKey: `stock-${p.id}` },
                    onclick: (event) => toggleStock(p, event.currentTarget),
                  },
                  el('span', { class: 'switch__track', 'aria-hidden': 'true' }, el('span', { class: 'switch__thumb' })),
                  el('span', { class: 'switch__label' }, p.isAvailable ? 'Available' : 'Sold out'),
                ),
              ),
            ),
          )
        : el('p', { class: 'empty-state' }, 'No products yet. The admin can add them in the admin panel.'),
    ),
  );
}

async function toggleStock(product, button) {
  const next = !product.isAvailable;
  button.disabled = true;
  try {
    const updated = await call(`/api/staff/products/${product.id}/availability`, { method: 'PATCH', body: { isAvailable: next } });
    products = products.map((p) => (p.id === updated.id ? updated : p));
    toast(`${updated.name} is now ${updated.isAvailable ? 'available' : 'sold out'}.`, 'success');
    renderStock();
    // The button was disabled while saving, which drops focus; put it back on the same switch.
    $(`[data-focus-key="stock-${updated.id}"]`)?.focus();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
    button.disabled = false;
  }
}

// ---------------- Lifecycle ----------------
function onExpired() {
  if (!active || awaitingLogin) return; // a second 401 while the login screen is already up
  stopButcher();
  startButcher('Your session has ended. Please log in again.');
}

function selectTab(id) {
  view.tab = id;
  lastRendered = '';
  if (id === 'stock') loadStock();
  else renderOrders();
}

export async function startButcher(message = '') {
  active = true;
  call = staffApi(ROLE, onExpired);
  if (!getToken(ROLE)) {
    awaitingLogin = true;
    await renderLogin(ROLE, { message });
    awaitingLogin = false;
    if (!active) return;
    unlockAudio(); // the login click counts as the user gesture
  }
  setStaffBar(ROLE, [soundButton(), logoutButton(ROLE, () => { stopButcher(); startButcher(); })]);
  tabs = tabBar([{ id: 'orders', label: 'Orders' }, { id: 'stock', label: 'Today\'s stock' }], selectTab);
  $('#staff-root').replaceChildren(
    tabs.node,
    el('section', { id: 'staff-panel', class: 'staff-panel', role: 'tabpanel', 'aria-live': 'polite', tabindex: '-1' }),
  );
  tabs.select(view.tab);

  // Clicking anywhere unlocks audio if the browser blocked it after a refresh.
  document.addEventListener('pointerdown', unlockAudio, { once: true });

  poller = createPoller(
    async () => {
      const data = await call('/api/staff/orders');
      orders = data.orders;
      detectNewOrders(data.latestSeq);
      const waiting = orders.filter(isPlaced).length;
      updateTitle(waiting);
      renderOrders();
      tabs.badge('orders', waiting); // also while the stock tab is open
    },
    { interval: 5000, onStatus: (s) => s !== 'unauthorized' && setConnectionBanner(s) },
  );
  poller.start();
}

export function stopButcher() {
  active = false;
  poller?.stop();
  poller = null;
  orders = [];
  lastRendered = '';
  freshIds = new Set();
  setConnectionBanner('online');
  document.removeEventListener('pointerdown', unlockAudio);
  document.title = PANEL_TITLE; // drop the "(n) New orders" prefix
}
