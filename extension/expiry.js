/**
 * expiry.js
 * What expires soon: balance points with an expiry date, and active credits,
 * certificates and funds with one. Feeds the toolbar badge (background.js)
 * and the popup's "Expiring soon" list. Works on the stored state alone.
 */

const EXPIRY_WINDOW_KEY = "expiryWindowDays";
const DEFAULT_EXPIRY_WINDOW_DAYS = 90;
// Inside this many days an item shows as urgent (red); otherwise amber
const URGENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days from today to a YYYY-MM-DD date, both taken as local dates.
 */
function daysUntil(isoDate, now) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${isoDate}T00:00:00`) - today) / DAY_MS);
}

/**
 * Items that expire from today through `windowDays` days ahead, soonest
 * first: [{ account, holding, amount, unit, label, expiresOn, daysLeft }].
 * For a balance, `amount` is the part that expires.
 */
function getExpiring(state, windowDays, now) {
  const items = [];
  Object.values(state.holdings || {}).forEach((holding) => {
    const account = state.accounts[holding.accountKey];
    if (!account || !holding.expiresOn || holding.state === "gone") return;
    const daysLeft = daysUntil(holding.expiresOn, now);
    if (daysLeft < 0 || daysLeft > windowDays) return;

    const isBalance = holding.type === "balance";
    items.push({
      account,
      holding,
      // The part that expires, where the page says, else all of it
      amount: holding.expiringAmount != null ? holding.expiringAmount : holding.amount,
      unit: holding.unit,
      label: isBalance ? "points" : holding.label,
      expiresOn: holding.expiresOn,
      daysLeft,
    });
  });
  return items.sort((a, b) => a.daysLeft - b.daysLeft);
}

/**
 * Loads the look-ahead window in days, or the default.
 */
function loadExpiryWindow(callback) {
  store.get(EXPIRY_WINDOW_KEY, (stored) => callback(stored[EXPIRY_WINDOW_KEY] || DEFAULT_EXPIRY_WINDOW_DAYS));
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = { EXPIRY_WINDOW_KEY, DEFAULT_EXPIRY_WINDOW_DAYS, URGENT_DAYS, daysUntil, getExpiring, loadExpiryWindow };
}
