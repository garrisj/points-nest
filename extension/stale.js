/**
 * stale.js
 * Accounts whose balance has not been read for a while. Feeds the card tag
 * and the "Not updated lately" list in the popup, and the toolbar badge
 * when nothing is expiring (background.js).
 *
 * Works on the popup's rows from owners.js `poolAccounts`, so a pool counts
 * as fresh when any of its cards was read. Left out: zero balances, and
 * accounts the user ticked to ignore on the settings page.
 */

const STALE_AFTER_KEY = "staleAfterDays";
const DEFAULT_STALE_AFTER_DAYS = 90;
const STALE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days since a row's balance was last read.
 */
function daysSinceRead(row, now) {
  return Math.floor((now - new Date(row.lastUpdated).getTime()) / STALE_DAY_MS);
}

/**
 * True when a row has gone unread longer than `staleDays` and is worth
 * flagging: it holds points and not every account in it is ignored.
 */
function isStale(row, staleDays, now) {
  const members = row.members || [row];
  return row.points > 0 && !members.every((member) => member.staleIgnored) && daysSinceRead(row, now) > staleDays;
}

/**
 * Stale rows grouped by program and owner, stalest first:
 * [{ program, owner, rows, days, url }]. `url` is the saved page of the
 * stalest account in the group, to open from the popup.
 */
function getStaleGroups(rows, staleDays, now) {
  const groups = {};
  rows
    .filter((row) => !row.combined && isStale(row, staleDays, now))
    .forEach((row) => {
      const program = getValueKey(row);
      const key = `${program}|${row.owner}`;
      (groups[key] = groups[key] || { program, owner: row.owner, rows: [] }).rows.push(row);
    });

  return Object.values(groups)
    .map((group) => {
      const stalest = group.rows.reduce((a, b) => (daysSinceRead(a, now) >= daysSinceRead(b, now) ? a : b));
      return { ...group, days: daysSinceRead(stalest, now), url: stalest.scrapedUrl };
    })
    .sort((a, b) => b.days - a.days);
}

/**
 * Loads the stale threshold in days, or the default.
 */
function loadStaleAfter(callback) {
  store.get(STALE_AFTER_KEY, (stored) => callback(stored[STALE_AFTER_KEY] || DEFAULT_STALE_AFTER_DAYS));
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = { STALE_AFTER_KEY, DEFAULT_STALE_AFTER_DAYS, daysSinceRead, isStale, getStaleGroups, loadStaleAfter };
}
