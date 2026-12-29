// Owners, pooling, removal, and the version 2 export round trip.
const assert = require("assert");
const { load } = require("./harness");
const storage = load(["layout.js", "storage.js", "model.js", "holdings.js", "owners.js", "export.js"]);

const configs = [{ siteName: "Amex", pooled: true }, { siteName: "Chase" }, { siteName: "Hyatt" }];
const state = { accounts: {}, holdings: {} };
const add = (provider, category, programName, accountName, accountId, points, when) =>
  applyCapture(state, { provider, category, programName, accountName, accountId, points, lastUpdated: when, scrapedUrl: "https://www.hyatt.com/en-US/member/profile" }, 0);
add("Amex", "Bank", "Membership Rewards", "Gold", "1001", 900, "2026-01-01T00:00:00.000Z");
add("Amex", "Bank", "Membership Rewards", "Platinum", "1002", 950, "2026-01-02T00:00:00.000Z");
add("Amex", "Bank", "Membership Rewards", "Green", "1003", 300, "2026-01-03T00:00:00.000Z");
add("Chase", "Bank", "Ultimate Rewards", "Freedom", "1234", 40, "2026-01-01T00:00:00.000Z");
add("Hyatt", "Hotel", "Explorist", "JANE DOE", "H1", 70, "2026-01-01T00:00:00.000Z");
add("Hyatt", "Hotel", "Member", "Sam Doe", "H2", 30, "2026-01-01T00:00:00.000Z");

const rowsOf = (s) => poolAccounts(toRows(s), configs);
const find = (rows, key) => rows.find((row) => row.members.some((m) => m.accountKey === key));

// Unassigned bank cards stand alone; hotel accounts take the member name.
let rows = rowsOf(state);
assert.strictEqual(rows.length, 6);
assert.strictEqual(find(rows, "amex_1001").owner, UNASSIGNED);
assert.strictEqual(find(rows, "hyatt_h1").owner, "Jane Doe");

// A co-brand card that shows a partner's balance starts hidden; Settings can show it.
const partner = { accounts: { ...state.accounts }, holdings: { ...state.holdings } };
applyCapture(partner, { provider: "Chase", category: "Bank", programName: "IHG One Rewards", accountName: "IHG", accountId: "5678", points: 70, lastUpdated: "2026-01-01T00:00:00.000Z" }, 0);
const partnerConfigs = [...configs.slice(0, 1), { siteName: "Chase", partnerPrograms: ["IHG"] }, configs[2]];
assert.strictEqual(toRows(withoutHidden(partner, partnerConfigs)).length, 6);
partner.accounts.chase_5678.hidden = false;
assert.strictEqual(toRows(withoutHidden(partner, partnerConfigs)).length, 7);
assert.strictEqual(isHidden({ ...state.accounts.chase_1234, hidden: true }, configs), true);

