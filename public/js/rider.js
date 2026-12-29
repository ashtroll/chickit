// Rider panel (#rider): a phone-first screen for taking Ready orders to the door.
// Ready orders are grouped by delivery zone so a rider can take a zone's orders
// in one trip (up to the shop's orders-per-trip limit). One stop on screen at a
// time, big buttons, and the customer's 4-digit code to finish. The server
// decides what a rider may see and do; this only mirrors it.
import { el, $, api, formatINR, formatKg, formatTime, timeAgo, createPoller, toast, confirmDialog, withBusy } from './lib.js';
import { getToken, saveToken, staffApi, setStaffBar, logoutButton, tabBar, setConnectionBanner, preserveFocus, zoneTag } from './staff-common.js';
import { createAlerts } from './alerts.js';

const ROLE = 'rider';
const PANEL_TITLE = 'Rider | Chickit';
const LATE_MINUTES = 10;
const REASONS = [
  ['not_answering', 'Customer not answering'],
  ['wrong_address', 'Wrong or incomplete address'],
  ['refused', 'Customer refused the order'],
  ['come_later', 'Customer asked to come later'],
  ['other', 'Other'],
];
const RESOLUTION_LABEL = { retry: 'Sent again', cancelled: 'Cancelled by the shop', delivered: 'Delivered later' };

const sound = createAlerts('chickit.rider.sound');
let active = false;
let awaitingLogin = false;
let poller = null;
let call = null;
let tabs = null;
let dutyButton = null;
const view = { tab: 'deliveries', current: null };
let board = { onDuty: false, tripMaxOrders: 3, ready: [], mine: [], riderName: '' };
let seenReady = null; // "id:readyAt" keys already announced (null until the first poll)
let lastRendered = '';

const panel = () => $('#staff-panel');
const minutesSince = (ms) => Math.max(0, Math.round((Date.now() - ms) / 60000));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const bagSummary = (items) => `${plural(items.length, 'item')}, ${formatKg(items.reduce((sum, i) => sum + i.quantityKg, 0))}`;
const itemList = (items) => el('ul', { class: 'bag-list' }, items.map((i) => el('li', {}, el('span', {}, i.name), el('strong', {}, formatKg(i.quantityKg)))));

/** Where Google Maps should go: the exact pin when the customer shared one, else the typed address. */
const placeOf = (order) =>
  order.location
    ? `${order.location.lat},${order.location.lng}`
    : [order.address.replace(/\s*\n\s*/g, ', '), order.landmark, order.pincode].filter(Boolean).join(', ');

/** Google Maps directions to one stop. */
const navigateUrl = (order) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(placeOf(order))}`;

/** One Google Maps route through every stop, in the order listed (a plain link: no key, no cost). */
function routeUrl(stops) {
  const places = stops.map(placeOf);
  const params = new URLSearchParams({ api: '1', destination: places.pop(), travelmode: 'driving' });
  if (places.length) params.set('waypoints', places.join('|'));
  return `https://www.google.com/maps/dir/?${params}`;
}

/** How many more orders this rider may take now. */
const room = () => Math.max(0, board.tripMaxOrders - board.mine.length);

function payLine(order) {
  if (!order.collect) return el('p', { class: 'slip__pay' }, 'Paid online. Collect nothing.');
  const how = order.paymentMethod === 'upi_on_delivery' ? 'by UPI' : 'in cash';
  return el('p', { class: 'slip__pay slip__pay--collect' }, `Collect ${formatINR(order.collect)} ${how}`);
}

