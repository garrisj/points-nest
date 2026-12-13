/**
 * popup.js
 * Renders points overview.
 */

let currentDisplayMode = "pts";
let scraperConfigs = null;
let programValuations = null;
let activeModalAccount = null;

document.addEventListener("DOMContentLoaded", () => {
  chrome.runtime.sendMessage({ type: "POPUP_OPENED" }).catch(() => {});

  setupModalListeners();
  document
    .getElementById("settings-btn")
    .addEventListener("click", () => chrome.runtime.openOptionsPage());

  // Load preferred display mode and bind click listener
  chrome.storage.sync.get(["displayMode"], (result) => {
    currentDisplayMode = result.displayMode || "pts";
    updateToggleUI();
    renderData();
  });

  const toggleBtn = document.getElementById("toggle-display");
  toggleBtn.addEventListener("click", () => {
    currentDisplayMode = currentDisplayMode === "pts" ? "usd" : "pts";
    chrome.storage.sync.set({ displayMode: currentDisplayMode }, () => {
      updateToggleUI();
      renderData();
      if (activeModalAccount) {
        openHistoryModal(activeModalAccount, programValuations, scraperConfigs);
      }
    });
  });

  // Listen for storage changes to refresh UI instantly
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.displayMode) {
      currentDisplayMode = changes.displayMode.newValue;
      updateToggleUI();
      renderData();
      if (activeModalAccount) {
        openHistoryModal(activeModalAccount, programValuations, scraperConfigs);
      }
    } else if (changes[VALUATIONS_KEY] || changes[STALE_AFTER_KEY]) {
      renderData();
    } else if (Object.keys(changes).some((key) => key.startsWith(ACCOUNT_PREFIX))) {
      renderData();
      if (activeModalAccount) {
        const change = changes[ACCOUNT_PREFIX + getAccountKey(activeModalAccount)];
        if (change && change.newValue) {
          activeModalAccount = change.newValue;
          openHistoryModal(activeModalAccount, programValuations, scraperConfigs);
        }
      }
    }
  });
});

function updateToggleUI() {
  const toggleBtn = document.getElementById("toggle-display");
  const ptsLabel = toggleBtn.querySelector(".points-label");
  const usdLabel = toggleBtn.querySelector(".usd-label");

  if (currentDisplayMode === "usd") {
    toggleBtn.classList.add("usd-active");
    ptsLabel.classList.remove("active");
    usdLabel.classList.add("active");
  } else {
    toggleBtn.classList.remove("usd-active");
    ptsLabel.classList.add("active");
    usdLabel.classList.remove("active");
  }
}

async function loadConfig() {
  if (scraperConfigs) return scraperConfigs;
  try {
    const url = chrome.runtime.getURL("site-config.json");
    const response = await fetch(url);
    scraperConfigs = await response.json();
    return scraperConfigs;
  } catch (error) {
    console.error("[Points Nest] Failed to load site-config.json:", error);
    return [];
  }
}

