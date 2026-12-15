import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runExtractor } from "./helpers/run-extractor.mjs";
import {
  emptyNetworth, normalizeNetworth, validateNetworth, snapshotsByAccount, effectiveLines, lineValue,
  putDated, positions, guessSubclass, defaultAlloc, upgradeAlloc, allocModel, validateAlloc, fitPcts, pushPct, insertPct, removePct,
  levelTargets, listPcts, rebalance, fundHistory, qtyKey, balanceKey, holdingKey, linkPositions, fundKeys,
} from "../extension/src/lib/networth.js";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const run = (name, url) => { const r = runExtractor(fixture(name), url); assert.equal(r.ok, true, r.error); return r; };

// ---------- extractors (balances / holdings / contributions) ----------
test("Ally: Current balance per account (not Available); empty invest account = securities + cash", () => {
  const r = run("ally-dashboard.html", "https://secure.ally.com/dashboard");
  assert.equal(r.extractorId, "ally");
  assert.deepEqual(r.transactions, []);
  assert.deepEqual(r.snapshots, [
    { account: { name: "Individual", last4: "1111", type: "brokerage" }, balanceCents: 1250 },
    { account: { name: "Rainy Day", last4: "2222", type: "savings" }, balanceCents: 500000 },
  ]);
});

test("Fidelity: one snapshot per account with holdings; the Authorized group is named", () => {
  const r = run("fidelity-positions.html", "https://digital.fidelity.com/ftgw/digital/portfolio/positions");
  assert.equal(r.snapshots.length, 2);
  const [a, b] = r.snapshots;
  assert.deepEqual(a.account, { name: "ROTH IRA", last4: "3333", type: "ira_roth" });
  assert.equal(a.balanceCents, 1000000);
  assert.deepEqual(a.holdings, [
    { symbol: "CASH", name: "HELD IN MONEY MARKET", valueCents: 25000 },
    { symbol: "FXAIX", name: "FIDELITY 500 INDEX FUND", valueCents: 975000 },
  ]);
  assert.deepEqual(b.account, { name: "ROTH IRA (Authorized)", last4: "6666", type: "ira_roth" });
  assert.deepEqual(b.holdings.map((h) => h.symbol), ["FTIHX"]);
});

test("Guideline: portfolio = balance + funds; transactions = only contributions, as money into the account (income on the Summary)", () => {
  const p = run("guideline-portfolio.html", "https://my.guideline.com/savers/portfolio/abc");
  assert.deepEqual(p.snapshots[0].account, { name: "Acme Widgets 401(k)", last4: null, key: "acme-widgets-401-k", type: "401k" });
  assert.equal(p.snapshots[0].balanceCents, 1234567);
  assert.deepEqual(p.snapshots[0].holdings.map((h) => [h.symbol, h.valueCents]), [["VTSAX", 1000000], ["VBTLX", 234567]]);
  const t = run("guideline-transactions.html", "https://my.guideline.com/savers/transactions");
  assert.deepEqual(t.account, p.snapshots[0].account, "both pages name the same account");
  assert.deepEqual(t.transactions.map(({ date, amountCents, bankRef, description }) => ({ date, amountCents, bankRef, description })), [
    { date: "2026-11-18", amountCents: 60000, bankRef: "TXN-CCCC3333", description: "Payroll contribution" },
    { date: "2026-11-04", amountCents: 60000, bankRef: "TXN-EEEE5555", description: "Payroll contribution" },
  ]);
});

test("Ascensus: ending balance with its statement date, funds, contributions summed per date", () => {
  const r = run("ascensus-statement.html", "https://myaccount.ascensus.com/secure/accountactivity/statement");
  assert.equal(r.snapshots[0].balanceCents, 2100000);
  assert.equal(r.snapshots[0].asOf, "2026-11-29");
  assert.deepEqual(r.snapshots[0].holdings.map((h) => [h.name, h.valueCents]), [["Vanguard Diversified Equity Inv", 1570000], ["Example Bond Fund", 530000]]);
  assert.deepEqual(r.transactions.map((x) => [x.date, x.amountCents]), [["2026-11-03", 45000], ["2026-11-17", 45000]]);
});