// ---------------- Login ----------------
function renderLogin(message = '') {
  setStaffBar(ROLE, [el('a', { class: 'btn btn--ghost btn--sm', href: '/' }, 'Back to shop')]);
  setConnectionBanner('online');
  return new Promise((resolve) => {
    const error = el('p', { class: 'form-alert', role: 'alert', hidden: !message }, message);
    const phone = el('input', { id: 'rider-phone', type: 'tel', inputmode: 'numeric', autocomplete: 'username', required: true, maxlength: 17 });
    const password = el('input', { id: 'rider-password', type: 'password', autocomplete: 'current-password', required: true, maxlength: 200 });
    const submit = el('button', { type: 'submit', class: 'btn btn--primary btn--block btn--lg' }, 'Log in');
    const form = el(
      'form',
      { class: 'login-card', novalidate: true },
      el('h1', { class: 'login-card__title' }, 'Rider'),
      el('p', { class: 'login-card__lede' }, 'Log in with your phone number and the password the shop gave you.'),
      error,
      el('div', { class: 'field' }, el('label', { for: 'rider-phone' }, 'Phone number'), el('div', { class: 'input-prefix' }, el('span', { 'aria-hidden': 'true' }, '+91'), phone)),
      el('div', { class: 'field' }, el('label', { for: 'rider-password' }, 'Password'), password),
      submit,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!phone.value.trim() || !password.value) {
        error.textContent = 'Enter your phone number and password.';
        error.hidden = false;
        (phone.value.trim() ? password : phone).focus();
        return;
      }
      await withBusy(submit, async () => {
        try {
          const session = await api('/api/rider/login', { method: 'POST', body: { phone: phone.value, password: password.value } });
          saveToken(ROLE, session);
          resolve(session);
        } catch (err) {
          error.textContent = err.status === 401 ? 'Wrong phone number or password. Try again.' : err.message;
          error.hidden = false;
          password.select();
        }
      });
    });
    $('#staff-root').replaceChildren(el('div', { class: 'login-wrap' }, form));
    phone.focus();
  });
}

// ---------------- Duty ----------------
function dutySwitch() {
  dutyButton = el('button', { type: 'button', role: 'switch', class: 'duty', 'aria-checked': 'false', onclick: (e) => setDuty(!board.onDuty, e.currentTarget) },
    el('span', { class: 'duty__dot', 'aria-hidden': 'true' }),
    el('span', { class: 'duty__label' }));
  syncDuty();
  return dutyButton;
}

function syncDuty() {
  if (!dutyButton) return;
  dutyButton.setAttribute('aria-checked', String(board.onDuty));
  dutyButton.querySelector('.duty__label').textContent = board.onDuty ? 'On duty' : 'Off duty';
}

async function setDuty(onDuty, button) {
  if (onDuty) sound.unlock(); // the tap counts as the gesture browsers need for sound
  await withBusy(button, async () => {
    try {
      const rider = await call('/api/rider/duty', { method: 'PATCH', body: { onDuty } });
      board.onDuty = rider.onDuty;
      seenReady = new Set(board.ready.map((o) => `${o.id}:${o.readyAt}`)); // no alert for orders already on screen
      syncDuty();
      lastRendered = '';
      renderDeliveries();
      toast(rider.onDuty ? 'You are on duty. New orders will beep.' : 'You are off duty.', 'success');
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'error', 5000);
    }
  });
}

// ---------------- Actions ----------------
function pickupDialog(order) {
  confirmDialog({
    title: `Pick up ${order.orderNumber}?`,
    body: el('div', {}, el('p', {}, 'Check the bag has everything:'), itemList(order.items)),
    confirmLabel: 'Picked up, start delivery',
    onConfirm: async () => {
      try {
        const mine = await call(`/api/rider/orders/${order.id}/pickup`, { method: 'POST' });
        view.current = mine.id;
        toast(`${order.orderNumber} is yours. Call the customer if anything is unclear.`, 'success', 5000);
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error', 5000);
      }
      await poller?.refresh();
      return null;
    },
  });
}