async function renderData() {
  const configs = await loadConfig();
  const valuations = (programValuations = await loadValuations());

  loadBalances((latestBalances) => {
    const accounts = Object.values(latestBalances);
    renderStale(accounts);
    renderStorageWarning();
    const overallTotal = accounts.reduce((sum, account) => sum + account.points, 0);

    const titleTotalEl = document.getElementById("title-total");
    if (currentDisplayMode === "usd") {
      const overallUsdTotal = accounts.reduce((sum, account) => {
        const cpp = getValuationCpp(account, valuations);
        return sum + account.points * (cpp / 100);
      }, 0);
      titleTotalEl.textContent = `($${formatCurrency(overallUsdTotal)})`;
    } else {
      titleTotalEl.textContent = `(${formatNumber(overallTotal)} pts)`;
    }

    const accountsListContainer = document.getElementById("accounts-list");

    if (accounts.length === 0) {
      document.body.classList.remove("two-column");
      accountsListContainer.replaceChildren();
      const emptyTemplate = document.getElementById("empty-state-template");
      accountsListContainer.appendChild(emptyTemplate.content.cloneNode(true));
      return;
    }

    // Group accounts by category
    const grouped = {};
    const groupSize = {};
    accounts.forEach((account) => {
      let cat = account.category;
      if (!grouped[cat]) {
        grouped[cat] = [];
        groupSize[cat] = 0;
      }
      grouped[cat].push(account);
      groupSize[cat]++;
    });

    // Sort accounts within each category by points descending
    Object.keys(grouped).forEach((cat) => {
      grouped[cat].sort((a, b) => b.points - a.points);
    });
    // Sort categories by number of accounts
    const sortedCategories = Object.entries(groupSize)
      .sort((a, b) => b[1] - a[1])
      .map((entry) => entry[0]);

    accountsListContainer.replaceChildren();

    if (sortedCategories.length === 1) {
      // Single column layout
      document.body.classList.remove("two-column");
      const colDiv = document.createElement("div");
      colDiv.className = "accounts-column";
      colDiv.appendChild(
        createCategoryGroup(sortedCategories[0], grouped[sortedCategories[0]], configs, valuations),
      );
      accountsListContainer.appendChild(colDiv);
    } else {
      // 2-column balanced layout
      const colA = [];
      const colB = [];
      let colARows = 0;
      let colBRows = 0;
      for (let i = 0; i < sortedCategories.length; i++) {
        if (colARows <= colBRows) {
          colA.push(sortedCategories[i]);
          colARows += grouped[sortedCategories[i]].length;
        } else {
          colB.push(sortedCategories[i]);
          colBRows += grouped[sortedCategories[i]].length;
        }
      }

      document.body.classList.add("two-column");
      const colADiv = document.createElement("div");
      colADiv.className = "accounts-column";
      colA.forEach((cat) => {
        colADiv.appendChild(createCategoryGroup(cat, grouped[cat], configs, valuations));
      });
      const colBDiv = document.createElement("div");
      colBDiv.className = "accounts-column";
      colB.forEach((cat) => {
        colBDiv.appendChild(createCategoryGroup(cat, grouped[cat], configs, valuations));
      });
      accountsListContainer.appendChild(colADiv);
      accountsListContainer.appendChild(colBDiv);
    }
  });
}

/**
 * Creates and returns a styled category group element.
 */
function createCategoryGroup(cat, items, configs, valuations) {
  const groupDiv = document.createElement("div");
  groupDiv.className = "category-group";

  const titleDiv = document.createElement("div");
  titleDiv.className = "category-title";

  const totalPoints = items.reduce((sum, item) => sum + item.points, 0);

  if (currentDisplayMode === "usd") {
    const totalUsd = items.reduce((sum, item) => {
      const cpp = getValuationCpp(item, valuations);
      return sum + item.points * (cpp / 100);
    }, 0);
    titleDiv.textContent = `${cat} ($${formatCurrency(totalUsd)})`;
  } else {
    titleDiv.textContent = `${cat} (${formatNumber(totalPoints)} pts)`;
  }
  groupDiv.appendChild(titleDiv);

  const cardTemplate = document.getElementById("account-card-template");

  items.forEach((account) => {
    const clone = cardTemplate.content.cloneNode(true);
    const updatedTime = getRelativeTime(account.lastUpdated);
    const displayName = `${account.accountName} (${account.accountId})`;
    const siteConfig = configs.find((c) => c.siteName === account.provider);
    const iconUrl = siteConfig ? siteConfig.icon : "";

    const cpp = getValuationCpp(account, valuations);
    const pointsDisplay =
      currentDisplayMode === "usd"
        ? `$${formatCurrency(account.points * (cpp / 100))}`
        : formatNumber(account.points);

    bindData(clone, {
      title: `${account.provider} — ${account.programName}`,
      account: displayName,
      points: pointsDisplay,
      updated: `Updated ${updatedTime}`,
      icon: iconUrl,
    });

    // Add change indicators if changed recently (e.g. within last 24 hours)
    const cardEl = clone.querySelector(".account-card");
    const isRecentlyChanged = Date.now() - new Date(account.lastChanged).getTime() < 86400000;
    if (isRecentlyChanged) {
      cardEl.classList.add("highlighted");
      const ptsChangeEl = clone.querySelector(".pts-change");
      if (account.change > 0) {
        cardEl.classList.add("change-up");
        if (ptsChangeEl) {
          if (currentDisplayMode === "usd") {
            ptsChangeEl.textContent = `+$${formatCurrency(account.change * (cpp / 100))}`;
          } else {
            ptsChangeEl.textContent = `+${formatNumber(account.change)}`;
          }
        }
      } else if (account.change < 0) {
        cardEl.classList.add("change-down");
        if (ptsChangeEl) {
          if (currentDisplayMode === "usd") {
            ptsChangeEl.textContent = `-$${formatCurrency(Math.abs(account.change) * (cpp / 100))}`;
          } else {
            ptsChangeEl.textContent = `-${formatNumber(Math.abs(account.change))}`;
          }
        }
      } else if (account.change === null || account.change === undefined) {
        cardEl.classList.add("change-new");
        if (ptsChangeEl) {
          ptsChangeEl.textContent = "new";
        }
      }
    }

    // Set the status indicator based on data freshness/age
    const statusDotEl = clone.querySelector(".status-dot");
    const elapsedSinceLastUpdate = Date.now() - new Date(account.lastUpdated).getTime();
    const oneWeek = 7 * 24 * 60 * 60 * 1000;
    const oneMonth = 30 * 24 * 60 * 60 * 1000;
    if (elapsedSinceLastUpdate < oneWeek) {
      statusDotEl.classList.add("status-green");
    } else if (elapsedSinceLastUpdate < oneMonth) {
      statusDotEl.classList.add("status-yellow");
    } else {
      statusDotEl.classList.add("status-red");
    }

    // Click on the logo opens the scraped portal URL
    const iconEl = clone.querySelector(".account-icon");
    if (iconEl && account.scrapedUrl) {
      iconEl.classList.add("clickable-icon");
      iconEl.setAttribute("title", `Open ${account.provider} portal`);
      iconEl.addEventListener("click", (e) => {
        e.stopPropagation();
        chrome.tabs.create({ url: account.scrapedUrl });
      });
    }

    // Click on the card opens the balance history line chart modal
    if (cardEl) {
      cardEl.classList.add("clickable");
      cardEl.setAttribute("title", `View balance history for ${displayName}`);
      cardEl.addEventListener("click", () => {
        openHistoryModal(account, valuations, configs);
      });
    }

    groupDiv.appendChild(clone);
  });

  return groupDiv;
}