saveState(state, Object.keys(state.accounts), () => {
  const amex = (id) => ({ accountKey: `amex_${id}` });
  setOwner([amex(1001), amex(1002)], "Jane Doe", () => setOwner([amex(1003)], "Sam Doe", () => loadState((owned) => {
    // Same owner pools into one row with the newest balance; another owner stays apart.
    rows = rowsOf(owned);
    assert.strictEqual(rows.length, 5);
    const pool = find(rows, "amex_1001");
    assert.deepStrictEqual([pool.points, pool.members.length, pool.owner], [950, 2, "Jane Doe"]);
    assert.strictEqual(find(rows, "amex_1003").points, 300);
    assert.deepStrictEqual(listPeople(rows), ["Jane Doe", "Sam Doe"]);

    // Program view: Hyatt combines across tiers; Amex sums the two pools.
    const programs = combineByProgram(rows);
    assert.strictEqual(programs.length, 3);
    assert.strictEqual(programs.find((p) => p.provider === "Hyatt").points, 100);
    assert.strictEqual(programs.find((p) => p.provider === "Amex").points, 1250);

    // Export: resolved owners, null when unassigned, pool members share a group.
    const file = buildExport(fromItems(storage.data), "2026-01-04T00:00:00.000Z", configs);
    const acct = (key) => file.accounts.find((a) => a.accountKey === key);
    assert.deepStrictEqual([file.format, file.version], ["points-nest-export", 2]);
    assert.strictEqual(acct("amex_1001").balanceGroup, "amex_membership_rewards_jane_doe");
    assert.strictEqual(acct("amex_1002").balanceGroup, acct("amex_1001").balanceGroup);
    assert.notStrictEqual(acct("amex_1003").balanceGroup, acct("amex_1001").balanceGroup);
    assert.deepStrictEqual([acct("chase_1234").owner, acct("chase_1234").balanceGroup], [null, null]);
    assert.deepStrictEqual([acct("hyatt_h1").owner, acct("hyatt_h1").tier, acct("hyatt_h1").balanceGroup], ["Jane Doe", "Explorist", null]);
    assert.strictEqual(file.holdings.length, 6);
    assert.ok(file.holdings.every((h) => acct(h.accountKey) && h.type === "balance"));

    // Validation: version 2 passes; older or broken files fail with a reason.
    assert.deepStrictEqual(validateExport(file), { ok: true, accounts: 6, exportedAt: file.exportedAt });
    assert.match(validateExport({ ...file, version: 1 }).error, /old version 1 format/);
    assert.strictEqual(validateExport({ ...file, raw: {} }).ok, false);
    assert.strictEqual(validateExport({ hello: 1 }).ok, false);

    // A file may come from anywhere: off-site addresses and wrong types are refused,
    // and keys the extension does not store are left out of a restore.
    const tampered = (change) => {
      const copy = JSON.parse(JSON.stringify(file));
      change(copy.raw);
      return validateExport(copy);
    };
    assert.match(tampered((r) => (r.accounts.amex_1001.scrapedUrl = "https://chase-login.example/")).error, /outside the supported sites/);
    assert.match(tampered((r) => (r.accounts.amex_1001.scrapedUrl = "javascript:alert(1)")).error, /outside the supported sites/);
    assert.strictEqual(tampered((r) => (r.accounts.amex_1001.owner = { x: 1 })).ok, false);
    assert.strictEqual(tampered((r) => (r.holdings["amex_1001:balance"].amount = "900")).ok, false);
    assert.match(tampered((r) => (r.valuations = { Amex: "<b>" })).error, /point value/);

    // Removal takes the account, its holding and its history; restore brings them back.
    storage.data["h:hyatt_h2"] = "1:1";
    const backup = JSON.parse(JSON.stringify(buildExport(fromItems(storage.data), "x", configs)));
    assert.deepStrictEqual(backup.raw["events:hyatt_h2:balance"], [{ t: "1", p: "1" }]);
    backup.raw.injected = { anything: true };
    removeAccounts([{ accountKey: "hyatt_h2", holdingId: "hyatt_h2:balance" }], () => {
      assert.ok(!("a:hyatt_h2" in storage.data) && !("h:hyatt_h2" in storage.data));
      restoreExport(backup.raw, () => {
        delete backup.raw.injected;
        assert.deepStrictEqual(fromItems(storage.data), backup.raw);

        // A backup with an account too large for one sync item is refused before anything is cleared.
        const before = JSON.stringify(storage.data);
        const big = JSON.parse(JSON.stringify(backup.raw));
        for (let i = 0; i < 80; i++) {
          big.holdings[`hyatt_h2:certificate:n${i}`] = { ...big.holdings["hyatt_h2:balance"], holdingId: `hyatt_h2:certificate:n${i}`, type: "certificate", label: `Free Night ${i}`, amount: 1, unit: "count" };
        }
        restoreExport(big, (error) => {
          assert.match(error, /hyatt_h2 needs \d+ KB/);
          assert.strictEqual(JSON.stringify(storage.data), before);

          // Saving an old view of one account leaves an account stored since then alone.
          loadState((stale) => {
            storage.data["a:marriott_m9"] = { provider: "Marriott", accountId: "M9" };
            storage.data["h:marriott_m9"] = "1:1";
            stale.accounts.hyatt_h2.owner = "Sam Doe";
            saveState(stale, ["hyatt_h2"], () => {
              assert.ok("a:marriott_m9" in storage.data && "h:marriott_m9" in storage.data);
              assert.strictEqual(fromItems(storage.data).accounts.hyatt_h2.owner, "Sam Doe");

              // A reissued card: the old one merges into the new with its history and settings.
              const cards = { accounts: {}, holdings: {} };
              const citi = (accountId, points, when) =>
                applyCapture(cards, { provider: "Citi", category: "Bank", programName: "ThankYou Points", accountName: "Strata", accountId, points, lastUpdated: when }, 0);
              citi("1111", 500, "2026-01-01T00:00:00.000Z");
              citi("2222", 520, "2026-02-01T00:00:00.000Z");
              Object.assign(cards.accounts.citi_1111, { owner: "Jane Doe", staleIgnored: true });
              saveState(cards, Object.keys(cards.accounts), () => {
                storage.data["h:citi_1111"] = "a:1,b:2";
                storage.data["h:citi_2222"] = "b:2,c:3";
                mergeAccounts({ accountKey: "citi_1111" }, { accountKey: "citi_2222" }, () => {
                  const merged = fromItems(storage.data).accounts;
                  assert.ok(!merged.citi_1111 && !("h:citi_1111" in storage.data));
                  assert.deepStrictEqual([merged.citi_2222.owner, merged.citi_2222.staleIgnored], ["Jane Doe", true]);
                  assert.strictEqual(storage.data["h:citi_2222"], "a:1,b:2,c:3");
                  console.log("ok household");
                });
              });
            });
          });
        });
      });
    });
  })));
});
