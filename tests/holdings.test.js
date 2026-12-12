// Listed holdings: reading rows, storing them, marking them gone.
const assert = require("assert");
const { load } = require("./harness");
load(["layout.js", "storage.js", "model.js", "holdings.js", "fields.js"]);
const warn = console.warn;
console.warn = () => {};

// Reading: rows are plain objects here; getText looks a selector up in the row.
const rules = [{
  type: "certificate", row: ".cert", label: { selector: ".name" },
  amount: { selector: ".n", parse: "number" }, expiresOn: { selector: ".exp", parse: "date" }, id: { selector: ".id" , parse: "text" },
}, { type: "funds", row: ".fund", label: "Travel Funds", amount: { pattern: "^([\\d,.]+) Dollars$", parse: "money" } }];
const page = {
  ".cert": [{ ".name": "Free Night", ".n": "1", ".exp": "5/1/2027", ".id": "A1" }, { ".name": "Free Night", ".n": "1", ".exp": "", ".id": "A2" }],
  ".fund": [{ text: "239.40 Dollars" }],
};
const getRows = (pg) => (selector) => pg[selector] || [];
const getText = (selector, row) => (selector ? row[selector] : row.text) || null;
let lists = readLists(rules, getRows(page), getText);
assert.deepStrictEqual(lists.funds, [{ label: "Travel Funds", amount: 239.4, unit: undefined }]);
assert.deepStrictEqual(lists.certificate.map((c) => [c.id, c.amount, c.expiresOn]), [["A1", 1, "2027-05-01"], ["A2", 1, undefined]]);

// A row that does not read drops its whole list; a list with no rows is empty, not missing.
const bad = { ...page, ".fund": [{ text: "76,869 Points" }], ".cert": [] };
assert.deepStrictEqual(readLists(rules, getRows(bad), getText), { certificate: [] });
assert.deepStrictEqual(readLists(undefined, getRows(page), getText), {});

