'use strict';
/**
 * The business runs on India Standard Time (UTC+05:30, no daylight saving).
 * All timestamps are stored as UTC epoch milliseconds; "today" and date
 * filters are computed in IST.
 */
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start (inclusive) and end (exclusive) of the IST calendar day containing `now`. */
function istDayBounds(now = Date.now()) {
  const start = Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
  return { start, end: start + DAY_MS };
}

/** Parse "YYYY-MM-DD" as an IST calendar date; returns epoch ms of its IST midnight, or null. */
function parseIstDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const utcMidnight = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(utcMidnight)) return null;
  // Reject impossible dates such as 2026-02-31 (Date.parse rolls them over).
  if (new Date(utcMidnight).toISOString().slice(0, 10) !== value) return null;
  return utcMidnight - IST_OFFSET_MS;
}

module.exports = { IST_OFFSET_MS, DAY_MS, istDayBounds, parseIstDate };
