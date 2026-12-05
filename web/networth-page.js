// The Net worth and Distribution tabs.
//   Net worth: total, a stacked area chart of every line over time (each point = the last known value of
//   every line on that day), and a table of lines → accounts with when each was fetched. Cash, home
//   (value − debt), silver and bitcoin (quantity × live price) are entered here.
//   Distribution: how today's net worth splits across asset classes, the long-term target, a calculator
//   for moving toward it, the holdings matrix (classes × lines) and each fund's class.
// Data: networth.json (edited here, saved through the outbox as a whole doc) + balances.json (from the
// extension). See extension/src/lib/networth.js.
import { el, fmtMoney, fmtDate } from "../extension/src/lib/ui.js";
import { parseMoneyInput } from "../extension/src/lib/splits.js";
import {
  emptyNetworth, snapshotsByAccount, effectiveLines, lineValue, series, putDated, asOf, priceOn, ASSETS,
  CLASSES, SUBCLASSES, UNCLASSIFIED, subclass, positions, classTotals, transfers, accountLabel, subTotals, deriveSubTargets,
} from "../extension/src/lib/networth.js";
import { stackedAreaChart } from "./lib/stack-chart.js";

let ctx = null;
let nw = emptyNetworth();
let snaps = new Map();
let live = { XAG: null, BTC: null };
let pricesAsked = false;
const RANGE_KEY = "fd:nwRange";
let range = (() => { try { return localStorage.getItem(RANGE_KEY) || "1y"; } catch (_) { return "1y"; } })();

// categorical slots in fixed order (validated palette). With more than 8 lines, the 7 largest keep their
// own band (colored in list order) and the rest fold into a gray "Other".
const SERIES_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const OTHER_COLOR = "#a3a8b3";
const CLASS_COLORS = { cash: "#257de0", us: "#f47230", intl: "#00b894", realestate: "#f2a600", commodities: "#ee7fac", [UNCLASSIFIED]: "#a3a8b3" };
const CONTRIBUTES = /^(401k|403b|457b|hsa)$/; // workplace accounts whose contributions get imported

/** ctx: { call, queueOp, setStatus, setTxCategories(items) → n, accounts, txns, cats } (live getters) */
export function initNetworth(c) { ctx = c; }
export function setNetworthData(doc, balances) { nw = doc; snaps = snapshotsByAccount(balances); }
export const networthDoc = () => nw;

export const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const lines = () => effectiveLines(nw, ctx.accounts, snaps);
const acctById = () => new Map(ctx.accounts.map((a) => [a.id, a]));
const dollars = (c) => (c < 0 ? "−" : "") + "$" + Math.round(Math.abs(c) / 100).toLocaleString("en-US");
const usd = (v) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function commit(next) {
  nw = next;
  ctx.queueOp({ type: "networth", doc: nw });
}
/** A copy to edit, with automatic lines saved as real ones (so renames/moves stick). */
function editable() {
  const next = structuredClone(nw);
  next.lines = lines().map(({ auto, ...l }) => l);
  return next;
}

/** Fetches live prices once per page load; records today's price if you hold any of that asset. */
async function ensurePrices(rerender) {
  if (pricesAsked) return;
  pricesAsked = true;
  let p;
  try { p = await ctx.call("getPrices"); } catch (e) { p = { errors: [e.message] }; }
  live = { XAG: p.XAG || null, BTC: p.BTC || null };
  const d = today();
  let next = null;
  for (const sym of Object.keys(ASSETS)) {
    const held = asOf(nw.qty[sym], d)?.qty > 0;
    if (!live[sym] || !held || (nw.prices[sym] || []).some((e) => e.date === d)) continue;
    next ||= structuredClone(nw);
    next.prices[sym] = putDated(next.prices[sym], { date: d, usd: live[sym].usd });
  }
  if (next) commit(next);
  if (p.errors?.length) ctx.setStatus(`Couldn't get live prices (${p.errors.join("; ")}). Using the last saved ones.`, "warn");
  rerender();
}

/** Gives uncategorized contributions their account's chosen category. Returns how many changed. */
export function applyContribCategories(accountIds = Object.keys(nw.contrib)) {
  const items = [];
  for (const t of ctx.txns) {
    const cat = nw.contrib[t.accountId];
    if (!cat || !accountIds.includes(t.accountId) || t.splits?.length || t.category) continue;
    items.push({ t, category: cat });
  }
  return items.length ? ctx.setTxCategories(items) : 0;
}

