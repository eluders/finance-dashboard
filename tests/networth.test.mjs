import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runExtractor } from "./helpers/run-extractor.mjs";
import {
  emptyNetworth, normalizeNetworth, validateNetworth, snapshotsByAccount, effectiveLines, lineValue, series,
  putDated, positions, classTotals, classTargets, transfers, deriveSubTargets, guessSubclass,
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

test("distribution: holdings by class (unknown funds unclassified, bank balances = cash); targets ($ + %) and transfers", () => {
  const nw = emptyNetworth();
  const snaps = snapshotsByAccount(balances);
  const L = effectiveLines(nw, accounts, snaps);
  const pos = positions(L, nw, snaps, "2026-12-01");
  assert.deepEqual(pos.map((p) => [p.key, p.sub, p.cents]), [
    ["ACCOUNT:wf-chk", "cash", 600000],
    ["ACCOUNT:wf-card", "cash", -100000],
    ["FXAIX", "us_sp500", 700000],
    ["ZZZZ", "unclassified", 250000],
    ["CASH", "cash", 50000], // balance − holdings = uninvested cash
  ]);
  nw.classes.ZZZZ = "intl_total";
  const t = classTotals(positions(L, nw, snaps, "2026-12-01"));
  assert.deepEqual(t, { cash: 550000, us: 700000, intl: 250000, realestate: 0, commodities: 0, unclassified: 0 });
  assert.equal(guessSubclass({ symbol: "VTMGX" }), "intl_dev");
  assert.equal(guessSubclass({ name: "Vanguard Diversified Equity Inv" }), "us_total");

  const totals = { cash: 1000, us: 5000, intl: 1000, realestate: 0, commodities: 0 };
  const targets = { cash: 10, us: 50, intl: 30, realestate: 5, commodities: 5 };
  // full rebalance (no amount): every class to its target exactly
  const full = transfers(totals, targets);
  assert.deepEqual(full.moves, { cash: -300, us: -1500, intl: 1100, realestate: 350, commodities: 350 });
  assert.equal(full.needed, 1800);
  // a set amount: sells add up to it, buys add up to it, each in proportion to its distance from target
  const part = transfers(totals, targets, {}, 900);
  const sells = Object.values(part.moves).filter((v) => v < 0).reduce((a, b) => a - b, 0);
  const buys = Object.values(part.moves).filter((v) => v > 0).reduce((a, b) => a + b, 0);
  assert.equal(sells, 900); assert.equal(buys, 900);
  assert.deepEqual(part.moves, { cash: -150, us: -750, intl: 550, realestate: 175, commodities: 175 });
  assert.equal(transfers(totals, targets, {}, 99999).amount, 1800, "never more than the full rebalance");
  // target = fixed $ + % of the rest
  const tg = classTargets(totals, { cash: 0, us: 60, intl: 40, realestate: 0, commodities: 0 }, { cash: 2000 });
  assert.deepEqual(tg, { cash: 2000, us: 3000, intl: 2000, realestate: 0, commodities: 0 });
  assert.deepEqual(classTargets(totals, targets, { cash: 14000 }).cash, 7000, "fixed amounts beyond the total are scaled to fit");

  // per-type targets start from the per-class ones, shared by what each type holds today
  const nw2 = { targets: { us: 60, intl: 40 }, targetDollars: { us: 30000 } };
  const ids = ["us_total", "us_sp500", "us_mid", "intl_total", "intl_dev"];
  const dt = deriveSubTargets(nw2, { us_total: 300, us_sp500: 100, us_mid: 0, intl_total: 0, intl_dev: 0 }, ids);
  assert.deepEqual(dt.pcts, { us_total: 45, us_sp500: 15, us_mid: 0, intl_total: 40, intl_dev: 0 }, "nothing held: all to the class's first type");
  assert.deepEqual(dt.dollars, { us_total: 22500, us_sp500: 7500 });
  assert.deepEqual(transfers({ a: 0, b: 100 }, { a: 50, b: 50 }, {}, null, ["a", "b"]).moves, { a: 50, b: -50 }, "works on any ids");
});
