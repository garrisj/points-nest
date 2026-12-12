/**
 * export.js
 * Backup of all tracked data as one JSON file, and restore from it.
 * The file is the contract with any outside reader. It keeps the version 2
 * shape, whatever the layout in storage (layout.js). Relies on storage.js,
 * layout.js, model.js and owners.js.
 */

const EXPORT_VERSION = 2;
// The stored keys a restore writes, plus one "events:" key per holding.
// Anything else in a file is left out.
const RESTORE_KEYS = ["schemaVersion", "accounts", "holdings", "valuations", "displayMode", "viewMode", "expiryWindowDays",
  "staleAfterDays"];
const isRestoreKey = (key) => RESTORE_KEYS.includes(key) || key.startsWith("events:");

/**
 * Builds the export from a full storage snapshot and the site configs.
 *
 * - `accounts`: one record per account, with its resolved `owner` (null when
 *   unassigned), its `balanceGroup` and whether it is `hidden`.
 * - `holdings`: one record per holding, linked by `accountKey`.
 * - `events`: every recorded balance change, linked by `holdingId`.
 * - `raw`: the stored data in the version 2 shape, the only part a restore
 *   reads.
 *
 * `balanceGroup` is the pool ID from owners.js, worked out from the current
 * owners: accounts that share it share one balance, so a reader must count
 * that balance once. It is null for an account that is not pooled.
 *
 * `hidden` is true for an account the popup leaves out, such as a co-brand
 * card that shows a partner's balance: a reader should skip it too.
 */
function buildExport(data, exportedAt, configs, valuations) {
  const pooledProviders = getPooledProviders(configs);
  const accounts = Object.values(data.accounts || {}).map((account) => {
    const owner = resolveOwner(account);
    return {
      ...account,
      owner: owner === UNASSIGNED ? null : owner,
      balanceGroup: getPoolId(account, owner, pooledProviders),
      hidden: isHidden(account, configs),
    };
  });
  const holdings = Object.values(data.holdings || {});
  const events = holdings.flatMap((holding) =>
    parseHistoryEntries(data[getEventsKey(holding.holdingId)]).map((entry) => ({
      holdingId: holding.holdingId,
      at: new Date(entry.timestamp).toISOString(),
      kind: "changed",
      amount: entry.points,
    })),
  );

  return {
    format: "points-nest-export",
    version: EXPORT_VERSION,
    exportedAt,
    accounts,
    holdings,
    events,
    // The value of a point in cents, per program, as in force at export
    ...(valuations && { valuations }),
    raw: data,
  };
}

/**
 * Reads all storage and downloads it as points-nest-YYYY-MM-DD.json.
 */
