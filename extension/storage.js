/**
 * storage.js
 * Centralized data manipulation and storage utilities for Points Nest.
 * Shared between background service worker and popup dashboard.
 */

const MAX_HISTORY_ENTRIES = 100;

// Sync storage keeps one item per account ("a:<key>") and one per history
// ("h:<key>"), so no item nears the 8 KB per-item limit as accounts grow.
const ACCOUNT_PREFIX = "a:";
const HISTORY_PREFIX = "h:";

// Past TRIM_AT of the sync quota, the oldest history is trimmed back to TRIM_TO.
const SYNC_QUOTA_BYTES =
  (typeof chrome !== "undefined" && chrome.storage?.sync?.QUOTA_BYTES) || 102400;
const TRIM_AT = 0.95;
const TRIM_TO = 0.9;

/**
 * Returns a consistent storage key for an account.
 * Format: {provider}_{accountId} in lowercase alphanumeric. For airlines and
 * hotels the program name is the status tier, which can change, so it is left
 * out. For banks it is the rewards currency, which does not change and tells
 * apart two cards that share the same last digits, so it stays in:
 * {provider}_{programName}_{accountId}.
 */
function getAccountKey(accountData) {
  if (!accountData) return "";
  const parts =
    accountData.category === "Bank"
      ? [accountData.provider, accountData.programName, accountData.accountId]
      : [accountData.provider, accountData.accountId];
  return parts
    .join("_")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "_");
}

/**
 * Returns the key earlier versions used, which included the program name for
 * every account, so an airline or hotel tier change started a new account.
 */
function getOldAccountKey(accountData) {
  return `${accountData.provider}_${accountData.programName}_${accountData.accountId}`
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "_");
}

/**
 * Returns the storage key for an account's history.
 */
function getHistoryKey(accountData) {
  return HISTORY_PREFIX + getAccountKey(accountData);
}

/**
 * Encodes timestamp and points into a Base-36 compressed entry.
 */
function encodeHistoryEntry(timestamp, points) {
  const epochSec = Math.floor(new Date(timestamp).getTime() / 1000);
  return {
    t: epochSec.toString(36),
    p: Number(points).toString(36),
  };
}

/**
 * Decodes a Base-36 entry back into standard epoch ms timestamp and number points.
 */
function decodeHistoryEntry(entry) {
  if (!entry || typeof entry !== "object") return null;

  let timestamp = 0;
  let points = 0;

  if (entry.t !== undefined) {
    timestamp = parseInt(entry.t, 36) * 1000;
  } else if (entry.timestamp) {
    timestamp = new Date(entry.timestamp).getTime();
  }

  if (entry.p !== undefined) {
    points = parseInt(entry.p, 36);
  } else if (entry.points !== undefined) {
    points = Number(entry.points);
  }

  if (!timestamp || isNaN(points)) return null;

  return { timestamp, points };
}

/**
 * Packs Base-36 history entries into one string: "t:p,t:p".
 */
function packHistory(entries) {
  return entries.map((entry) => `${entry.t}:${entry.p}`).join(",");
}

/**
 * Unpacks a history string into Base-36 entries. Also takes the older array form.
 */
function unpackHistory(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw) return [];
  return raw.split(",").map((pair) => {
    const [t, p] = pair.split(":");
    return { t, p };
  });
}

/**
 * Parses and sorts an array of raw storage history entries ascending by timestamp.
 */
function parseHistoryEntries(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];

  const points = [];
  rawHistory.forEach((entry) => {
    const decoded = decodeHistoryEntry(entry);
    if (decoded) {
      points.push(decoded);
    }
  });

  points.sort((a, b) => a.timestamp - b.timestamp);
  return points;
}

/**
 * Fetches points history for an account from chrome.storage.sync,
 * synthesizes a starting entry if empty, and anchors the latest check timestamp.
 */
function getAccountHistory(account, callback) {
  const key = getHistoryKey(account);
  chrome.storage.sync.get([key], (result) => {
    const rawHistory = unpackHistory(result[key]);
    const historyPoints = parseHistoryEntries(rawHistory);

    // If history is empty, synthesize a starting entry from current state
    if (historyPoints.length === 0) {
      historyPoints.push({
        timestamp: new Date(account.lastUpdated || Date.now()).getTime(),
        points: account.points,
      });
    }

    // Anchor latest check timestamp if newer than last recorded history entry
    const lastPoint = historyPoints[historyPoints.length - 1];
    const currentUpdatedMs = new Date(account.lastUpdated || Date.now()).getTime();
    if (currentUpdatedMs > lastPoint.timestamp) {
      historyPoints.push({
        timestamp: currentUpdatedMs,
        points: account.points,
      });
    } else if (lastPoint.points !== account.points) {
      historyPoints.push({
        timestamp: Math.max(currentUpdatedMs, lastPoint.timestamp + 1000),
        points: account.points,
      });
    }

    if (callback) {
      callback(historyPoints);
    }
  });
}

