// Net worth and asset distribution (networth.json in the data repo, plus balance snapshots in balances.json).
//
// networth.json:
//   { version: 1,
//     lines: [Line],                         display order (also the chart's stacking and color order)
//     excluded: [accountId],                 accounts not counted anywhere
//     manual:   { <lineId>: [{ date, cents }] },               kind "manual" (e.g. cash on hand)
//     home:     [{ date, valueCents, debtCents }],             equity = value − debt
//     qty:      { <qtyKey>: [{ date, qty }] }                  quantity held (troy oz of silver / gold, bitcoin, …)
//     prices:   { <qtyKey>: [{ date, usd }] }                  price per unit: for XAG / XAU / BTC the spot price
//                                                             (api.gold-api.com, at most one per day); for other
//                                                             qty lines the price you enter
//     alloc:    { v: 2, groups, archived, desc } | null       the Distribution tab: categories → funds, with
//                                                             targets (see "allocation" below)
//     seeded:   [string]                                      one-time additions already made (normalizeNetworth)
//     classes, targets, targetDollars, subTargets, subTargetDollars, includeHome:
//                                                             older distribution settings, only read to build
//                                                             the first `alloc` (defaultAlloc)
//     contrib:  { <accountId>: <category id> }               category for an account's contributions
//     links:    { <accountId>: "https://…" } }               the account's web page, opened from the Net worth tab
//   Line: { id, name, kind: "accounts", accounts: [accountId] } | { id, name, kind: "manual" }
//       | { id: "home", name, kind: "home" } | { id, name, kind: "qty", asset?: "XAG" | "XAU" | "BTC" }
//   A qty line is quantity × price. With an `asset` the price is that asset's live spot price; without one it's
//   a price you enter (until it's linked to a source in code). Its data is under qtyKey(line) = asset || id.
// Accounts that aren't on any line (and not excluded) get an automatic line, except Wells Fargo bank
// accounts: checking, savings, credit cards and rewards all share one (WF_LINE_NAME, the cards counting
// as owed; the user asked for one Wells Fargo line). Every other account gets its own. Renaming or moving
// one saves it as a real line.
//
// balances.json snapshots: { accountId, date, balanceCents, holdings?: [{ symbol, name, valueCents }], source }.
// The latest snapshot on or before a date is the account's value then ("last known value").
export const NETWORTH_FILE = "networth.json";
export const ASSETS = { XAG: { name: "Silver", unit: "oz" }, XAU: { name: "Gold", unit: "oz" }, BTC: { name: "Bitcoin", unit: "BTC" } };
/** Where a qty line's quantities and prices are kept: its asset (live price) or its own id (a price you enter). */
export const qtyKey = (l) => l.asset || l.id;

export const emptyNetworth = () => ({
  version: 1,
  lines: [
    { id: "cash", name: "Cash", kind: "manual" },
    { id: "home", name: "Home equity", kind: "home" },
    { id: "silver", name: "Silver", kind: "qty", asset: "XAG" },
    { id: "gold", name: "Gold", kind: "qty", asset: "XAU" },
    { id: "bitcoin", name: "Bitcoin", kind: "qty", asset: "BTC" },
  ],
  seeded: ["gold"],
  excluded: [],
  manual: {},
  home: [],
  qty: { XAG: [], XAU: [], BTC: [] },
  prices: { XAG: [], XAU: [], BTC: [] },
  classes: {},
  targets: { cash: 10, us: 55, intl: 25, realestate: 5, commodities: 5 },
  targetDollars: {},
  subTargets: null,
  subTargetDollars: null,
  includeHome: false,
  alloc: null,
  contrib: {},
  links: {},
});

/** A link the user typed → an https/http URL ("wellsfargo.com" → "https://wellsfargo.com"), or null if it isn't one. */
export function cleanLink(text) {
  let t = String(text || "").trim();
  if (!t) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) t = `https://${t}`;
  try {
    const u = new URL(t);
    return /^https?:$/.test(u.protocol) && u.hostname.includes(".") ? u.href : null;
  } catch (_) { return null; }
}

export const WF_LINE_NAME = "Wells Fargo checking & savings";
const OLD_WF_LINE_NAME = "Wells Fargo checking (net of cards)"; // its default name before 2026-12-14