// ======================= Net worth =======================
export function renderNetworth(body) {
  body.innerHTML = "";
  const rerender = () => renderNetworth(body);
  ensurePrices(rerender);
  const L = lines();
  const d = today();
  const vals = L.map((l) => lineValue(l, d, nw, snaps));
  const total = vals.reduce((a, v) => a + (v.cents || 0), 0);
  const ago = new Date(Date.parse(`${d}T00:00:00Z`) - 30 * 86400000).toISOString().slice(0, 10);
  const totalAgo = L.reduce((a, l) => a + (lineValue(l, ago, nw, snaps).cents || 0), 0);
  const known = vals.filter((v) => v.cents != null);
  const oldest = known.map((v) => v.at).filter(Boolean).sort()[0];

  // headline
  const change = totalAgo ? total - totalAgo : null;
  body.append(el("div", { class: "card nw-hero" },
    el("div", { class: "muted" }, "Net worth"),
    el("div", { class: "nw-total" }, dollars(total)),
    el("div", { class: "muted" },
      change != null ? el("span", { class: change >= 0 ? "good" : "bad" }, `${change >= 0 ? "+" : "−"}${dollars(Math.abs(change)).replace("−", "")} (${((change / Math.abs(totalAgo)) * 100).toFixed(1)}%) in 30 days`) : "",
      oldest ? ` · oldest value used: ${fmtDate(oldest)}` : known.length ? "" : "No values yet: save balances from the extension, or enter cash, home and quantities below.")));

  // chart
  const s = series(L, nw, snaps, d);
  const start = { "3m": 92, "1y": 366, all: null }[range];
  const from = start ? new Date(Date.parse(`${d}T00:00:00Z`) - start * 86400000).toISOString().slice(0, 10) : null;
  let idx = s.dates.map((x, i) => i).filter((i) => !from || s.dates[i] >= from);
  const before = s.dates.findLastIndex((x) => from && x < from);
  if (before >= 0) idx = [before, ...idx]; // the value going into the range
  const dates = idx.map((i) => (from && s.dates[i] < from ? from : s.dates[i]));
  const shown = L.map((l, k) => ({ l, values: idx.map((i) => s.values[k][i]) })).filter((x) => x.values.some((v) => v != null));
  const big = new Set([...shown].sort((a, b) => Math.abs(b.values.at(-1) ?? 0) - Math.abs(a.values.at(-1) ?? 0)).slice(0, shown.length > 8 ? 7 : 8).map((x) => x.l.id));
  const chartSeries = shown.filter((x) => big.has(x.l.id)).map((x, k) => ({ name: x.l.name, color: SERIES_COLORS[k] || OTHER_COLOR, values: x.values }));
  if (shown.length > big.size) {
    const rest = shown.filter((x) => !big.has(x.l.id));
    chartSeries.push({ name: `Other (${rest.map((x) => x.l.name).join(", ")})`, color: OTHER_COLOR, values: dates.map((_, i) => rest.reduce((a, x) => (x.values[i] == null ? a : (a ?? 0) + x.values[i]), null)) });
  }
  const rangeBtns = el("div", { class: "seg" }, [["3m", "3 months"], ["1y", "1 year"], ["all", "All"]].map(([k, t]) => {
    const b = el("button", { class: `seg-btn${range === k ? " on" : ""}`, "aria-pressed": String(range === k) }, t);
    b.onclick = () => { range = k; try { localStorage.setItem(RANGE_KEY, k); } catch (_) {} rerender(); };
    return b;
  }));
  const chartCard = el("div", { class: "card" }, el("div", { class: "row", style: "justify-content:space-between" }, el("h2", { style: "margin:0" }, "Over time"), rangeBtns));
  if (chartSeries.length && dates.length) chartCard.append(stackedAreaChart({ dates, series: chartSeries, label: "Net worth by line over time" }));
  else chartCard.append(el("div", { class: "muted", style: "padding:20px 0" }, "Nothing to chart yet."));
  body.append(chartCard);

  body.append(linesTable(L, vals, rerender));
}

