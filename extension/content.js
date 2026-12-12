/**
 * content.js
 * Scans portal DOMs dynamically using site-config.json to find points/rewards balances.
 * Operates safely, passively, and does not capture sensitive user credentials.
 * Robust selector-driven engine supporting prioritized array fallback selectors
 * and inlined attribute extractors (e.g. selector::attr(name)).
 */

let scraperConfigs = null;
let isConfigInitialized = false;

/**
 * Gets the site configs from the background worker. Asking by message,
 * rather than reading the file, keeps the extension's files hidden from
 * web pages, so a site cannot probe for them to detect the extension.
 */
async function initialize() {
  try {
    scraperConfigs = await chrome.runtime.sendMessage({ type: "GET_SITE_CONFIG" });
    console.log("[Points Nest] Loaded scraper configuration successfully:", scraperConfigs);
  } catch (error) {
    console.error("[Points Nest] Failed to load site-config.json:", error);
  }
}

/**
 * Matches the current window URL against the urlRegex of configured sites.
 */
function getActiveConfig() {
  if (!scraperConfigs) return null;
  const currentUrl = window.location.href;
  return scraperConfigs.find((site) => {
    try {
      const patterns = Array.isArray(site.urlRegex) ? site.urlRegex : [site.urlRegex];
      return patterns.some((pattern) => {
        // Anchored, so a rule cannot match its address inside another page's URL
        const regex = new RegExp(`^(?:${pattern})`, "i");
        return regex.test(currentUrl);
      });
    } catch (e) {
      console.error(`[Points Nest] Invalid url regex: ${patterns}`, e);
      return false;
    }
  });
}

function isValidConfig(config) {
  return (
    config.siteName &&
    config.urlRegex &&
    config.selectors &&
    config.selectors.accountName &&
    config.selectors.accountId &&
    config.selectors.rewardsValue &&
    config.selectors.rewardsValue
  );
}

/**
 * Extracts text from a parent element using a CSS selector or selector array.
 * Iterates through the array and evaluates each selector in strict priority order.
 * Supports inlined Scrapy-style attribute extraction syntax: "selector::attr(attributeName)".
 */
function extractText(selectorInput, optional = false, root = document) {
  if (!selectorInput) return null;

  // Standardize single strings into arrays
  const selectors = Array.isArray(selectorInput) ? selectorInput : [selectorInput];

  for (let selector of selectors) {
    // Check if the selector includes an inlined attribute extractor ::attr(...)
    const attrRegex = /^(.*)::attr\(([^)]+)\)$/;
    const match = selector.match(attrRegex);
    let attrName = "";
    if (match) {
      selector = match[1].trim();
      attrName = match[2].trim();
    }

    const el = root.querySelector(selector);
    if (el) {
      let value = null;
      if (attrName) {
        value = el.getAttribute(attrName);
      } else {
        value = el.textContent;
      }
      if (value && value.trim()) {
        return value.trim();
      }
    }
  }

  if (!optional) {
    console.warn(
      `[Points Nest] Selector "${JSON.stringify(selectorInput)}" did not match any element on the page.`,
    );
  }
  return null;
}

/**
 * Normalizes a string value using an array of regex replacement rules.
 * Handled gracefully and optionally. A list of rules applies in order.
 */
function normalizeString(value, rule) {
  if (!rule) return value;
  if (Array.isArray(rule)) return rule.reduce((result, step) => normalizeString(result, step), value);

  let result = value;

  try {
    // Apply optional regex replacement
    if (rule.pattern && rule.replace !== undefined) {
      const regex = new RegExp(rule.pattern, "i");
      result = result.replace(regex, rule.replace);
    }

    // Apply optional case transformation
    if (rule.transform) {
      const transform = rule.transform.toLowerCase();
      if (transform === "titlecase") {
        result = result.toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase());
      } else if (transform === "uppercase") {
        result = result.toUpperCase();
      } else if (transform === "lowercase") {
        result = result.toLowerCase();
      }
    }
  } catch (e) {
    console.warn("[Points Nest] Normalization rule error:", e);
  }

  return result;
}

/**
 * Executes the scraper and forwards any found data to the background script.
 * Returns true if scraping succeeded or if active config is null (no need to retry).
 * Returns false if elements are not loaded yet or if an extraction error occurs, indicating a retry is needed.
 */
