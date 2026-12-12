/**
 * background.js
 * Chrome Extension background service worker.
 */

importScripts("storage.js", "expiry.js");

let cachedBalances = null;
let isCacheLoaded = false;
const pendingQueue = [];

// Move data saved by earlier versions, then load from storage
moveOldStorage(() =>
  loadBalances((balances) => {
    cachedBalances = balances;
    isCacheLoaded = true;
    console.log(
      "[Points Nest] Background cachedBalances loaded from storage sync:",
      cachedBalances,
    );
    // Process any queued scrapes that came in before the cache was loaded
    while (pendingQueue.length > 0) {
      const data = pendingQueue.shift();
      processScrapedData(data);
    }
    updateBadge();
  }),
);

// Also keep cache in sync with storage updates from elsewhere (e.g. other devices syncing)
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync" || !cachedBalances) return;
  Object.entries(changes).forEach(([key, change]) => {
    if (!key.startsWith(ACCOUNT_PREFIX)) return;
    const accountKey = key.slice(ACCOUNT_PREFIX.length);
    if (change.newValue) cachedBalances[accountKey] = change.newValue;
    else delete cachedBalances[accountKey];
  });
  updateBadge();
});

/**
 * The toolbar badge counts accounts whose points expire within
 * EXPIRY_WINDOW_DAYS (expiry.js): red when the soonest is within URGENT_DAYS,
 * amber otherwise, blank when none. It sits beside the icon states.
 */
function updateBadge() {
  const items = getExpiring(Object.values(cachedBalances || {}));
  chrome.action.setBadgeText({ text: items.length ? String(items.length) : "" });
  if (!items.length) return;
  const urgent = items[0].daysLeft <= URGENT_DAYS;
  chrome.action.setBadgeBackgroundColor({ color: urgent ? "#dc2626" : "#d97706" });
  chrome.action.setBadgeTextColor({ color: "#ffffff" });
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
    if (isCacheLoaded) {
      processScrapedData(data);
    } else {
      pendingQueue.push(data);
    }
  } else if (message.type === "POPUP_OPENED") {
    // Update icon to clear "update" state (with red dot)
    updateIconForActiveTab();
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

function processScrapedData(data) {
  if (!cachedBalances) return;

  const key = getAccountKey(data);
  const existingData = cachedBalances[key];

  if (!existingData || existingData.points !== data.points) {
    // New account or account balance changed
    data.lastChanged = data.lastUpdated;
    data.change = existingData ? data.points - existingData.points : null;
    cachedBalances[key] = data;
    setIconState("update");
    saveAccount(cachedBalances[key]);
    updatePointsHistory(data);
  } else {
    // Balance has not changed, but we successfully checked it.
    // Throttle storage writes (updates to lastUpdated) to once per minute to avoid sync write quota limits.
    // A change of tier or expiry is saved at once, since the balance alone would not show it.
    const prevUpdated = existingData.lastUpdated;
    const elapsed = Date.now() - new Date(prevUpdated).getTime();
    const keptFields = ["programName", "expiresOn", "expiringAmount"].filter(
      (field) => field in data,
    );
    if (elapsed > 60000 || keptFields.some((field) => existingData[field] !== data[field])) {
      // Update the lastUpdated timestamp, tier and expiry only
      existingData.lastUpdated = data.lastUpdated;
      keptFields.forEach((field) => (existingData[field] = data[field]));
      cachedBalances[key] = existingData;
      saveAccount(cachedBalances[key]);
    }
  }
}

console.log("[Points Nest] Background service worker loaded.");