/**
 * Appends a new balance entry to the account's history in Chrome sync storage
 * if the points balance has changed.
 */
// The pending history update for each history key (see updatePointsHistory)
const historyQueues = {};

function updatePointsHistory(data, callback) {
  const key = getHistoryKey(data);
  // Each update reads the history and writes it back, so updates to one
  // account run one at a time; otherwise two close together could each miss
  // the other's entry.
  historyQueues[key] = (historyQueues[key] || Promise.resolve()).then(
    () =>
      new Promise((done) =>
        appendHistory(key, data, (history) => {
          done();
          if (callback) callback(history);
        }),
      ),
  );
}

function appendHistory(key, data, callback) {
  chrome.storage.sync.get([key], (result) => {
    const history = unpackHistory(result[key]);

    // Avoid duplicate entry if latest recorded entry already has the same balance
    if (history.length > 0) {
      const lastEntry = history[history.length - 1];
      const decoded = decodeHistoryEntry(lastEntry);
      if (decoded && decoded.points === data.points) {
        callback(history);
        return;
      }
    }

    // Convert current state to Base-36 compressed entry
    const newEntry = encodeHistoryEntry(data.lastUpdated, data.points);
    history.push(newEntry);

    // Cap at MAX_HISTORY_ENTRIES
    if (history.length > MAX_HISTORY_ENTRIES) {
      history.shift();
    }

    writeItems({ [key]: packHistory(history) }, () => {
      console.log(`[Points Nest] History updated for key ${key}. Length: ${history.length}`);
      callback(history);
    });
  });
}

/**
 * Loads every stored account, keyed by account key.
 */
function loadBalances(callback) {
  chrome.storage.sync.get(null, (items) => {
    const balances = {};
    Object.keys(items).forEach((key) => {
      if (key.startsWith(ACCOUNT_PREFIX)) balances[key.slice(ACCOUNT_PREFIX.length)] = items[key];
    });
    callback(balances);
  });
}

/**
 * Saves one account to its own item.
 */
function saveAccount(accountData, callback) {
  writeItems({ [ACCOUNT_PREFIX + getAccountKey(accountData)]: accountData }, callback);
}

/**
 * Bytes of sync storage in use, and that as a share of the quota.
 */
function getStorageUse(callback) {
  chrome.storage.sync.getBytesInUse(null, (bytes) => callback(bytes, bytes / SYNC_QUOTA_BYTES));
}

/**
 * Removes an account and its history.
 */
function removeAccount(accountData, callback) {
  chrome.storage.sync.remove(
    [ACCOUNT_PREFIX + getAccountKey(accountData), getHistoryKey(accountData)],
    callback,
  );
}

/**
 * Writes items to sync storage and checks the result. When storage passes
 * TRIM_AT of the quota, or a write fails, the oldest history is trimmed and
 * a failed write is tried once more. The callback receives the error, if any.
 */
function writeItems(items, callback, retried) {
  chrome.storage.sync.set(items, () => {
    const error = chrome.runtime.lastError;
    chrome.storage.sync.getBytesInUse(null, (used) => {
      if (!error && used < SYNC_QUOTA_BYTES * TRIM_AT) {
        if (callback) callback();
        return;
      }
      if (error) console.warn("[Points Nest] Storage write failed:", error.message);
      const needed = used + (error ? JSON.stringify(items).length : 0) - SYNC_QUOTA_BYTES * TRIM_TO;
      trimHistories(needed, () => {
        if (error && !retried) writeItems(items, callback, true);
        else if (callback) callback(error);
      });
    });
  });
}

/**
 * Frees about `needed` bytes by cutting every history to the same greatest
 * length that does it, keeping the newest entries.
 */
