// Net worth and asset distribution (networth.json in the data repo, plus balance snapshots in balances.json).
//
// networth.json:
//   { version: 1,
//     lines: [Line],                         display order (also the chart's stacking and color order)
//     excluded: [accountId],                 accounts not counted anywhere
//     manual:   { <lineId>: [{ date, cents }] },               kind "manual" (e.g. cash on hand)
//     home:     [{ date, valueCents, debtCents }],             equity = value − debt
//     qty:      { XAG: [{ date, qty }], BTC: [{ date, qty }] }  troy ounces of silver / bitcoin held
//     prices:   { XAG: [{ date, usd }], BTC: [{ date, usd }] }  at most one per day (api.gold-api.com)
//     classes:  { <holding key>: <subclass id> },             the user's fund → class choices
//     targets:  { <class id>: percent },                      long-term allocation goal: each class's target is
//     targetDollars: { <class id>: cents },                   its fixed amount + its percent of the rest (classTargets)
//     subTargets / subTargetDollars: { <subclass id>: … }     the same per type (S&P 500, Bonds, …): what the
//                                                             Distribution tab uses; null until first edited, when
//                                                             they're derived from the class targets (deriveSubTargets)
//     includeHome: false,                                     count home equity in the distribution
//     contrib:  { <accountId>: <category id> } }              category for an account's contributions
//   Line: { id, name, kind: "accounts", accounts: [accountId] } | { id, name, kind: "manual" }
//       | { id: "home", name, kind: "home" } | { id, name, kind: "qty", asset: "XAG" | "BTC" }
// Accounts that aren't on any line (and not excluded) get an automatic line: Wells Fargo checking and
// credit cards share one ("checking net of cards"), every other account gets its own. Renaming or
// moving one saves it as a real line.
//
// balances.json snapshots: { accountId, date, balanceCents, holdings?: [{ symbol, name, valueCents }], source }.
// The latest snapshot on or before a date is the account's value then ("last known value").
export const NETWORTH_FILE = "networth.json";
export const ASSETS = { XAG: { name: "Silver", unit: "oz" }, BTC: { name: "Bitcoin", unit: "BTC" } };

export const emptyNetworth = () => ({
  version: 1,
  lines: [
    { id: "cash", name: "Cash", kind: "manual" },
    { id: "home", name: "Home equity", kind: "home" },
    { id: "silver", name: "Silver", kind: "qty", asset: "XAG" },
    { id: "bitcoin", name: "Bitcoin", kind: "qty", asset: "BTC" },
  ],
  excluded: [],
  manual: {},
  home: [],
  qty: { XAG: [], BTC: [] },
  prices: { XAG: [], BTC: [] },
  classes: {},
  targets: { cash: 10, us: 55, intl: 25, realestate: 5, commodities: 5 },
  targetDollars: {},
  subTargets: null,
  subTargetDollars: null,
  includeHome: false,
  contrib: {},
});

