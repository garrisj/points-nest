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
  const fields = config.fields || {};
  return (
    config.siteName &&
    config.urlRegex &&
    ["accountName", "accountId", "programName", "rewardsValue"].every(
      (key) => fields[key] && fields[key].selector,
    )
  );
}

/**
 * Extracts text from a parent element using a CSS selector or selector array.
 * Iterates through the array and evaluates each selector in strict priority order.
 * Supports inlined Scrapy-style attribute extraction syntax: "selector::attr(attributeName)".
 */
function extractText(selectorInput) {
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

    const el = document.querySelector(selector);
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

  console.warn(
    `[Points Nest] Selector "${JSON.stringify(selectorInput)}" did not match any element on the page.`,
  );
  return null;
}

/**
 * Applies a field's optional cleanup: a regex replacement, then a case change.
 */
function normalizeString(value, rule) {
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
 * Turns a cleaned value into the type a field asks for. "number" takes a
 * whole number, commas allowed; anything else stays text.
 */
function parseValue(value, parse) {
  if (parse !== "number") return value;
  const digits = value.replace(/,/g, "").trim();
  if (!/^\d+$/.test(digits)) {
    console.error(
      `[Points Nest] Value "${value}" was malformatted and did not contain a valid number.`,
    );
    return null;
  }
  return parseInt(digits, 10);
}

/**
 * Reads one field from the page: the text its selector finds, then its
 * cleanup, then its parse. Returns null when nothing is found or the value
 * does not parse.
 */
function readField(rule) {
  const text = extractText(rule.selector);
  if (!text) return null;
  return parseValue(normalizeString(text, rule), rule.parse);
}

/**
 * Executes the scraper and forwards any found data to the background script.
 * Returns null if elements are not loaded yet or a value does not read, so the caller retries.
 */
async function scrapeData(config) {
  const accountName = readField(config.fields.accountName);
  const accountId = readField(config.fields.accountId);
  const programName = readField(config.fields.programName);
  if (accountName == null || accountId == null || programName == null) {
    return null;
  }
  const rewardsPoints = readField(config.fields.rewardsValue);
  if (!Number.isInteger(rewardsPoints)) {
    return null;
  }

  return {
    provider: config.siteName,
    category: config.category,
    accountName: accountName,
    accountId: accountId,
    programName: programName,
    points: rewardsPoints,
    lastUpdated: new Date().toISOString(),
    scrapedUrl: window.location.href,
  };
}

let scrapeAttemptsInterval = null;

/**
 * Initiates a temporary rapid polling loop to robustly extract balances.
 * Retries every 500ms and immediately terminates once successful or after 10 seconds.
 */
async function scheduleScraperWithRetry() {
  if (scrapeAttemptsInterval) {
    clearInterval(scrapeAttemptsInterval);
  }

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
  let lastScrapedPoints = null;
  const interval = 1000;
  const maxAttempts = 20;

  scrapeAttemptsInterval = setInterval(async () => {
    attempts++;
    const data = await scrapeData(activeConfig);
    if (data != null) {
      const isLastAttempt = attempts >= maxAttempts;
      const hasStabilized = lastScrapedPoints !== null && lastScrapedPoints === data.points;
      if ((data.points > 0 && hasStabilized) || isLastAttempt) {
        stopScraperRetry();
        chrome.runtime.sendMessage({
          type: "POINTS_SCRAPED",
          payload: data,
        });
        console.log("[Points Nest] Scraped rewards data successfully:", data);
      } else {
        lastScrapedPoints = data.points;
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