function trimHistories(needed, callback) {
  if (needed <= 0) {
    callback();
    return;
  }
  chrome.storage.sync.get(null, (items) => {
    const histories = {};
    Object.keys(items).forEach((key) => {
      if (key.startsWith(HISTORY_PREFIX)) histories[key] = unpackHistory(items[key]);
    });
    const newest = (history, length) => history.slice(Math.max(0, history.length - length));

    let keep = Math.max(0, ...Object.values(histories).map((history) => history.length));
    let freed = 0;
    while (keep > 0 && freed < needed) {
      keep--;
      freed = Object.values(histories).reduce(
        (sum, history) =>
          sum + packHistory(history).length - packHistory(newest(history, keep)).length,
        0,
      );
    }

    const trimmed = {};
    Object.entries(histories).forEach(([key, history]) => {
      if (history.length > keep) trimmed[key] = packHistory(newest(history, keep));
    });
    chrome.storage.sync.set(trimmed, () => {
      console.log(
        `[Points Nest] Storage nearly full; history trimmed to ${keep} entries per account.`,
      );
      callback();
    });
  });
}

/**
 * Moves data saved by earlier versions, which kept every account in one
 * "latestBalances" item and each history under its account key, a key that
 * included the program name. Safe to run on every start: it does nothing once
 * the old items are gone, and a move cut short finishes on the next start.
 */
function moveOldStorage(callback) {
  chrome.storage.sync.get(null, (items) => {
    const old = items.latestBalances || {};
    const stored = Object.keys(items)
      .filter((key) => key.startsWith(ACCOUNT_PREFIX))
      .map((key) => items[key]);

    // Old keys map to new ones. Two old keys can map to one, when an account
    // changed tier; its records and histories then merge.
    const newKeys = {};
    [...Object.values(old), ...stored].forEach((account) => {
      newKeys[getOldAccountKey(account)] = getAccountKey(account);
    });

    // A record replaces a stored one only if newer, in case another computer
    // on an earlier version wrote it after a previous move.
    const accounts = {};
    Object.values(old).forEach((account) => {
      const key = ACCOUNT_PREFIX + getAccountKey(account);
      const current = accounts[key] || items[key];
      if (!current || new Date(account.lastUpdated) > new Date(current.lastUpdated)) {
        accounts[key] = account;
      }
    });

    const oldHistoryKeys = Object.keys(newKeys).filter((key) => Array.isArray(items[key]));
    if (!items.latestBalances && oldHistoryKeys.length === 0) {
      callback();
      return;
    }

    // Histories move ten at a time, each batch written before its old items
    // are removed, so storage never holds two full copies. latestBalances is
    // removed last: until then a restart still finds every old key in it,
    // including those of an account that changed tier.
    const batches = [];
    for (let i = 0; i < oldHistoryKeys.length; i += 10) {
      batches.push(oldHistoryKeys.slice(i, i + 10));
    }
    const finish = () => {
      console.log(
        `[Points Nest] Moved ${Object.keys(old).length} accounts and ${oldHistoryKeys.length} histories to per-account storage.`,
      );
      if (items.latestBalances) chrome.storage.sync.remove("latestBalances", callback);
      else callback();
    };
    const histories = {};
    const moveHistories = () => {
      const batch = batches.shift();
      if (!batch) {
        finish();
        return;
      }
      const packed = {};
      batch.forEach((oldKey) => {
        const key = HISTORY_PREFIX + newKeys[oldKey];
        const entries = parseHistoryEntries([
          ...unpackHistory(key in histories ? histories[key] : items[key]),
          ...items[oldKey],
        ]);
        const unique = [...new Map(entries.map((entry) => [entry.timestamp, entry])).values()];
        histories[key] = packed[key] = packHistory(
          unique.slice(-MAX_HISTORY_ENTRIES).map((e) => encodeHistoryEntry(e.timestamp, e.points)),
        );
      });
      writeItems(packed, (error) => {
        if (error) callback();
        else chrome.storage.sync.remove(batch, moveHistories);
      });
    };

    writeItems(accounts, (error) => {
      if (error) callback();
      else moveHistories();
    });
  });
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ACCOUNT_PREFIX,
    HISTORY_PREFIX,
    getAccountKey,
    getOldAccountKey,
    getHistoryKey,
    encodeHistoryEntry,
    decodeHistoryEntry,
    packHistory,
    unpackHistory,
    parseHistoryEntries,
    getAccountHistory,
    updatePointsHistory,
    loadBalances,
    saveAccount,
    removeAccount,
    getStorageUse,
    writeItems,
    MAX_HISTORY_ENTRIES,
  };
}
