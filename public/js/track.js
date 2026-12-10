// Order confirmation + live tracking (#track/<token>). Polls every 5 s until the order is closed.
import { el, $, api, formatINR, formatKg, formatTime, formatDateTime, createPoller, toast, PAYMENT_LABELS, JUST_PLACED_KEY, telHref } from './lib.js';

const STAGES = [
  { key: 'placed', label: 'Order placed', hint: 'The shop has your order.' },
  { key: 'cutting', label: 'Being cut fresh', hint: 'Your chicken is being cleaned and cut.' },
  { key: 'out_for_delivery', label: 'Out for delivery', hint: 'The rider is on the way. Keep your phone nearby.' },
  { key: 'delivered', label: 'Delivered', hint: 'Enjoy your meal.' },
];

let poller = null;
let firstLoad = true;

function timelineStep({ label, cls = '', at = null, hint = null, current = false }) {
  return el(
    'li',
    { class: cls, 'aria-current': current ? 'step' : null },
    el('span', { class: 'timeline__dot', 'aria-hidden': 'true' }),
    el(
      'div',
      {},
      el('p', { class: 'timeline__label' }, label),
      at ? el('p', { class: 'timeline__time' }, formatTime(at)) : null,
      hint ? el('p', { class: 'timeline__time' }, hint) : null,
    ),
  );
}

function timeline(order) {
  const times = order.stageTimes;
  let steps;
  if (order.stage === 'cancelled') {
    // Show only the stages the order actually reached, then the cancellation.
    steps = STAGES.filter((stage) => times[stage.key]).map((stage) =>
      timelineStep({ label: stage.label, cls: 'is-done', at: times[stage.key] }),
    );
    steps.push(timelineStep({ label: 'Cancelled', cls: 'is-cancelled', at: times.cancelled, current: true }));
  } else {
    const currentIndex = STAGES.findIndex((s) => s.key === order.stage);
    steps = STAGES.map((stage, i) => {
      const isCurrent = i === currentIndex && stage.key !== 'delivered';
      let cls = '';
      if (isCurrent) cls = 'is-current';
      else if (i <= currentIndex) cls = 'is-done';
      return timelineStep({ label: stage.label, cls, at: times[stage.key], hint: isCurrent ? stage.hint : null, current: isCurrent });
    });
  }
  return el('ol', { class: 'timeline', 'aria-label': 'Order progress' }, steps);
}

function heading(order, isNew) {
  if (order.stage === 'cancelled') return 'This order was cancelled';
  if (order.stage === 'delivered') return 'Delivered. Thank you!';
  return isNew ? 'Order placed!' : `Order ${order.orderNumber}`;
}

function trackingLinkBox(link) {
  const copyBtn = el('button', {
    type: 'button',
    class: 'btn btn--outline btn--sm',
    text: 'Copy link',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(link);
        toast('Tracking link copied.', 'success');
      } catch {
        $('#track-link-input').select();
        toast('Select the link and copy it.', 'info');
      }
    },
  });
  return el(
    'div',
    { class: 'track__link' },
    el('label', { for: 'track-link-input' }, el('strong', {}, 'Save this link to check your order later')),
    el('input', { id: 'track-link-input', readonly: true, value: link }),
    el('div', { class: 'track__link-row' }, copyBtn),
    el('p', { class: 'field__hint' }, 'Anyone with this link can see the order, so share it only with people you trust.'),
  );
}