// Storing, through a capture.
const state = { accounts: {}, holdings: {} };
const day = (n) => `2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const capture = (n, extra) => ({ provider: "Air", category: "Airline", programName: "Member", accountName: "Pat", accountId: "9", points: 100, lastUpdated: day(n), scrapedUrl: "u", ...extra });
const now = (n) => new Date(day(n)).getTime();
applyCapture(state, capture(1, { lists }), now(1));
const funds = () => state.holdings["air_9:funds:travel_funds:"];
assert.deepStrictEqual([funds().amount, funds().unit, funds().state, funds().lastChange], [239.4, "USD", "active", null]);
assert.strictEqual(state.holdings["air_9:certificate:a1"].unit, "count");
assert.strictEqual(Object.keys(state.holdings).length, 4);
assert.strictEqual(state.holdings["air_9:balance"].amount, 100);

// Same rows again inside the throttle window: no write.
assert.strictEqual(applyCapture(state, capture(1, { lists }), now(1) + 1000).write, false);

// An amount change on an unchanged balance is saved at once and keeps the first-seen time.
let r = applyCapture(state, capture(2, { lists: { funds: [{ label: "Travel Funds", amount: 100.15 }] } }), now(1) + 2000);
assert.deepStrictEqual([r.write, r.balanceChanged], [true, false]);
assert.deepStrictEqual([funds().amount, funds().lastChange, funds().firstSeenAt], [100.15, -139.25, day(1)]);
// Certificates were not in that capture, so they stay active.
assert.strictEqual(state.holdings["air_9:certificate:a1"].state, "active");

// A listed type with no rows marks its holdings gone; a capture without lists touches nothing.
applyCapture(state, capture(3, { lists: { funds: [] } }), now(3));
assert.deepStrictEqual([funds().state, funds().goneAt], ["gone", day(3)]);
applyCapture(state, capture(4, { points: 120 }), now(4));
assert.strictEqual(state.holdings["air_9:certificate:a2"].state, "active");
assert.deepStrictEqual(toRows(state)[0].extras.map((h) => h.holdingId).sort(), ["air_9:certificate:a1", "air_9:certificate:a2"]);

// A gone holding that returns is active again; twins without an ID get a counter.
const twin = { label: "Upgrade", amount: 1, expiresOn: "2027-01-01" };
applyCapture(state, capture(5, { points: 120, lists: { funds: [{ label: "Travel Funds", amount: 50 }], certificate: [twin, twin] } }), now(5));
assert.deepStrictEqual([funds().state, funds().goneAt, funds().amount], ["active", null, 50]);
assert.ok(state.holdings["air_9:certificate:upgrade:2027-01-01"] && state.holdings["air_9:certificate:upgrade:2027-01-01:2"]);
assert.strictEqual(state.holdings["air_9:certificate:a1"].state, "gone");

// Gone holdings drop after about 13 months; an unknown type and "balance" are ignored.
applyCapture(state, capture(6, { points: 130, lists: { balance: [{ label: "x", amount: 1 }], bogus: [] } }), now(5) + GONE_KEEP_MS - 1000);
assert.ok(state.holdings["air_9:certificate:a1"]);
applyCapture(state, capture(7, { points: 140 }), now(5) + GONE_KEEP_MS + 1000);
assert.ok(!state.holdings["air_9:certificate:a1"] && state.holdings["air_9:balance"].amount === 140);

// A page that shows only some rows ("Showing 1/2") marks the list partial: nothing left out goes.
const shownRule = [{ type: "funds", row: "r", label: "Credit", amount: { selector: "a", parse: "money" }, id: { selector: "i", parse: "text" },
  shown: { selector: ".count", pattern: "(\\d+)\\s*/\\s*(\\d+)" } }];
const pageText = (count) => (selector, row) => (row ? row[selector] : selector === ".count" ? count : null);
const oneShown = readLists(shownRule, () => [{ a: "$5.00", i: "C1" }], pageText("Showing 1/2"));
assert.deepStrictEqual(oneShown.partial, ["funds"]);
assert.strictEqual(readLists(shownRule, () => [{ a: "$5.00", i: "C1" }], pageText("Showing 1/1")).partial, undefined);
const wallet = { accounts: {}, holdings: {} };
applyLists(wallet, "w", { funds: [{ label: "Credit", amount: 5, id: "C1" }, { label: "Credit", amount: 7, id: "C2" }] }, "2026-01-01T00:00:00.000Z");
applyLists(wallet, "w", oneShown, "2026-01-02T00:00:00.000Z");
assert.strictEqual(wallet.holdings["w:funds:c2"].state, "active");
applyLists(wallet, "w", { funds: oneShown.funds }, "2026-01-03T00:00:00.000Z");
assert.strictEqual(wallet.holdings["w:funds:c2"].state, "gone");

// Site rules, against rows shaped like their pages. A row maps each selector to its text.
const sites = require("../extension/site-config.json");
const listsOf = (site, rows, page = {}) => readLists(sites.find((s) => s.siteName === site && s.lists).lists, () => rows, (selector, row) => (row || page)[selector] || null);
const swAmount = '[class*="travelFundAmount__"] [class*="hiddenFromScreen"]';
const swId = '[class*="confirmationNumber__"] [class*="numberPrefix__"] + span';
const swExpiry = '[class*="transferabilitySection__"] [class*="additionalText__"]';
const credit = (amount, id, expiry) => ({ [swAmount]: amount, [swId]: id, [swExpiry]: expiry });
assert.deepStrictEqual(listsOf("Southwest Rapid Rewards", [credit("139.40 Dollars", "ABC123", "Expiration: None"), credit("100.00 Dollars", "XYZ789", "Expiration: 05/31/2027")]).funds, [
  { label: "Flight Credit", amount: 139.4, unit: undefined, id: "ABC123", expiresOn: null },
  { label: "Flight Credit", amount: 100, unit: undefined, id: "XYZ789", expiresOn: "2027-05-31" },
]);
assert.deepStrictEqual(listsOf("Southwest Rapid Rewards", []), { funds: [] });
// A collapsed row shows no expiry element: the item carries no expiry, so the stored date stays.
assert.ok(!("expiresOn" in listsOf("Southwest Rapid Rewards", [credit("139.40 Dollars", "ABC123", null)]).funds[0]));
assert.deepStrictEqual(listsOf("Southwest Rapid Rewards", [credit("76,869 Points", "ABC123", "Expiration: None")]), {});

// United: one TravelBank entry with its total, soonest expiry and the part expiring then.
const tbTotal = '[class*="TravelBankComponent__travelBankPoints"]';
const tbExpiry = '[class*="TravelBankComponent__travelBankExpiryInfo"]';
assert.deepStrictEqual(listsOf("United MileagePlus", [{ h3: "TRAVELBANK", [tbTotal]: "$475.00", [tbExpiry]: "$25.00 expire 01/11/2027" }]).funds, [
  { label: "TravelBank", amount: 475, unit: undefined, expiresOn: "2027-01-11", expiringAmount: 25, id: "TRAVELBANK" },
]);

// When the expiry line is not shown, the stored date and the part expiring then stay together.
const travelBank = { holdings: {} };
applyLists(travelBank, "u", { funds: [{ label: "TravelBank", amount: 475, id: "TB", expiresOn: "2027-01-11", expiringAmount: 25 }] }, "2026-01-01T00:00:00.000Z");
applyLists(travelBank, "u", { funds: [{ label: "TravelBank", amount: 475, id: "TB", expiringAmount: null }] }, "2026-01-02T00:00:00.000Z");
assert.deepStrictEqual([travelBank.holdings["u:funds:tb"].expiresOn, travelBank.holdings["u:funds:tb"].expiringAmount], ["2027-01-11", 25]);

// IHG: the free nights page gives one row per stay window; the stay end date is the expiry.
const ihgRow = (stay, end) => [{ '[data-testid^="stayBetweenLabelSID"]': stay, '[data-testid^="stayEndDateSID"]': end }];
assert.deepStrictEqual(listsOf("IHG One", ihgRow("Stay 2 between", "11/11/2027")).certificate, [{ label: "Free Nights", amount: 2, unit: undefined, expiresOn: "2027-11-11" }]);
assert.deepStrictEqual(listsOf("IHG One", []), { certificate: [] });
assert.deepStrictEqual(listsOf("IHG One", ihgRow("Book a Reward Night", "11/11/2027")), {});

// Marriott: one row per free night, read only while the Awards panel is open.
const awardsOpen = { '[data-testid="awards-instruction"]': "Use your awards" };
const night = (label) => ({ ".nights-info > span:first-child": label, ".nights-info > span:nth-child(2)": "Expires: Jan 11, 2027" });
assert.deepStrictEqual(listsOf("Marriott Bonvoy", [night("Free Night Award"), night("FNA")], awardsOpen).certificate, [
  { label: "Free Night Award", amount: 1, unit: undefined, expiresOn: "2027-01-11" },
  { label: "FNA", amount: 1, unit: undefined, expiresOn: "2027-01-11" },
]);
assert.deepStrictEqual(listsOf("Marriott Bonvoy", []), {});
console.warn = warn;
console.log("ok holdings");
