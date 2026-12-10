// Order confirmation + live tracking (#track/<token>). Polls every 5 s until the order is closed.
import { el, $, api, formatINR, formatKg, formatTime, formatDateTime, createPoller, toast, PAYMENT_LABELS } from './lib.js';

const STAGES = [
  { key: 'placed', label: 'Order placed', hint: 'The shop has your order.' },
  { key: 'cutting', label: 'Being cut fresh', hint: 'Your chicken is being cleaned and cut.' },
  { key: 'out_for_delivery', label: 'Out for delivery', hint: 'The rider is on the way. Keep your phone nearby.' },
  { key: 'delivered', label: 'Delivered', hint: 'Enjoy your meal.' },
];

let poller = null;
let firstLoad = true;

function timeline(order) {
  const cancelled = order.stage === 'cancelled';
  const currentIndex = STAGES.findIndex((s) => s.key === order.stage);
  const items = STAGES.map((stage, i) => {
    let cls = '';
    if (!cancelled && i < currentIndex) cls = 'is-done';
    if (!cancelled && i === currentIndex) cls = stage.key === 'delivered' ? 'is-done' : 'is-current';
    if (cancelled && order.stageTimes[stage.key]) cls = 'is-done';
    const at = order.stageTimes[stage.key];
    return el(
      'li',
      { class: cls, 'aria-current': cls === 'is-current' ? 'step' : null },
      el('span', { class: 'timeline__dot', 'aria-hidden': 'true' }),
      el(
        'div',
        {},
        el('p', { class: 'timeline__label' }, stage.label),
        at ? el('p', { class: 'timeline__time' }, formatTime(at)) : null,
        cls === 'is-current' ? el('p', { class: 'timeline__time' }, stage.hint) : null,
      ),
    );
  });
  if (cancelled) {
    const kept = items.filter((_, i) => order.stageTimes[STAGES[i].key]);
    kept.push(
      el(
        'li',
        { class: 'is-cancelled', 'aria-current': 'step' },
        el('span', { class: 'timeline__dot', 'aria-hidden': 'true' }),
        el(
          'div',
          {},
          el('p', { class: 'timeline__label' }, 'Cancelled'),
          order.stageTimes.cancelled ? el('p', { class: 'timeline__time' }, formatTime(order.stageTimes.cancelled)) : null,
        ),
      ),
    );
    return el('ol', { class: 'timeline', 'aria-label': 'Order progress' }, kept);
  }
  return el('ol', { class: 'timeline', 'aria-label': 'Order progress' }, items);
}

function heading(order, isNew) {
  if (order.stage === 'cancelled') return 'This order was cancelled';
  if (order.stage === 'delivered') return 'Delivered. Thank you!';
  return isNew ? 'Order placed!' : `Order ${order.orderNumber}`;
}

function render(order, token, shopPhone) {
  const isNew = firstLoad && sessionStorage.getItem('freshcut.justPlaced') === token;
  const link = `${location.origin}/#track/${token}`;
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

  // replaceChildren() would print null as text, so drop the empty slots first.
  const parts = [
    isNew && order.stage === 'placed' ? el('p', { class: 'track__eyebrow' }, 'We have received your order') : null,
    el('h1', { class: 'track__title' }, heading(order, isNew)),
    el('p', { class: 'track__meta' }, `Order ${order.orderNumber}, placed ${formatDateTime(order.createdAt)}`),
    order.stage === 'cancelled'
      ? el('div', { class: 'notice notice--warn track__section' }, order.cancelReason ? `Reason from the shop: ${order.cancelReason}` : 'The shop cancelled this order.')
      : null,
    timeline(order),
    order.isClosed
      ? null
      : el(
          'div',
          { class: 'track__link' },
          el('label', { for: 'track-link-input' }, el('strong', {}, 'Save this link to check your order later')),
          el('input', { id: 'track-link-input', readonly: true, value: link }),
          el('div', { class: 'track__link-row' }, copyBtn),
          el('p', { class: 'field__hint' }, 'Anyone with this link can see the order, so share it only with people you trust.'),
        ),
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
      ? el('p', { class: 'track__section' }, 'Need to change or cancel? Call the shop on ', el('a', { href: `tel:${shopPhone.replace(/[^\d+]/g, '')}` }, shopPhone), '.')
      : null,
    order.isClosed ? null : el('p', { class: 'track__poll', id: 'track-poll' }, 'This page updates by itself every few seconds.'),
  ];
  $('#track-root').replaceChildren(...parts.filter(Boolean));
  if (isNew) sessionStorage.removeItem('freshcut.justPlaced');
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
  poller = createPoller(
    async () => {
      const order = await api(`/api/orders/${encodeURIComponent(token)}`, { retries: 1 });
      if (lastStage && lastStage !== order.stage) toast('Your order status has been updated.', 'success');
      lastStage = order.stage;
      render(order, token, shopPhone);
      if (order.isClosed) poller.stop();
    },
    {
      interval: 5000,
      onStatus(state, err) {
        const note = $('#track-poll');
        if (state === 'offline') {
          if (err?.status === 404) {
            poller.stop();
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
  poller.start();
}

export function stopTrack() {
  poller?.stop();
  poller = null;
}
