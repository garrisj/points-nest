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

/**
 * Returns a consistent storage key for an account.
 * Format: {provider}_{programName}_{accountId} in lowercase alphanumeric.
 */
function getAccountKey(accountData) {
  if (!accountData) return "";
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
function updatePointsHistory(data, callback) {
  const key = getHistoryKey(data);

  chrome.storage.sync.get([key], (result) => {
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

    writeItems({ [key]: packHistory(history) }, () => {
      console.log(`[Points Nest] History updated for key ${key}. Length: ${history.length}`);
      if (callback) callback(history);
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
 * Writes items to sync storage and logs a failed write.
 * The callback receives the error, if any.
 */
function writeItems(items, callback) {
  chrome.storage.sync.set(items, () => {
    const error = chrome.runtime.lastError;
    if (error) console.warn("[Points Nest] Storage write failed:", error.message);
    if (callback) callback(error);
  });
}

// Export for Node.js / testing environments
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ACCOUNT_PREFIX,
    HISTORY_PREFIX,
    getAccountKey,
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
    writeItems,
    MAX_HISTORY_ENTRIES,
  };
}