export function normalizeNetworth(doc) {
  const base = emptyNetworth();
  if (!doc || doc.version !== 1) return base;
  const out = { ...base, ...doc };
  for (const k of ["manual", "classes", "targets", "targetDollars", "contrib", "links"]) out[k] = { ...(doc[k] || base[k]) };
  out.qty = { XAG: [], XAU: [], BTC: [], ...(doc.qty || {}) };
  out.prices = { XAG: [], XAU: [], BTC: [], ...(doc.prices || {}) };
  out.lines = Array.isArray(doc.lines) ? doc.lines : base.lines;
  out.excluded = Array.isArray(doc.excluded) ? doc.excluded : [];
  out.subTargets = doc.subTargets && typeof doc.subTargets === "object" ? { ...doc.subTargets } : null;
  out.subTargetDollars = doc.subTargetDollars && typeof doc.subTargetDollars === "object" ? { ...doc.subTargetDollars } : null;
  out.home = Array.isArray(doc.home) ? doc.home : [];
  out.alloc = doc.alloc && Array.isArray(doc.alloc.groups) ? doc.alloc : null;
  out.seeded = Array.isArray(doc.seeded) ? doc.seeded : [];
  if (out.alloc?.v === 2) out.alloc = canonAlloc(out.alloc);
  // the Wells Fargo line's old default name becomes the new one (a name the user typed is kept)
  if (out.lines.some((l) => l.id === "auto-wf-checking" && l.name === OLD_WF_LINE_NAME)) {
    out.lines = out.lines.map((l) => (l.id === "auto-wf-checking" && l.name === OLD_WF_LINE_NAME ? { ...l, name: WF_LINE_NAME } : l));
  }
  seedGold(out);
  return out;
}

/**
 * Fund keys saved with a page's note in them ("FXAIX NOT PRICED TODAY") become the plain key; when that fund
 * is already there, the duplicate is dropped (it never held anything the plain one doesn't).
 */
function canonAlloc(a) {
  const keys = [...a.groups.flatMap((g) => g.funds.map((f) => f.key)), ...(a.archived || []).map((x) => x.key)];
  const noted = (k) => canonFundKey(k) !== k;
  if (!keys.some(noted) && !Object.keys(a.links || {}).some(noted) && !Object.values(a.links || {}).some(noted) && !Object.keys(a.desc || {}).some(noted)) return a;
  const out = structuredClone(a);
  const taken = new Set(keys.filter((k) => !noted(k)));
  const fix = (x) => {
    if (!noted(x.key)) return x;
    const key = canonFundKey(x.key);
    if (taken.has(key)) return null;
    taken.add(key);
    return { ...x, key };
  };
  for (const g of out.groups) g.funds = g.funds.map(fix).filter(Boolean);
  out.archived = (out.archived || []).map(fix).filter(Boolean);
  if (out.links) out.links = Object.fromEntries(Object.entries(out.links).map(([k, v]) => [canonFundKey(k), canonFundKey(v)]).filter(([k, v]) => k !== v));
  if (out.desc) out.desc = Object.fromEntries(Object.entries(out.desc).map(([k, v]) => [canonFundKey(k), v]));
  return out;
}

/**
 * One time only (the user asked for it on 2026-12-06): a Gold fund (quantity × the gold spot price) after
 * Silver, in the Commodities category. Marked in `seeded`, so deleting it later doesn't bring it back.
 */
