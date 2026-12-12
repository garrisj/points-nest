/**
 * layout.js
 * How the data model sits in chrome.storage.sync.
 *
 * Sync caps one item at 8 KB and all items at 100 KB, so each account gets
 * items of its own:
 * - `a:<accountKey>`: the account and its holdings. A field that holds its
 *   default value, or that the key already gives, is left out, and dates are
 *   base-36 milliseconds.
 * - `h:<accountKey>`: the balance history, packed as "time:points,..." in
 *   base 36, oldest first.
 * Settings (valuations, viewMode and the rest) sit under their own keys.
 *
 * `fromItems` and `toItems` convert between these items and the version 2
 * shape that the backup file carries: `accounts`, `holdings` and one
 * `events:<holdingId>` list per balance.
 */

const ACCOUNT_PREFIX = "a:";
const HISTORY_PREFIX = "h:";
const DATE_FIELDS = ["firstSeenAt", "lastSeenAt", "lastChangedAt", "goneAt"];

// Values a field takes unless told otherwise. A packed record leaves them out.
const ACCOUNT_DEFAULTS = { owner: null, kind: null, tier: null };
const HOLDING_DEFAULTS = {
  total: null,
  expiresOn: null,
  expiringAmount: null,
  period: null,
  lastChange: null,
  source: "captured",
  state: "active",
};
const BALANCE_DEFAULTS = { ...HOLDING_DEFAULTS, type: "balance", unit: "points" };
const LISTED_DEFAULTS = { ...HOLDING_DEFAULTS, goneAt: null };

function getHistoryKey(accountKey) {
  return `${HISTORY_PREFIX}${accountKey}`;
}

/**
 * True when a storage change touches account data or history.
 */
function isStateChange(changes) {
  return Object.keys(changes).some((key) => key.startsWith(ACCOUNT_PREFIX) || key.startsWith(HISTORY_PREFIX));
}

/**
 * Bytes one item takes against the sync limits: its key plus its value as JSON.
 */
function itemBytes(key, value) {
  return key.length + JSON.stringify(value).length;
}

function totalBytes(items) {
  return Object.entries(items).reduce((sum, [key, value]) => sum + itemBytes(key, value), 0);
}

// An ISO time packs to base-36 milliseconds only when it comes back the same
function packDate(value) {
  const ms = Date.parse(value);
  return typeof value === "string" && !isNaN(ms) && new Date(ms).toISOString() === value ? ms.toString(36) : value;
}

function unpackDate(value) {
  return typeof value === "string" && /^[0-9a-z]+$/.test(value) ? new Date(parseInt(value, 36)).toISOString() : value;
}

function packRecord(record, defaults, implied) {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key, value]) => !implied.includes(key) && !(key in defaults && defaults[key] === value))
      .map(([key, value]) => [key, DATE_FIELDS.includes(key) ? packDate(value) : value]),
  );
}

function unpackRecord(packed, defaults) {
  const record = { ...defaults };
  Object.entries(packed).forEach(([key, value]) => {
    record[key] = DATE_FIELDS.includes(key) ? unpackDate(value) : value;
  });
  return record;
}

/**
 * One account and its holdings as a single `a:` item value.
 */
function packAccount(account, holdings) {
  const packed = packRecord(account, ACCOUNT_DEFAULTS, ["accountKey"]);
  packed.holdings = Object.fromEntries(
    holdings.map((holding) => {
      const isBalance = holding.type === "balance";
      const defaults = isBalance ? { ...BALANCE_DEFAULTS, label: account.currency } : LISTED_DEFAULTS;
      const id = holding.holdingId.slice(account.accountKey.length + 1);
      return [id, packRecord(holding, defaults, ["holdingId", "accountKey"])];
    }),
  );
  return packed;
}

/**
 * The account and holdings records held in one `a:` item.
 */
function unpackAccount(accountKey, packed) {
  const { holdings: packedHoldings = {}, ...fields } = packed;
  const account = { ...unpackRecord(fields, ACCOUNT_DEFAULTS), accountKey };
  const holdings = Object.entries(packedHoldings).map(([id, value]) => {
    const isBalance = !("type" in value);
    const defaults = isBalance ? { ...BALANCE_DEFAULTS, label: account.currency } : LISTED_DEFAULTS;
    return { ...unpackRecord(value, defaults), holdingId: `${accountKey}:${id}`, accountKey };
  });
  return { account, holdings };
}

