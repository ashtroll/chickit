'use strict';
/**
 * Delivery rules shared by the rider panel, the butcher board and validation.
 */
const crypto = require('node:crypto');

/** Why a rider could not deliver. Keys are stored; labels are shown. */
const ATTEMPT_REASONS = Object.freeze({
  not_answering: 'Customer not answering',
  wrong_address: 'Wrong or incomplete address',
  refused: 'Customer refused the order',
  come_later: 'Customer asked to come later',
  other: 'Other',
});

/** Wrong delivery-code entries allowed before the order is flagged to the shop. */
const MAX_CODE_ATTEMPTS = 5;

/** A ready order waiting longer than this is highlighted on the butcher board. */
const READY_WAIT_ALERT_MS = 10 * 60 * 1000;

/** Random 4-digit code the customer gives the rider at the door. */
const newDeliveryCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');

module.exports = { ATTEMPT_REASONS, MAX_CODE_ATTEMPTS, READY_WAIT_ALERT_MS, newDeliveryCode };