async function scrapeData(config) {
  let accountName = extractText(config.selectors.accountName);
  let accountId = extractText(config.selectors.accountId);
  let programName = extractText(config.selectors.programName);
  if (!accountName || !accountId || !programName) {
    return null;
  }
  if (config.normalizations) {
    accountName = normalizeString(accountName, config.normalizations.accountName);
    accountId = normalizeString(accountId, config.normalizations.accountId);
    programName = normalizeString(programName, config.normalizations.programName);
  }

  const rawRewardsText = extractText(config.selectors.rewardsValue);
  if (!rawRewardsText) {
    return null;
  }
  // Optional cleanup for balances that share an element with label text
  const rewardsValue = normalizeString(rawRewardsText, config.normalizations?.rewardsValue)
    .replace(/,/g, "")
    .trim();
  if (!rewardsValue.match(/^(\d+)$/)) {
    console.error(
      `[Points Nest] Rewards value text "${rewardsValue}" was malformatted and did not contain a valid number.`,
    );
    return null;
  }
  const rewardsPoints = parseInt(rewardsValue, 10);

  return {
    provider: config.siteName,
    category: config.category,
    accountName: accountName,
    accountId: accountId,
    programName: programName,
    points: rewardsPoints,
    // Set only where the site's address tells business cards apart
    kind: config.businessUrlRegex
      ? new RegExp(config.businessUrlRegex).test(window.location.href) ? "business" : "personal"
      : undefined,
    ...readExtras(config),
    lastUpdated: new Date().toISOString(),
    scrapedUrl: window.location.href,
  };
}

/**
 * Reads the optional extras a config declares (see fields.js): `fields`
 * beside the balance, and `lists` of other holdings such as travel funds.
 * A failure here is logged and never blocks the balance capture.
 */
function readExtras(config) {
  try {
    return {
      fields: readFields(config.fields, (selector) => extractText(selector, true)),
      lists: readLists(
        config.lists,
        (selector) => [...document.querySelectorAll(selector)],
        (selector, row) => (selector ? extractText(selector, true, row) : row.textContent),
      ),
    };
  } catch (error) {
    console.error("[Points Nest] Could not read the extra fields or lists:", error);
    return { fields: {}, lists: {} };
  }
}

let scrapeAttemptsInterval = null;
let watchInterval = null;

// After the first capture, a page with extras keeps being read for a few
// minutes, so rows the user opens later (a Show more button, an expanded
// row) are saved too. It only reads; it never clicks or changes the page.
const WATCH_MS = 3 * 60 * 1000;
const WATCH_INTERVAL_MS = 2000;

// What a capture holds that can change on the page
const captureSignature = (data) => JSON.stringify([data.points, data.fields, data.lists]);

function sendCapture(data) {
  chrome.runtime.sendMessage({ type: "POINTS_SCRAPED", payload: data });
  console.log("[Points Nest] Scraped rewards data successfully:", data);
}

/**
 * Keeps reading a page with lists or fields after its first capture, and
 * sends a new capture when what it reads changes and then reads the same
 * twice.
 */
function watchForMore(config, sentSignature) {
  stopWatching();
  if (!config.lists && !config.fields) return;
  const until = Date.now() + WATCH_MS;
  let sent = sentSignature;
  let last = null;
  watchInterval = setInterval(async () => {
    if (Date.now() > until) return stopWatching();
    const data = await scrapeData(config);
    if (!data) return;
    const signature = captureSignature(data);
    if (signature !== sent && signature === last) {
      sendCapture(data);
      sent = signature;
    }
    last = signature;
  }, WATCH_INTERVAL_MS);
}

function stopWatching() {
  clearInterval(watchInterval);
  watchInterval = null;
}

/**
 * Initiates a temporary rapid polling loop to robustly extract balances.
 * Retries every 500ms and immediately terminates once successful or after 10 seconds.
 */
async function scheduleScraperWithRetry() {
  if (scrapeAttemptsInterval) {
    clearInterval(scrapeAttemptsInterval);
  }
  stopWatching();

  if (!isConfigInitialized) {
    await initialize();
    isConfigInitialized = true;
  }
  // Verify if the current domain matches a configured target site
  const activeConfig = getActiveConfig();
  if (!activeConfig) return;
  if (!isValidConfig(activeConfig)) {
    console.log("[Points Nest] Invalid config: ", activeConfig);
    return;
  }
  console.log("[Points Nest] Start scraping on matched URL with config: ", activeConfig);

  let attempts = 0;
  let lastScraped = null;
  const interval = 1000;
  const maxAttempts = 20;

  scrapeAttemptsInterval = setInterval(async () => {
    attempts++;
    const data = await scrapeData(activeConfig);
    if (data != null) {
      const isLastAttempt = attempts >= maxAttempts;
      // Stable means the balance and any extra fields and lists read the same twice
      const scraped = captureSignature(data);
      const hasStabilized = lastScraped === scraped;
      if ((data.points > 0 && hasStabilized) || isLastAttempt) {
        stopScraperRetry();
        sendCapture(data);
        watchForMore(activeConfig, scraped);
      } else {
        lastScraped = scraped;
        console.log(
          "[Points Nest] Scraped rewards points is loading or animating, will retry:",
          data.points,
        );
      }
    }

    if (attempts >= maxAttempts) {
      stopScraperRetry();
      console.error(
        `[Points Nest] failed to scrape rewards information after ${maxAttempts} attemps.`,
      );
    }
  }, interval);
}

function stopScraperRetry() {
  clearInterval(scrapeAttemptsInterval);
  scrapeAttemptsInterval = null;
}

// Trigger scraper on URL changes
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "URL_CHANGED") {
    scheduleScraperWithRetry();
  }
});

// Trigger scraper on initial page load
scheduleScraperWithRetry();
