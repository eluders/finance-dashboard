import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runExtractor } from "./helpers/run-extractor.mjs";
import {
  emptyNetworth, normalizeNetworth, validateNetworth, snapshotsByAccount, effectiveLines, lineValue, series,
  putDated, positions, guessSubclass, defaultAlloc, allocModel, validateAlloc, fitPcts, pushPct, insertPct, removePct,
  levelTargets, rebalance, fundHistory,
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

test("Guideline: portfolio = balance + funds; transactions = only contributions, as money put away", () => {
  const p = run("guideline-portfolio.html", "https://my.guideline.com/savers/portfolio/abc");
  assert.deepEqual(p.snapshots[0].account, { name: "Acme Widgets 401(k)", last4: null, key: "acme-widgets-401-k", type: "401k" });
  assert.equal(p.snapshots[0].balanceCents, 1234567);
  assert.deepEqual(p.snapshots[0].holdings.map((h) => [h.symbol, h.valueCents]), [["VTSAX", 1000000], ["VBTLX", 234567]]);
  const t = run("guideline-transactions.html", "https://my.guideline.com/savers/transactions");
  assert.deepEqual(t.account, p.snapshots[0].account, "both pages name the same account");
  assert.deepEqual(t.transactions.map(({ date, amountCents, bankRef, description }) => ({ date, amountCents, bankRef, description })), [
    { date: "2026-11-18", amountCents: -60000, bankRef: "TXN-CCCC3333", description: "Payroll contribution" },
    { date: "2026-11-04", amountCents: -60000, bankRef: "TXN-EEEE5555", description: "Payroll contribution" },
  ]);
});

test("Ascensus: ending balance with its statement date, funds, contributions summed per date", () => {
  const r = run("ascensus-statement.html", "https://myaccount.ascensus.com/secure/accountactivity/statement");
  assert.equal(r.snapshots[0].balanceCents, 2100000);
  assert.equal(r.snapshots[0].asOf, "2026-11-29");
  assert.deepEqual(r.snapshots[0].holdings.map((h) => [h.name, h.valueCents]), [["Vanguard Diversified Equity Inv", 1570000], ["Example Bond Fund", 530000]]);
  assert.deepEqual(r.transactions.map((x) => [x.date, x.amountCents]), [["2026-11-03", -45000], ["2026-11-17", -45000]]);
});

test("BofA HSA: cash + investments = balance, each a holding; employer + payroll contributions only", () => {
  const r = run("bofahsa-activity.html", "https://myhealth.bankofamerica.com/AccountsActivity/Activity.aspx");
  const s = r.snapshots[0];
  assert.equal(s.balanceCents, 650000);
  assert.deepEqual(s.holdings.map((h) => [h.symbol, h.valueCents]), [["CASH", 150000], ["HSA-INVEST", 500000]]);
  assert.deepEqual(r.transactions.map((x) => [x.date, x.description, x.amountCents]), [
    ["2026-11-17", "Employer Contribution", -5000],
    ["2026-11-17", "Payroll Deduction", -15000],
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
  assert.deepEqual(L.map((l) => l.id), ["cash", "auto-wf-checking", "auto-ira", "home", "silver", "bitcoin"], "accounts without balances aren't lines");
  const wf = L[1];
  assert.equal(lineValue(wf, "2026-10-03", nw, snaps).cents, 500000, "card not seen yet");
  assert.equal(lineValue(wf, "2026-10-20", nw, snaps).cents, 400000, "checking − card debt");
  assert.deepEqual(lineValue(wf, "2026-12-25", nw, snaps), { cents: 500000, at: "2026-11-01" }, "newest checking, older card: each its latest");
  assert.equal(lineValue(wf, "2026-09-01", nw, snaps).cents, null, "nothing known yet");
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
  assert.deepEqual(normalizeNetworth(null).lines.map((l) => l.id), ["cash", "home", "silver", "bitcoin"]);
});

test("series: one point per change date; long daily histories thin out to weekly", () => {
  const nw = emptyNetworth();
  nw.qty.BTC = [{ date: "2025-01-01", qty: 1 }];
  const d0 = Date.parse("2025-01-01T00:00:00Z");
  nw.prices.BTC = Array.from({ length: 400 }, (_, i) => ({ date: new Date(d0 + i * 86400000).toISOString().slice(0, 10), usd: 50000 + i }));
  const L = effectiveLines(nw, [], new Map());
  const s = series(L, nw, new Map(), "2026-02-04");
  assert.ok(s.dates.length < 70 && s.dates.length > 50, `weekly: ${s.dates.length}`);
  assert.equal(s.dates.at(-1), "2026-02-04", "ends today");
  const btc = s.values[L.findIndex((l) => l.id === "bitcoin")];
  assert.equal(btc.at(-1), Math.round((50000 + 399) * 100));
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
    ["HOME", "home", 10000000],
  ]);
  assert.equal(guessSubclass({ symbol: "VTMGX" }), "intl_dev");
  assert.equal(guessSubclass({ name: "Vanguard Diversified Equity Inv" }), "us_total");

  // before the first edit: the built-in categories and types, known funds placed, home equity left out
  const a = defaultAlloc(nw, pos);
  validateAlloc(a);
  assert.deepEqual(a.groups.map((g) => [g.id, g.pct]), [["cash", 10], ["us", 55], ["intl", 25], ["realestate", 5], ["commodities", 5]]);
  const type = (id) => a.groups.flatMap((g) => g.types).find((t) => t.id === id);
  assert.deepEqual(type("cash").funds, ["ACCOUNT:wf-chk", "ACCOUNT:wf-card", "CASH"]);
  assert.deepEqual(type("us_sp500").funds, ["FXAIX"]);
  assert.equal(type("us_sp500").pct, 100, "the only US type holding anything gets the category's whole target");
  assert.deepEqual(type("home").funds, ["HOME"]);
  assert.equal(type("home").off, true, "home equity is in Real estate, left out");
  for (const g of a.groups) assert.equal(g.types.filter((t) => t.mode === "pct").reduce((s, t) => s + t.pct, 0), 100, `${g.name} types add up to 100`);

  const m = allocModel(a, pos);
  assert.deepEqual(m.other.funds, ["ZZZZ"], "unknown funds are in Other");
  assert.equal(m.total, 500000 + 700000 + 50000 + 250000, "home left out; Other counts");
  assert.equal(m.groups.find((x) => x.g.id === "realestate").value, 0);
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

test("targets: a category's percent of the total, a type's of its category, fixed amounts first; Sell / buy", () => {
  const a = { groups: [
    { id: "c", name: "Cash", mode: "usd", pct: 0, usd: 100000, types: [{ id: "cash", name: "Cash", mode: "pct", pct: 100, usd: null, funds: ["BANK"] }] },
    { id: "s", name: "Stocks", mode: "pct", pct: 75, usd: null, types: [
      { id: "us", name: "US", mode: "pct", pct: 60, usd: null, funds: ["VTI"] },
      { id: "intl", name: "Intl", mode: "pct", pct: 40, usd: null, funds: ["VXUS"] },
    ] },
    { id: "r", name: "Real estate", mode: "pct", pct: 25, usd: null, types: [
      { id: "home", name: "Home", mode: "pct", pct: 50, usd: null, funds: ["HOME"], off: true },
      { id: "reit", name: "REITs", mode: "pct", pct: 50, usd: null, funds: [] },
    ] },
  ] };
  const pos = [{ key: "BANK", cents: 300000 }, { key: "VTI", cents: 600000 }, { key: "VXUS", cents: 100000 }, { key: "HOME", cents: 9999900 }, { key: "ODD", cents: 100000 }];
  const m = allocModel(a, pos);
  assert.equal(m.total, 1100000, "home is off; Other (ODD) counts");
  const [c, s, r] = m.groups;
  assert.equal(c.target, 100000, "fixed amount");
  assert.equal(s.target, 750000, "75% of the $10,000 left");
  assert.equal(r.target, 250000);
  assert.deepEqual(s.types.map((y) => y.target), [450000, 300000]);
  assert.deepEqual(r.types.map((y) => [y.on, y.target]), [[false, 0], [true, 250000]], "an off type has no target; the rest share the category's");
  assert.deepEqual(m.other, { funds: ["ODD"], value: 100000, on: true, target: 0 });
  assert.deepEqual(levelTargets([{ mode: "usd", usd: 900 }, { mode: "pct", pct: 100 }], 600), [600, 0], "fixed amounts beyond the total are scaled to fit");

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
  assert.throws(() => validateAlloc({ groups: [{ ...a.groups[0], types: [{ ...a.groups[0].types[0] }, { ...a.groups[0].types[0], id: "x" }] }] }), /two types/);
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