function seedGold(out) {
  if (out.seeded.includes("gold")) return;
  out.seeded = [...out.seeded, "gold"];
  let line = out.lines.find((l) => l.kind === "qty" && l.asset === "XAU");
  if (!line) {
    let id = "gold";
    for (let n = 2; out.lines.some((l) => l.id === id); n++) id = `gold-${n}`;
    line = { id, name: "Gold", kind: "qty", asset: "XAU" };
    const at = out.lines.findIndex((l) => l.kind === "qty" && l.asset === "XAG");
    out.lines = [...out.lines];
    out.lines.splice(at < 0 ? out.lines.length : at + 1, 0, line);
  }
  const key = `LINE:${line.id}`;
  if (out.alloc?.v === 2 && !out.alloc.groups.some((g) => g.funds.some((f) => f.key === key))) {
    out.alloc = structuredClone(out.alloc);
    const g = out.alloc.groups.find((x) => x.id === "commodities") || out.alloc.groups.find((x) => /commodit/i.test(x.name));
    if (g) {
      out.alloc.archived = (out.alloc.archived || []).filter((x) => x.key !== key);
      g.funds.push({ key, mode: "pct", pct: 0, usd: null });
    }
  }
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
    if (l.kind === "qty" && l.asset != null && !ASSETS[l.asset]) throw new Error(`Line "${l.name}" has an unknown asset.`);
    ids.add(l.id);
  }
  const dated = (list, what) => {
    if (!Array.isArray(list) || list.some((e) => !DATE.test(e?.date))) throw new Error(`Bad dates in ${what}.`);
  };
  for (const [k, v] of Object.entries(doc.manual || {})) dated(v, `manual values (${k})`);
  dated(doc.home || [], "home values");
  for (const [k, v] of Object.entries(doc.qty || {})) dated(v, `${k} quantities`);
  for (const [k, v] of Object.entries(doc.prices || {})) dated(v, `${k} prices`);
  for (const [k, v] of Object.entries(doc.links || {})) if (cleanLink(v) !== v) throw new Error(`The link for ${k} isn't a web address.`);
  if (doc.alloc != null) validateAlloc(doc.alloc);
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

