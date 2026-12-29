/**
 * settings.js
 * The settings page: point values, people, accounts and backup.
 * Relies on storage.js, model.js, holdings.js, owners.js, valuations.js,
 * expiry.js, stale.js, export.js and import.js.
 */

const VALUE_MAX_CPP = 20;
let configs = [];
// Storage changes this page caused while editing a value: the page has
// already shown them, so it skips a redraw that would drop the cursor
let quietUntil = 0;

document.addEventListener("DOMContentLoaded", async () => {
  configs = await loadConfigs();
  document.getElementById("export-btn").addEventListener("click", () => downloadExport(configs));
  setupImportModal();
  setupDaysSetting("expiry-window", EXPIRY_WINDOW_KEY);
  setupDaysSetting("stale-after", STALE_AFTER_KEY);
  render();
  onStoreChanged((changes) => {
    const onlyValues = Object.keys(changes).every((key) => key === VALUATIONS_KEY);
    if (onlyValues && Date.now() < quietUntil) return;
    render();
  });
});

async function loadConfigs() {
  try {
    const response = await fetch(chrome.runtime.getURL("site-config.json"));
    return await response.json();
  } catch (error) {
    console.error("[Points Nest] Failed to load site-config.json:", error);
    return [];
  }
}

function render() {
  loadState(async (state) => {
    const rows = toRows(state);
    const sets = await loadValuationSets();
    renderValues(toRows(withoutHidden(state, configs)), sets);
    renderPeople(rows);
    renderAccounts(rows);
    renderDataSummary(rows);
  });
}

/* ---------- Small builders ---------- */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function table(headings, bodyRows, extraClass = "") {
  return el("table", { className: `settings-table ${extraClass}`.trim() }, [
    el("thead", {}, [el("tr", {}, headings.map((text) => el("th", { textContent: text, scope: "col" })))]),
    el("tbody", {}, bodyRows),
  ]);
}

const formatNumber = (n) => Math.round(n).toLocaleString("en-US");
const formatDollars = (n) => `$${Math.round(n).toLocaleString("en-US")}`;

/* ---------- Point values ---------- */

/**
 * One row per program: every supported site, every program held, and any
 * program with a stored value. Points are summed over pooled rows, so a
 * shared balance counts once.
 */
function getValueRows(rows, builtIn, custom) {
  const byKey = {};
  const add = (key, category) => (byKey[key] = byKey[key] || { key, category, points: 0, held: false });

  configs.forEach((config) => {
    if (config.category !== "Bank") add(config.siteName, config.category);
    else Object.keys(builtIn).filter((key) => key.startsWith(`${config.siteName} `)).forEach((key) => add(key, "Bank"));
  });
  poolAccounts(rows, configs).forEach((row) => {
    const entry = add(getValueKey(row), row.category);
    entry.points += row.points;
    entry.held = true;
  });
  Object.keys(custom).forEach((key) => add(key, "Other"));

  return Object.values(byKey);
}

function renderValues(rows, { builtIn, custom }) {
  const valueRows = getValueRows(rows, builtIn, custom);
  const groups = [...CATEGORY_ORDER, "Other"]
    .map((category) => [category, valueRows.filter((row) => row.category === category)])
    .filter(([, list]) => list.length > 0);

  document.getElementById("values-body").replaceChildren(
    ...groups.map(([category, list]) =>
      el("div", { className: "settings-group" }, [
        el("h3", { textContent: category }),
        table(
          ["Program", "Your points", "Built-in ¢", "Your ¢", "Worth"],
          list.sort((a, b) => a.key.localeCompare(b.key)).map((row) => valueRow(row, builtIn[row.key], custom[row.key])),
          "values-table",
        ),
      ]),
    ),
  );
}