test("BofA HSA: cash + investments = balance, each a holding; employer + payroll contributions only", () => {
  const r = run("bofahsa-activity.html", "https://myhealth.bankofamerica.com/AccountsActivity/Activity.aspx");
  const s = r.snapshots[0];
  assert.equal(s.balanceCents, 650000);
  assert.deepEqual(s.holdings.map((h) => [h.symbol, h.valueCents]), [["CASH", 150000], ["HSA-INVEST", 500000]]);
  assert.deepEqual(r.transactions.map((x) => [x.date, x.description, x.amountCents]), [
    ["2026-11-17", "Employer Contribution", 5000],
    ["2026-11-17", "Payroll Deduction", 15000],
  ]);
});

// ---------- net worth math ----------
const accounts = [
  { id: "wf-chk", institution: "wellsfargo", type: "checking", name: "Everyday Checking", last4: "0001" },
  { id: "wf-card", institution: "wellsfargo", type: "credit_card", name: "Active Cash", last4: "0002" },
  { id: "ira", institution: "fidelity", type: "ira_roth", name: "ROTH IRA", last4: "0003" },
  { id: "never", institution: "ally", type: "savings", name: "No balance yet", last4: "0004" },
];
const balances = { snapshots: [
  { accountId: "wf-chk", date: "2026-10-01", balanceCents: 500000 },
  { accountId: "wf-card", date: "2026-10-05", balanceCents: -100000 },
  { accountId: "wf-chk", date: "2026-11-01", balanceCents: 600000 },
  { accountId: "ira", date: "2026-10-10", balanceCents: 1000000, holdings: [{ symbol: "FXAIX", name: "500", valueCents: 700000 }, { symbol: "ZZZZ", name: "Mystery fund", valueCents: 250000 }] },
] };

test("lines: WF checking + cards share an automatic line; other accounts get their own; last known value carries forward", () => {
  const nw = emptyNetworth();
  const snaps = snapshotsByAccount(balances);
  const L = effectiveLines(nw, accounts, snaps);
  assert.deepEqual(L.map((l) => l.id), ["cash", "auto-wf-checking", "auto-ira", "home", "silver", "gold", "bitcoin"], "accounts without balances aren't lines");
  const wf = L[1];
  assert.equal(lineValue(wf, "2026-10-03", nw, snaps).cents, 500000, "card not seen yet");
  assert.equal(lineValue(wf, "2026-10-20", nw, snaps).cents, 400000, "checking − card debt");
  assert.deepEqual(lineValue(wf, "2026-12-25", nw, snaps), { cents: 500000, at: "2026-11-01" }, "newest checking, older card: each its latest");
  assert.equal(lineValue(wf, "2026-09-01", nw, snaps).cents, null, "nothing known yet");
});