/** Takes several ready orders (one zone's trip) after the rider checks every bag. */
function tripDialog(zone, orders) {
  confirmDialog({
    title: `Take ${orders.length} orders${zone ? ` for ${zone.name}` : ''}?`,
    body: el(
      'div',
      { class: 'trip-check' },
      el('p', {}, 'Check every bag before you leave:'),
      orders.map((o) =>
        el('div', { class: 'trip-check__bag' }, el('p', { class: 'trip-check__num' }, o.orderNumber, o.landmark ? el('span', {}, o.landmark) : null), itemList(o.items)),
      ),
    ),
    confirmLabel: `Picked up all ${orders.length}, start trip`,
    onConfirm: async () => {
      try {
        const result = await call('/api/rider/trips', { method: 'POST', body: { orderIds: orders.map((o) => o.id) } });
        view.current = result.mine[0]?.id ?? null;
        const n = result.picked.length;
        const skipped = result.skipped.length
          ? ` ${result.skipped.join(', ')} ${result.skipped.length === 1 ? 'was' : 'were'} taken by another rider: leave ${result.skipped.length === 1 ? 'that bag' : 'those bags'} at the shop.`
          : '';
        toast(`${n} ${n === 1 ? 'order is' : 'orders are'} yours. Stops are listed nearest first.${skipped}`, 'success', 7000);
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error', 6000);
      }
      await poller?.refresh();
      return null;
    },
  });
}

function codeDialog(order) {
  const input = el('input', {
    id: 'code-input',
    class: 'code-input',
    inputmode: 'numeric',
    autocomplete: 'off',
    maxlength: 4,
    pattern: '[0-9]{4}',
    'aria-describedby': 'code-help',
  });
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 4);
  });
  const left = order.codeTriesLeft;
  const triesNote = left < 5 ? ` ${left} ${left === 1 ? 'try' : 'tries'} left.` : '';
  confirmDialog({
    title: `Deliver ${order.orderNumber}`,
    body: el(
      'div',
      { class: 'code-entry' },
      el('label', { for: 'code-input', class: 'code-entry__label' }, 'Customer\'s delivery code'),
      input,
      el('p', { id: 'code-help' }, `The customer sees this 4-digit code on their order page.${triesNote}`),
    ),
    confirmLabel: 'Confirm delivered',
    onConfirm: async () => {
      if (!/^\d{4}$/.test(input.value)) return 'Enter all 4 digits.';
      try {
        await call(`/api/rider/orders/${order.id}/deliver`, { method: 'POST', body: { code: input.value } });
        toast(`${order.orderNumber} delivered. Well done.`, 'success', 5000);
        await poller?.refresh();
        return null;
      } catch (err) {
        if (err.code === 'WRONG_CODE') {
          input.select();
          return err.message;
        }
        if (err.status !== 401) toast(err.message, 'error', 6000);
        await poller?.refresh();
        return null;
      }
    },
  });
}

function attemptDialog(order) {
  const radios = REASONS.map(([value, label]) =>
    el('label', { class: 'pay-option' }, el('input', { type: 'radio', name: 'attempt-reason', value }), el('span', {}, el('strong', {}, label))),
  );
  const note = el('textarea', { id: 'attempt-note', maxlength: 200, placeholder: 'Optional: what happened?' });
  confirmDialog({
    title: 'Couldn\'t deliver?',
    body: el(
      'div',
      { class: 'attempt' },
      el('p', {}, 'The shop decides whether to send it again or cancel. Keep the order with you until they tell you.'),
      el('fieldset', { class: 'pay-options' }, el('legend', { class: 'visually-hidden' }, 'What went wrong?'), radios),
      el('label', { for: 'attempt-note', class: 'visually-hidden' }, 'Note for the shop'),
      note,
    ),
    confirmLabel: 'Tell the shop',
    danger: true,
    onConfirm: async () => {
      const reason = radios.map((r) => r.querySelector('input')).find((i) => i.checked)?.value;
      if (!reason) return 'Choose what went wrong.';
      if (reason === 'other' && note.value.trim().length < 3) return 'Say what went wrong in the note.';
      try {
        await call(`/api/rider/orders/${order.id}/attempt`, { method: 'POST', body: { reason, note: note.value } });
        toast('The shop has been told. Wait for their decision.', 'success', 5000);
        await poller?.refresh();
        return null;
      } catch (err) {
        if (err.status === 401) return null;
        return err.message;
      }
    },
  });
}