function linesTable(L, vals, rerender) {
  const accts = acctById();
  const d = today();
  const accountLines = L.filter((l) => l.kind === "accounts");
  const lineSelect = (accountId, current) => {
    const s = el("select", { class: "nw-move", "aria-label": "Counts toward" },
      accountLines.map((l) => el("option", { value: l.id }, l.name)),
      el("option", { value: "__new" }, "+ Its own line"),
      el("option", { value: "__off" }, "Not counted"));
    s.value = current || "__off";
    s.onchange = () => {
      const next = editable();
      for (const l of next.lines) if (l.accounts) l.accounts = l.accounts.filter((x) => x !== accountId);
      next.lines = next.lines.filter((l) => l.kind !== "accounts" || l.accounts.length);
      next.excluded = next.excluded.filter((x) => x !== accountId);
      if (s.value === "__off") next.excluded.push(accountId);
      else if (s.value === "__new") {
        const a = accts.get(accountId);
        const at = next.lines.findIndex((l) => l.kind === "home" || l.kind === "qty");
        next.lines.splice(at < 0 ? next.lines.length : at, 0, { id: `line-${accountId}`, name: a ? accountLabel(a) : accountId, kind: "accounts", accounts: [accountId] });
      } else next.lines.find((l) => l.id === s.value)?.accounts.push(accountId);
      commit(next);
      rerender();
    };
    return s;
  };
  const catSelect = (accountId) => {
    const s = el("select", { class: "nw-contrib", "aria-label": "Category for contributions", title: "Contributions to this account count toward this category on the Summary" },
      el("option", { value: "" }, "Contributions: no category"),
      ctx.cats.groups.filter((g) => !g.formula).map((g) => el("optgroup", { label: g.name }, g.categories.filter((c) => !c.archivedFrom).map((c) => el("option", { value: c.id }, `Contributions → ${c.name}`)))));
    s.value = nw.contrib[accountId] || "";
    s.onchange = () => {
      const prev = nw.contrib[accountId] || null;
      const next = structuredClone(nw);
      if (s.value) next.contrib[accountId] = s.value; else delete next.contrib[accountId];
      commit(next);
      // move the account's contributions that were in the old category (or none) to the new one
      const items = ctx.txns.filter((t) => t.accountId === accountId && !t.splits?.length && (t.category || null) === prev).map((t) => ({ t, category: s.value || null }));
      const n = items.length ? ctx.setTxCategories(items) : 0;
      ctx.setStatus(n ? `${n} contribution${n === 1 ? "" : "s"} moved to ${s.value ? s.options[s.selectedIndex].textContent.replace("Contributions → ", "") : "Uncategorized"}.` : "", "good");
    };
    return s;
  };
  const move = (i, dir) => {
    const next = editable();
    const j = i + dir;
    if (j < 0 || j >= next.lines.length) return;
    [next.lines[i], next.lines[j]] = [next.lines[j], next.lines[i]];
    commit(next);
    rerender();
  };
  const moneyInput = (value, label, onSave) => {
    const inp = el("input", { class: "nw-input", inputmode: "decimal", value: value != null ? (value / 100).toFixed(2) : "", placeholder: "0.00", "aria-label": label });
    inp.onchange = () => {
      const cents = parseMoneyInput(inp.value);
      if (cents == null) { ctx.setStatus(`"${inp.value}" isn't an amount.`, "bad"); return; }
      onSave(cents);
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); };
    return inp;
  };

  const rows = [];
  L.forEach((l, i) => {
    const v = vals[i];
    const name = el("input", { class: "nw-line-name", value: l.name, "aria-label": "Line name", title: "Rename this line" });
    name.onchange = () => {
      if (!name.value.trim()) { name.value = l.name; return; }
      const next = editable();
      next.lines[i].name = name.value.trim();
      commit(next);
      rerender();
    };
    const up = el("button", { class: "icon", title: "Move up (the chart stacks and colors lines in this order)", disabled: i === 0 }, "↑");
    up.onclick = () => move(i, -1);
    const down = el("button", { class: "icon", title: "Move down", disabled: i === L.length - 1 }, "↓");
    down.onclick = () => move(i, 1);
    let del = null;
    if (l.kind === "manual" && l.id !== "cash") {
      del = el("button", { class: "icon", title: "Delete this line and its values" }, "✕");
      del.onclick = () => { const next = editable(); next.lines.splice(i, 1); delete next.manual[l.id]; commit(next); rerender(); };
    }
    rows.push(el("tr", { class: "nw-line" },
      el("td", {}, name, l.auto ? el("span", { class: "muted nw-auto", title: "Made automatically from your accounts. Rename it or move an account to keep it." }, " auto") : null),
      el("td", { class: "num nw-val" }, v.cents == null ? "—" : dollars(v.cents)),
      el("td", { class: "muted" }, v.at ? fmtDate(v.at) : ""),
      el("td", { class: "nw-ctl" }, up, down, del)));

    if (l.kind === "accounts") {
      for (const id of l.accounts) {
        const a = accts.get(id);
        const sn = asOf(snaps.get(id), d);
        const hasTx = ctx.txns.some((t) => t.accountId === id);
        rows.push(el("tr", { class: "nw-acct" },
          el("td", {}, el("span", { class: "nw-acct-name" }, `${a ? accountLabel(a) : id}${a?.last4 ? ` …${a.last4}` : ""}`),
            a?.type === "credit_card" ? el("span", { class: "muted" }, " (owed)") : null),
          el("td", { class: "num" }, sn ? dollars(sn.balanceCents) : "—"),
          el("td", { class: "muted", title: "When this balance was fetched" }, sn ? fmtDate(sn.date) : "never"),
          el("td", { class: "nw-ctl" }, lineSelect(id, l.id), a && (CONTRIBUTES.test(a.type) || (hasTx && !/^(checking|savings|credit_card)$/.test(a.type))) ? catSelect(id) : null)));
      }
    } else if (l.kind === "manual") {
      rows.push(el("tr", { class: "nw-acct" }, el("td", { class: "muted" }, "Amount (today)"),
        el("td", { class: "num" }, moneyInput(v.cents, `${l.name} amount`, (cents) => { const next = structuredClone(nw); next.manual[l.id] = putDated(next.manual[l.id], { date: d, cents }); commit(next); rerender(); })),
        el("td", {}), el("td", {})));
    } else if (l.kind === "home") {
      const h = asOf(nw.home, d);
      const save = (patch) => { const next = structuredClone(nw); const cur = asOf(next.home, d) || { valueCents: 0, debtCents: 0 }; next.home = putDated(next.home, { date: d, valueCents: cur.valueCents, debtCents: cur.debtCents, ...patch }); commit(next); rerender(); };
      rows.push(el("tr", { class: "nw-acct" }, el("td", { class: "muted" }, "Home value"), el("td", { class: "num" }, moneyInput(h?.valueCents ?? null, "Home value", (c) => save({ valueCents: c }))), el("td", {}), el("td", {})));
      rows.push(el("tr", { class: "nw-acct" }, el("td", { class: "muted" }, "Mortgage and other debt on it"), el("td", { class: "num" }, moneyInput(h?.debtCents ?? null, "Home debt", (c) => save({ debtCents: c }))), el("td", { class: "muted" }, "equity = value − debt"), el("td", {})));
    } else if (l.kind === "qty") {
      const q = asOf(nw.qty[l.asset], d);
      const inp = el("input", { class: "nw-input", inputmode: "decimal", value: q ? String(q.qty) : "", placeholder: "0", "aria-label": `${ASSETS[l.asset].name} quantity` });
      inp.onchange = () => {
        const n = Number(inp.value.replace(/,/g, ""));
        if (!(n >= 0)) { ctx.setStatus(`"${inp.value}" isn't a quantity.`, "bad"); return; }
        const next = structuredClone(nw);
        next.qty[l.asset] = putDated(next.qty[l.asset], { date: d, qty: n });
        if (live[l.asset] && n > 0) next.prices[l.asset] = putDated(next.prices[l.asset], { date: d, usd: live[l.asset].usd });
        commit(next);
        rerender();
      };
      inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); };
      const p = live[l.asset]?.usd ?? priceOn(nw, l.asset, d);
      rows.push(el("tr", { class: "nw-acct" }, el("td", { class: "muted" }, `Quantity (${ASSETS[l.asset].unit})`),
        el("td", { class: "num" }, inp),
        el("td", { class: "muted", title: "Spot price from api.gold-api.com" }, p != null ? `× ${usd(p)}/${ASSETS[l.asset].unit}${live[l.asset] ? " (live)" : " (last saved)"}` : "price unavailable"),
        el("td", {})));
    }
  });

  // excluded accounts can be brought back
  const excluded = nw.excluded.filter((id) => accts.has(id));
  if (excluded.length) {
    rows.push(el("tr", { class: "nw-line nw-off" }, el("td", { colspan: 4 }, "Not counted")));
    for (const id of excluded) {
      const a = accts.get(id);
      const sn = asOf(snaps.get(id), d);
      rows.push(el("tr", { class: "nw-acct" }, el("td", {}, `${accountLabel(a)}${a.last4 ? ` …${a.last4}` : ""}`),
        el("td", { class: "num muted" }, sn ? dollars(sn.balanceCents) : "—"), el("td", { class: "muted" }, sn ? fmtDate(sn.date) : ""), el("td", { class: "nw-ctl" }, lineSelect(id, null))));
    }
  }
  const addManual = el("button", { title: "A line you type in yourself, e.g. a car or a loan you're owed" }, "+ Manual line");
  addManual.onclick = () => {
    const next = editable();
    let n = 1;
    while (next.lines.some((l) => l.id === `manual-${n}`)) n++;
    const at = next.lines.findIndex((l) => l.kind === "home" || l.kind === "qty");
    next.lines.splice(at < 0 ? next.lines.length : at, 0, { id: `manual-${n}`, name: `Other ${n}`, kind: "manual" });
    commit(next);
    rerender();
  };
  return el("div", { class: "card" },
    el("div", { class: "row", style: "justify-content:space-between" }, el("h2", { style: "margin:0" }, "Accounts"),
      el("span", { class: "muted" }, "Each value is the latest one saved, whenever that was. Save balances from the extension to update them.")),
    el("table", { class: "nw-table" },
      el("thead", {}, el("tr", {}, el("th", {}, "Line"), el("th", { class: "num" }, "Value"), el("th", {}, "As of"), el("th", {}))),
      el("tbody", {}, rows)),
    el("div", { class: "row", style: "margin-top:10px" }, addManual));
}

