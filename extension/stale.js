/**
 * stale.js
 * Accounts whose balance has not been read for a while, for the "not
 * updated" box in the popup. Left out: zero balances, and accounts ticked
 * Ignore on the settings page.
 */

const STALE_AFTER_KEY = "staleAfterDays";
const DEFAULT_STALE_AFTER_DAYS = 90;
const STALE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days since an account's balance was last read.
 */
function daysSinceRead(account, now = Date.now()) {
  return Math.floor((now - new Date(account.lastUpdated).getTime()) / STALE_DAY_MS);
}

/**
 * Accounts unread for more than `staleDays`, stalest first.
 */
function getStaleAccounts(accounts, staleDays, now = Date.now()) {
  return accounts
    .filter((a) => a.points > 0 && !a.staleIgnored && daysSinceRead(a, now) > staleDays)
    .sort((a, b) => new Date(a.lastUpdated) - new Date(b.lastUpdated));
}

/**
 * Loads the threshold in days, or the default.
 */
function loadStaleAfter(callback) {
  chrome.storage.sync.get([STALE_AFTER_KEY], (stored) =>
    callback(stored[STALE_AFTER_KEY] || DEFAULT_STALE_AFTER_DAYS),
  );
}