test("new Wells Fargo accounts (checking, savings, cards, rewards) all join the WF line; rewards count as its checking's cash", () => {
  const A = (id, type, last4) => ({ id, institution: "wellsfargo", type, name: id, last4 });
  const accounts = [A("chk", "checking", "1001"), A("card", "credit_card", "2001"), A("chk2", "checking", "1002"), A("sav", "savings", "1003"), A("card2", "credit_card", "2002"), A("rw", "rewards", "3001")];
  const snaps = snapshotsByAccount({ snapshots: accounts.map((a, i) => ({ accountId: a.id, date: "2026-12-01", balanceCents: a.type === "credit_card" ? -100 : 1000 * (i + 1) })) });
  // a saved line (as in real data) holding the first checking + one card
  const nw = { ...emptyNetworth(), lines: [{ id: "cash", name: "Cash", kind: "manual" }, { id: "auto-wf-checking", name: "WF", kind: "accounts", accounts: ["chk", "card"] }, { id: "home", name: "Home equity", kind: "home" }] };
  const L = effectiveLines(nw, accounts, snaps);
  assert.deepEqual(L.map((l) => [l.id, l.accounts || null]), [
    ["cash", null], ["auto-wf-checking", ["chk", "card", "chk2", "sav", "card2", "rw"]], ["home", null],
  ], "no second line with the same id");
  assert.equal(new Set(L.map((l) => l.id)).size, L.length);
  // nothing saved yet: one automatic line, named for checking & savings
  const fresh = effectiveLines(emptyNetworth(), accounts, snaps);
  assert.deepEqual(fresh.filter((l) => l.kind === "accounts").map((l) => [l.name, l.accounts]), [["Wells Fargo checking & savings", ["chk", "card", "chk2", "sav", "card2", "rw"]]]);
  // the line's old default name becomes the new one; a name you typed stays
  const old = (name) => normalizeNetworth({ ...emptyNetworth(), lines: [{ id: "auto-wf-checking", name, kind: "accounts", accounts: ["chk"] }] }).lines[0].name;
  assert.equal(old("Wells Fargo checking (net of cards)"), "Wells Fargo checking & savings");
  assert.equal(old("Our bank"), "Our bank");

  const byId = new Map(accounts.map((a) => [a.id, a]));
  assert.equal(balanceKey("rw", L, byId), "ACCOUNT:chk");
  assert.equal(balanceKey("card2", L, byId), "ACCOUNT:card2");
  assert.equal(balanceKey("rw", [{ id: "x", kind: "accounts", accounts: ["rw"] }], byId), "ACCOUNT:rw", "no checking on its line: its own fund");
  const pos = positions(L, nw, snaps, "2026-12-05", byId).filter((p) => p.key === "ACCOUNT:chk");
  assert.deepEqual(pos.map((p) => [p.accountId, p.cents]), [["chk", 1000], ["rw", 6000]]);
  assert.equal(positions(L, nw, snaps, "2026-12-05").filter((p) => p.key === "ACCOUNT:rw").length, 1, "without accounts: each its own");
});

test("manual, home (value − debt) and quantity × price lines", () => {
  const nw = emptyNetworth();
  nw.manual.cash = putDated([], { date: "2026-10-01", cents: 300000 });
  nw.home = [{ date: "2026-10-01", valueCents: 50000000, debtCents: 35000000 }];
  nw.qty.XAG = [{ date: "2026-10-01", qty: 100 }];
  nw.prices.XAG = [{ date: "2026-10-02", usd: 30 }, { date: "2026-11-01", usd: 40.5 }];
  const L = effectiveLines(nw, [], new Map());
  const v = (id, d) => lineValue(L.find((l) => l.id === id), d, nw, new Map()).cents;
  assert.equal(v("cash", "2026-10-15"), 300000);
  assert.equal(v("home", "2026-10-15"), 15000000);
  assert.equal(v("silver", "2026-10-01"), 300000, "before the first price: the earliest one");
  assert.equal(v("silver", "2026-11-15"), 405000);
  assert.equal(v("bitcoin", "2026-11-15"), null);
  validateNetworth(nw);
  assert.throws(() => validateNetworth({ ...nw, home: [{ date: "11/1/2026" }] }), /dates/);
  assert.deepEqual(normalizeNetworth(null).lines.map((l) => l.id), ["cash", "home", "silver", "gold", "bitcoin"]);

  // a quantity with a price you enter (no linked asset): kept under the line's own id
  const own = { ...nw, lines: [...nw.lines, { id: "manual-1", name: "Coins", kind: "qty" }], qty: { ...nw.qty, "manual-1": [{ date: "2026-10-01", qty: 3 }] }, prices: { ...nw.prices, "manual-1": [{ date: "2026-10-01", usd: 25.5 }] } };
  validateNetworth(own);
  assert.equal(qtyKey(own.lines.at(-1)), "manual-1");
  assert.equal(lineValue(own.lines.at(-1), "2026-11-01", own, new Map()).cents, 7650);
  assert.throws(() => validateNetworth({ ...own, lines: [...own.lines, { id: "x", name: "X", kind: "qty", asset: "ZZZ" }] }), /unknown asset/);
});

