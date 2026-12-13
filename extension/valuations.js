/**
 * valuations.js
 * What a point is worth, in cents. Built-in values come from constants.json.
 * Values set on the settings page are stored under "valuations", keyed the
 * same way, and win over the built-in ones.
 */

const VALUATIONS_KEY = "valuations";
const FALLBACK_CPP = 1.0;

let builtInValuations = null;

/**
 * Loads the built-in values once, and the user's values each time:
 * { builtIn, custom }.
 */
async function loadValuationSets() {
  if (!builtInValuations) {
    try {
      const response = await fetch(chrome.runtime.getURL("constants.json"));
      builtInValuations = await response.json();
    } catch (error) {
      console.error("[Points Nest] Failed to load constants.json:", error);
      builtInValuations = {};
    }
  }
  const stored = await chrome.storage.sync.get([VALUATIONS_KEY]);
  return { builtIn: builtInValuations, custom: stored[VALUATIONS_KEY] || {} };
}

/**
 * The values in force: the user's where set, else the built-in ones.
 */
async function loadValuations() {
  const { builtIn, custom } = await loadValuationSets();
  return { ...builtIn, ...custom };
}

/**
 * The valuation key an account's points go by: the program name, then the
 * provider, each matched exactly and then as a substring. An account with
 * no match goes by its program name for banks, else its provider.
 */
function getValueKey(account, valuations) {
  const keys = Object.keys(valuations);
  for (const name of [account.programName, account.provider]) {
    if (!name) continue;
    if (valuations[name] !== undefined) return name;
    const key = keys.find((k) => name.toLowerCase().includes(k.toLowerCase()));
    if (key) return key;
  }
  return account.category === "Bank" ? account.programName : account.provider;
}

function getValuationCpp(account, valuations) {
  const cpp = valuations[getValueKey(account, valuations)];
  return cpp === undefined ? FALLBACK_CPP : cpp;
}

/**
 * Sets the user's value for a key, or clears it when `cpp` is null so the
 * built-in value applies again.
 */
function setValuation(key, cpp, callback) {
  chrome.storage.sync.get([VALUATIONS_KEY], (stored) => {
    const custom = { ...(stored[VALUATIONS_KEY] || {}) };
    if (cpp == null) delete custom[key];
    else custom[key] = cpp;
    writeItems({ [VALUATIONS_KEY]: custom }, callback);
  });
}
