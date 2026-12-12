// Background worker: captures flow from a message into storage.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createStorage } = require("./harness");

const dir = path.join(__dirname, "..", "extension");
const storage = createStorage();
// Local storage as the fork kept it before sync: moved on first start, left in place.
const oldAccount = { accountKey: "hyatt_old1", provider: "Hyatt", category: "Hotel", accountId: "OLD1", owner: "Sam", kind: null, tier: "Member" };
const oldHolding = { holdingId: "hyatt_old1:balance", accountKey: "hyatt_old1", type: "balance", label: "Hyatt", amount: 9, unit: "points",
  total: null, expiresOn: null, expiringAmount: null, period: null, lastChange: null, source: "captured", state: "active" };
const local = createStorage({ schemaVersion: 2, accounts: { hyatt_old1: oldAccount }, holdings: { "hyatt_old1:balance": oldHolding },
  "events:hyatt_old1:balance": [{ t: "1", p: "9" }], viewMode: "program" });
const noop = { addListener() {} };
let onMessage;
global.chrome = {
  storage: { local: local.area, sync: storage.area, onChanged: noop },
  runtime: { onMessage: { addListener: (f) => (onMessage = f) }, getURL: (x) => x },
  tabs: { onUpdated: noop, onActivated: noop, query() {} },
  windows: { onFocusChanged: noop },
  action: { setIcon() {}, setBadgeText() {}, setBadgeBackgroundColor() {} },
  commands: { onCommand: noop },
};
global.fetch = () => new Promise(() => {});
global.importScripts = (...files) => files.forEach((f) => vm.runInThisContext(fs.readFileSync(path.join(dir, f), "utf8")));
const log = console.log;
console.log = () => {};
vm.runInThisContext(fs.readFileSync(path.join(dir, "background.js"), "utf8"));

const send = (over) => onMessage({ type: "POINTS_SCRAPED", payload: {
  provider: "World of Hyatt", category: "Hotel", programName: "Member", accountName: "Pat", accountId: "X1",
  lastUpdated: new Date().toISOString(), scrapedUrl: "u", ...over } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

(async () => {
  await settle();
  const view = () => fromItems(storage.data);
  assert.deepStrictEqual(view().accounts.hyatt_old1, oldAccount);
  assert.deepStrictEqual([view()["events:hyatt_old1:balance"], view().viewMode], [[{ t: "1", p: "9" }], "program"]);
  assert.ok(local.data.accounts.hyatt_old1);

  send({ points: 100 });
  send({ points: 150 });
  await settle();
  const holding = () => view().holdings["world_of_hyatt_x1:balance"];
  assert.deepStrictEqual([holding().amount, holding().lastChange], [150, 50]);
  assert.strictEqual(view()["events:world_of_hyatt_x1:balance"].length, 2);
  assert.strictEqual(storage.data.schemaVersion, 2);

  // Same balance again: no write. A new tier: one write, same account, no new history.
  let writes = storage.area.writes;
  send({ points: 150 });
  await settle();
  assert.strictEqual(storage.area.writes, writes);
  send({ points: 150, programName: "Globalist" });
  await settle();
  assert.strictEqual(storage.area.writes, writes + 1);
  assert.strictEqual(Object.keys(view().accounts).length, 2);
  assert.strictEqual(view().accounts.world_of_hyatt_x1.tier, "Globalist");
  assert.strictEqual(view()["events:world_of_hyatt_x1:balance"].length, 2);

  // An owner set between captures survives the next capture.
  storage.data["a:world_of_hyatt_x1"].owner = "Pat";
  send({ points: 175, programName: "Globalist" });
  await settle();
  assert.deepStrictEqual([view().accounts.world_of_hyatt_x1.owner, holding().amount], ["Pat", 175]);

  // Near the limit, the oldest history goes first, evenly; account items stay.
  const items = { "a:x": { pad: "x".repeat(200) }, "h:x": "1:1,2:2,3:3,4:4", "h:y": "5:5,6:6" };
  const cut = trimHistories(items, totalBytes(items) - 4);
  assert.deepStrictEqual(cut, { "h:x": "2:2,3:3,4:4" });
  assert.deepStrictEqual(trimHistories(items, 0), { "h:x": null, "h:y": null });
  log("ok background");
})();