test("gold: added once after Silver, in Commodities; not again once it's been added", () => {
  const doc = { version: 1, lines: [{ id: "cash", name: "Cash", kind: "manual" }, { id: "silver", name: "Silver", kind: "qty", asset: "XAG" }, { id: "bitcoin", name: "Bitcoin", kind: "qty", asset: "BTC" }],
    alloc: { v: 2, archived: [], desc: {}, groups: [{ id: "cash", name: "Cash", mode: "pct", pct: 90, usd: null, funds: [] }, { id: "commodities", name: "Commodities", mode: "pct", pct: 10, usd: null, funds: [{ key: "LINE:silver", mode: "pct", pct: 100, usd: null }] }] } };
  const n = normalizeNetworth(doc);
  assert.deepEqual(n.lines.map((l) => [l.id, l.asset]), [["cash", undefined], ["silver", "XAG"], ["gold", "XAU"], ["bitcoin", "BTC"]]);
  assert.deepEqual(n.alloc.groups[1].funds.map((f) => [f.key, f.pct]), [["LINE:silver", 100], ["LINE:gold", 0]]);
  assert.deepEqual(n.seeded, ["gold"]);
  assert.equal(doc.alloc.groups[1].funds.length, 1, "the original doc isn't changed");
  validateNetworth(n);
  // deleted later: it stays deleted
  const gone = normalizeNetworth({ ...n, lines: n.lines.filter((l) => l.id !== "gold"), alloc: { ...n.alloc, groups: [n.alloc.groups[0], { ...n.alloc.groups[1], funds: n.alloc.groups[1].funds.slice(0, 1) }] } });
  assert.ok(!gone.lines.some((l) => l.id === "gold"));
  assert.equal(gone.alloc.groups[1].funds.length, 1);
});

test("fund keys: a ticker without the page's notes; noted keys saved earlier merge into the plain fund; links", () => {
  assert.equal(holdingKey({ symbol: "FXAIX Not Priced Today", name: "FIDELITY 500 INDEX FUND" }), "FXAIX");
  assert.equal(holdingKey({ symbol: "spaxx" }), "SPAXX");
  assert.equal(holdingKey({ symbol: null, name: "Vanguard Diversified Equity Inv" }), "VANGUARD DIVERSIFIED EQUITY INV", "no symbol: the whole name");
  const f = (key, pct = 0) => ({ key, mode: "pct", pct, usd: null });
  const doc = { ...emptyNetworth(), alloc: { v: 2, desc: { "FSMDX NOT PRICED TODAY": "mid cap" }, archived: [], groups: [{ id: "us", name: "US", mode: "pct", pct: 100, usd: null, funds: [f("FXAIX", 60), f("FXAIX NOT PRICED TODAY"), f("FSMDX NOT PRICED TODAY", 40), f("VANGUARD DIVERSIFIED EQUITY INV")] }] } };
  const n = normalizeNetworth(doc);
  assert.deepEqual(n.alloc.groups[0].funds.map((x) => [x.key, x.pct]), [["FXAIX", 60], ["FSMDX", 40], ["VANGUARD DIVERSIFIED EQUITY INV", 0]], "the twin is dropped, a lone noted key becomes plain, names stay");
  assert.deepEqual(n.alloc.desc, { FSMDX: "mid cap" });
  assert.equal(normalizeNetworth(n).alloc, n.alloc, "nothing to fix: the same object");
  // links: a holding saved under another key counts as the fund it's linked to
  const alloc = { v: 2, archived: [{ key: "OLD", group: null }], desc: {}, links: { "500 INDEX": "FXAIX", GONE: "NOPE" }, groups: [{ id: "us", name: "US", mode: "pct", pct: 100, usd: null, funds: [f("FXAIX", 100)] }] };
  validateAlloc(alloc);
  assert.deepEqual([...fundKeys(alloc)], ["FXAIX", "OLD"]);
  const pos = [{ key: "500 INDEX", cents: 100 }, { key: "FXAIX", cents: 50 }, { key: "GONE", cents: 7 }];
  const lp = linkPositions(pos, alloc);
  assert.deepEqual(lp.map((p) => [p.key, p.from || null]), [["FXAIX", "500 INDEX"], ["FXAIX", null], ["GONE", null]], "a link to a fund you don't have does nothing");
  const m = allocModel(alloc, lp);
  assert.equal(m.groups[0].funds[0].value, 150);
  assert.deepEqual(m.unlinked, [{ key: "GONE", value: 7 }]);
  assert.throws(() => validateAlloc({ ...alloc, links: { FXAIX: "OLD" } }), /is a fund itself/);
  assert.throws(() => validateAlloc({ ...alloc, links: { X: 5 } }), /has no fund/);
});