const isWf = (a, ...types) => a.institution === "wellsfargo" && types.includes(a.type);
const WF_SHARED = ["checking", "savings", "credit_card", "rewards"]; // Wells Fargo accounts that share one line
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
  const byId = new Map(accounts.map((a) => [a.id, a]));
  // the Wells Fargo line: the first line holding a WF checking or savings account (else a card), or a new automatic one
  const holds = (...types) => lines.find((l) => l.kind === "accounts" && l.accounts.some((id) => byId.has(id) && isWf(byId.get(id), ...types)));
  let wfLine = holds("checking", "savings") || holds(...WF_SHARED) || lines.find((l) => l.id === "auto-wf-checking") || null;
  const autos = [];
  for (const a of accounts) {
    if (placed.has(a.id) || !snaps.has(a.id)) continue;
    if (isWf(a, ...WF_SHARED)) {
      if (!wfLine) autos.push((wfLine = { id: "auto-wf-checking", name: WF_LINE_NAME, kind: "accounts", accounts: [], auto: true }));
      wfLine.accounts.push(a.id);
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
    const q = asOf(nw.qty[qtyKey(line)], date);
    const p = priceOn(nw, qtyKey(line), date);
    if (!q || p == null) return { cents: q && q.qty === 0 ? 0 : null, at: q?.date || null };
    return { cents: Math.round(q.qty * p * 100), at: q.date };
  }
  return { cents: null, at: null };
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
/** What well-known tickers are (shown after the ticker when the page only gave the ticker). */
export const FUND_NAMES = {
  SPAXX: "Fidelity Government Money Market", FDRXX: "Fidelity Government Cash Reserves", FZFXX: "Fidelity Treasury Money Market",
  VMFXX: "Vanguard Federal Money Market", VMMXX: "Vanguard Cash Reserves Federal Money Market", SWVXX: "Schwab Value Advantage Money",
  VBTLX: "Vanguard Total Bond Market Index", VTABX: "Vanguard Total International Bond Index", BND: "Vanguard Total Bond Market ETF",
  BNDX: "Vanguard Total International Bond ETF", AGG: "iShares Core US Aggregate Bond ETF", FXNAX: "Fidelity US Bond Index",
  VBMFX: "Vanguard Total Bond Market Index", VTEB: "Vanguard Tax-Exempt Bond ETF", FTBFX: "Fidelity Total Bond",
  VTSAX: "Vanguard Total Stock Market Index", VTI: "Vanguard Total Stock Market ETF", FSKAX: "Fidelity Total Market Index",
  FZROX: "Fidelity ZERO Total Market Index", VDEQX: "Vanguard Diversified Equity", VTSMX: "Vanguard Total Stock Market Index",
  ITOT: "iShares Core S&P Total US Stock Market ETF", SCHB: "Schwab US Broad Market ETF",
  FXAIX: "Fidelity 500 Index", VFIAX: "Vanguard 500 Index", VOO: "Vanguard S&P 500 ETF", SPY: "SPDR S&P 500 ETF",
  IVV: "iShares Core S&P 500 ETF", SWPPX: "Schwab S&P 500 Index", VFINX: "Vanguard 500 Index",
  FSMDX: "Fidelity Mid Cap Index", VIMAX: "Vanguard Mid-Cap Index", VO: "Vanguard Mid-Cap ETF", IJH: "iShares Core S&P Mid-Cap ETF",
  VIGAX: "Vanguard Growth Index", VUG: "Vanguard Growth ETF", QQQ: "Invesco QQQ (Nasdaq-100)",
  FTIHX: "Fidelity Total International Index", VTIAX: "Vanguard Total International Stock Index", VXUS: "Vanguard Total International Stock ETF",
  FZILX: "Fidelity ZERO International Index", IXUS: "iShares Core MSCI Total International Stock ETF",
  VTMGX: "Vanguard Developed Markets Index", VEA: "Vanguard FTSE Developed Markets ETF", FSPSX: "Fidelity International Index",
  EFA: "iShares MSCI EAFE ETF", SWISX: "Schwab International Index",
  VEMAX: "Vanguard Emerging Markets Stock Index", VWO: "Vanguard FTSE Emerging Markets ETF", FPADX: "Fidelity Emerging Markets Index",
  IEMG: "iShares Core MSCI Emerging Markets ETF",
  VGSLX: "Vanguard Real Estate Index", VNQ: "Vanguard Real Estate ETF", FSRNX: "Fidelity Real Estate Index",
};

/**
 * Key of a holding (the fund it is, before links): its ticker, else its name. A ticker never has a space, so
 * only the first word of the symbol counts: pages put notes next to it (Fidelity: "FXAIX Not Priced Today").
 */
export const holdingKey = (h) => (h.symbol ? String(h.symbol).trim().split(/\s+/)[0] : String(h.name || "?").trim()).toUpperCase();
/** A saved fund key with a page's note in it (from before holdingKey dropped them) → the plain key. */
export const canonFundKey = (k) => (typeof k === "string" ? k.replace(/\s+NOT PRICED TODAY$/i, "") : k);
export function guessSubclass(h) {
  const t = BY_TICKER.get(String(h.symbol || "").toUpperCase());
  if (t) return t;
  return (BY_NAME.find(([re]) => re.test(h.name || "")) || [])[1] || UNCLASSIFIED;
}

/**
 * Current holdings for the distribution, one per fund per account:
 * [{ lineId, key, name, symbol, sub, cents, src, accountId?, date? }]. key = the fund (holdingKey for a
 * holding, "CASH" for cash in an account that isn't in a fund, ACCOUNT:<id> for a bank account or card,
 * LINE:<line id> for cash on hand, home equity, silver, bitcoin and other lines you enter). src says how the
 * value is found: "holding" | "uninvested" | "balance" (from a saved snapshot, dated `date`) | "manual" | "qty" | "home".
 * Accounts without holdings (bank accounts, cards) count as cash; a rewards balance counts in its line's
 * checking account (balanceKey; pass `accounts`, a Map id → account, for that). Home equity, silver, bitcoin and manual lines are one position each.
 */
/**
 * The fund an account's plain balance counts as: its own (ACCOUNT:<id>), except a rewards balance, which counts
 * as cash in the checking account on its line when there is one. accounts: Map id → account.
 */
export function balanceKey(accountId, lines, accounts) {
  if (accounts?.get(accountId)?.type === "rewards") {
    const l = lines.find((x) => x.kind === "accounts" && x.accounts.includes(accountId));
    const chk = l?.accounts.find((id) => accounts.get(id)?.type === "checking");
    if (chk) return `ACCOUNT:${chk}`;
  }
  return `ACCOUNT:${accountId}`;
}

export function positions(lines, nw, snaps, today, accounts = null) {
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
            out.push({ lineId: l.id, accountId: id, key, name: h.name || h.symbol, symbol: h.symbol || null, sub: nw.classes[key] || guessSubclass(h), cents: h.valueCents, src: "holding", date: s.date });
            sum += h.valueCents;
          }
          const rest = s.balanceCents - sum;
          if (Math.abs(rest) >= 100) out.push({ lineId: l.id, accountId: id, key: "CASH", name: "Uninvested cash", symbol: null, sub: nw.classes.CASH || "cash", cents: rest, src: "uninvested", date: s.date });
        } else {
          const key = balanceKey(id, lines, accounts);
          out.push({ lineId: l.id, accountId: id, key, name: "Account balance", symbol: null, sub: nw.classes[key] || "cash", cents: s.balanceCents, src: "balance", date: s.date });
        }
      }
    } else {
      const v = lineValue(l, today, nw, snaps).cents;
      if (v == null) continue;
      const sub = l.kind === "home" ? "home" : l.kind === "qty" && l.asset ? (l.asset === "BTC" ? "crypto" : "metals") : nw.classes[`LINE:${l.id}`] || "cash";
      out.push({ lineId: l.id, key: `LINE:${l.id}`, name: l.name, symbol: null, sub, cents: v, src: l.kind });
    }
  }
  return out;
}

