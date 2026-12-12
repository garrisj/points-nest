/**
 * background.js
 * Chrome Extension background service worker.
 */

importScripts("layout.js", "storage.js", "model.js", "holdings.js", "owners.js", "valuations.js", "expiry.js", "stale.js");

// Captures run one at a time. Each one reads storage fresh, so it does not
// write back a stale copy over a change the popup made earlier, such as an
// owner. The first in line is the one-time move from local storage.
let captureQueue = new Promise((resolve) => moveFromLocal(resolve));

function enqueueCapture(capture) {
  captureQueue = captureQueue.then(() => new Promise((resolve) => processCapture(capture, resolve)));
}

// Listen for messages from content.js and popup.js
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "GET_SITE_CONFIG") {
    configsReady.then(sendResponse);
    return true; // the answer comes later
  }
  if (message.type === "POINTS_SCRAPED") {
    const data = message.payload;
    console.log("[Points Nest] Received scraped points in background:", data);
    enqueueCapture(data);
  } else if (message.type === "POPUP_OPENED") {
    // Update icon to clear "update" state (with red dot)
    updateIconForActiveTab();
    // Also catches a day passing since the last count
    updateBadge();
  }
});

// Developer shortcut, unset by default: ask the page for a masked snapshot
// (see snapshot.js). Pages outside the tracked sites have no listener.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "snapshot-page" && tab) {
    chrome.tabs.sendMessage(tab.id, { type: "SNAPSHOT_PAGE" }).catch(() => {});
  }
});

// Listen for URL/navigation changes natively and notify content.js
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    updateIconForActiveTab();
    chrome.tabs
      .sendMessage(tabId, {
        type: "URL_CHANGED",
        url: changeInfo.url,
      })
      .catch(() => {});
  }
});

// Listen for tab activation (switching tabs)
chrome.tabs.onActivated.addListener(() => {
  updateIconForActiveTab();
});

// Listen for window focus changes
chrome.windows.onFocusChanged.addListener(() => {
  updateIconForActiveTab();
});

let scraperConfigs = [];

// Loaded once. The page side asks for it with GET_SITE_CONFIG.
const configsReady = fetch(chrome.runtime.getURL("site-config.json"))
  .then((res) => res.json())
  .then((data) => {
    scraperConfigs = data;
    updateIconForActiveTab();
    return data;
  });

function matchesSiteConfig(url) {
  if (!scraperConfigs || !url) return false;
  return scraperConfigs.some((site) => {
    try {
      const patterns = Array.isArray(site.urlRegex) ? site.urlRegex : [site.urlRegex];
      return patterns.some((pattern) => {
        // Anchored, so a rule cannot match its address inside another page's URL
        const regex = new RegExp(`^(?:${pattern})`, "i");
        return regex.test(url);
      });
    } catch (e) {
      return false;
    }
  });
}

/**
 * The toolbar badge (expiry.js, stale.js). Items expiring inside the
 * look-ahead window come first: their count, red when the soonest is within
 * URGENT_DAYS, amber otherwise. With nothing expiring, the count of stale
 * program-and-person groups shows in grey. Blank when neither. The badge is
 * separate from the icon image, so it sits beside the active and update
 * states.
 */
function updateBadge() {
  const show = (count, color) => {
    chrome.action.setBadgeText({ text: count ? String(count) : "" });
    if (!count) return;
    chrome.action.setBadgeBackgroundColor({ color });
    if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: "#ffffff" });
  };
  const now = Date.now();
  loadState(async (stored) => {
    const configs = await configsReady;
    const state = withoutHidden(stored, configs);
    loadExpiryWindow((windowDays) => {
      const items = getExpiring(state, windowDays, now);
      if (items.length) return show(items.length, items[0].daysLeft <= URGENT_DAYS ? "#dc2626" : "#d97706");
      loadStaleAfter((staleDays) => {
        const rows = poolAccounts(toRows(state), configs);
        show(getStaleGroups(rows, staleDays, now).length, "#6b7280");
      });
    });
  });
}

// Recount when what it depends on changes: captures, removals, imports, settings
onStoreChanged((changes) => {
  if (isStateChange(changes) || changes[EXPIRY_WINDOW_KEY] || changes[STALE_AFTER_KEY]) updateBadge();
});
captureQueue.then(updateBadge);

function setIconState(state) {
  const details = {
    path: {
      16: `icon16-${state}.png`,
      32: `icon32-${state}.png`,
      48: `icon48-${state}.png`,
      128: `icon128-${state}.png`,
    },
  };
  chrome.action.setIcon(details);
}

function updateIconForActiveTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) {
      if (tabs[0].url && matchesSiteConfig(tabs[0].url)) {
        setIconState("active");
      } else {
        setIconState("inactive");
      }
    }
  });
}

/**
 * Applies one capture to stored state and saves it when something changed.
 * A changed balance also appends to the holding's history.
 */
function processCapture(capture, done) {
  loadState((state) => {
    const result = applyCapture(state, capture, Date.now());
    if (!result.write) return done();
    if (result.balanceChanged) setIconState("update");
    saveState(state, [result.accountKey], () => {
      console.log("[Points Nest] Capture saved:", result.accountKey);
      if (!result.balanceChanged) return done();
      updatePointsHistory(getHistoryKey(result.accountKey), capture, done);
    });
  });
}

console.log("[Points Nest] Background service worker loaded.");