function render(order, token, shopPhone) {
  const isNew = firstLoad && sessionStorage.getItem(JUST_PLACED_KEY) === token;

  // replaceChildren() would print null as text, so drop the empty slots first.
  const parts = [
    isNew && order.stage === 'placed' ? el('p', { class: 'track__eyebrow' }, 'We have received your order') : null,
    el('h1', { class: 'track__title' }, heading(order, isNew)),
    el('p', { class: 'track__meta' }, `Order ${order.orderNumber}, placed ${formatDateTime(order.createdAt)}`),
    order.stage === 'cancelled'
      ? el('div', { class: 'notice notice--warn track__section' }, order.cancelReason ? `Reason from the shop: ${order.cancelReason}` : 'The shop cancelled this order.')
      : null,
    timeline(order),
    order.isClosed ? null : trackingLinkBox(`${location.origin}/#track/${token}`),
    el(
      'section',
      { class: 'track__section', 'aria-labelledby': 'track-items-title' },
      el('h2', { id: 'track-items-title' }, 'Your order'),
      el(
        'ul',
        { class: 'track-items' },
        order.items.map((i) =>
          el('li', {}, el('span', {}, `${i.name}, ${formatKg(i.quantityKg)} at ${formatINR(i.pricePerKg)}/kg`), el('strong', {}, formatINR(i.lineTotal))),
        ),
      ),
      el(
        'dl',
        { class: 'totals track__section' },
        el('div', {}, el('dt', {}, 'Subtotal'), el('dd', {}, formatINR(order.subtotal))),
        el('div', {}, el('dt', {}, 'Delivery'), el('dd', {}, order.deliveryFee ? formatINR(order.deliveryFee) : 'Free')),
        el('div', { class: 'totals__grand' }, el('dt', {}, `Pay at delivery: ${PAYMENT_LABELS[order.paymentMethod]}`), el('dd', {}, formatINR(order.total))),
      ),
    ),
    el(
      'section',
      { class: 'track__section', 'aria-labelledby': 'track-addr-title' },
      el('h2', { id: 'track-addr-title' }, 'Delivering to'),
      el('p', {}, el('strong', {}, order.customerName), ` (${order.phoneMasked})`),
      el('p', { class: 'pre-line' }, order.address),
      order.landmark ? el('p', {}, `Landmark: ${order.landmark}`) : null,
    ),
    shopPhone && !order.isClosed
      ? el('p', { class: 'track__section' }, 'Need to change or cancel? Call the shop on ', el('a', { href: telHref(shopPhone) }, shopPhone), '.')
      : null,
    order.isClosed ? null : el('p', { class: 'track__poll', id: 'track-poll' }, 'This page updates by itself every few seconds.'),
  ];
  $('#track-root').replaceChildren(...parts.filter(Boolean));
  if (isNew) sessionStorage.removeItem(JUST_PLACED_KEY);
  firstLoad = false;
}

export function startTrack(token, shopPhone = '') {
  stopTrack();
  firstLoad = true;
  const root = $('#track-root');
  root.replaceChildren(el('p', { class: 'notice' }, 'Loading your order…'));
  root.focus();
  let lastStage = null;
  if (!shopPhone) {
    api('/api/config')
      .then((cfg) => {
        shopPhone = cfg.shopPhone || '';
      })
      .catch(() => {});
  }
  const mine = createPoller(
    async () => {
      const order = await api(`/api/orders/${encodeURIComponent(token)}`, { retries: 1 });
      if (lastStage && lastStage !== order.stage) toast('Your order status has been updated.', 'success');
      lastStage = order.stage;
      if (poller !== mine) return; // navigated away while the request was in flight
      render(order, token, shopPhone);
      if (order.isClosed) mine.stop();
    },
    {
      interval: 5000,
      onStatus(state, err) {
        if (poller !== mine) return;
        const note = $('#track-poll');
        if (state === 'offline') {
          if (err?.status === 404) {
            mine.stop();
            root.replaceChildren(
              el('h1', { class: 'track__title' }, 'Order not found'),
              el('p', { class: 'notice notice--error' }, 'Check that you opened the full tracking link from your confirmation.'),
              el('p', { class: 'track__section' }, el('a', { href: '/', class: 'btn btn--primary' }, 'Go to the shop')),
            );
            return;
          }
          if (note) note.textContent = 'Connection lost. Retrying…';
          else root.replaceChildren(el('p', { class: 'notice notice--error' }, `${err.message} Retrying…`));
        }
      },
    },
  );
  poller = mine;
  poller.start();
}

export function stopTrack() {
  poller?.stop();
  poller = null;
}