async function downloadExport(configs) {
  const valuations = await loadValuations();
  store.get(null, (items) => {
    const data = fromItems(items);
    const now = new Date();
    const json = JSON.stringify(buildExport(data, now.toISOString(), configs, valuations), null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));

    const link = document.createElement("a");
    link.href = url;
    link.download = `points-nest-${now.toLocaleDateString("en-CA")}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

/**
 * True for an https address on one of the supported sites. The popup opens
 * stored addresses, so a restored file may hold no others.
 */
function isSiteAddress(url) {
  try {
    const { protocol, hostname } = new URL(url);
    const hosts = chrome.runtime.getManifest().host_permissions.map((pattern) => new URL(pattern).hostname);
    return protocol === "https:" && hosts.includes(hostname);
  } catch (e) {
    return false;
  }
}

/**
 * Checks that a parsed file is a Points Nest export this version can restore.
 * A file may come from anywhere, so every value a restore writes is checked
 * for its type.
 * Returns { ok, error } or { ok, accounts, exportedAt }.
 */
function validateExport(file) {
  const fail = (error) => ({ ok: false, error });
  if (!file || typeof file !== "object" || file.format !== "points-nest-export") {
    return fail("That file is not a Points Nest export.");
  }
  if (typeof file.version !== "number" || file.version > EXPORT_VERSION) {
    return fail("That export comes from a newer version of the extension.");
  }
  if (file.version < EXPORT_VERSION) {
    return fail(`That export uses the old version ${file.version} format, which this version cannot restore.`);
  }
  const isMap = (value) => value && typeof value === "object" && !Array.isArray(value);
  const raw = file.raw;
  if (!isMap(raw) || raw.schemaVersion !== SCHEMA_VERSION || !isMap(raw.accounts) || !isMap(raw.holdings)) {
    return fail("That export holds no stored data to restore.");
  }
  const isText = (value) => typeof value === "string";
  const isTextOrNull = (value) => value == null || isText(value);
  const accounts = Object.values(raw.accounts);
  const goodAccount = (a) =>
    isMap(a) &&
    isText(a.accountKey) &&
    isText(a.provider) &&
    (isText(a.accountId) || Number.isFinite(a.accountId)) &&
    isTextOrNull(a.accountName) &&
    isTextOrNull(a.owner) &&
    [undefined, null, "personal", "business"].includes(a.kind) &&
    [undefined, true].includes(a.staleIgnored) &&
    [undefined, true, false].includes(a.hidden);
  if (!accounts.every(goodAccount)) {
    return fail("That export holds an account record that is not complete.");
  }
  if (!accounts.every((a) => a.scrapedUrl == null || isSiteAddress(a.scrapedUrl))) {
    return fail("That export holds a page address outside the supported sites.");
  }
  const holdings = Object.values(raw.holdings);
  if (!holdings.every((h) => isMap(h) && raw.accounts[h.accountKey] && Number.isFinite(h.amount))) {
    return fail("That export holds a holding record that is not complete.");
  }
  const values = raw.valuations || {};
  if (!isMap(values) || !Object.values(values).every((cpp) => Number.isFinite(cpp) && cpp >= 0)) {
    return fail("That export holds a point value that is not a number.");
  }
  if (["expiryWindowDays", "staleAfterDays"].some((key) => raw[key] !== undefined && !Number.isInteger(raw[key]))) {
    return fail("That export holds an alert setting that is not a whole number.");
  }
  const histories = Object.keys(raw).filter((key) => key.startsWith("events:"));
  if (!histories.every((key) => Array.isArray(raw[key]))) {
    return fail("That export holds a balance history that is not a list.");
  }
  return { ok: true, accounts: accounts.length, exportedAt: file.exportedAt };
}

/**
 * Checks that items fit sync's limits: bytes per item, bytes in all and the
 * number of items. History is trimmed first, as a save would. Returns the
 * items to write, or an error message.
 */
function fitItems(items) {
  const big = Object.keys(items).find((key) => itemBytes(key, items[key]) > STORAGE_ITEM_QUOTA);
  if (big) {
    const kb = Math.ceil(itemBytes(big, items[big]) / 1024);
    return { error: `The account ${big.slice(2)} needs ${kb} KB, over the 8 KB one account can use.` };
  }
  const fitted = { ...items };
  Object.entries(trimHistories(fitted, STORAGE_QUOTA * WARN_AT)).forEach(([key, value]) => {
    if (value) fitted[key] = value;
    else delete fitted[key];
  });
  if (totalBytes(fitted) > STORAGE_QUOTA) return { error: "The data is larger than sync storage holds." };
  if (Object.keys(fitted).length > STORAGE_MAX_ITEMS) return { error: "The data has more items than sync storage holds." };
  return { items: fitted };
}

/**
 * Replaces everything in storage with the `raw` section of an export,
 * keeping only the keys the extension stores. Nothing is cleared unless the
 * new data fits, and if the write still fails the old data is put back.
 * Calls back with an error message, or nothing on success.
 */
function restoreExport(raw, callback) {
  const kept = Object.fromEntries(Object.entries(raw).filter(([key]) => isRestoreKey(key)));
  const fit = fitItems(toItems(kept));
  if (fit.error) return callback(fit.error);
  store.get(null, (old) => {
    store.clear(() =>
      writeItems(fit.items, [], (error) => {
        if (!error) return callback();
        store.clear(() => store.set(old, () => callback(`Saving failed: ${error.message}`)));
      }),
    );
  });
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = { EXPORT_VERSION, buildExport, downloadExport, validateExport, fitItems, restoreExport };
}
