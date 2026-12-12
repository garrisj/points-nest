/**
 * expiry.js
 * When points expire, as read by a site's `fields` (see fields.js).
 */

// Look this many days ahead for points about to expire
const EXPIRY_WINDOW_DAYS = 90;
// Inside this many days an expiry shows as urgent (red); otherwise amber
const URGENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days from today to a YYYY-MM-DD date, both taken as local dates.
 */
function daysUntil(isoDate, now = Date.now()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${isoDate}T00:00:00`) - today) / DAY_MS);
}

/**
 * "urgent" within URGENT_DAYS, "soon" within EXPIRY_WINDOW_DAYS, else "".
 */
function getExpiryLevel(isoDate, now = Date.now()) {
  const days = daysUntil(isoDate, now);
  if (days <= URGENT_DAYS) return "urgent";
  return days <= EXPIRY_WINDOW_DAYS ? "soon" : "";
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = { EXPIRY_WINDOW_DAYS, URGENT_DAYS, daysUntil, getExpiryLevel };
}
