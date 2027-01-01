// Order confirmation + live tracking (#track/<token>). Polls every 5 s until the order is closed.
import { el, $, api, formatINR, formatKg, formatTime, formatDateTime, createPoller, toast, withBusy, PAYMENT_LABELS, isExpectingPayment, openThankYou, telHref, orderSummary } from './lib.js';
import { payForOrder } from './pay.js';

const STAGES = [
  { key: 'placed', label: 'Order placed', hint: 'The shop has your order.' },
  { key: 'cutting', label: 'Being cut fresh', hint: 'Your order is being cleaned and cut.' },
  { key: 'out_for_delivery', label: 'Out for delivery', hint: 'The rider is on the way. Keep your phone nearby.' },
  { key: 'delivered', label: 'Delivered', hint: 'Enjoy your meal.' },
];

let poller = null;
let thanks = false; // this visit is the thank-you page of a new order
let currentShopPhone = '';

/** Customers control marketing consent here (DPDP Act: withdrawing must be as easy as giving). */
function offersBox(order, token, shopPhone) {
  const on = Boolean(order.marketingConsent);
  const button = el('button', {
    type: 'button',
    class: 'btn btn--outline btn--sm',
    text: on ? 'Stop offers' : 'Send me offers',
    onclick: async () => {
      button.disabled = true;
      try {
        const result = await api(`/api/orders/${encodeURIComponent(token)}/marketing`, { method: 'POST', body: { marketingConsent: !on } });
        order.marketingConsent = result.marketingConsent;
        toast(result.marketingConsent ? 'You will get offers and new arrivals.' : 'Done. We will not send you offers.', 'success');
        render(order, token, shopPhone);
      } catch (err) {
        toast(err.message, 'error', 5000);
        button.disabled = false;
      }
    },
  });
  return el(
    'section',
    { class: 'track__section track__offers', 'aria-labelledby': 'track-offers-title' },
    el('h2', { id: 'track-offers-title' }, 'Offers by SMS or WhatsApp'),
    el('p', {}, on ? 'You get offers and new arrivals from the shop.' : 'You do not get offers from the shop.'),
    button,
  );
}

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

/** The code the customer gives the rider at the door, on the same LED readout as the shop's scale. */
function handover(code) {
  return el(
    'section',
    { class: 'handover', 'aria-labelledby': 'handover-title' },
    el('p', { class: 'handover__readout' }, el('span', { 'aria-hidden': 'true' }, code), el('span', { class: 'visually-hidden' }, code.split('').join(' '))),
    el('h2', { class: 'handover__title', id: 'handover-title' }, 'Your delivery code'),
    el('p', { class: 'handover__hint' }, 'Tell this code to the rider when your order arrives. They need it to hand over your order.'),
  );
}

function riderCard(rider) {
  return el(
    'div',
    { class: 'rider-card' },
    el('p', {}, `${rider.firstName} is bringing your order`),
    el('a', { class: 'btn btn--outline btn--sm', href: `tel:+91${rider.phone}` }, `Call ${rider.firstName}`),
  );
}

const awaitingPayment = (order) => order.paymentMethod === 'online' && order.paymentStatus === 'pending' && !order.isClosed;

/** Unpaid online order: the shop does not see it until it is paid. */
function payBox(order, token) {
  const button = el('button', {
    type: 'button',
    class: 'btn btn--primary btn--lg',
    text: `Pay ${formatINR(order.total)} now`,
    onclick: (event) =>
      withBusy(event.currentTarget, async () => {
        try {
          const outcome = await payForOrder(token);
          if (outcome === 'paid') {
            toast('Payment received. The shop has your order.', 'success');
            const fresh = await api(`/api/orders/${encodeURIComponent(token)}`, { retries: 1 });
            render(fresh, token, currentShopPhone);
          }
        } catch (err) {
          toast(err.message, 'error', 6000);
        }
      }),
  });
  const onDelivery = payOnDeliveryAllowed(order.total);
  const change = el('button', {
    type: 'button',
    class: 'btn btn--outline btn--lg',
    text: onDelivery ? 'Pay on delivery instead' : 'Cancel and return to cart',
    onclick: (event) => withBusy(event.currentTarget, () => leaveUnpaid(token, onDelivery)),
  });
  return el(
    'section',
    { class: 'notice notice--warn track__section track__pay', 'aria-labelledby': 'track-pay-title' },
    el('h2', { id: 'track-pay-title' }, 'Payment not completed'),
    el('p', {}, 'Your order is saved but the shop starts only after payment. Unpaid orders are cancelled automatically after a while.'),
    el('div', { class: 'track__pay-actions' }, button, change),
    el('p', { class: 'field__hint' }, onDelivery ? onDeliveryHint() : backToCartHint()),
  );
}