export function normalizeNetworth(doc) {
  const base = emptyNetworth();
  if (!doc || doc.version !== 1) return base;
  const out = { ...base, ...doc };
  for (const k of ["manual", "classes", "targets", "targetDollars", "contrib"]) out[k] = { ...(doc[k] || base[k]) };
  out.qty = { XAG: [], BTC: [], ...(doc.qty || {}) };
  out.prices = { XAG: [], BTC: [], ...(doc.prices || {}) };
  out.lines = Array.isArray(doc.lines) ? doc.lines : base.lines;
  out.excluded = Array.isArray(doc.excluded) ? doc.excluded : [];
  out.subTargets = doc.subTargets && typeof doc.subTargets === "object" ? { ...doc.subTargets } : null;
  out.subTargetDollars = doc.subTargetDollars && typeof doc.subTargetDollars === "object" ? { ...doc.subTargetDollars } : null;
  out.home = Array.isArray(doc.home) ? doc.home : [];
  return out;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function validateNetworth(doc) {
  if (doc?.version !== 1 || !Array.isArray(doc.lines)) throw new Error("Bad net worth document.");
  const ids = new Set();
  for (const l of doc.lines) {
    if (typeof l.id !== "string" || !l.id || ids.has(l.id)) throw new Error("Every net worth line needs its own id.");
    if (typeof l.name !== "string" || !l.name.trim()) throw new Error("Every net worth line needs a name.");
    if (!["accounts", "manual", "home", "qty"].includes(l.kind)) throw new Error(`Line "${l.name}" has an unknown kind.`);
    if (l.kind === "accounts" && !Array.isArray(l.accounts)) throw new Error(`Line "${l.name}" has no account list.`);
    if (l.kind === "qty" && !ASSETS[l.asset]) throw new Error(`Line "${l.name}" has an unknown asset.`);
    ids.add(l.id);
  }
  const dated = (list, what) => {
    if (!Array.isArray(list) || list.some((e) => !DATE.test(e?.date))) throw new Error(`Bad dates in ${what}.`);
  };
  for (const [k, v] of Object.entries(doc.manual || {})) dated(v, `manual values (${k})`);
  dated(doc.home || [], "home values");
  for (const [k, v] of Object.entries(doc.qty || {})) dated(v, `${k} quantities`);
  for (const [k, v] of Object.entries(doc.prices || {})) dated(v, `${k} prices`);
  return doc;
}

/** Adds or replaces the entry for `date` in a dated list (kept sorted). Returns a new list. */
export function putDated(list, entry) {
  const out = (list || []).filter((e) => e.date !== entry.date);
  out.push(entry);
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** The last entry on or before `date` (lists are sorted by date), or null. */
export function asOf(list, date) {
  let hit = null;
  for (const e of list || []) { if (e.date <= date) hit = e; else break; }
  return hit;
}

const sortByDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** Snapshots per account, sorted by date (several on one day: the last one wins). */
export function snapshotsByAccount(balances) {
  const m = new Map();
  for (const s of balances?.snapshots || []) {
    if (!m.has(s.accountId)) m.set(s.accountId, []);
    const list = m.get(s.accountId);
    const i = list.findIndex((x) => x.date === s.date);
    if (i >= 0) list[i] = s; else list.push(s);
  }
  for (const list of m.values()) list.sort(sortByDate);
  return m;
}

const isWfChecking = (a) => a.institution === "wellsfargo" && (a.type === "checking" || a.type === "credit_card");
const INSTITUTIONS = { wellsfargo: "Wells Fargo", ally: "Ally", fidelity: "Fidelity", guideline: "Guideline", ascensus: "Ascensus", bofahsa: "BofA" };
export const institutionName = (id) => INSTITUTIONS[id] || id;
/** "Fidelity ROTH IRA"; no doubling when the account's name already starts with its institution ("Ascensus 401(k)"). */
export function accountLabel(a) {
  if (!a) return "";
  const inst = institutionName(a.institution);
  return a.name.toLowerCase().startsWith(inst.toLowerCase()) ? a.name : `${inst} ${a.name}`;
}

/**
 * Saved lines plus automatic ones for accounts with balances that aren't on a line yet.
 * Automatic lines have auto: true (saving one, e.g. by renaming it, makes it a real line).
 */
export function effectiveLines(nw, accounts, snaps) {
  const lines = nw.lines.map((l) => ({ ...l, ...(l.accounts ? { accounts: [...l.accounts] } : {}) }));
  const placed = new Set([...lines.flatMap((l) => l.accounts || []), ...nw.excluded]);
  const autos = [];
  for (const a of accounts) {
    if (placed.has(a.id) || !snaps.has(a.id)) continue;
    if (isWfChecking(a)) {
      let l = autos.find((x) => x.id === "auto-wf-checking");
      if (!l) autos.push((l = { id: "auto-wf-checking", name: "Wells Fargo checking (net of cards)", kind: "accounts", accounts: [], auto: true }));
      l.accounts.push(a.id);
    } else {
      autos.push({ id: `auto-${a.id}`, name: accountLabel(a), kind: "accounts", accounts: [a.id], auto: true });
    }
  }
  // automatic account lines go after the first line (cash), before home / metals
  const firstFixed = lines.findIndex((l) => l.kind === "home" || l.kind === "qty");
  const at = firstFixed < 0 ? lines.length : firstFixed;
  return [...lines.slice(0, at), ...autos, ...lines.slice(at)];
}

/** Price of `asset` on `date`: the last one on or before it, else the earliest known. */
export function priceOn(nw, asset, date) {
  const list = nw.prices[asset] || [];
  return (asOf(list, date) || list[0] || null)?.usd ?? null;
}

/** A line's value in cents on `date`, with the date its newest input was recorded ("as of"). */
export function lineValue(line, date, nw, snaps) {
  if (line.kind === "accounts") {
    let cents = 0, at = null, any = false;
    for (const id of line.accounts) {
      const s = asOf(snaps.get(id), date);
      if (!s) continue;
      any = true;
      cents += s.balanceCents;
      if (!at || s.date > at) at = s.date;
    }
    return { cents: any ? cents : null, at };
  }
  if (line.kind === "manual") {
    const e = asOf(nw.manual[line.id], date);
    return { cents: e ? e.cents : null, at: e?.date || null };
  }
  if (line.kind === "home") {
    const e = asOf(nw.home, date);
    return { cents: e ? e.valueCents - e.debtCents : null, at: e?.date || null };
  }
  if (line.kind === "qty") {
    const q = asOf(nw.qty[line.asset], date);
    const p = priceOn(nw, line.asset, date);
    if (!q || p == null) return { cents: q && q.qty === 0 ? 0 : null, at: q?.date || null };
    return { cents: Math.round(q.qty * p * 100), at: q.date };
  }
  return { cents: null, at: null };
}

/** Every date something changed for these lines (snapshots, manual values, quantities, prices), plus `today`. */
export function eventDates(lines, nw, snaps, today) {
  const d = new Set([today]);
  for (const l of lines) {
    if (l.kind === "accounts") for (const id of l.accounts) for (const s of snaps.get(id) || []) d.add(s.date);
    if (l.kind === "manual") for (const e of nw.manual[l.id] || []) d.add(e.date);
    if (l.kind === "home") for (const e of nw.home) d.add(e.date);
    if (l.kind === "qty") { for (const e of nw.qty[l.asset] || []) d.add(e.date); for (const e of nw.prices[l.asset] || []) d.add(e.date); }
  }
  return [...d].filter((x) => x <= today).sort();
}

/**
 * The chart's data: dates and, per line, its value on each date (last known value carried forward;
 * null before its first value). Long histories are thinned to one point a week (the last of each
 * week) so daily price wiggles don't turn into a forest of points.
 */
export function series(lines, nw, snaps, today) {
  let dates = eventDates(lines, nw, snaps, today);
  if (dates.length > 120) {
    const keep = new Map();
    for (const d of dates) keep.set(weekOf(d), d);
    dates = [...keep.values()];
  }
  return { dates, values: lines.map((l) => dates.map((d) => lineValue(l, d, nw, snaps).cents)) };
}
function weekOf(date) {
  const t = Date.parse(`${date}T00:00:00Z`) / 86400000;
  return Math.floor((t + 3) / 7); // weeks starting Monday
}

// ---------- distribution ----------
export const CLASSES = [
  { id: "cash", name: "Cash & bonds" },
  { id: "us", name: "US stocks" },
  { id: "intl", name: "International stocks" },
  { id: "realestate", name: "Real estate" },
  { id: "commodities", name: "Commodities" },
];
export const SUBCLASSES = [
  { id: "cash", name: "Cash", cls: "cash" },
  { id: "bonds", name: "Bonds", cls: "cash" },
  { id: "us_total", name: "Total US market", cls: "us" },
  { id: "us_sp500", name: "S&P 500", cls: "us" },
  { id: "us_mid", name: "Mid cap", cls: "us" },
  { id: "us_growth", name: "Large growth", cls: "us" },
  { id: "us_other", name: "Other US stocks", cls: "us" },
  { id: "intl_total", name: "Total international", cls: "intl" },
  { id: "intl_dev", name: "Developed markets", cls: "intl" },
  { id: "intl_em", name: "Emerging markets", cls: "intl" },
  { id: "reit", name: "REITs", cls: "realestate" },
  { id: "home", name: "Home equity", cls: "realestate" },
  { id: "metals", name: "Precious metals", cls: "commodities" },
  { id: "crypto", name: "Bitcoin", cls: "commodities" },
];
export const UNCLASSIFIED = "unclassified";
const SUB = new Map(SUBCLASSES.map((s) => [s.id, s]));
export const subclass = (id) => SUB.get(id) || null;

// Known funds (ticker, then name patterns). Anything else is "unclassified" until the user picks a class.
const TICKERS = {
  cash: "CASH SPAXX FDRXX FZFXX VMFXX VMMXX SWVXX CORE",
  bonds: "VBTLX VTABX BND BNDX AGG FXNAX VBMFX VTEB FTBFX",
  us_total: "VTSAX VTI FSKAX FZROX VDEQX VTSMX ITOT SCHB",
  us_sp500: "FXAIX VFIAX VOO SPY IVV WFSPX SWPPX VFINX",
  us_mid: "FSMDX BRMKX VIMAX VO IJH",
  us_growth: "MLAIX VIGAX VUG QQQ",
  intl_total: "FTIHX BDOKX VTIAX VXUS FZILX IXUS",
  intl_dev: "VTMGX VEA FSPSX EFA SWISX",
  intl_em: "VEMAX SEMTX VWO FPADX IEMG",
  reit: "VGSLX VNQ FSRNX",
};
const BY_TICKER = new Map(Object.entries(TICKERS).flatMap(([c, s]) => s.split(" ").map((t) => [t, c])));
const BY_NAME = [
  [/money market|deposit sweep|^cash\b|cash account/i, "cash"],
  [/bond|treasury|fixed income/i, "bonds"],
  [/real estate|reit/i, "reit"],
  [/emerging/i, "intl_em"],
  [/developed/i, "intl_dev"],
  [/total int|international|intl/i, "intl_total"],
  [/500/i, "us_sp500"],
  [/mid ?cap/i, "us_mid"],
  [/growth/i, "us_growth"],
  [/total (stock )?market|diversified equity|extended market/i, "us_total"],
];
/** Key of a holding for class choices: its ticker, else its name. */
export const holdingKey = (h) => String(h.symbol || h.name || "?").trim().toUpperCase();
export function guessSubclass(h) {
  const t = BY_TICKER.get(String(h.symbol || "").toUpperCase());
  if (t) return t;
  return (BY_NAME.find(([re]) => re.test(h.name || "")) || [])[1] || UNCLASSIFIED;
}

/**
 * Current holdings for the distribution: [{ lineId, key, name, sub, cents, accountId? }].
 * Accounts without holdings (bank accounts, cards) count as cash. Home equity only with includeHome.
 */
export function positions(lines, nw, snaps, today) {
  const out = [];
  for (const l of lines) {
    if (l.kind === "accounts") {
      for (const id of l.accounts) {
        const s = asOf(snaps.get(id), today);
        if (!s) continue;
        if (s.holdings?.length) {
          // holdings may not add up to the balance exactly: the difference is cash (pending, uninvested)
          let sum = 0;
          for (const h of s.holdings) {
            const key = holdingKey(h);
            out.push({ lineId: l.id, accountId: id, key, name: h.name || h.symbol, symbol: h.symbol || null, sub: nw.classes[key] || guessSubclass(h), cents: h.valueCents });
            sum += h.valueCents;
          }
          const rest = s.balanceCents - sum;
          if (Math.abs(rest) >= 100) out.push({ lineId: l.id, accountId: id, key: "CASH", name: "Uninvested cash", symbol: null, sub: nw.classes.CASH || "cash", cents: rest });
        } else {
          out.push({ lineId: l.id, accountId: id, key: `ACCOUNT:${id}`, name: "Account balance", symbol: null, sub: nw.classes[`ACCOUNT:${id}`] || "cash", cents: s.balanceCents });
        }
      }
    } else {
      const v = lineValue(l, today, nw, snaps).cents;
      if (v == null) continue;
      if (l.kind === "home" && !nw.includeHome) continue;
      const sub = l.kind === "home" ? "home" : l.kind === "qty" ? (l.asset === "BTC" ? "crypto" : "metals") : nw.classes[`LINE:${l.id}`] || "cash";
      out.push({ lineId: l.id, key: l.kind === "manual" ? `LINE:${l.id}` : l.id.toUpperCase(), name: l.name, symbol: null, sub, cents: v, fixed: l.kind !== "manual" });
    }
  }
  return out;
}

/** Totals per class id (CLASSES, plus "unclassified"). */
export function classTotals(pos) {
  const t = Object.fromEntries([...CLASSES.map((c) => [c.id, 0]), [UNCLASSIFIED, 0]]);
  for (const p of pos) t[subclass(p.sub)?.cls || UNCLASSIFIED] += p.cents;
  return t;
}

/**
 * Target value of each class: its fixed dollar amount, plus its percent of what's left after all the
 * fixed amounts ("$20,000 + 10%"). Percents are scaled so they cover that remainder exactly (they're
 * normally meant to add up to 100). If the fixed amounts exceed the total, they're scaled down to fit.
 * totals: { classId: cents } (CLASSES only count). Returns { classId: cents }.
 */
export function classTargets(totals, targets, targetDollars = {}, ids = CLASSES.map((c) => c.id)) {
  const base = ids.reduce((a, id) => a + totals[id], 0);
  const fixed = ids.reduce((a, id) => a + Math.max(0, +targetDollars[id] || 0), 0);
  const scale = fixed > base && fixed > 0 ? Math.max(0, base) / fixed : 1;
  const rest = Math.max(0, base - fixed * scale);
  const psum = ids.reduce((a, id) => a + Math.max(0, +targets[id] || 0), 0);
  const out = {};
  for (const id of ids) out[id] = Math.round(Math.max(0, +targetDollars[id] || 0) * scale + (psum ? (rest * Math.max(0, +targets[id] || 0)) / psum : 0));
  return out;
}

/** Splits `total` cents across keys in proportion to weights, rounding so the parts add up exactly. */
function split(total, weights) {
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  const out = Object.fromEntries(Object.keys(weights).map((k) => [k, 0]));
  if (!sum || !total) return out;
  let given = 0;
  for (const k of Object.keys(weights)) { out[k] = Math.floor((total * weights[k]) / sum); given += out[k]; }
  // hand out the leftover cents to the largest weights
  const order = Object.keys(weights).sort((a, b) => weights[b] - weights[a]);
  for (let i = 0; given < total; i++, given++) out[order[i % order.length]] += 1;
  return out;
}

/**
 * Moving `amount` cents from the classes over their target to the classes under it. Sells add up to
 * `amount` and so do buys; each class's share is in proportion to how far it is from its target.
 * Without an amount (null), or with more than is needed, it's the full rebalance ("needed").
 * Returns { targets, gaps (target − now), needed, amount (what's moved), moves: { classId: cents, − = sell } }.
 */
export function transfers(totals, targets, targetDollars = {}, amount = null, ids = CLASSES.map((c) => c.id)) {
  const goal = classTargets(totals, targets, targetDollars, ids);
  const gaps = Object.fromEntries(ids.map((id) => [id, goal[id] - totals[id]]));
  const over = Object.fromEntries(ids.map((id) => [id, Math.max(0, -gaps[id])]));
  const under = Object.fromEntries(ids.map((id) => [id, Math.max(0, gaps[id])]));
  const needed = Math.min(Object.values(over).reduce((a, b) => a + b, 0), Object.values(under).reduce((a, b) => a + b, 0));
  const move = Math.max(0, Math.min(amount == null ? needed : amount, needed));
  const sells = split(move, over), buys = split(move, under);
  const moves = Object.fromEntries(ids.map((id) => [id, buys[id] - sells[id]]));
  return { targets: goal, gaps, needed, amount: move, moves };
}

/** Totals per subclass id (plus "unclassified"). */
export function subTotals(pos) {
  const t = Object.fromEntries([...SUBCLASSES.map((s) => [s.id, 0]), [UNCLASSIFIED, 0]]);
  for (const p of pos) t[subclass(p.sub) ? p.sub : UNCLASSIFIED] += p.cents;
  return t;
}

/**
 * Per-type targets from the older per-class ones: each class's percent (and fixed $) is shared among its
 * types in proportion to what's in them today (all of it to the class's first type if it holds nothing).
 * ids: the types shown. Returns { pcts, dollars }.
 */
export function deriveSubTargets(nw, totalsBySub, ids) {
  const pcts = {}, dollars = {};
  for (const c of CLASSES) {
    const subs = SUBCLASSES.filter((x) => x.cls === c.id && ids.includes(x.id));
    if (!subs.length) continue;
    const w = subs.map((x) => Math.max(0, totalsBySub[x.id] || 0));
    const sum = w.reduce((a, b) => a + b, 0);
    const share = (i) => (sum ? w[i] / sum : i === 0 ? 1 : 0);
    const P = +nw.targets?.[c.id] || 0, D = +nw.targetDollars?.[c.id] || 0;
    subs.forEach((x, i) => {
      pcts[x.id] = Math.round(P * share(i) * 10) / 10;
      const dv = Math.round(D * share(i));
      if (dv) dollars[x.id] = dv;
    });
  }
  return { pcts, dollars };
}