// ======================= Distribution =======================
// One table, two views (toggle, remembered): "Distribution" (now vs target per type, with a Sell / buy
// column driven by one Total to move) and "Holdings" (where each type is held, per line). Category rows
// (Cash & bonds, US stocks, …) are sums; every type row (S&P 500, Bonds, …) always shows.
let moveAmount = ""; // "Total to move" (kept while you click around)
const DIST_VIEW_KEY = "fd:distView";
let distView = (() => { try { return localStorage.getItem(DIST_VIEW_KEY) === "holdings" ? "holdings" : "distribution"; } catch (_) { return "distribution"; } })();
let fundsOpen = false;

export function renderDistribution(body) {
  body.innerHTML = "";
  const rerender = () => renderDistribution(body);
  ensurePrices(rerender);
  const L = lines();
  const d = today();
  const pos = positions(L, nw, snaps, d).filter((p) => p.cents);
  const byClass = classTotals(pos);
  const bySub = subTotals(pos);
  const total = Object.values(byClass).reduce((a, b) => a + b, 0);
  const pct = (c) => (total ? (c / total) * 100 : 0);

  // the types that get a row (and a target): all of them; home equity only when it's included
  const subs = SUBCLASSES.filter((x) => x.id !== "home" || nw.includeHome);
  const ids = subs.map((x) => x.id);
  const derived = deriveSubTargets(nw, bySub, ids);
  const tPcts = nw.subTargets || derived.pcts;
  const tDollars = nw.subTargetDollars || derived.dollars;
  const tsum = Math.round(ids.reduce((a, id) => a + (+tPcts[id] || 0), 0) * 10) / 10;
  const plan = (amount) => transfers(bySub, tPcts, tDollars, amount, ids);
  const full = plan(null);
  /** Saves a target change; the first change keeps all the (derived) per-type targets. */
  const saveTargets = (fn) => {
    const next = structuredClone(nw);
    next.subTargets = { ...tPcts };
    next.subTargetDollars = { ...tDollars };
    fn(next);
    commit(next);
    rerender();
  };

  const incl = el("input", { type: "checkbox" });
  incl.checked = !!nw.includeHome;
  incl.onchange = () => { const next = structuredClone(nw); next.includeHome = incl.checked; commit(next); rerender(); };
  const homeLine = L.find((l) => l.kind === "home");
  const homeV = homeLine ? lineValue(homeLine, d, nw, snaps).cents : null;

  const toggle = el("div", { class: "seg" }, [["distribution", "Distribution"], ["holdings", "Holdings"]].map(([k, t]) => {
    const b = el("button", { class: `seg-btn${distView === k ? " on" : ""}`, "aria-pressed": String(distView === k) }, t);
    b.onclick = () => { distView = k; try { localStorage.setItem(DIST_VIEW_KEY, k); } catch (_) {} rerender(); };
    return b;
  }));

  const groups = [...CLASSES.map((c) => ({ ...c, subs: subs.filter((x) => x.cls === c.id) })),
    ...(bySub[UNCLASSIFIED] ? [{ id: UNCLASSIFIED, name: "Unclassified", subs: [] }] : [])];
  const swatch = (id) => el("span", { class: "sc-swatch", style: `background:${CLASS_COLORS[id]}` });
  const holds = (sub) => pos.filter((p) => p.sub === sub && p.cents > 0).sort((a, b) => b.cents - a.cents).slice(0, 3)
    .map((p) => { const line = L.find((l) => l.id === p.lineId)?.name || ""; return p.fixed || p.key.startsWith("ACCOUNT:") ? line : `${p.symbol || p.name} (${line})`; }).join(", ");

  let table, controls = null;
  if (distView === "distribution") {
    // ---- now vs target per type, and what to sell / buy ----
    const amt = el("input", { class: "nw-input", inputmode: "decimal", value: moveAmount, placeholder: full.needed ? dollars(full.needed).replace("$", "") : "0", "aria-label": "Total to move" });
    const moveNote = el("span", { class: "muted" });
    const moveCells = {}; // type id or "cls:<class id>" -> td
    const rows = [];
    for (const g of groups) {
      if (g.id === UNCLASSIFIED) {
        rows.push(el("tr", { class: "dist-class unclassified" }, el("td", {}, swatch(UNCLASSIFIED), "Unclassified"),
          el("td", { class: "num" }, dollars(bySub[UNCLASSIFIED])), el("td", { class: "num" }, `${pct(bySub[UNCLASSIFIED]).toFixed(1)}%`),
          el("td", { colspan: 3, class: "muted" }, "Not counted toward the targets: pick a type for these funds under Funds below.")));
        continue;
      }
      const tSum = g.subs.reduce((a, x) => a + full.targets[x.id], 0);
      const pSum = Math.round(g.subs.reduce((a, x) => a + (+tPcts[x.id] || 0), 0) * 10) / 10;
      moveCells[`cls:${g.id}`] = el("td", { class: "num move-cell" });
      rows.push(el("tr", { class: "dist-class" },
        el("td", {}, swatch(g.id), g.name),
        el("td", { class: "num" }, dollars(byClass[g.id])),
        el("td", { class: "num" }, `${pct(byClass[g.id]).toFixed(1)}%`),
        el("td", {}),
        el("td", { class: "num target-cell muted" }, `${pSum}% · ${dollars(tSum)}`),
        moveCells[`cls:${g.id}`]));
      for (const x of g.subs) {
        const v = bySub[x.id], cur = pct(v);
        const tCents = full.targets[x.id], tPct = total ? (tCents / total) * 100 : 0;
        const p = +tPcts[x.id] || 0, fixed = +tDollars[x.id] || 0;
        const tp = el("input", { class: "nw-input pct", inputmode: "decimal", value: String(p), "aria-label": `${x.name} target %` });
        tp.onchange = () => {
          const n = Number(tp.value || 0);
          if (!(n >= 0 && n <= 100)) { tp.value = String(p); return; }
          saveTargets((next) => { next.subTargets[x.id] = n; });
        };
        const td = el("input", { class: "nw-input dollars", inputmode: "decimal", value: fixed ? String(fixed / 100) : "", placeholder: "0", "aria-label": `${x.name} target $` });
        td.onchange = () => {
          const cents = td.value.trim() ? parseMoneyInput(td.value) : 0;
          if (cents == null) { ctx.setStatus(`"${td.value}" isn't an amount.`, "bad"); td.value = fixed ? String(fixed / 100) : ""; return; }
          saveTargets((next) => { if (cents) next.subTargetDollars[x.id] = cents; else delete next.subTargetDollars[x.id]; });
        };
        const bar = el("div", { class: "alloc-bar", title: `${cur.toFixed(1)}% now, target ${tPct.toFixed(1)}%` },
          el("div", { class: "alloc-fill", style: `width:${Math.min(100, cur)}%;background:${CLASS_COLORS[g.id]}` }),
          el("div", { class: "alloc-target", style: `left:${Math.min(100, tPct)}%` }));
        moveCells[x.id] = el("td", { class: "num move-cell", title: `Held in: ${holds(x.id) || "nothing yet"}` });
        rows.push(el("tr", { class: `dist-sub${v || p || fixed ? "" : " empty"}` },
          el("td", { class: "mx-sub" }, x.name),
          el("td", { class: "num" }, v ? dollars(v) : "—"),
          el("td", { class: "num" }, v ? `${cur.toFixed(1)}%` : ""),
          el("td", { class: "alloc-cell" }, bar),
          el("td", { class: "num target-cell" },
            el("span", { class: "target-inputs" }, "$", td, " + ", tp, "%"),
            tCents ? el("div", { class: "muted target-val" }, `= ${dollars(tCents)} (${tPct.toFixed(1)}%)`) : null),
          moveCells[x.id]));
      }
    }
    const fmtMove = (m) => (m ? `${m > 0 ? "Buy" : "Sell"} ${dollars(Math.abs(m))}` : "—");
    const drawMoves = () => {
      const raw = moveAmount.trim();
      const cents = raw ? parseMoneyInput(raw) : null;
      if (raw && cents == null) { moveNote.textContent = "That isn't an amount."; moveNote.className = "bad"; return; }
      const p = plan(cents);
      for (const g of groups) {
        if (g.id === UNCLASSIFIED) continue;
        for (const x of g.subs) { const m = p.moves[x.id]; moveCells[x.id].textContent = fmtMove(m); moveCells[x.id].className = `num move-cell ${m > 0 ? "good" : m < 0 ? "bad" : "muted"}`; }
        const net = g.subs.reduce((a, x) => a + p.moves[x.id], 0);
        const td = moveCells[`cls:${g.id}`];
        td.textContent = fmtMove(net);
        td.className = `num move-cell ${net > 0 ? "good" : net < 0 ? "bad" : "muted"}`;
        td.title = "Net for this category";
      }
      moveNote.className = "muted";
      moveNote.textContent = !p.needed ? "Everything is on target."
        : cents == null ? `Blank = a full rebalance: ${dollars(p.needed)} moves.`
        : cents > p.needed ? `Only ${dollars(p.needed)} needs to move to reach the target; showing that.`
        : `${dollars(p.amount)} sold, ${dollars(p.amount)} bought, each in proportion to how far it is from its target.`;
    };
    amt.oninput = () => { moveAmount = amt.value; drawMoves(); };
    drawMoves();
    controls = el("div", { class: "row move-row" }, el("span", {}, "Total to move $"), amt, moveNote);
    table = el("table", { class: "nw-table alloc" },
      el("thead", {}, el("tr", {}, el("th", {}, "Type"), el("th", { class: "num" }, "Value"), el("th", { class: "num" }, "Now"), el("th", {}, "Now vs target"),
        el("th", { class: "num", title: "A fixed dollar amount, plus a percent of what's left after all the fixed amounts" }, "Target ($ + % of the rest)"), el("th", { class: "num" }, "Sell / buy"))),
      el("tbody", {}, rows));
  } else {
    // ---- holdings: each type per line ----
    const cols = L.filter((l) => pos.some((p) => p.lineId === l.id));
    const cell = (sub, lineId) => pos.filter((p) => p.sub === sub && (!lineId || p.lineId === lineId)).reduce((a, p) => a + p.cents, 0);
    const rows = [];
    for (const g of groups) {
      const typeRows = g.id === UNCLASSIFIED ? [{ id: UNCLASSIFIED, name: "Unclassified" }] : g.subs;
      const classCell = (lineId) => typeRows.reduce((a, x) => a + cell(x.id, lineId), 0);
      rows.push(el("tr", { class: `mx-class${g.id === UNCLASSIFIED ? " unclassified" : ""}` }, el("td", {}, swatch(g.id), g.name),
        cols.map((l) => { const v = classCell(l.id); return el("td", { class: "num" }, v ? dollars(v) : ""); }),
        el("td", { class: "num" }, dollars(classCell())), el("td", { class: "num" }, `${pct(classCell()).toFixed(1)}%`)));
      if (g.id === UNCLASSIFIED) continue;
      for (const x of typeRows) rows.push(el("tr", {}, el("td", { class: "mx-sub" }, x.name),
        cols.map((l) => { const v = cell(x.id, l.id); return el("td", { class: `num${v ? " mx-has" : ""}` }, v ? dollars(v) : ""); }),
        el("td", { class: "num" }, cell(x.id) ? dollars(cell(x.id)) : "—"), el("td", { class: "num muted" }, cell(x.id) ? `${pct(cell(x.id)).toFixed(1)}%` : "")));
    }
    table = el("div", { class: "table-scroll" }, el("table", { class: "nw-table matrix" },
      el("thead", {}, el("tr", {}, el("th", {}, "Type"), cols.map((l) => el("th", { class: "num" }, l.name)), el("th", { class: "num" }, "Total"), el("th", { class: "num" }, "% of total"))),
      el("tbody", {}, rows)));
  }

  body.append(el("div", { class: "card" },
    el("div", { class: "row", style: "justify-content:space-between" },
      el("div", {}, el("div", { class: "muted" }, "Distributed"), el("div", { class: "nw-total" }, dollars(total))),
      el("div", { class: "row", style: "gap:14px" },
        el("label", { class: "row", style: "margin:0", title: "Your home is usually left out of an investment allocation" }, incl, `Include home equity${homeV != null ? ` (${dollars(homeV)})` : ""}`),
        toggle)),
    controls,
    table,
    distView === "distribution" && Math.abs(tsum - 100) > 0.05 ? el("div", { class: "warn", style: "margin-top:6px" }, `Target percents add up to ${tsum}%, not 100%; they're scaled to cover what's left after the fixed amounts.`) : null));

  // ---- funds: pick each one's type (collapsed until opened) ----
  const funds = new Map();
  for (const p of pos) {
    if (p.fixed || p.key.startsWith("ACCOUNT:") || p.key.startsWith("LINE:")) continue;
    const f = funds.get(p.key) || { key: p.key, name: p.name, symbol: p.symbol, sub: p.sub, cents: 0, where: new Set() };
    f.cents += p.cents;
    f.where.add(L.find((l) => l.id === p.lineId)?.name || "");
    funds.set(p.key, f);
  }
  const list = [...funds.values()];
  const frows = list.sort((a, b) => (a.sub === UNCLASSIFIED ? -1 : 0) - (b.sub === UNCLASSIFIED ? -1 : 0) || b.cents - a.cents).map((f) => {
    const sel = el("select", { "aria-label": `${f.name} class` },
      el("option", { value: UNCLASSIFIED }, "Unclassified"),
      CLASSES.map((c) => el("optgroup", { label: c.name }, SUBCLASSES.filter((x) => x.cls === c.id && x.id !== "home").map((x) => el("option", { value: x.id }, x.name)))));
    sel.value = f.sub;
    sel.onchange = () => { const next = structuredClone(nw); next.classes[f.key] = sel.value; commit(next); rerender(); };
    return el("tr", { class: f.sub === UNCLASSIFIED ? "unclassified" : "" },
      el("td", {}, f.symbol && f.symbol !== f.name ? el("b", {}, `${f.symbol} `) : null, f.name),
      el("td", { class: "muted" }, [...f.where].join(", ")),
      el("td", { class: "num" }, dollars(f.cents)),
      el("td", {}, sel));
  });
  const nUn = list.filter((f) => f.sub === UNCLASSIFIED).length;
  const det = el("details", { class: "card funds", open: fundsOpen || null },
    el("summary", {}, el("b", {}, `Funds (${list.length})`), el("span", { class: nUn ? "warn" : "muted" }, nUn ? ` · ${nUn} to classify` : " · known funds are typed automatically; change any here")),
    el("table", { class: "nw-table" }, el("thead", {}, el("tr", {}, el("th", {}, "Fund"), el("th", {}, "Held in"), el("th", { class: "num" }, "Value"), el("th", {}, "Type"))), el("tbody", {}, frows)));
  det.addEventListener("toggle", () => { fundsOpen = det.open; });
  body.append(det);
}