/** The shop's payment options: they decide what an unpaid order may do besides "Pay now". */
let trackConfig = {};
async function loadTrackConfig() {
  try {
    trackConfig = await api('/api/config', { retries: 1 });
  } catch {
    /* without the limit, the page only offers the way back to the cart */
  }
}
const offersPayOnDelivery = () => ['cod', 'upi_on_delivery'].some((m) => (trackConfig.paymentMethods || []).includes(m));
function payOnDeliveryAllowed(total) {
  const max = trackConfig.codMaxAmount || 0;
  return offersPayOnDelivery() && (!max || total <= max);
}
function onDeliveryHint() {
  const methods = trackConfig.paymentMethods || [];
  const how = [methods.includes('cod') && 'cash', methods.includes('upi_on_delivery') && 'UPI'].filter(Boolean).join(' or ');
  const max = trackConfig.codMaxAmount || 0;
  return `${max ? `Orders up to ${formatINR(max)}` : 'Orders'} can be paid in ${how} when the order arrives.`;
}

function backToCartHint() {
  const limit = offersPayOnDelivery() ? `Pay on delivery is only for orders up to ${formatINR(trackConfig.codMaxAmount)}. ` : '';
  return `${limit}If you cancel, these items go back in your cart.`;
}

/**
 * Cancels the unpaid order (nothing was charged) and goes back to the counter
 * with the same items in the cart. Within the pay on delivery limit the counter
 * opens checkout with that picked; above it, the customer lands in the cart.
 */
async function leaveUnpaid(token, payOnDelivery) {
  let result;
  let lines = [];
  try {
    ({ result, items: lines = [] } = await api(`/api/orders/${encodeURIComponent(token)}/payment/cancel`, { method: 'POST', retries: 2 }));
  } catch (err) {
    toast(err.message, 'error', 6000);
    return;
  }
  if (result === 'paid') {
    toast('Your payment went through, so the order stands.', 'success', 6000);
    const fresh = await api(`/api/orders/${encodeURIComponent(token)}`, { retries: 1 });
    render(fresh, token, currentShopPhone);
    return;
  }
  const items = Object.fromEntries(lines.map((i) => [i.productId, i.grams]));
  try {
    sessionStorage.setItem('chickit.changePayment', JSON.stringify({ token, items, payOnDelivery }));
  } catch {
    /* storage blocked: the counter opens with whatever cart it has */
  }
  location.hash = '';
}

/** What the customer needs to know about the money. */
function paymentLine(order) {
  if (order.paymentMethod !== 'online') {
    return order.isClosed ? PAYMENT_LABELS[order.paymentMethod] : `Pay at delivery: ${PAYMENT_LABELS[order.paymentMethod]}`;
  }
  switch (order.paymentStatus) {
    case 'pending': return 'To pay online';
    case 'expired': return 'Not paid';
    case 'refund_pending':
    case 'refund_failed': return 'Paid online, refund in progress';
    case 'refunded': return 'Paid online, refunded';
    default: return 'Paid online';
  }
}

function refundNotice(order) {
  if (order.paymentStatus === 'refunded') return 'Your payment has been refunded in full. Banks usually take 5 to 7 working days to show it.';
  if (order.paymentStatus === 'refund_pending' || order.paymentStatus === 'refund_failed') {
    return 'A full refund of your payment has been started. Banks usually take 5 to 7 working days to show it.';
  }
  return null;
}

