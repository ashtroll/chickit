'use strict';
/**
 * Ordering hours. The shop takes orders only inside a daily window in India
 * time (ORDER_HOURS, default 06:00-21:00). Outside it the checkout refuses new
 * orders; customers can still browse and fill their cart.
 */
const { IST_OFFSET_MS, DAY_MS } = require('./time');

const MINUTE_MS = 60 * 1000;

/** "HH:MM-HH:MM" (24-hour, India time) -> { open, close } in minutes after midnight, or null if invalid. */
function parseOrderHours(text) {
  const match = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(String(text ?? ''));
  if (!match) return null;
  const [oh, om, ch, cm] = match.slice(1).map(Number);
  if (om > 59 || cm > 59) return null;
  const open = oh * 60 + om;
  const close = ch * 60 + cm;
  if (open > 1440 || close > 1440 || open >= close) return null;
  return { open, close };
}

/** Minutes after midnight (India time) at `now`. */
const istMinute = (now) => Math.floor((((now + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS / MINUTE_MS);

/** Epoch ms of today's (India time) midnight. */
const istMidnight = (now) => Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;

/** "6 am", "9 pm", "9:30 pm", "12 noon", "midnight". */
function clockLabel(minutes) {
  const m = minutes % 1440;
  if (m === 0) return 'midnight';
  if (m === 720) return '12 noon';
  const h = Math.floor(m / 60);
  const min = m % 60;
  const h12 = h % 12 || 12;
  return `${h12}${min ? `:${String(min).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
}

/**
 * Whether orders are taken at `now`, plus when the window next opens and when
 * the current one closes (epoch ms), for messages and the storefront countdown.
 */
function orderingStatus(hours, now = Date.now()) {
  const minute = istMinute(now);
  const midnight = istMidnight(now);
  const isOpen = minute >= hours.open && minute < hours.close;
  const opensAt = minute < hours.open ? midnight + hours.open * MINUTE_MS : midnight + DAY_MS + hours.open * MINUTE_MS;
  return {
    isOpen,
    opensAt: isOpen ? null : opensAt,
    closesAt: isOpen ? midnight + hours.close * MINUTE_MS : null,
    openLabel: clockLabel(hours.open),
    closeLabel: clockLabel(hours.close),
  };
}

/** The customer-facing sentence used when an order comes in outside the window. */
function closedMessage(hours) {
  return `We take orders from ${clockLabel(hours.open)} to ${clockLabel(hours.close)}. Please order again after ${clockLabel(hours.open)}.`;
}

module.exports = { parseOrderHours, orderingStatus, closedMessage, clockLabel, istMinute };