test("distribution: positions (unknown funds unclassified, bank balances = cash, home equity is a fund); the starting setup", () => {
  const nw = emptyNetworth();
  nw.home = [{ date: "2026-10-01", valueCents: 50000000, debtCents: 40000000 }];
  const snaps = snapshotsByAccount(balances);
  const L = effectiveLines(nw, accounts, snaps);
  const pos = positions(L, nw, snaps, "2026-12-01");
  assert.deepEqual(pos.map((p) => [p.key, p.sub, p.cents]), [
    ["ACCOUNT:wf-chk", "cash", 600000],
    ["ACCOUNT:wf-card", "cash", -100000],
    ["FXAIX", "us_sp500", 700000],
    ["ZZZZ", "unclassified", 250000],
    ["CASH", "cash", 50000], // balance − holdings = uninvested cash
    ["LINE:home", "home", 10000000],
  ]);
  assert.equal(guessSubclass({ symbol: "VTMGX" }), "intl_dev");
  assert.equal(guessSubclass({ name: "Vanguard Diversified Equity Inv" }), "us_total");

  // before the first edit: the built-in categories, known funds placed, home equity left out (v1 → v2)
  const v1 = defaultAlloc(nw, pos);
  validateAlloc(v1);
  const a = upgradeAlloc(v1, pos, L);
  validateAlloc(a);
  assert.equal(a.v, 2);
  assert.deepEqual(a.groups.map((g) => [g.id, g.pct]), [["cash", 10], ["us", 55], ["intl", 25], ["realestate", 5], ["commodities", 5]]);
  const funds = (id) => a.groups.find((g) => g.id === id).funds.map((f) => [f.key, f.pct, !!f.off]);
  assert.deepEqual(funds("cash"), [["ACCOUNT:wf-chk", 90, false], ["ACCOUNT:wf-card", 0, false], ["CASH", 10, false]], "a type's percent shared by what each fund holds");
  assert.deepEqual(funds("us"), [["FXAIX", 100, false]]);
  assert.deepEqual(funds("intl"), [], "types without funds are dropped");
  assert.deepEqual(funds("realestate"), [["LINE:home", 100, true]], "home equity is in Real estate, left out");
  // older keys for home / silver / bitcoin become LINE:<id>
  const old = { groups: [{ id: "re", name: "Real estate", mode: "pct", pct: 100, usd: null, types: [{ id: "home", name: "Home", mode: "pct", pct: 100, usd: null, funds: ["HOME"] }] }] };
  assert.deepEqual(upgradeAlloc(old, pos, L).groups[0].funds.map((f) => f.key), ["LINE:home"]);
  assert.equal(upgradeAlloc(a, pos, L), a, "v2 stays as it is");

  const m = allocModel(a, pos);
  assert.deepEqual(m.archived, [], "nothing archived");
  assert.deepEqual(m.unlinked, [{ key: "ZZZZ", value: 250000 }], "a held fund that's none of your funds is unlinked (never added by itself)");
  assert.equal(m.total, 500000 + 700000 + 50000, "home left out; ZZZZ not counted");
  assert.equal(m.groups.find((x) => x.g.id === "realestate").value, 0);
  // archived: one of your funds, still counted nowhere
  const m2 = allocModel({ ...a, archived: [{ key: "ZZZZ", group: "us" }] }, pos);
  assert.equal(m2.total, 500000 + 700000 + 50000);
  assert.deepEqual(m2.archived, [{ key: "ZZZZ", group: "us", value: 250000 }]);
  assert.deepEqual(m2.unlinked, []);
  // per-type targets kept from an earlier version
  const b = defaultAlloc({ ...nw, subTargets: { cash: 20, bonds: 0, us_total: 30, us_sp500: 30, intl_total: 20 }, subTargetDollars: { bonds: 500000 } }, pos);
  assert.deepEqual(b.groups.map((g) => g.pct), [20, 60, 20, 0, 0]);
  const bonds = b.groups[0].types.find((t) => t.id === "bonds");
  assert.deepEqual([bonds.mode, bonds.usd], ["usd", 500000], "a fixed amount with no percent stays a fixed amount");
  assert.deepEqual(b.groups[1].types.map((t) => t.pct), [50, 50, 0, 0, 0]);
});

