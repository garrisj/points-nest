/**
 * settings.js
 * The settings page: point values and accounts.
 */

const CATEGORY_ORDER = ["Bank", "Airline", "Hotel"];
const VALUE_MAX_CPP = 20;

// A value saved from this page is already shown, so the redraw its storage
// change would cause is skipped; a redraw would drop the cursor.
let quietUntil = 0;

document.addEventListener("DOMContentLoaded", () => {
  render();
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") return;
    const onlyValues = Object.keys(changes).every((key) => key === VALUATIONS_KEY);
    if (onlyValues && Date.now() < quietUntil) return;
    render();
  });
});

function render() {
  loadBalances(async (balances) => {
    const accounts = Object.values(balances);
    renderValues(accounts, await loadValuationSets());
    renderAccounts(accounts);
  });
}

/* ---------- Small builders ---------- */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function table(headings, bodyRows, className) {
  return el("table", { className: `settings-table ${className}` }, [
    el("thead", {}, [
      el(
        "tr",
        {},
        headings.map((text) => el("th", { textContent: text, scope: "col" })),
      ),
    ]),
    el("tbody", {}, bodyRows),
  ]);
}

/**
 * Elements in category groups (Bank, Airline, Hotel, then any other), each
 * with a heading and a table.
 */
function categoryGroups(items, getCategory, makeTable) {
  const categories = [...new Set(items.map(getCategory))].sort(
    (a, b) => (CATEGORY_ORDER.indexOf(a) + 1 || 99) - (CATEGORY_ORDER.indexOf(b) + 1 || 99),
  );
  return categories.map((category) =>
    el("div", { className: "settings-group" }, [
      el("h3", { textContent: category }),
      makeTable(items.filter((item) => getCategory(item) === category)),
    ]),
  );
}

function flashSaved(status) {
  status.textContent = "Saved";
  setTimeout(() => (status.textContent = ""), 1500);
}

const formatNumber = (n) => Math.round(n).toLocaleString("en-US");
const formatDollars = (n) => `$${Math.round(n).toLocaleString("en-US")}`;

/* ---------- Point values ---------- */

/**
 * One row per valuation key the stored accounts go by, with their points.
 */
function getValueRows(accounts, valuations) {
  const byKey = {};
  accounts.forEach((account) => {
    const key = getValueKey(account, valuations);
    byKey[key] = byKey[key] || { key, category: account.category, points: 0 };
    byKey[key].points += account.points;
  });
  return Object.values(byKey).sort((a, b) => a.key.localeCompare(b.key));
}

function renderValues(accounts, { builtIn, custom }) {
  const rows = getValueRows(accounts, { ...builtIn, ...custom });
  const body = document.getElementById("values-body");
  if (rows.length === 0) {
    body.replaceChildren(el("p", { className: "settings-note", textContent: "No accounts yet." }));
    return;
  }
  body.replaceChildren(
    ...categoryGroups(
      rows,
      (row) => row.category,
      (list) =>
        table(
          ["Program", "Points", "Built-in ¢", "Your ¢", "Worth"],
          list.map((row) => valueRow(row, builtIn[row.key], custom[row.key])),
          "values-table",
        ),
    ),
  );
}

function valueRow(row, builtInCpp, customCpp) {
  const worth = el("td", { className: "num" });
  const status = el("span", { className: "settings-status" });
  const showWorth = (cpp) =>
    (worth.textContent = formatDollars((row.points * (cpp ?? FALLBACK_CPP)) / 100));

  const input = el("input", {
    type: "number",
    min: "0",
    max: String(VALUE_MAX_CPP),
    step: "0.01",
    value: customCpp ?? "",
    placeholder: String(builtInCpp ?? FALLBACK_CPP),
    className: "settings-input value-input",
  });
  input.setAttribute("aria-label", `Your value for ${row.key}, in cents per point`);

  const reset = el("button", { type: "button", textContent: "Reset", className: "settings-link" });
  reset.hidden = customCpp === undefined;

  const save = (cpp) => {
    quietUntil = Date.now() + 1000;
    setValuation(row.key, cpp, () => {
      reset.hidden = cpp == null;
      showWorth(cpp ?? builtInCpp);
      flashSaved(status);
    });
  };

  input.addEventListener("change", () => {
    const text = input.value.trim();
    if (text === "") return save(null);
    const cpp = Number(text);
    if (!(cpp >= 0 && cpp <= VALUE_MAX_CPP)) {
      input.setCustomValidity(`Enter a value from 0 to ${VALUE_MAX_CPP}.`);
      input.reportValidity();
      return;
    }
    input.setCustomValidity("");
    save(Math.round(cpp * 100) / 100);
  });
  reset.addEventListener("click", () => {
    input.value = "";
    save(null);
  });

  showWorth(customCpp ?? builtInCpp);
  return el("tr", {}, [
    el("td", { textContent: row.key }),
    el("td", { className: "num", textContent: formatNumber(row.points) }),
    el("td", {
      className: "num",
      textContent: builtInCpp === undefined ? "None" : String(builtInCpp),
    }),
    el("td", {}, [input, reset, status]),
    worth,
  ]);
}

/* ---------- Accounts ---------- */

const programOf = (account) => `${account.provider} — ${account.programName}`;

function renderAccounts(accounts) {
  const body = document.getElementById("accounts-body");
  if (accounts.length === 0) {
    body.replaceChildren(el("p", { className: "settings-note", textContent: "No accounts yet." }));
    return;
  }
  const byProgram = (a, b) =>
    programOf(a).localeCompare(programOf(b)) || String(a.accountId).localeCompare(b.accountId);
  body.replaceChildren(
    ...categoryGroups(
      accounts,
      (account) => account.category,
      (list) =>
        table(
          ["Program", "Account", "Last read", ""],
          list.sort(byProgram).map(accountRow),
          "accounts-table",
        ),
    ),
  );
}

function accountRow(account) {
  // Two clicks remove, so one stray click does not
  const remove = el("button", {
    type: "button",
    textContent: "Remove",
    className: "settings-link danger",
  });
  let armed = false;
  remove.addEventListener("click", () => {
    if (armed) return removeAccount(account);
    armed = true;
    remove.textContent = "Click to confirm";
    setTimeout(() => {
      armed = false;
      remove.textContent = "Remove";
    }, 3000);
  });

  return el("tr", {}, [
    el("td", { textContent: programOf(account) }),
    el("td", { textContent: `${account.accountName} (${account.accountId})` }),
    el("td", { textContent: new Date(account.lastUpdated).toLocaleDateString() }),
    el("td", { className: "num" }, [remove]),
  ]);
}