// Whether the user opened the "not updated" list in this popup session, so a
// redraw keeps it open. It starts collapsed each time the popup opens.
let staleOpen = false;

/**
 * The "not updated" box above the accounts (stale.js): a one-line summary
 * that opens a list with one row per account, stalest first. A row opens
 * the account's page. Hidden when every balance was read recently.
 */
function renderStale(accounts) {
  loadStaleAfter((staleDays) => {
    const section = document.getElementById("stale");
    const stale = getStaleAccounts(accounts, staleDays);
    section.hidden = stale.length === 0;
    if (section.hidden) return section.replaceChildren();

    const span = (className, text) =>
      Object.assign(document.createElement("span"), { className, textContent: text });
    const rows = stale.map((account) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "alert-row";
      row.title = "Open the account page";
      row.append(
        span("alert-program", account.provider),
        span("alert-detail", `${account.accountName} (${account.accountId})`),
        span("alert-when", `${Math.floor(daysSinceRead(account) / 7)} weeks`),
      );
      if (account.scrapedUrl) {
        row.addEventListener("click", () => chrome.tabs.create({ url: account.scrapedUrl }));
      }
      return row;
    });

    const list = document.createElement("div");
    list.className = "alert-rows";
    list.hidden = !staleOpen;
    list.append(...rows);

    const noun = stale.length === 1 ? "account" : "accounts";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "alert-toggle";
    toggle.setAttribute("aria-expanded", String(staleOpen));
    const chevron = span("alert-chevron", staleOpen ? "▾" : "▸");
    toggle.append(chevron, span("", `${stale.length} ${noun} not updated in ${staleDays}+ days`));
    toggle.addEventListener("click", () => {
      staleOpen = list.hidden;
      list.hidden = !staleOpen;
      toggle.setAttribute("aria-expanded", String(staleOpen));
      chevron.textContent = staleOpen ? "▾" : "▸";
    });

    section.replaceChildren(toggle, list);
  });
}

/**
 * One red line once sync storage passes TRIM_TO of its quota, where the
 * oldest history is trimmed to make room.
 */
function renderStorageWarning() {
  getStorageUse((bytes, share) => {
    const section = document.getElementById("storage-warning");
    section.hidden = share < TRIM_TO;
    section.textContent = `Storage is ${Math.round(share * 100)}% full. The oldest balance history is trimmed to make room.`;
  });
}

/**
 * Binds values to matching data-text and data-src elements inside a container.
 */
function bindData(element, data) {
  element.querySelectorAll("[data-text]").forEach((el) => {
    const key = el.getAttribute("data-text");
    if (data[key] !== undefined) {
      el.textContent = data[key];
    }
  });
  element.querySelectorAll("[data-src]").forEach((el) => {
    const key = el.getAttribute("data-src");
    if (data[key] !== undefined) {
      el.src = data[key];
    }
  });
}

/**
 * Helper to display values cleanly (e.g. 123456 -> "123,456")
 */