// ---------------- Deliveries tab ----------------
function deliverySlip(o, stop, stops) {
  return el(
    'article',
    { class: 'slip', 'aria-labelledby': `slip-${o.id}` },
    el(
      'header',
      { class: 'slip__head' },
      el('h3', { class: 'slip__num', id: `slip-${o.id}` }, stops > 1 ? el('span', { class: 'slip__stop' }, `Stop ${stop} of ${stops}`) : null, o.orderNumber),
      el('p', { class: 'slip__time' }, `Picked up ${timeAgo(o.pickedUpAt)}`),
    ),
    payLine(o),
    el(
      'div',
      { class: 'slip__to' },
      el('p', { class: 'slip__name' }, o.customerName),
      o.zone ? el('p', { class: 'slip__area' }, zoneTag(o.zone)) : null,
      el('p', { class: 'slip__addr pre-line' }, o.address),
      o.landmark ? el('p', { class: 'slip__landmark' }, el('span', { class: 'slip__label' }, 'Landmark'), o.landmark) : null,
      o.pincode || o.location
        ? el('p', { class: 'slip__meta' }, [o.pincode ? `PIN ${o.pincode}` : '', o.location ? 'Exact pin shared by the customer' : ''].filter(Boolean).join(' · '))
        : null,
      o.notes ? el('p', { class: 'slip__note' }, el('span', { class: 'slip__label' }, 'Note'), o.notes) : null,
    ),
    el(
      'div',
      { class: 'slip__go' },
      el('a', { class: 'btn btn--dark btn--lg', href: `tel:+91${o.phone}`, 'aria-label': `Call ${o.customerName}` }, 'Call customer'),
      el('a', { class: 'btn btn--outline btn--lg', href: navigateUrl(o), target: '_blank', rel: 'noopener' }, 'Navigate'),
    ),
    el('details', { class: 'slip__bag' }, el('summary', {}, `Bag: ${bagSummary(o.items)}`), itemList(o.items)),
    o.openAttempt
      ? el('p', { class: 'notice notice--warn' }, `You reported: ${o.openAttempt.reasonLabel}. The shop will decide. Keep the order safe; if the customer turns up, finish with their code.`)
      : null,
    o.codeLocked ? el('p', { class: 'notice notice--error' }, 'Too many wrong codes. Call the shop to finish this delivery.') : null,
    el(
      'div',
      { class: 'slip__actions' },
      el('button', {
        type: 'button',
        class: 'btn btn--primary btn--lg btn--block',
        disabled: o.codeLocked,
        dataset: { focusKey: `deliver-${o.id}` },
        text: 'Delivered: enter code',
        onclick: () => codeDialog(o),
      }),
      o.openAttempt
        ? null
        : el('button', { type: 'button', class: 'btn btn--danger-outline btn--block', dataset: { focusKey: `fail-${o.id}` }, text: 'Couldn\'t deliver', onclick: () => attemptDialog(o) }),
    ),
  );
}

/** Switches between the stops of a trip, listed in route order. */
function switcher(mine) {
  return el(
    'div',
    { class: 'segmented', role: 'group', 'aria-label': 'Your stops, nearest first' },
    mine.map((o, i) =>
      el('button', {
        type: 'button',
        class: 'segmented__btn',
        'aria-pressed': String(o.id === view.current),
        dataset: { focusKey: `switch-${o.id}` },
        onclick: () => {
          view.current = o.id;
          renderDeliveries();
        },
      }, `${i + 1}. ${o.orderNumber}`, o.openAttempt ? ' (reported)' : ''),
    ),
  );
}

/** Trip at a glance: stops, total cash, and one route through every stop. */
function tripBar(mine) {
  const cash = mine.reduce((sum, o) => sum + o.collect, 0);
  const unpinned = mine.filter((o) => !o.location).length;
  return el(
    'div',
    { class: 'trip-bar' },
    el(
      'p',
      { class: 'trip-bar__facts' },
      el('strong', {}, plural(mine.length, 'stop')),
      cash ? el('span', { class: 'trip-bar__cash' }, `Collect ${formatINR(cash)} in total`) : el('span', {}, 'All paid online'),
    ),
    el('a', { class: 'btn btn--dark btn--block', href: routeUrl(mine), target: '_blank', rel: 'noopener', dataset: { focusKey: 'route' } }, 'Route for all stops in Google Maps'),
    unpinned
      ? el('p', { class: 'trip-bar__hint' }, unpinned === mine.length ? 'No customer shared a map pin: stops are in pickup order.' : `${unpinned === 1 ? 'One stop has' : `${unpinned} stops have`} no map pin and ${unpinned === 1 ? 'is' : 'are'} listed last. Tap any stop to do it first.`)
      : null,
  );
}