test("stacked sliders: 5% steps that always add up to 100; pushing; adding and removing keep the ratios", () => {
  assert.deepEqual(fitPcts([1, 1, 1]), [35, 35, 30]);
  assert.deepEqual(fitPcts([0, 0]), [50, 50], "all zero: equal shares");
  assert.deepEqual(fitPcts([20, 60]), [25, 75]);
  assert.deepEqual(fitPcts([10, 30], 95), [25, 70]);
  // slider i is the end of band i; moving it pushes the sliders it passes
  assert.deepEqual(pushPct([20, 30, 50], 0, 35), [35, 15, 50]);
  assert.deepEqual(pushPct([20, 30, 50], 0, 62), [60, 0, 40], "snapped to 5%; pushes the next slider along");
  assert.deepEqual(pushPct([20, 30, 50], 1, 10), [10, 0, 90], "pushes the one before it back");
  assert.deepEqual(pushPct([20, 30, 50], 1, 120), [20, 80, 0], "never past 100");
  assert.deepEqual(pushPct([20, 30, 50], 2, 10), [20, 30, 50], "the last band has no slider");
  assert.deepEqual(insertPct([40, 60], 1), [40, 5, 55], "a new one comes in at 5%; the rest make room");
  assert.deepEqual(insertPct([], 0), [100]);
  assert.deepEqual(removePct([40, 30, 30], 0), [50, 50]);
  assert.deepEqual(removePct([60, 20, 20], 1), [75, 25], "the rest keep their ratios, in 5% steps");
});

