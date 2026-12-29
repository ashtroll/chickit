'use strict';
/**
 * How a weight of one product is priced.
 *
 * Up to 1 kg the shop sets each price by hand: 250 g, 500 g, 750 g and 1 kg
 * (small packs often cost a little more per kilo). Above 1 kg the price rises
 * in step with the weight at the 1 kg rate: 1.5 kg costs 1.5 x the 1 kg price.
 *
 * Weights are whole grams in 250 g steps; prices are whole rupees held as
 * paise. A whole-rupee rate times a 250 g multiple is always whole paise.
 * public/js/store.js mirrors this so the shop shows the same totals.
 */

const GRAM_STEP = 250;
const MAX_ORDER_GRAMS = 10000; // above this the customer asks for a bulk order instead
const SET_PRICE_GRAMS = Object.freeze([250, 500, 750, 1000]);

/** Product row (paise columns) -> { 250: paise, 500: ..., 750: ..., 1000: ... }. */
function setPricesOf(row) {
  const perKg = row.price_per_kg_paise;
  // A missing set price (never expected) falls back to the per-kg rate.
  const or = (paise, grams) => (paise > 0 ? paise : (perKg * grams) / 1000);
  return {
    250: or(row.price_250g_paise, 250),
    500: or(row.price_500g_paise, 500),
    750: or(row.price_750g_paise, 750),
    1000: perKg,
  };
}

/** Price in paise of `grams` (a 250 g multiple) of the product in `row`. */
function linePricePaise(row, grams) {
  if (grams <= 1000) return setPricesOf(row)[grams];
  return (row.price_per_kg_paise * grams) / 1000;
}

/** Starting set prices from a per-kg price: proportional, rounded to whole rupees. */
function suggestedPricesPaise(perKgPaise) {
  const at = (grams) => Math.max(100, Math.round((perKgPaise * grams) / 1000 / 100) * 100);
  return { price250gPaise: at(250), price500gPaise: at(500), price750gPaise: at(750) };
}

module.exports = { GRAM_STEP, MAX_ORDER_GRAMS, SET_PRICE_GRAMS, setPricesOf, linePricePaise, suggestedPricesPaise };