const COVER_RANK = { yours: 0, nearby: 1, open: 2 };
const COVER_NOTE = {
  nearby: 'Next to your zone. Nobody for this zone is on duty.',
  open: 'Nobody for this zone or the zones next to it is on duty.',
};

/** Ready orders by zone: the rider's own zones first, then zones they are covering; busiest first, no zone last. */
function readyGroups(ready) {
  const groups = new Map();
  for (const o of ready) {
    const key = o.zone ? o.zone.id : 0;
    if (!groups.has(key)) groups.set(key, { zone: o.zone, cover: o.cover, orders: [] });
    groups.get(key).orders.push(o);
  }
  return [...groups.values()].sort(
    (a, b) => Number(!a.zone) - Number(!b.zone) || (COVER_RANK[a.cover] ?? 0) - (COVER_RANK[b.cover] ?? 0) || b.orders.length - a.orders.length,
  );
}

function zoneGroup(group) {
  const space = room();
  const take = group.orders.slice(0, space); // the longest-waiting orders first
  const kg = group.orders.reduce((sum, o) => sum + o.totalKg, 0);
  const name = group.zone ? group.zone.name : 'No zone';
  const key = group.zone ? group.zone.id : 0;
  return el(
    'section',
    { class: 'zone-group', 'aria-labelledby': `zone-${key}` },
    el(
      'header',
      { class: 'zone-group__head' },
      el(
        'div',
        { class: 'zone-group__title' },
        el('h3', { id: `zone-${key}`, class: 'zone-group__name' }, group.zone ? zoneTag(group.zone, { large: true }) : name),
        el('p', { class: 'zone-group__facts' }, `${plural(group.orders.length, 'order')} ready · ${formatKg(kg)}`),
        group.zone && board.myZones?.length && COVER_NOTE[group.cover] ? el('p', { class: 'zone-group__cover' }, COVER_NOTE[group.cover]) : null,
      ),
      group.orders.length > 1 && space > 1
        ? el('button', {
            type: 'button',
            class: 'btn btn--primary zone-group__take',
            disabled: !board.onDuty,
            dataset: { focusKey: `trip-${key}` },
            text: take.length === group.orders.length ? `Take all ${take.length}` : `Take ${take.length}`,
            'aria-label': `Take ${take.length} orders for ${name}`,
            onclick: () => tripDialog(group.zone, take),
          })
        : null,
    ),
    el('ul', { class: 'pickup-list' }, group.orders.map(pickupRow)),
  );
}

function pickupRow(o) {
  const wait = minutesSince(o.readyAt);
  return el(
    'li',
    { class: 'pickup' },
    el(
      'div',
      { class: 'pickup__info' },
      el('p', { class: 'pickup__num' }, o.orderNumber, el('span', { class: `pickup__wait${wait >= LATE_MINUTES ? ' is-late' : ''}` }, wait ? `ready ${wait} min` : 'just ready')),
      el('p', { class: 'pickup__area' }, [o.landmark, o.pincode].filter(Boolean).join(' · ') || 'No landmark given'),
      el('p', { class: 'pickup__bag' }, bagSummary(o.items)),
    ),
    el('button', {
      type: 'button',
      class: 'btn btn--primary pickup__go',
      disabled: !board.onDuty || !room(),
      dataset: { focusKey: `pick-${o.id}` },
      text: 'Pick up',
      'aria-label': `Pick up ${o.orderNumber}`,
      onclick: () => pickupDialog(o),
    }),
  );
}

