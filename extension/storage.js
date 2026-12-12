/**
 * storage.js
 * The storage interface for Points Nest, plus the balance history helpers.
 * Shared between background service worker and popup dashboard.
 *
 * Every other file reads through `store` and writes through `writeItems`,
 * and listens through `onStoreChanged`. No other file touches
 * chrome.storage, so the engine behind this file can change. How the data
 * sits in storage is in layout.js.
 */

const MAX_HISTORY_ENTRIES = 100;

/**
 * Storage area for all extension data: "sync" follows the browser account
 * across devices, as upstream's does. Sync allows about 100 KB in all.
 */
const STORAGE_AREA = "sync";
const store = chrome.storage[STORAGE_AREA];
const STORAGE_QUOTA = store.QUOTA_BYTES || 102400;
// Sync's other limits: bytes in one item, and items in all
const STORAGE_ITEM_QUOTA = store.QUOTA_BYTES_PER_ITEM || 8192;
const STORAGE_MAX_ITEMS = store.MAX_ITEMS || 512;
// Past TRIM_AT of the limit, history is trimmed back to WARN_AT, where the
// popup and settings page start to warn.
const WARN_AT = 0.9;
const TRIM_AT = 0.95;

/**
 * Writes `set` and removes the keys in `remove`. When the result would pass
 * TRIM_AT of the limit, the oldest history is trimmed first (layout.js).
 * Calls back with the error, if the browser refused the write.
 */
function writeItems(set, remove, callback) {
  store.get(null, (current) => {
    const after = { ...current, ...set };
    remove.forEach((key) => delete after[key]);
    const toWrite = { ...set };
    const toRemove = [...remove];
    if (totalBytes(after) > STORAGE_QUOTA * TRIM_AT) {
      const trimmed = trimHistories(after, STORAGE_QUOTA * WARN_AT);
      Object.entries(trimmed).forEach(([key, value]) => (value ? (toWrite[key] = value) : toRemove.push(key)));
      console.warn(`[Points Nest] Storage nearly full: trimmed history on ${Object.keys(trimmed).length} accounts.`);
    }
    const finish = () => {
      const error = chrome.runtime.lastError;
      if (error) console.error("[Points Nest] Save failed:", error.message);
      if (callback) callback(error);
    };
    const write = () => (Object.keys(toWrite).length ? store.set(toWrite, finish) : finish());
    if (toRemove.length) store.remove(toRemove, write);
    else write();
  });
}

/**
 * Calls the listener with the changes whenever stored data changes.
 */
function onStoreChanged(listener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === STORAGE_AREA) listener(changes);
  });
}

/**
 * One-time move from local storage, where the fork kept everything before
 * it moved to sync. Runs when local holds accounts and sync holds none. The
 * local copy is left as it is, as a fallback for one release.
 */
function moveFromLocal(callback) {
  chrome.storage.local.get(null, (local) => {
    if (!local.accounts || !Object.keys(local.accounts).length) return callback();
    store.get(null, (synced) => {
      if (Object.keys(synced).some((key) => key.startsWith(ACCOUNT_PREFIX))) return callback();
      writeItems(toItems(local), [], (error) => {
        if (error) return callback();
        store.get(null, (after) => {
          const moved = Object.keys(fromItems(after).accounts).length;
          console.log(`[Points Nest] Moved ${moved} of ${Object.keys(local.accounts).length} accounts from local to sync storage.`);
          callback();
        });
      });
    });
  });
}

/**
 * Calls back with the bytes the extension's storage uses.
 */
function getStorageBytes(callback) {
  store.getBytesInUse(null, callback);
}

/**
 * Calls back with the share of the storage limit in use (0 to 1) when it
 * has reached WARN_AT, else with null.
 */
function getStorageWarning(callback) {
  getStorageBytes((bytes) => callback(bytes >= STORAGE_QUOTA * WARN_AT ? bytes / STORAGE_QUOTA : null));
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
 * Parses and sorts an array of raw storage history entries ascending by timestamp.
 */
function parseHistoryEntries(rawHistory) {
  rawHistory = unpackHistory(rawHistory);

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
 * Fetches the points history stored under `key`, synthesizes a starting
 * entry from `account` if empty, and anchors the latest check timestamp.
 */
function getAccountHistory(key, account, callback) {
  store.get([key], (result) => {
    const rawHistory = result[key] || [];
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
 * Appends a new balance entry to the history stored under `key` if the
 * points balance has changed.
 */
function updatePointsHistory(key, data, callback) {
  store.get([key], (result) => {
    const history = unpackHistory(result[key]);

    // Avoid duplicate entry if latest recorded entry already has the same balance
    if (history.length > 0) {
      const lastEntry = history[history.length - 1];
      const decoded = decodeHistoryEntry(lastEntry);
      if (decoded && decoded.points === data.points) {
        if (callback) callback(history);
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

    writeItems({ [key]: packHistory(history) }, [], () => {
      console.log(`[Points Nest] History updated for key ${key}. Length: ${history.length}`);
      if (callback) callback(history);
    });
  });
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    store,
    onStoreChanged,
    encodeHistoryEntry,
    decodeHistoryEntry,
    parseHistoryEntries,
    getAccountHistory,
    updatePointsHistory,
    MAX_HISTORY_ENTRIES,
    STORAGE_AREA,
    STORAGE_QUOTA,
    STORAGE_ITEM_QUOTA,
    STORAGE_MAX_ITEMS,
    WARN_AT,
    writeItems,
    moveFromLocal,
    getStorageBytes,
    getStorageWarning,
  };
}