function formatNumber(num) {
  return num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Helper to display currency cleanly (e.g. 1234.56 -> "1,234.56")
 */
function formatCurrency(val) {
  return val.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Converts an ISO timestamp into a human-readable relative time string.
 * Supports "just now", minutes, hours, days, months, and years ago.
 */
function getRelativeTime(timestamp) {
  if (!timestamp) return "";
  const now = new Date();
  const past = new Date(timestamp);
  const diffMs = now - past;

  // If time is in the future or under 60 seconds, display "just now"
  const diffSeconds = Math.floor(diffMs / 1000);
  if (diffMs < 0 || diffSeconds < 60) {
    return "Just now";
  }

  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return diffMinutes === 1 ? "1 minute ago" : `${diffMinutes} minutes ago`;
  }

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return diffHours === 1 ? "1 hour ago" : `${diffHours} hours ago`;
  }

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) {
    return diffDays === 1 ? "1 day ago" : `${diffDays} days ago`;
  }

  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) {
    return diffMonths === 1 ? "1 month ago" : `${diffMonths} months ago`;
  }

  const diffYears = Math.floor(diffMonths / 12);
  const remainingMonths = diffMonths % 12;
  const yearText = diffYears === 1 ? "1 year" : `${diffYears} years`;
  if (remainingMonths > 0) {
    const monthText = remainingMonths === 1 ? "1 month" : `${remainingMonths} months`;
    return `${yearText} ${monthText} ago`;
  } else {
    return `${yearText} ago`;
  }
}

let isEscapeHandled = false;

/**
 * Sets up global click and keyboard listeners for the balance history modal.
 */
function setupModalListeners() {
  const backdrop = document.getElementById("history-modal-backdrop");
  const closeBtn = document.getElementById("modal-close-btn");

  if (closeBtn) {
    closeBtn.addEventListener("click", closeHistoryModal);
  }

  if (backdrop) {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) {
        closeHistoryModal();
      }
    });
  }

  // Intercept Escape key during the capture phase to close the modal
  // without allowing the browser to dismiss the whole extension popup.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && activeModalAccount) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        isEscapeHandled = true;
        closeHistoryModal();
      }
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (e) => {
      if (e.key === "Escape" && isEscapeHandled) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        isEscapeHandled = false;
      }
    },
    true,
  );
}

/**
 * Closes the balance history modal.
 */
function closeHistoryModal() {
  activeModalAccount = null;
  const backdrop = document.getElementById("history-modal-backdrop");
  if (backdrop) {
    backdrop.classList.add("hidden");
    backdrop.setAttribute("aria-hidden", "true");
  }
}

/**
 * Opens the balance history modal for the specified account and fetches history.
 */
function openHistoryModal(account, valuations, configs) {
  activeModalAccount = account;

  const backdrop = document.getElementById("history-modal-backdrop");
  if (!backdrop) return;

  const iconEl = document.getElementById("modal-account-icon");
  const providerEl = document.getElementById("modal-account-provider");
  const nameEl = document.getElementById("modal-account-name");
  const portalBtn = document.getElementById("modal-portal-btn");
  const portalWrapper = portalBtn ? portalBtn.closest(".modal-portal-wrapper") : null;

  // Header info
  if (providerEl) {
    providerEl.textContent = `${account.provider} — ${account.programName}`;
  }
  if (nameEl) {
    nameEl.textContent = `${account.accountName} (${account.accountId})`;
  }
  if (iconEl) {
    const siteConfig = configs ? configs.find((c) => c.siteName === account.provider) : null;
    iconEl.src = siteConfig ? siteConfig.icon : "";
  }

  // Portal button
  if (portalWrapper && portalBtn) {
    if (account.scrapedUrl) {
      portalWrapper.classList.remove("hidden");
      portalBtn.onclick = () => {
        chrome.tabs.create({ url: account.scrapedUrl });
      };
    } else {
      portalWrapper.classList.add("hidden");
    }
  }

  // Reveal modal
  backdrop.classList.remove("hidden");
  backdrop.setAttribute("aria-hidden", "false");

  // Focus close button for keyboard accessibility and reliable escape capture
  const closeBtn = document.getElementById("modal-close-btn");
  if (closeBtn && typeof closeBtn.focus === "function") {
    closeBtn.focus();
  }

  // Fetch points history using storage.js and render using chart.js
  getAccountHistory(account, (historyPoints) => {
    renderHistoryChart(historyPoints, account, valuations, currentDisplayMode);
  });
}