// ---------- allocation (the Distribution tab) ----------
// nw.alloc (v2): categories hold funds directly.
//   { v: 2, groups: [Category], archived: [{ key, group }], desc: { <fund key>: text }, links: { <holding key>: <fund key> } }
//   Category: { id, name, mode: "pct" | "usd", pct, usd, funds: [Fund] }
//   Fund:     { key, mode, pct, usd, off?: true }     off = left out of every total
// A target is a percent or a fixed dollar amount (usd, in cents), whichever the user typed last (`mode`); the
// other is shown as worked out from it. A category's percent is of the total; a fund's percent is of its
// category's target. Each list's percents (fixed amounts counted as the percent they come to) should add up
// to 100; the page flags a list that doesn't (listPcts) and nothing rescales it.
// The funds are the user's: the ones in categories plus the archived ones. Nothing adds a fund by itself (the
// user asked for that: Claude changes only how extracted balances link to funds, i.e. holdingKey / links).
// A position links to a fund when its key is that fund's key, or through `links` (the user linked it). A held
// position that links to no fund is "unlinked": shown apart, counted nowhere, until the user links it to a
// fund, adds it as a new fund, or archives it.
// Archived funds are in no category and count nowhere; `group` is where they were (for unarchiving).
// `otherOff` in older docs is ignored.
// desc: the user's own description of a fund (else the extracted name, else FUND_NAMES).
// Before v2, categories held "types", each a list of fund keys (upgradeAlloc converts); before any edit
// alloc is null and defaultAlloc builds a v1 one from the built-in classes.
// STEP, fitPcts, pushPct, insertPct and removePct are for the stacked sliders, now archived
// (archive/distribution-sliders); fitStack is still used when upgrading v1.
export const STEP = 5;

/** Percents → multiples of 5 adding up to `total`, keeping their ratios (largest remainder). All zero: equal shares. */
export function fitPcts(pcts, total = 100) {
  const n = pcts.length;
  if (!n) return [];
  const units = Math.max(0, Math.round(total / STEP));
  let w = pcts.map((p) => Math.max(0, +p || 0));
  let sum = w.reduce((a, b) => a + b, 0);
  if (!sum) { w = w.map(() => 1); sum = n; }
  const exact = w.map((x) => (x * units) / sum);
  const out = exact.map(Math.floor);
  let left = units - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k++, left--) out[order[k % n][1]] += 1;
  return out.map((u) => u * STEP);
}

/**
 * The stacked sliders: item i's band ends at its slider. Moving slider i to `at` percent (snapped to 5%)
 * pushes any slider it passes along with it, so the percents still add up to 100. The last band always
 * ends at 100 (it has no slider).
 */
export function pushPct(pcts, i, at) {
  if (i < 0 || i >= pcts.length - 1) return [...pcts];
  const b = [];
  let c = 0;
  for (const p of pcts) b.push((c += p));
  const v = Math.max(0, Math.min(100, Math.round(at / STEP) * STEP));
  b[i] = v;
  for (let j = i + 1; j < b.length - 1; j++) b[j] = Math.max(b[j], v);
  for (let j = 0; j < i; j++) b[j] = Math.min(b[j], v);
  b[b.length - 1] = 100;
  return b.map((x, j) => x - (j ? b[j - 1] : 0));
}

/** A new entry at index `at` with `value` percent (default 5); the others make room, keeping their ratios. */
export function insertPct(pcts, at, value = STEP) {
  if (!pcts.length) return [100];
  const v = Math.max(0, Math.min(100, Math.round(value / STEP) * STEP));
  const rest = fitPcts(pcts, 100 - v);
  rest.splice(at, 0, v);
  return rest;
}

