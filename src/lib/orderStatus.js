'use strict';
/**
 * Order lifecycle (state machine). This module is the single source of truth
 * for which status changes are allowed; the server rejects everything else.
 *
 *   placed ──► accepted ──► preparing ──► ready ──► out_for_delivery ──► delivered
 *     │           │             │           │               │
 *     └► rejected └─────────────┴───────────┴───────────────┴──► cancelled
 *
 * - "rejected": the shop declines a new order (needs a reason).
 * - "cancelled": an accepted order is stopped, e.g. the customer phoned to cancel
 *   or could not be reached at the door (needs a reason). Placed orders may also
 *   be cancelled when the customer calls before the shop accepts.
 * - delivered / rejected / cancelled are terminal and can never be overwritten.
 */
const STATUSES = Object.freeze([
  'placed',
  'accepted',
  'preparing',
  'ready',
  'out_for_delivery',
  'delivered',
  'rejected',
  'cancelled',
]);

const TRANSITIONS = Object.freeze({
  placed: ['accepted', 'rejected', 'cancelled'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['out_for_delivery', 'cancelled'],
  out_for_delivery: ['delivered', 'cancelled'],
  delivered: [],
  rejected: [],
  cancelled: [],
});

const TERMINAL = Object.freeze(['delivered', 'rejected', 'cancelled']);
const ACTIVE = Object.freeze(STATUSES.filter((s) => !TERMINAL.includes(s)));
const REQUIRES_REASON = Object.freeze(['rejected', 'cancelled']);

/** Customer-facing stages: internal statuses collapse into a simple timeline. */
const CUSTOMER_STAGE = Object.freeze({
  placed: 'placed',
  accepted: 'cutting',
  preparing: 'cutting',
  ready: 'cutting',
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
  rejected: 'cancelled',
  cancelled: 'cancelled',
});

const isStatus = (s) => typeof s === 'string' && STATUSES.includes(s);
const canTransition = (from, to) => isStatus(from) && isStatus(to) && TRANSITIONS[from].includes(to);

module.exports = {
  STATUSES,
  TRANSITIONS,
  TERMINAL,
  ACTIVE,
  REQUIRES_REASON,
  CUSTOMER_STAGE,
  isStatus,
  canTransition,
};
