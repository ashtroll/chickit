// Butcher panel (#butcher): live incoming orders with a ring and a drop-down
// ticket for each new one, phone alerts when the panel is closed (Web Push), the
// order workflow (riders pick up Ready orders in the rider panel),
// failed-delivery decisions, and today's stock toggles.
import { el, $, formatINR, formatKg, formatDateTime, timeAgo, createPoller, toast, confirmDialog, withBusy, paymentSummary } from './lib.js';
import { createAlerts } from './alerts.js';
import { pushAvailability, currentSubscription, enablePush, resyncPush, disablePush } from './push.js';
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
  zoneTag,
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
  ready: { to: 'out_for_delivery', label: 'Send out without a rider', done: 'sent out for delivery' },
  out_for_delivery: { to: 'delivered', label: 'Mark delivered', done: 'marked delivered' },
};
const isPlaced = (o) => o.status === 'placed';
/** A rider could not deliver, or typed the wrong code too often: the shop must act. */
const needsDecision = (o) => Boolean(o.openAttempt || o.codeLocked);
const READY_WAIT_ALERT_MS = 10 * 60 * 1000;
const minutesSince = (ms) => Math.max(0, Math.round((Date.now() - ms) / 60000));
const FILTERS = [
  {
    id: 'new',
    label: 'New',
    match: isPlaced,
    empty: 'No new orders right now. This page checks every 5 seconds and rings when one arrives.',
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
let seenDecisions = null; // keys of failed deliveries already announced (null until the first poll)
let tabs = null;
let products = [];
let dropIds = []; // new orders shown in the drop-down ticket until the butcher acts on them
let ringTimer = null;
let ringStartedAt = 0;
const RING_EVERY_MS = 20 * 1000; // ring again while a new order is unanswered…
const RING_FOR_MS = 5 * 60 * 1000; // …for up to five minutes

// ---------------- Sound ----------------
const sound = createAlerts(SOUND_KEY);

// ---------------- New-order detection ----------------
/**
 * The highest order id already announced is stored on the device, so a page
 * refresh or a network blip never re-announces old orders.
 * latestSeq is the board position of the newest order to reach the shop
 * (online orders get one only once paid).
 */
function detectNewOrders(latestSeq) {
  // 0 is a real position (the board had no orders yet), so the first ever order rings too.
  const raw = localStorage.getItem(LAST_SEEN_KEY);
  const stored = raw === null || raw === '' ? NaN : Number(raw);
  if (!Number.isInteger(stored) || stored < 0 || stored > latestSeq) {
    localStorage.setItem(LAST_SEEN_KEY, String(latestSeq)); // first run: baseline, no alert
    return;
  }
  const arrived = orders.filter((o) => o.boardSeq > stored && isPlaced(o));
  localStorage.setItem(LAST_SEEN_KEY, String(latestSeq));
  if (!arrived.length) return;
  arrived.forEach((o) => freshIds.add(o.id));
  dropIds = [...arrived.map((o) => o.id).reverse(), ...dropIds.filter((id) => !arrived.some((o) => o.id === id))];
  renderDrop();
  sound.ring();
  startRinging();
}

// ---------------- Drop-down ticket ----------------
/** Orders still waiting in the ticket: new, and not yet accepted or rejected anywhere. */
function dropOrders() {
  dropIds = dropIds.filter((id) => orders.some((o) => o.id === id && isPlaced(o)));
  return dropIds.map((id) => orders.find((o) => o.id === id));
}

function startRinging() {
  ringStartedAt = Date.now();
  clearInterval(ringTimer);
  ringTimer = setInterval(() => {
    if (!dropOrders().length || Date.now() - ringStartedAt > RING_FOR_MS) return stopRinging();
    sound.ring();
  }, RING_EVERY_MS);
}

function stopRinging() {
  clearInterval(ringTimer);
  ringTimer = null;
}

function closeDrop() {
  dropIds = [];
  stopRinging();
  renderDrop();
}

function showOrder(order) {
  closeDrop();
  view.filter = 'new';
  if (view.tab !== 'orders') tabs.select('orders');
  else renderOrders();
  const card = document.getElementById(`o-${order.id}`)?.closest('.order-card');
  card?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  card?.querySelector('[data-focus-key^="next-"]')?.focus({ preventScroll: true });
}

const itemsText = (order) => {
  const parts = order.items.map((i) => `${i.name} ${formatKg(i.quantityKg)}`);
  return parts.length > 3 ? `${parts.slice(0, 3).join(', ')} +${parts.length - 3} more` : parts.join(', ');
};

function renderDrop() {
  let host = document.getElementById('order-drop');
  const list = active ? dropOrders() : [];
  if (!list.length) {
    if (host) {
      host.classList.remove('is-open');
      host.setAttribute('aria-hidden', 'true');
      host.inert = true;
    }
    stopRinging();
    return;
  }
  if (!host) {
    host = el('section', { id: 'order-drop', class: 'order-drop', role: 'alert', 'aria-label': 'New order' });
    document.getElementById('view-staff').append(host);
  }
  const [first, ...rest] = list;
  host.replaceChildren(
    el(
      'div',
      { class: 'order-drop__ticket' },
      el(
        'header',
        { class: 'order-drop__head' },
        el('p', { class: 'order-drop__eyebrow' }, list.length > 1 ? `${list.length} new orders` : 'New order'),
        el('button', { type: 'button', class: 'order-drop__close', 'aria-label': 'Close the new order alert', onclick: closeDrop }, '×'),
      ),
      el(
        'div',
        { class: 'order-drop__body' },
        el('p', { class: 'order-drop__num' }, first.orderNumber),
        el('p', { class: 'order-drop__name' }, first.customerName),
        el('p', { class: 'order-drop__items' }, itemsText(first)),
        el('p', { class: 'order-drop__meta' }, `${formatINR(first.total)} · ${paymentSummary(first)}${first.zone ? ` · ${first.zone.name}` : ''}`),
        first.notes ? el('p', { class: 'order-drop__note' }, el('strong', {}, 'Note: '), first.notes) : null,
      ),
      el(
        'div',
        { class: 'order-drop__actions' },
        el('button', {
          type: 'button',
          class: 'btn btn--primary',
          text: 'Accept order',
          onclick: (event) =>
            withBusy(event.currentTarget, async () => {
              const failed = await changeStatus(first, 'accepted', event.currentTarget);
              if (!failed) renderDrop();
            }),
        }),
        el('button', { type: 'button', class: 'btn btn--outline', text: 'View order', onclick: () => showOrder(first) }),
      ),
      rest.length
        ? el(
            'ul',
            { class: 'order-drop__more', 'aria-label': 'More new orders' },
            rest.slice(0, 3).map((o) =>
              el('li', {}, el('button', { type: 'button', class: 'link-btn', onclick: () => showOrder(o) }, `${o.orderNumber} · ${o.customerName} · ${formatINR(o.total)}`)),
            ),
            rest.length > 3 ? el('li', {}, `+${rest.length - 3} more in the New tab`) : null,
          )
        : null,
    ),
  );
  host.inert = false;
  host.removeAttribute('aria-hidden');
  // Next frame, so the slide-down plays when the ticket is first added.
  requestAnimationFrame(() => host.classList.add('is-open'));
}

function onDropKey(event) {
  if (event.key === 'Escape' && dropIds.length && !document.querySelector('dialog[open]')) closeDrop();
}

// ---------------- Phone alerts (Web Push) ----------------
const PUSH_HELP = {
  'needs-install': 'On iPhone: tap Share, then "Add to Home Screen", open Chickit from the Home Screen and turn alerts on there.',
  unsupported: 'This browser cannot show alerts when Chickit is closed. Use Chrome on Android.',
  denied: 'Notifications are blocked for Chickit. Allow them in the browser\'s site settings, then try again.',
};

function pushButton() {
  const btn = el('button', { type: 'button', class: 'btn btn--outline btn--sm', 'aria-pressed': 'false', text: 'Phone alerts' });
  const show = (on) => {
    btn.textContent = on ? 'Phone alerts on' : 'Turn on phone alerts';
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('btn--dark', !on);
  };
  show(false);
  currentSubscription()
    .then((sub) => show(Boolean(sub)))
    .catch(() => {});
  btn.addEventListener('click', () =>
    withBusy(btn, async () => {
      const sub = await currentSubscription().catch(() => null);
      if (sub) {
        const off = el('button', {
          type: 'button',
          class: 'link-btn',
          text: 'Turn off alerts on this phone',
          onclick: async () => {
            await disablePush(call);
            show(false);
            toast('Phone alerts are off on this phone.');
            $('#modal-cancel').click(); // closes the dialog the normal way
          },
        });
        confirmDialog({
          title: 'Phone alerts are on',
          body: el(
            'div',
            {},
            el('p', {}, 'This phone shows an alert for every new order, even when Chickit is closed.'),
            el('p', {}, off),
          ),
          confirmLabel: 'Send a test alert',
          onConfirm: async () => {
            try {
              const { delivered } = await call('/api/staff/push/test', { method: 'POST' });
              toast(delivered ? 'Test sent. Lock the phone to see it arrive.' : 'No phone received it. Turn alerts off and on again.', delivered ? 'success' : 'error', 6000);
              return null;
            } catch (err) {
              return err.message;
            }
          },
        });
        return;
      }
      try {
        await enablePush(call);
        show(true);
        toast('Phone alerts are on. You will get every new order, even with Chickit closed.', 'success', 6000);
      } catch (err) {
        if (err.status === 401) return;
        toast(PUSH_HELP[err.code] || `Could not turn on alerts: ${err.message}`, 'error', 9000);
      }
    }),
  );
  return btn;
}

/** Announces each new failed delivery or code lockout once. */
function detectDecisions() {
  const keys = orders.filter(needsDecision).map((o) => `${o.id}:${o.openAttempt?.id || 'locked'}`);
  if (seenDecisions) {
    const fresh = orders.filter((o) => needsDecision(o) && !seenDecisions.has(`${o.id}:${o.openAttempt?.id || 'locked'}`));
    if (fresh.length) {
      sound.alert();
      const o = fresh[0];
      toast(o.openAttempt ? `Order ${o.orderNumber} could not be delivered: ${o.openAttempt.reasonLabel}. Decide what to do.` : `Order ${o.orderNumber}: the rider entered the wrong code too many times.`, 'error', 8000);
    }
  }
  seenDecisions = new Set(keys);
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

/** "Send again" (back to Ready for any rider) or "Cancel and refund". */
async function resolveAttempt(order, resolution, reason = '') {
  try {
    await call(`/api/staff/orders/${order.id}/attempt-resolution`, { method: 'POST', body: { resolution, reason } });
    toast(resolution === 'retry' ? `Order ${order.orderNumber} is back in Ready for a rider.` : `Order ${order.orderNumber} cancelled.`, 'success');
    return null;
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error', 5000);
    return err.message;
  } finally {
    await poller?.refresh();
  }
}

const isPaidOnline = (order) => order.paymentMethod === 'online' && order.paymentStatus === 'paid';

function cancelAttemptDialog(order) {
  const textarea = el('textarea', { id: 'reason-input', maxlength: 200, 'aria-describedby': 'reason-help' }, `Could not deliver: ${order.openAttempt.reasonLabel}`);
  confirmDialog({
    title: `Cancel order ${order.orderNumber}?`,
    body: el(
      'div',
      {},
      el('p', { id: 'reason-help' }, isPaidOnline(order) ? `The customer gets a full refund of ${formatINR(order.total)}. They will see this reason on their tracking page.` : 'The customer will see this reason on their tracking page.'),
      el('label', { for: 'reason-input', class: 'visually-hidden' }, 'Reason'),
      textarea,
    ),
    confirmLabel: isPaidOnline(order) ? 'Cancel and refund' : 'Cancel order',
    danger: true,
    onConfirm: () => {
      const reason = textarea.value.trim();
      if (reason.length < 3) return 'Give a short reason (at least 3 characters).';
      return resolveAttempt(order, 'cancel', reason);
    },
  });
}

/** Rider line and any delivery problem the shop has to deal with. */
function deliveryBlock(order) {
  const parts = [];
  if (order.status === 'ready') {
    const wait = minutesSince(order.updatedAt);
    const late = Date.now() - order.updatedAt > READY_WAIT_ALERT_MS;
    parts.push(el('p', { class: `rider-line${late ? ' rider-line--late' : ''}` }, late ? `No rider yet: waiting ${wait} min` : `Waiting for a rider${wait ? ` (${wait} min)` : ''}`));
  }
  if (order.rider && order.status === 'out_for_delivery') {
    parts.push(
      el(
        'p',
        { class: 'rider-line' },
        el('span', {}, `With ${order.rider.name}`, order.pickedUpAt ? `, picked up ${timeAgo(order.pickedUpAt)}` : ''),
        el('a', { href: `tel:+91${order.rider.phone}`, 'aria-label': `Call rider ${order.rider.name}` }, 'Call rider'),
      ),
    );
  }
  if (order.openAttempt) {
    const a = order.openAttempt;
    parts.push(
      el(
        'div',
        { class: 'decision', role: 'group', 'aria-label': `Order ${order.orderNumber} could not be delivered` },
        el('p', { class: 'decision__title' }, `Couldn't deliver: ${a.reasonLabel}`),
        el('p', { class: 'decision__meta' }, `Reported ${timeAgo(a.createdAt)}${order.rider ? ` by ${order.rider.name}` : ''}.`, a.note ? ` "${a.note}"` : ''),
        el(
          'div',
          { class: 'decision__actions' },
          el('button', {
            type: 'button',
            class: 'btn btn--primary',
            dataset: { focusKey: `again-${order.id}` },
            text: 'Send again',
            onclick: (event) => withBusy(event.currentTarget, () => resolveAttempt(order, 'retry')),
          }),
          el('button', {
            type: 'button',
            class: 'btn btn--danger-outline',
            dataset: { focusKey: `cancel-attempt-${order.id}` },
            text: isPaidOnline(order) ? 'Cancel and refund' : 'Cancel order',
            onclick: () => cancelAttemptDialog(order),
          }),
        ),
      ),
    );
  } else if (order.codeLocked) {
    parts.push(
      el(
        'div',
        { class: 'decision' },
        el('p', { class: 'decision__title' }, 'Wrong delivery code 5 times'),
        el('p', { class: 'decision__meta' }, 'Call the customer. If they have the order, mark it delivered; otherwise cancel it.'),
      ),
    );
  }
  return parts;
}

/** Riders finish their own deliveries with the customer's code; the shop can still confirm one after a call. */
function confirmShopDelivered(order, button) {
  confirmDialog({
    title: `Mark ${order.orderNumber} delivered?`,
    body: `${order.rider.name} normally finishes this with the customer's 4-digit code. Only do this after checking with the customer.`,
    confirmLabel: 'Mark delivered',
    onConfirm: () => changeStatus(order, 'delivered', button),
  });
}

function orderCard(order) {
  const next = NEXT_ACTION[order.status];
  const actions = [];
  if (order.openAttempt) {
    // The decision block holds the actions; nothing else to do until the shop decides.
  } else if (order.status === 'ready') {
    actions.push(
      el('button', {
        type: 'button',
        class: 'btn btn--outline btn--sm',
        dataset: { focusKey: `next-${order.id}` },
        text: next.label,
        onclick: (event) => withBusy(event.currentTarget, () => changeStatus(order, next.to, event.currentTarget)),
      }),
    );
  } else if (order.status === 'out_for_delivery' && order.rider) {
    actions.push(
      el('button', {
        type: 'button',
        class: order.codeLocked ? 'btn btn--primary' : 'btn btn--ghost btn--sm',
        dataset: { focusKey: `next-${order.id}` },
        text: 'Mark delivered',
        onclick: (event) => confirmShopDelivered(order, event.currentTarget),
      }),
    );
  } else if (next) {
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
  } else if (next && !order.openAttempt) {
    actions.push(el('button', { type: 'button', class: 'btn btn--ghost btn--sm', dataset: { focusKey: `can-${order.id}` }, text: 'Cancel order', onclick: () => reasonDialog(order, 'cancelled') }));
  }
  actions.push(receiptButton(ROLE, order, { onExpired, className: 'btn btn--ghost btn--sm' }));
  const phoneHref = `tel:+91${order.phone}`;
  return el(
    'article',
    {
      class: `order-card order-card--${order.status}${freshIds.has(order.id) ? ' is-fresh' : ''}${needsDecision(order) ? ' order-card--decide' : ''}`,
      'aria-labelledby': `o-${order.id}`,
    },
    el(
      'header',
      { class: 'order-card__head' },
      el(
        'div',
        {},
        el('h3', { class: 'order-card__num', id: `o-${order.id}` }, order.orderNumber),
        el('p', { class: 'order-card__time' }, `${formatDateTime(order.createdAt)} (${timeAgo(order.createdAt)})`),
        // Bag orders for the same zone together: riders take a zone's orders in one trip.
        order.zone ? el('p', { class: 'order-card__zone' }, zoneTag(order.zone)) : null,
      ),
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
      order.notes ? el('p', { class: 'order-card__note' }, el('strong', {}, 'Special instructions: '), order.notes) : null,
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
          el('tr', {}, el('td', {}, i.name), el('td', { class: 'qty' }, formatKg(i.quantityKg)), el('td', {}, i.quantityKg <= 1 ? 'Set price' : `${formatINR(i.pricePerKg)}/kg`), el('td', {}, formatINR(i.lineTotal))),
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
    order.status === 'delivered' && order.rider ? el('p', { class: 'rider-line' }, `Delivered by ${order.rider.name}`) : null,
    deliveryBlock(order),
    el('div', { class: 'order-card__actions' }, actions),
  );
}

function renderOrders() {
  const panel = $('#staff-panel');
  if (!panel || view.tab !== 'orders') return;
  // The minute is part of the signature so waiting times stay current.
  const signature = JSON.stringify([view.filter, orders, [...freshIds], Math.floor(Date.now() / 60000)]);
  if (signature === lastRendered && panel.dataset.view === 'orders') return;
  lastRendered = signature;
  panel.dataset.view = 'orders';

  const counts = Object.fromEntries(FILTERS.map((f) => [f.id, orders.filter(f.match).length]));
  const filter = FILTERS.find((f) => f.id === view.filter);
  const list = orders.filter(filter.match);
  // Oldest first (cut in order), with deliveries waiting for a decision on top.
  if (view.filter === 'progress') list.sort((a, b) => needsDecision(b) - needsDecision(a) || a.createdAt - b.createdAt);
  const deciding = orders.filter(needsDecision).length;
  tabs.badge('orders', counts.new + deciding);

  preserveFocus(panel, () =>
    panel.replaceChildren(
      ...[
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
      deciding && view.filter !== 'progress'
        ? el('button', {
            type: 'button',
            class: 'decide-banner',
            dataset: { focusKey: 'decide-banner' },
            onclick: () => {
              view.filter = 'progress';
              renderOrders();
            },
          }, `${deciding} ${deciding === 1 ? 'delivery needs' : 'deliveries need'} your decision. Show`)
        : null,
      list.length
        ? el('div', { class: 'order-list' }, list.map(orderCard))
        : el('p', { class: 'empty-state' }, filter.empty),
      ].filter(Boolean), // replaceChildren would print an empty slot as "null"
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
    sound.unlock(); // the login click counts as the user gesture
  }
  setStaffBar(ROLE, [sound.button(), pushButton(), logoutButton(ROLE, () => { stopButcher(); startButcher(); })]);
  resyncPush(call); // a phone that already has alerts on re-registers quietly
  tabs = tabBar([{ id: 'orders', label: 'Orders' }, { id: 'stock', label: 'Today\'s stock' }], selectTab);
  $('#staff-root').replaceChildren(
    tabs.node,
    el('section', { id: 'staff-panel', class: 'staff-panel', role: 'tabpanel', 'aria-live': 'polite', tabindex: '-1' }),
  );
  tabs.select(view.tab);

  // Clicking anywhere unlocks audio if the browser blocked it after a refresh.
  document.addEventListener('pointerdown', sound.unlock, { once: true });
  document.addEventListener('keydown', onDropKey);

  poller = createPoller(
    async () => {
      const data = await call('/api/staff/orders');
      orders = data.orders;
      detectNewOrders(data.latestSeq);
      detectDecisions();
      renderDrop(); // drops orders accepted or rejected on another phone
      const waiting = orders.filter(isPlaced).length;
      updateTitle(waiting);
      renderOrders();
      tabs.badge('orders', waiting + orders.filter(needsDecision).length); // also while the stock tab is open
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
  seenDecisions = null;
  dropIds = [];
  renderDrop();
  stopRinging();
  setConnectionBanner('online');
  document.removeEventListener('pointerdown', sound.unlock);
  document.removeEventListener('keydown', onDropKey);
  document.title = PANEL_TITLE; // drop the "(n) New orders" prefix
}