function renderDeliveries() {
  const host = panel();
  if (!host || view.tab !== 'deliveries') return;
  const signature = JSON.stringify([board, view.current, Math.floor(Date.now() / 60000)]);
  if (signature === lastRendered && host.dataset.view === 'deliveries') return;
  lastRendered = signature;
  host.dataset.view = 'deliveries';
  const { mine, ready } = board;
  if (!mine.some((o) => o.id === view.current)) view.current = mine[0]?.id ?? null;
  const current = mine.find((o) => o.id === view.current);
  const space = room();

  preserveFocus(host, () =>
    host.replaceChildren(
      ...[
        board.onDuty
          ? null
          : el(
              'div',
              { class: 'duty-off' },
              el('p', {}, el('strong', {}, 'You are off duty. '), 'No alerts, and you cannot pick up new orders.'),
              el('button', { type: 'button', class: 'btn btn--primary', dataset: { focusKey: 'go-on-duty' }, text: 'Go on duty', onclick: (e) => setDuty(true, e.currentTarget) }),
            ),
        current
          ? el(
              'section',
              { class: 'rider-section', 'aria-labelledby': 'on-way-title' },
              el('h2', { class: 'rider-section__title', id: 'on-way-title' }, mine.length > 1 ? `Your trip (${mine.length} stops)` : 'On the way'),
              mine.length > 1 ? tripBar(mine) : null,
              mine.length > 1 ? switcher(mine) : null,
              deliverySlip(current, mine.indexOf(current) + 1, mine.length),
            )
          : null,
        el(
          'section',
          { class: 'rider-section', 'aria-labelledby': 'ready-title' },
          el('h2', { class: 'rider-section__title', id: 'ready-title' }, `Ready for pickup (${ready.length})`),
          board.myZones?.length
            ? el('p', { class: 'my-zones' }, el('span', { class: 'my-zones__label' }, 'Your zones'), ...board.myZones.map((z) => zoneTag(z)))
            : null,
          ready.length && board.onDuty
            ? el(
                'p',
                { class: `carry-note${space ? '' : ' is-full'}` },
                space
                  ? `You can take ${plural(space, 'more order')} (up to ${board.tripMaxOrders} at a time).`
                  : `You are carrying ${board.tripMaxOrders}, the most per trip. Deliver one to take more.`,
              )
            : null,
          ready.length
            ? readyGroups(ready).map(zoneGroup)
            : el('p', { class: 'empty-state' }, board.onDuty ? 'Nothing ready yet. This page checks every 5 seconds and beeps when an order is ready.' : 'Nothing ready right now.'),
        ),
      ].filter(Boolean),
    ),
  );
}

// ---------------- Today tab ----------------
function metric(label, value) {
  return el('div', { class: 'metric' }, el('dt', {}, label), el('dd', {}, value));
}

async function loadToday() {
  const host = panel();
  host.dataset.view = 'today';
  lastRendered = '';
  host.replaceChildren(el('p', { class: 'empty-state' }, 'Loading your day…'));
  try {
    const day = await call('/api/rider/today');
    if (view.tab !== 'today') return;
    host.replaceChildren(
      ...[
        el('h2', { class: 'panel-title' }, 'Today'),
        el(
          'dl',
          { class: 'metrics' },
          metric('Trips', String(day.trips)),
          metric('Delivered', String(day.delivered)),
          metric('Couldn\'t deliver', String(day.failedAttempts)),
          metric('Average time', day.avgDeliveryMinutes === null ? 'None yet' : `${day.avgDeliveryMinutes} min`),
          day.cashCollected ? metric('Cash to hand over', formatINR(day.cashCollected)) : null,
        ),
        day.deliveries.length
          ? el(
              'section',
              { class: 'rider-section', 'aria-labelledby': 'today-done' },
              el('h3', { class: 'rider-section__title', id: 'today-done' }, 'Delivered'),
              el('ul', { class: 'day-list' }, day.deliveries.map((d) =>
                el('li', {}, el('strong', {}, d.orderNumber), el('span', {}, [formatTime(d.deliveredAt), d.minutes === null ? '' : `${d.minutes} min`, d.collected ? `collected ${formatINR(d.collected)}` : ''].filter(Boolean).join(' · '))),
              )),
            )
          : el('p', { class: 'empty-state' }, 'No deliveries yet today.'),
        day.attempts.length
          ? el(
              'section',
              { class: 'rider-section', 'aria-labelledby': 'today-failed' },
              el('h3', { class: 'rider-section__title', id: 'today-failed' }, 'Couldn\'t deliver'),
              el('ul', { class: 'day-list' }, day.attempts.map((a) =>
                el('li', {}, el('strong', {}, a.orderNumber), el('span', {}, `${formatTime(a.at)} · ${a.reasonLabel} · ${RESOLUTION_LABEL[a.resolution] || 'Waiting for the shop'}`)),
              )),
            )
          : null,
      ].filter(Boolean),
    );
  } catch (err) {
    if (err.status === 401) return;
    host.replaceChildren(el('p', { class: 'notice notice--error' }, err.message), el('button', { type: 'button', class: 'btn btn--dark', onclick: loadToday, text: 'Try again' }));
  }
}