/** Entry i removed; the others grow to fill 100, keeping their ratios. */
export function removePct(pcts, i) {
  return fitPcts(pcts.filter((_, j) => j !== i));
}

/** Re-fits a list's percent entries (in place) so they add up to 100 in 5% steps. */
export function fitStack(items) {
  const st = items.filter((x) => x.mode !== "usd");
  fitPcts(st.map((x) => x.pct)).forEach((p, k) => { st[k].pct = p; });
  return items;
}

/** Target cents for each item of one list: a fixed amount, or its percent of `base`. Items that don't count (on[i] false) get 0. */
export function levelTargets(items, base, on = items.map(() => true)) {
  return items.map((x, i) => (!on[i] ? 0 : x.mode === "usd" ? Math.max(0, x.usd || 0) : Math.round((Math.max(0, base) * Math.max(0, x.pct || 0)) / 100)));
}

/**
 * Each item's target as a percent of `base` (a fixed amount → the percent it comes to; null when it doesn't
 * count, or a fixed amount with no base), and their sum: a list should add up to 100.
 */
export function listPcts(items, base, on = items.map(() => true)) {
  const pcts = items.map((x, i) => (!on[i] ? null : x.mode === "usd" ? (base > 0 ? (Math.max(0, x.usd || 0) / base) * 100 : null) : Math.max(0, +x.pct || 0)));
  return { pcts, sum: pcts.reduce((a, p) => a + (p || 0), 0) };
}

/** Today's value of each fund (summed over the accounts it's in). */
export function fundValues(pos) {
  const cents = new Map();
  for (const p of pos) cents.set(p.key, (cents.get(p.key) || 0) + p.cents);
  return cents;
}

/** Every fund the user has: in a category or archived. */
export const fundKeys = (alloc) => new Set([...alloc.groups.flatMap((g) => g.funds.map((f) => f.key)), ...(alloc.archived || []).map((x) => x.key)]);

/** Positions with their fund: a position whose key is linked (alloc.links) to one of the funds takes its key; `from` keeps its own. */
export function linkPositions(pos, alloc) {
  const known = fundKeys(alloc);
  const links = alloc.links || {};
  return pos.map((p) => { const to = links[p.key]; return to && to !== p.key && known.has(to) && !known.has(p.key) ? { ...p, key: to, from: p.key } : p; });
}

/**
 * Today's allocation against the targets (alloc v2). pos: linkPositions(positions()). Returns
 * { total, groups: [{ g, value, target, on, funds: [{ f, value, target, on }] }], archived: [{ key, group, value }], unlinked: [{ key, value }] }.
 * Funds that are off don't count anywhere (their `value` is still reported, for display). A category's `on`:
 * one of its funds counts (its target is there either way). archived: the archived funds; unlinked: held
 * positions that are none of the funds, largest first. Neither counts.
 */