function heading(order) {
  if (awaitingPayment(order)) return 'Complete your payment';
  if (order.stage === 'cancelled') return 'This order was cancelled';
  if (order.stage === 'delivered') return 'Delivered. Thank you!';
  return thanks && order.stage === 'placed' ? 'Thank you! Your order is placed.' : 'Your order';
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
  // An online order made on this device has just been paid: thank them, once.
  if (order.paymentStatus === 'paid' && order.stage !== 'cancelled' && isExpectingPayment(token) && openThankYou(token, { replace: true })) {
    stopTrack();
    return;
  }

  // replaceChildren() would print null as text, so drop the empty slots first.
  currentShopPhone = shopPhone;
  const unpaid = awaitingPayment(order);
  const cancelText =
    order.paymentStatus === 'expired'
      ? 'The payment was not completed in time, so the order was cancelled. Nothing was charged.'
      : order.cancelReason
        ? `Reason from the shop: ${order.cancelReason}`
        : 'The shop cancelled this order.';
  const refund = refundNotice(order);
  const parts = [
    thanks && order.stage === 'placed' && !unpaid ? el('p', { class: 'track__eyebrow' }, 'We have received your order') : null,
    el('h1', { class: 'track__title' }, heading(order)),
    // The customer sees what they ordered; the order number is on the receipt.
    el('p', { class: 'track__meta' }, el('span', { class: 'track__summary' }, orderSummary(order.items)), `Placed ${formatDateTime(order.createdAt)}`),
    order.stage === 'cancelled'
      ? el('div', { class: 'notice notice--warn track__section' }, cancelText)
      : null,
    refund ? el('div', { class: 'notice track__section' }, refund) : null,
    unpaid ? payBox(order, token) : null,
    unpaid ? null : timeline(order),
    order.rider ? riderCard(order.rider) : null,
    order.deliveryCode && !unpaid ? handover(order.deliveryCode) : null,
    order.isClosed ? null : trackingLinkBox(`${location.origin}/#track/${token}`),
    el(
      'section',
      { class: 'track__section', 'aria-labelledby': 'track-items-title' },
      el('h2', { id: 'track-items-title' }, 'Your order'),
      el(
        'ul',
        { class: 'track-items' },
        order.items.map((i) =>
          el('li', {}, el('span', {}, i.quantityKg <= 1 ? `${i.name}, ${formatKg(i.quantityKg)}` : `${i.name}, ${formatKg(i.quantityKg)} at ${formatINR(i.pricePerKg)}/kg`), el('strong', {}, formatINR(i.lineTotal))),
        ),
      ),
      el(
        'dl',
        { class: 'totals track__section' },
        el('div', {}, el('dt', {}, 'Subtotal'), el('dd', {}, formatINR(order.subtotal))),
        el('div', {}, el('dt', {}, 'Delivery'), el('dd', {}, order.deliveryFee ? formatINR(order.deliveryFee) : 'Free')),
        el('div', { class: 'totals__grand' }, el('dt', {}, paymentLine(order)), el('dd', {}, formatINR(order.total))),
      ),
      el(
        'p',
        { class: 'track__receipt' },
        el('a', { class: 'btn btn--outline btn--sm', href: `/api/orders/${encodeURIComponent(token)}/receipt`, download: true }, 'Download receipt (PDF)'),
      ),
    ),
    el(
      'section',
      { class: 'track__section', 'aria-labelledby': 'track-addr-title' },
      el('h2', { id: 'track-addr-title' }, 'Delivering to'),
      el('p', {}, el('strong', {}, order.customerName), ` (${order.phoneMasked})`),
      el('p', { class: 'pre-line' }, order.address),
      order.landmark ? el('p', {}, `Landmark: ${order.landmark}`) : null,
      order.hasLocation ? el('p', {}, 'You shared your exact location with the rider.') : null,
    ),
    shopPhone && !order.isClosed
      ? el('p', { class: 'track__section' }, 'Need to change or cancel? Call the shop on ', el('a', { href: telHref(shopPhone) }, shopPhone), '.')
      : null,
    offersBox(order, token, shopPhone),
    order.isClosed ? null : el('p', { class: 'track__poll', id: 'track-poll' }, 'This page updates by itself every few seconds.'),
  ];
  $('#track-root').replaceChildren(...parts.filter(Boolean));
}

export function startTrack(token, shopPhone = '', { thanks: isThankYou = false } = {}) {
  stopTrack();
  thanks = isThankYou;
  const root = $('#track-root');
  root.replaceChildren(el('p', { class: 'notice' }, 'Loading your order…'));
  root.focus();
  let lastStage = null;
  const configReady = loadTrackConfig().then(() => {
    if (!shopPhone) shopPhone = trackConfig.shopPhone || '';
  });
  const mine = createPoller(
    async () => {
      const order = await api(`/api/orders/${encodeURIComponent(token)}`, { retries: 1 });
      if (lastStage && lastStage !== order.stage) toast('Your order status has been updated.', 'success');
      lastStage = order.stage;
      if (awaitingPayment(order)) await configReady; // the order's total against the shop's limit picks the button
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