test("targets: a category's percent of the total, a fund's of its category, or a fixed amount; lists that don't add up to 100; Sell / buy", () => {
  const a = { v: 2, archived: [{ key: "OLD", group: "s" }], groups: [
    { id: "c", name: "Cash", mode: "usd", pct: 0, usd: 100000, funds: [{ key: "BANK", mode: "pct", pct: 100, usd: null }] },
    { id: "s", name: "Stocks", mode: "pct", pct: 75, usd: null, funds: [{ key: "VTI", mode: "pct", pct: 60, usd: null }, { key: "VXUS", mode: "pct", pct: 40, usd: null }] },
    { id: "r", name: "Real estate", mode: "pct", pct: 25, usd: null, funds: [{ key: "HOME", mode: "pct", pct: 50, usd: null, off: true }, { key: "REIT", mode: "pct", pct: 100, usd: null }] },
  ] };
  validateAlloc(a);
  const pos = [{ key: "BANK", cents: 400000 }, { key: "VTI", cents: 600000 }, { key: "VXUS", cents: 100000 }, { key: "HOME", cents: 9999900 }, { key: "ODD", cents: 100000 }, { key: "OLD", cents: 5000 }];
  const m = allocModel(a, pos);
  assert.equal(m.total, 1100000, "home is off, OLD is archived, ODD is in no category: none count");
  const [c, s, r] = m.groups;
  assert.equal(c.target, 100000, "fixed amount");
  assert.equal(s.target, 825000, "75% of the whole $11,000");
  assert.equal(r.target, 275000);
  assert.deepEqual(s.funds.map((y) => y.target), [495000, 330000], "a fund's percent is of its category's target");
  assert.deepEqual(r.funds.map((y) => [y.on, y.target]), [[false, 0], [true, 275000]], "an off fund has no target");
  const cats = listPcts(a.groups, m.total, m.groups.map((x) => x.on));
  assert.equal(Math.round(cats.pcts[0] * 100) / 100, 9.09, "a fixed amount counts as the percent it comes to");
  assert.equal(Math.round(cats.sum * 100) / 100, 109.09, "so the categories add up to more than 100");
  assert.deepEqual(listPcts(a.groups[2].funds, r.target, [false, true]), { pcts: [null, 100], sum: 100 }, "off funds don't count");
  assert.deepEqual(m.archived.map((x) => [x.key, x.value]), [["OLD", 5000]]);
  assert.deepEqual(m.unlinked, [{ key: "ODD", value: 100000 }]);
  assert.deepEqual(levelTargets([{ mode: "usd", usd: 900 }, { mode: "pct", pct: 50 }], 600), [900, 300], "nothing is rescaled");

  const values = { cash: 300000, us: 600000, intl: 100000, reit: 0, __other: 100000 };
  const goals = { cash: 100000, us: 450000, intl: 300000, reit: 250000, __other: 0 };
  const full = rebalance(values, goals);
  assert.deepEqual(full.moves, { cash: -200000, us: -150000, intl: 200000, reit: 250000, __other: -100000 });
  assert.equal(full.needed, 450000);
  const part = rebalance(values, goals, 90000);
  const sum = (sign) => Object.values(part.moves).filter((v) => v * sign > 0).reduce((x, v) => x + Math.abs(v), 0);
  assert.equal(sum(-1), 90000); assert.equal(sum(1), 90000);
  assert.deepEqual(part.moves, { cash: -40000, us: -30000, intl: 40000, reit: 50000, __other: -20000 }, "each in proportion to its distance from target");
  assert.equal(rebalance(values, goals, 9999999).amount, 450000, "never more than the full rebalance");
  assert.throws(() => validateAlloc({ ...a, groups: [{ ...a.groups[0], funds: [a.groups[0].funds[0], a.groups[0].funds[0]] }] }), /two places/);
  assert.throws(() => validateAlloc({ ...a, archived: [{ key: "VTI" }] }), /two places/, "archived funds aren't also in a category");
});

test("fund history: every saved value per account and fund, newest first", () => {
  const h = fundHistory(snapshotsByAccount({ snapshots: [
    ...balances.snapshots,
    { accountId: "ira", date: "2026-11-10", balanceCents: 1100000, holdings: [{ symbol: "FXAIX", name: "500", valueCents: 1100000 }] },
  ] }));
  const ira = h.find((x) => x.accountId === "ira");
  assert.deepEqual(ira.dates, ["2026-11-10", "2026-10-10"]);
  assert.deepEqual(ira.funds.map((f) => [f.key, f.values]), [["FXAIX", { "2026-10-10": 700000, "2026-11-10": 1100000 }], ["ZZZZ", { "2026-10-10": 250000 }]]);
  assert.deepEqual(h.find((x) => x.accountId === "wf-chk").funds, [{ key: "BALANCE", name: "Balance", symbol: null, values: { "2026-10-01": 500000, "2026-11-01": 600000 } }]);
});