// ---------------- Polling and alerts ----------------
/** Beeps once for each order that becomes ready while the rider is on duty. */
function detectReady() {
  const keys = board.ready.map((o) => `${o.id}:${o.readyAt}`);
  if (seenReady && board.onDuty) {
    const fresh = board.ready.filter((o) => !seenReady.has(`${o.id}:${o.readyAt}`));
    if (fresh.length) {
      sound.alert();
      toast(fresh.length === 1 ? `Ready for pickup: ${fresh[0].orderNumber}` : `${fresh.length} orders ready for pickup`, 'success', 6000);
    }
  }
  seenReady = new Set(keys);
}

function updateTitle() {
  const n = board.onDuty ? board.ready.length : 0;
  document.title = n ? `(${n}) Ready | Chickit` : PANEL_TITLE;
}

// ---------------- Lifecycle ----------------
function onExpired() {
  if (!active || awaitingLogin) return;
  stopRider();
  startRider('Your session has ended. Please log in again.');
}

function selectTab(id) {
  view.tab = id;
  lastRendered = '';
  if (id === 'today') loadToday();
  else renderDeliveries();
}

export async function startRider(message = '') {
  active = true;
  call = staffApi(ROLE, onExpired);
  if (!getToken(ROLE)) {
    awaitingLogin = true;
    await renderLogin(message);
    awaitingLogin = false;
    if (!active) return;
    sound.unlock(); // the login tap counts as the user gesture
  }
  setStaffBar(ROLE, [dutySwitch(), sound.button(), logoutButton(ROLE, () => { stopRider(); startRider(); })]);
  tabs = tabBar([{ id: 'deliveries', label: 'Deliveries' }, { id: 'today', label: 'Today' }], selectTab);
  $('#staff-root').replaceChildren(tabs.node, el('section', { id: 'staff-panel', class: 'staff-panel rider-panel', role: 'tabpanel', 'aria-live': 'polite', tabindex: '-1' }));
  tabs.select(view.tab);
  document.addEventListener('pointerdown', sound.unlock, { once: true });

  poller = createPoller(
    async () => {
      const data = await call('/api/rider/orders');
      if (!active) return;
      board = data;
      $('#staff-role').textContent = `Rider · ${data.riderName}`;
      syncDuty();
      detectReady();
      updateTitle();
      tabs.badge('deliveries', board.onDuty ? board.ready.length : 0);
      renderDeliveries();
    },
    { interval: 5000, onStatus: (s) => s !== 'unauthorized' && setConnectionBanner(s) },
  );
  poller.start();
}

export function stopRider() {
  active = false;
  poller?.stop();
  poller = null;
  board = { onDuty: false, tripMaxOrders: 3, ready: [], mine: [], riderName: '' };
  seenReady = null;
  lastRendered = '';
  dutyButton = null;
  setConnectionBanner('online');
  document.removeEventListener('pointerdown', sound.unlock);
  document.title = PANEL_TITLE;
}