/**
 * Balance history entries ({ t, p } in base 36) to one packed string, and back.
 */
function packHistory(entries) {
  return entries.map((entry) => `${entry.t}:${entry.p}`).join(",");
}

function unpackHistory(packed) {
  if (Array.isArray(packed)) return packed;
  if (typeof packed !== "string" || packed === "") return [];
  return packed.split(",").map((pair) => {
    const [t, p] = pair.split(":");
    return { t, p };
  });
}

/**
 * Sync items to the version 2 shape.
 */
function fromItems(items) {
  const data = { schemaVersion: 2, accounts: {}, holdings: {} };
  Object.entries(items).forEach(([key, value]) => {
    if (key.startsWith(ACCOUNT_PREFIX)) {
      const { account, holdings } = unpackAccount(key.slice(ACCOUNT_PREFIX.length), value);
      data.accounts[account.accountKey] = account;
      holdings.forEach((holding) => (data.holdings[holding.holdingId] = holding));
    } else if (!key.startsWith(HISTORY_PREFIX)) {
      data[key] = value;
    }
  });
  Object.entries(items).forEach(([key, value]) => {
    const accountKey = key.slice(HISTORY_PREFIX.length);
    if (key.startsWith(HISTORY_PREFIX) && data.accounts[accountKey]) {
      data[`events:${accountKey}:balance`] = unpackHistory(value);
    }
  });
  data.schemaVersion = 2;
  return data;
}

/**
 * The version 2 shape to sync items. Holdings and histories whose account is
 * missing are left out.
 */
function toItems(data) {
  const items = {};
  Object.entries(data).forEach(([key, value]) => {
    if (!["accounts", "holdings"].includes(key) && !key.startsWith("events:")) items[key] = value;
  });
  const holdings = Object.values(data.holdings || {});
  Object.values(data.accounts || {}).forEach((account) => {
    const own = holdings.filter((holding) => holding.accountKey === account.accountKey);
    items[`${ACCOUNT_PREFIX}${account.accountKey}`] = packAccount(account, own);
    const history = data[`events:${account.accountKey}:balance`];
    if (Array.isArray(history) && history.length) items[getHistoryKey(account.accountKey)] = packHistory(history);
  });
  return items;
}

/**
 * The account items for a state ({ accounts, holdings }), by key.
 */
function accountItems(state) {
  const holdings = Object.values(state.holdings);
  return Object.fromEntries(
    Object.values(state.accounts).map((account) => [
      `${ACCOUNT_PREFIX}${account.accountKey}`,
      packAccount(account, holdings.filter((holding) => holding.accountKey === account.accountKey)),
    ]),
  );
}

/**
 * Brings `items` under `maxBytes` by dropping the oldest history entries,
 * evenly: every list is cut to the same greatest length, so the longest lose
 * entries first. Account items are never touched.
 * Returns the history keys that changed: a shorter packed string, or null
 * for a list cut to nothing.
 */
function trimHistories(items, maxBytes) {
  if (totalBytes(items) <= maxBytes) return {};
  const lists = Object.keys(items)
    .filter((key) => key.startsWith(HISTORY_PREFIX))
    .map((key) => [key, unpackHistory(items[key])]);
  const fixed = totalBytes(items) - lists.reduce((sum, [key]) => sum + itemBytes(key, items[key]), 0);
  const sizeAt = (cap) =>
    lists.reduce((sum, [key, entries]) => sum + (cap ? itemBytes(key, packHistory(entries.slice(-cap))) : 0), 0);

  let cap = Math.max(0, ...lists.map(([, entries]) => entries.length));
  while (cap > 0 && fixed + sizeAt(cap) > maxBytes) cap--;

  const changed = {};
  lists.forEach(([key, entries]) => {
    if (entries.length > cap) changed[key] = cap ? packHistory(entries.slice(-cap)) : null;
  });
  return changed;
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ACCOUNT_PREFIX,
    HISTORY_PREFIX,
    getHistoryKey,
    isStateChange,
    itemBytes,
    totalBytes,
    packAccount,
    unpackAccount,
    packHistory,
    unpackHistory,
    fromItems,
    toItems,
    accountItems,
    trimHistories,
  };
}