function valueRow(row, builtInCpp, customCpp) {
  const worth = el("td", { className: "num" });
  const status = el("span", { className: "settings-status" });
  const showWorth = (cpp) => {
    const value = cpp === undefined ? FALLBACK_CPP : cpp;
    worth.textContent = row.held ? formatDollars((row.points * value) / 100) : "";
  };

  const input = el("input", {
    type: "number",
    min: "0",
    max: String(VALUE_MAX_CPP),
    step: "0.01",
    value: customCpp === undefined ? "" : String(customCpp),
    placeholder: builtInCpp === undefined ? String(FALLBACK_CPP) : String(builtInCpp),
    className: "settings-input value-input",
  });
  input.setAttribute("aria-label", `Your value for ${row.key}, in cents per point`);

  const reset = el("button", { type: "button", textContent: "Reset", className: "settings-link" });
  reset.hidden = customCpp === undefined;

  const save = (cpp) => {
    quietUntil = Date.now() + 1000;
    setValuation(row.key, cpp, () => {
      reset.hidden = cpp == null;
      showWorth(cpp == null ? builtInCpp : cpp);
      status.textContent = "Saved";
      setTimeout(() => (status.textContent = ""), 1500);
    });
  };

  input.addEventListener("change", () => {
    const text = input.value.trim();
    if (text === "") return save(null);
    const cpp = Number(text);
    if (!Number.isFinite(cpp) || cpp < 0 || cpp > VALUE_MAX_CPP) {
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

  showWorth(customCpp === undefined ? builtInCpp : customCpp);
  return el("tr", { className: row.held ? "" : "not-held" }, [
    el("td", { textContent: row.key }),
    el("td", { className: "num", textContent: row.held ? formatNumber(row.points) : "" }),
    el("td", { className: "num", textContent: builtInCpp === undefined ? "None" : String(builtInCpp) }),
    el("td", {}, [input, reset, status]),
    worth,
  ]);
}

/* ---------- Alerts ---------- */

/**
 * A days setting for alerts: the expiry look-ahead window or the stale
 * threshold. A blank field clears the stored value, so the default applies.
 */
function setupDaysSetting(inputId, key) {
  const input = document.getElementById(inputId);
  const status = document.getElementById(`${inputId}-status`);
  store.get(key, (stored) => (input.value = stored[key] || ""));

  input.addEventListener("change", () => {
    const text = input.value.trim();
    const days = Number(text);
    if (text !== "" && !(Number.isInteger(days) && days >= 1 && days <= 730)) {
      input.setCustomValidity("Enter a whole number of days from 1 to 730.");
      input.reportValidity();
      return;
    }
    input.setCustomValidity("");
    const saved = () => {
      status.textContent = "Saved";
      setTimeout(() => (status.textContent = ""), 1500);
    };
    if (text === "") store.remove(key, saved);
    else store.set({ [key]: days }, saved);
  });
}

/* ---------- People ---------- */

function renderPeople(rows) {
  const counts = {};
  rows.forEach((row) => {
    const owner = resolveOwner(row);
    if (owner !== UNASSIGNED) counts[owner] = (counts[owner] || 0) + 1;
  });
  const people = Object.keys(counts).sort();

  document.getElementById("people-list").replaceChildren(...people.map((name) => el("option", { value: name })));
  document.getElementById("people-body").replaceChildren(
    people.length === 0
      ? el("p", { className: "settings-note", textContent: "No people yet." })
      : table(
          ["Person", "Accounts", "Rename to"],
          people.map((name) => {
            const input = el("input", { type: "text", className: "settings-input", placeholder: "New name" });
            input.setAttribute("aria-label", `New name for ${name}`);
            input.setAttribute("list", "people-list");
            const button = el("button", { type: "button", textContent: "Rename", className: "settings-action" });
            const rename = () => {
              const to = input.value.trim();
              if (to && to !== name) renamePerson(rows, name, to, render);
            };
            button.addEventListener("click", rename);
            input.addEventListener("keydown", (e) => e.key === "Enter" && rename());
            return el("tr", {}, [
              el("td", { textContent: name }),
              el("td", { className: "num", textContent: String(counts[name]) }),
              el("td", { className: "settings-row" }, [input, button]),
            ]);
          }),
        ),
  );
}

/* ---------- Accounts ---------- */

function renderAccounts(rows) {
  const groups = [...CATEGORY_ORDER, "Other"]
    .map((category) => [category, rows.filter((row) => (CATEGORY_ORDER.includes(row.category) ? row.category : "Other") === category)])
    .filter(([, list]) => list.length > 0);
  const byProgram = (a, b) =>
    getValueKey(a).localeCompare(getValueKey(b)) ||
    resolveOwner(a).localeCompare(resolveOwner(b)) ||
    String(a.accountId).localeCompare(String(b.accountId));

  document.getElementById("accounts-body").replaceChildren(
    ...groups.map(([category, list]) =>
      el("div", { className: "settings-group" }, [
        el("h3", { textContent: category }),
        table(["Program", "Account", "Owner", "Kind", "Last read", "Ignore", "Hide", ""], list.sort(byProgram).flatMap((account) => accountRow(account, rows)), "accounts-table"),
      ]),
    ),
  );
}

/**
 * The rows for one account: its own row, and the merge row it opens. `rows`
 * are all stored accounts, for the cards it can merge into.
 */
function accountRow(account, rows) {
  const site = configs.find((config) => config.siteName === account.provider);
  const readFromPage = Boolean(site && site.businessUrlRegex);

  const owner = el("input", {
    type: "text",
    className: "settings-input",
    value: account.owner || "",
    placeholder: resolveOwner(account),
  });
  owner.setAttribute("list", "people-list");
  owner.setAttribute("aria-label", `Owner of ${account.provider} ${account.accountId}`);
  owner.addEventListener("change", () => setOwner([account], owner.value.trim() || null, render));

  const kind = el("select", { className: "settings-input", disabled: readFromPage }, [
    el("option", { value: "", textContent: "Not set" }),
    el("option", { value: "personal", textContent: "Personal" }),
    el("option", { value: "business", textContent: "Business" }),
  ]);
  kind.value = account.kind || "";
  kind.title = readFromPage ? "Read from the page on each visit" : "";
  kind.setAttribute("aria-label", `Personal or business: ${account.provider} ${account.accountId}`);
  kind.addEventListener("change", () => setKind([account], kind.value || null, render));

  const ignore = el("input", { type: "checkbox", checked: Boolean(account.staleIgnored) });
  ignore.title = "Leave out of the \"not updated\" alerts";
  ignore.setAttribute("aria-label", `Ignore if not updated: ${account.provider} ${account.accountId}`);
  ignore.addEventListener("change", () => setStaleIgnored([account], ignore.checked, render));

  const hide = el("input", { type: "checkbox", checked: isHidden(account, configs) });
  hide.title = "Leave out of the cards, totals and alerts";
  hide.setAttribute("aria-label", `Hide: ${account.provider} ${account.accountId}`);
  hide.addEventListener("change", () => setHidden([account], hide.checked, render));

  // Two clicks remove, as in the popup
  const remove = el("button", { type: "button", textContent: "Remove", className: "settings-link danger" });
  let armed = false;
  remove.addEventListener("click", () => {
    if (armed) return removeAccounts([account], render);
    armed = true;
    remove.textContent = "Click to confirm";
    setTimeout(() => {
      armed = false;
      remove.textContent = "Remove";
    }, 3000);
  });

  const label = accountLabel(account);
  const targets = rows.filter(
    (row) => row.accountKey !== account.accountKey && getProgramKey(row) === getProgramKey(account),
  );
  const mergeRow = targets.length ? mergePanel(account, targets) : null;
  const actions = [remove];
  if (mergeRow) {
    const merge = el("button", { type: "button", textContent: "Merge", className: "settings-link" });
    merge.title = "Move this card's history and settings to another card in the program, then remove it";
    merge.addEventListener("click", () => (mergeRow.hidden = !mergeRow.hidden));
    actions.unshift(merge);
  }

  const row = el("tr", {}, [
    el("td", { textContent: getValueKey(account) }),
    el("td", { textContent: label }),
    el("td", {}, [owner]),
    el("td", {}, [kind]),
    el("td", { textContent: new Date(account.lastUpdated).toLocaleDateString() }),
    el("td", {}, [ignore]),
    el("td", {}, [hide]),
    el("td", { className: "account-actions" }, actions),
  ]);
  return mergeRow ? [row, mergeRow] : [row];
}

function accountLabel(account) {
  return account.category === "Bank"
    ? `${account.accountName} (${account.accountId})`
    : [account.accountId, account.tier].filter(Boolean).join(" · ");
}

/**
 * A row under an account, hidden until Merge is clicked: pick the card that
 * replaced it, then Merge. For a card reissued with a new number.
 */
function mergePanel(account, targets) {
  const select = el("select", { className: "settings-input merge-select" }, [
    el("option", { value: "", textContent: "Choose the new card" }),
    ...targets.map((target) =>
      el("option", { value: target.accountKey, textContent: `${accountLabel(target)} · ${resolveOwner(target)}` }),
    ),
  ]);
  select.setAttribute("aria-label", `Card to merge ${accountLabel(account)} into`);
  const confirm = el("button", { type: "button", textContent: "Merge", className: "settings-action", disabled: true });
  const cancel = el("button", { type: "button", textContent: "Cancel", className: "settings-link" });
  select.addEventListener("change", () => (confirm.disabled = !select.value));
  confirm.addEventListener("click", () => {
    const into = targets.find((target) => target.accountKey === select.value);
    if (into) mergeAccounts(account, into, render);
  });

  const panel = el("tr", { className: "merge-row", hidden: true }, [
    el("td", { colSpan: 8 }, [
      el("div", { className: "merge-panel" }, [
        el("span", { textContent: `Merge ${accountLabel(account)} into` }),
        select,
        confirm,
        cancel,
        el("span", {
          className: "settings-note",
          textContent: "Its balance history and settings move to the new card. This card is removed.",
        }),
      ]),
    ]),
  ]);
  cancel.addEventListener("click", () => (panel.hidden = true));
  return panel;
}

/* ---------- Backup ---------- */

function renderDataSummary(rows) {
  getStorageBytes((bytes) => {
    const share = bytes / STORAGE_QUOTA;
    document.getElementById("data-summary").textContent =
      `${rows.length} accounts stored, using ${Math.ceil(bytes / 1024)} KB of ${STORAGE_QUOTA / 1024} KB ` +
      `(${Math.round(share * 100)}%).`;
    const warning = document.getElementById("storage-warning");
    warning.hidden = share < WARN_AT;
    warning.textContent =
      "Storage is nearly full. The oldest balance history is trimmed evenly across accounts to make room. " +
      "Account details and balances are kept.";
  });
}