export function allocModel(alloc, pos) {
  const cents = fundValues(pos);
  const arch = new Map((alloc.archived || []).map((x) => [x.key, x]));
  const placed = fundKeys(alloc);
  const groups = alloc.groups.map((g) => {
    const funds = g.funds.filter((f) => !arch.has(f.key)).map((f) => ({ f, value: cents.get(f.key) || 0, on: !f.off }));
    return { g, funds, value: funds.reduce((a, x) => a + (x.on ? x.value : 0), 0), on: funds.some((x) => x.on) };
  });
  const total = groups.reduce((a, x) => a + x.value, 0);
  const gt = levelTargets(groups.map((x) => x.g), total); // a category's target stands even before it holds anything
  groups.forEach((x, i) => {
    x.target = gt[i];
    const ft = levelTargets(x.funds.map((y) => y.f), x.target, x.funds.map((y) => y.on));
    x.funds.forEach((y, j) => { y.target = ft[j]; });
  });
  const archived = (alloc.archived || []).map((x) => ({ ...x, value: cents.get(x.key) || 0 }));
  const unlinked = [...cents.keys()].filter((k) => !placed.has(k) && cents.get(k)).sort((a, b) => cents.get(b) - cents.get(a)).map((key) => ({ key, value: cents.get(key) }));
  return { total, groups, archived, unlinked };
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
 * Moving `amount` cents from what's over its target to what's under it. Sells add up to `amount` and so
 * do buys; each one's share is in proportion to how far it is from its target. Without an amount (null),
 * or with more than is needed, it's the full rebalance ("needed").
 * values, goals: { id: cents }. Returns { gaps (goal − now), needed, amount (what's moved), moves: { id: cents, − = sell } }.
 */
export function rebalance(values, goals, amount = null) {
  const ids = Object.keys(goals);
  const gaps = Object.fromEntries(ids.map((id) => [id, goals[id] - (values[id] || 0)]));
  const over = Object.fromEntries(ids.map((id) => [id, Math.max(0, -gaps[id])]));
  const under = Object.fromEntries(ids.map((id) => [id, Math.max(0, gaps[id])]));
  const needed = Math.min(Object.values(over).reduce((a, b) => a + b, 0), Object.values(under).reduce((a, b) => a + b, 0));
  const move = Math.max(0, Math.min(amount == null ? needed : amount, needed));
  const sells = split(move, over), buys = split(move, under);
  return { gaps, needed, amount: move, moves: Object.fromEntries(ids.map((id) => [id, buys[id] - sells[id]])) };
}

/**
 * The starting allocation, before the first edit: the built-in categories and types, each fund in the type
 * it's known as (unknown ones in Other), home equity left out unless includeHome was on. Targets come from
 * the older per-type ones (subTargets / subTargetDollars), else the per-category ones shared among a
 * category's types by what each holds today.
 */
export function defaultAlloc(nw, pos) {
  const funds = new Map();
  for (const p of pos) { const f = funds.get(p.key) || { sub: p.sub, cents: 0 }; f.cents += p.cents; funds.set(p.key, f); }
  const keysOf = (sub) => [...funds].filter(([, f]) => f.sub === sub).map(([k]) => k);
  const centsOf = (sub) => keysOf(sub).reduce((a, k) => a + Math.max(0, funds.get(k).cents), 0);
  const groups = CLASSES.map((c) => {
    const subs = SUBCLASSES.filter((s) => s.cls === c.id);
    const off = (s) => s.id === "home" && !nw.includeHome;
    const w = subs.map((s) => (off(s) ? 0 : centsOf(s.id)));
    const wsum = w.reduce((a, b) => a + b, 0);
    const first = subs.findIndex((s) => !off(s));
    const share = (i) => (wsum ? w[i] / wsum : i === first ? 1 : 0);
    const P = subs.map((s, i) => (nw.subTargets ? +nw.subTargets[s.id] || 0 : (+nw.targets?.[c.id] || 0) * share(i)));
    const D = subs.map((s, i) => (nw.subTargetDollars ? +nw.subTargetDollars[s.id] || 0 : Math.round((+nw.targetDollars?.[c.id] || 0) * share(i))));
    const fixed = (i) => D[i] > 0 && !P[i];
    const types = subs.map((s, i) => ({ id: s.id, name: s.name, mode: fixed(i) ? "usd" : "pct", pct: P[i], usd: fixed(i) ? D[i] : null, funds: keysOf(s.id), ...(off(s) ? { off: true } : {}) }));
    const pSum = P.reduce((a, b) => a + b, 0), dSum = D.reduce((a, b) => a + b, 0);
    return { id: c.id, name: c.name, mode: dSum > 0 && !pSum ? "usd" : "pct", pct: pSum, usd: dSum > 0 && !pSum ? dSum : null, types: fitStack(types) };
  });
  return { groups: fitStack(groups) };
}

/**
 * The allocation as v2 (categories → funds). An older one (categories → types → funds) becomes: each of a
 * type's funds in its category, sharing the type's percent (or fixed amount) by what each holds today; types
 * with no funds are dropped and their category's percents re-fitted. Older fund keys for home equity /
 * silver / bitcoin (HOME, SILVER, BITCOIN) become LINE:<line id>.
 */
export function upgradeAlloc(a, pos, lines = []) {
  if (a?.v === 2) return a;
  const remap = new Map(lines.filter((l) => l.kind === "home" || l.kind === "qty").map((l) => [l.id.toUpperCase(), `LINE:${l.id}`]));
  const cents = fundValues(pos);
  const groups = a.groups.map((g) => {
    const funds = [];
    for (const t of g.types || []) {
      const keys = t.funds.map((k) => remap.get(k) || k).filter((k) => !funds.some((f) => f.key === k));
      const w = keys.map((k) => Math.max(0, cents.get(k) || 0));
      const sum = w.reduce((x, y) => x + y, 0);
      keys.forEach((key, i) => {
        const share = sum ? w[i] / sum : 1 / keys.length;
        funds.push({ key, mode: t.mode, pct: t.mode === "usd" ? 0 : (t.pct || 0) * share, usd: t.mode === "usd" ? Math.round((t.usd || 0) * share) || null : null, ...(t.off ? { off: true } : {}) });
      });
    }
    return { id: g.id, name: g.name, mode: g.mode, pct: g.pct, usd: g.usd ?? null, funds: fitStack(funds) };
  });
  return { v: 2, groups, archived: [], desc: {} };
}

export function validateAlloc(a) {
  if (!a || !Array.isArray(a.groups)) throw new Error("Bad distribution settings.");
  if (a.v === 2) {
    const ids = new Set(), keys = new Set();
    const mode = (x, what) => { if (!["pct", "usd"].includes(x.mode)) throw new Error(`${what} has an unknown target kind.`); };
    const once = (k) => { if (typeof k !== "string" || !k || keys.has(k)) throw new Error(`Fund "${k}" is in two places.`); keys.add(k); };
    for (const g of a.groups) {
      if (typeof g.id !== "string" || !g.id || ids.has(g.id)) throw new Error("Every category needs its own id.");
      ids.add(g.id);
      if (typeof g.name !== "string") throw new Error("A category has no name.");
      mode(g, `Category "${g.name}"`);
      if (!Array.isArray(g.funds)) throw new Error(`Category "${g.name}" has no fund list.`);
      for (const f of g.funds) { once(f.key); mode(f, `Fund "${f.key}"`); }
    }
    for (const x of a.archived || []) once(x.key);
    if (a.links != null) {
      if (typeof a.links !== "object" || Array.isArray(a.links)) throw new Error("Bad fund links.");
      for (const [k, v] of Object.entries(a.links)) {
        if (typeof v !== "string" || !v) throw new Error(`The link for "${k}" has no fund.`);
        if (keys.has(k)) throw new Error(`"${k}" is a fund itself, so it can't be linked to another.`);
      }
    }
    return a;
  }
  const ids = { category: new Set(), type: new Set() }, funds = new Set(); // a category and a type may share an id
  const item = (x, what) => {
    if (typeof x.id !== "string" || !x.id || ids[what].has(x.id)) throw new Error(`Every ${what} needs its own id.`);
    if (typeof x.name !== "string") throw new Error(`A ${what} has no name.`);
    if (!["pct", "usd"].includes(x.mode)) throw new Error(`${what} "${x.name}" has an unknown target kind.`);
    ids[what].add(x.id);
  };
  for (const g of a.groups) {
    item(g, "category");
    if (!Array.isArray(g.types)) throw new Error(`Category "${g.name}" has no type list.`);
    for (const t of g.types) {
      item(t, "type");
      if (!Array.isArray(t.funds)) throw new Error(`Type "${t.name}" has no fund list.`);
      for (const f of t.funds) {
        if (funds.has(f)) throw new Error(`"${f}" is in two types.`);
        funds.add(f);
      }
    }
  }
  return a;
}

/**
 * Every saved value of every fund, per account (balances.json keeps one snapshot per account per day,
 * holdings included). Returns [{ accountId, dates (newest first), funds: [{ key, name, symbol, values: { date: cents } }] }];
 * an account saved without holdings has one row, its balance (key "BALANCE").
 */
export function fundHistory(snaps) {
  const out = [];
  for (const [accountId, list] of snaps) {
    const funds = new Map();
    const row = (key, name, symbol) => {
      if (!funds.has(key)) funds.set(key, { key, name, symbol, values: {} });
      return funds.get(key);
    };
    for (const s of list) {
      if (s.holdings?.length) for (const h of s.holdings) row(holdingKey(h), h.name || h.symbol, h.symbol || null).values[s.date] = h.valueCents;
      else row("BALANCE", "Balance", null).values[s.date] = s.balanceCents;
    }
    out.push({ accountId, dates: list.map((s) => s.date).reverse(), funds: [...funds.values()] });
  }
  return out;
}
