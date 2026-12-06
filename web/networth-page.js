// The Net worth and Distribution tabs.
//   Net worth: total, a stacked area chart of every line over time (each point = the last known value of
//   every line on that day), and a table of lines → accounts with when each was fetched. Cash, home
//   (value − debt), silver and bitcoin (quantity × live price) are entered here.
//   Distribution: how today's net worth splits across the user's categories and types (each a set of funds),
//   the long-term target (sliders), what to sell / buy to move toward it, where each type is held, and
//   every saved fund balance.
// Data: networth.json (edited here, saved through the outbox as a whole doc) + balances.json (from the
// extension). See extension/src/lib/networth.js.
import { el, fmtMoney, fmtDate } from "../extension/src/lib/ui.js";
import { parseMoneyInput } from "../extension/src/lib/splits.js";
import {
  emptyNetworth, snapshotsByAccount, effectiveLines, lineValue, series, putDated, asOf, priceOn, ASSETS,
  positions, accountLabel, defaultAlloc, allocModel, rebalance, pushPct, insertPct, fitStack, STEP, fundHistory,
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
// One table of categories and their subcategories (each subcategory a set of funds; nw.alloc, where they're
// called "types"). Clicking the left part of a row (name, value, now) opens its settings under it (one at a
// time; Esc closes): name, delete, whether it counts, and a subcategory's funds. The grip at the right end
// drags a row (a subcategory can go to another category). "Other" holds every fund not in a subcategory.
// Targets: a percent or a fixed amount ("% | $"). Percents are stacked sliders: a category's is its share of
// the total, a subcategory's its share of its category; each list's bands sit edge to edge and always add
// up to 100% (pushPct), in 5% steps. A subcategory's slider line is the edge it shares with the next one,
// so it's drawn across both rows (layoutSpans).
let moveAmount = ""; // "Total to move" (kept while you click around)
let openRow = null; // "g:<id>", "t:<id>" or "other": the one row whose settings are open
const extraSlots = {}; // subcategory id → empty fund pickers showing (added with "+ Add a fund")
let historyOpen = false;
let focusAfter = null; // data-focus of the element to focus after the next render
let dragging = null; // { kind: "g" | "t", id }
let armed = null; // id whose Delete was clicked once (a second click deletes)
let escClose = null; // closes the open settings (set by the latest render)
let escWired = false;

const CHEVRON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const GRIP = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g fill="currentColor"><circle cx="5.5" cy="3.5" r="1.4"/><circle cx="10.5" cy="3.5" r="1.4"/><circle cx="5.5" cy="8" r="1.4"/><circle cx="10.5" cy="8" r="1.4"/><circle cx="5.5" cy="12.5" r="1.4"/><circle cx="10.5" cy="12.5" r="1.4"/></g></svg>';
const icon = (cls, svg) => { const s = el("span", { class: cls }); s.innerHTML = svg; return s; };

const newId = (p) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const isPct = (x) => x.mode !== "usd";
const levelList = (a, key) => (key === "groups" ? a.groups : a.groups.find((g) => `types:${g.id}` === key)?.types || []);
/** Writes a list's new slider percents back onto its percent entries. */
const setPcts = (list, pcts) => list.filter(isPct).forEach((x, i) => { x.pct = pcts[i]; });

export function renderDistribution(body) {
  body.innerHTML = "";
  const rerender = () => renderDistribution(body);
  ensurePrices(rerender);
  escClose = () => { if (openRow && body.isConnected && !body.closest("[hidden]")) { openRow = null; rerender(); } };
  if (!escWired) {
    escWired = true;
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") escClose?.(); });
  }
  const L = lines();
  const d = today();
  const accts = acctById();
  const pos = positions(L, nw, snaps, d).filter((p) => p.cents);
  const alloc = nw.alloc || defaultAlloc(nw, pos);
  const m = allocModel(alloc, pos);
  const total = m.total;
  const pct = (c) => (total ? (c / total) * 100 : 0);
  const lineName = (id) => L.find((l) => l.id === id)?.name || "";

  /** Saves a change to the categories / subcategories / targets (the first one also saves the starting setup). */
  const save = (fn) => {
    const next = structuredClone(nw);
    next.alloc = structuredClone(alloc);
    fn(next.alloc);
    commit(next);
    rerender();
  };
  const findT = (a, id) => { for (const g of a.groups) { const i = g.types.findIndex((t) => t.id === id); if (i >= 0) return { g, t: g.types[i], i }; } return {}; };

  // ---- every fund there is: held now, or still listed in a subcategory ----
  const catalog = new Map();
  for (const p of pos) {
    const f = catalog.get(p.key) || { key: p.key, label: fundLabel(p, accts), cents: 0, where: new Set() };
    f.cents += p.cents;
    f.where.add(lineName(p.lineId));
    catalog.set(p.key, f);
  }
  const owner = new Map(); // fund key → subcategory
  for (const g of alloc.groups) for (const t of g.types) for (const k of t.funds) {
    owner.set(k, t);
    if (!catalog.has(k)) catalog.set(k, { key: k, label: k, cents: 0, where: new Set(), gone: true });
  }
  const fundText = (f) => `${f.label} · ${f.gone ? "not held now" : dollars(f.cents)}`;

  // ---- what to sell / buy: per subcategory (and Other, whose target is 0) ----
  const values = {}, goals = {};
  for (const x of m.groups) for (const y of x.types) if (y.on) { values[y.t.id] = y.value; goals[y.t.id] = y.target; }
  if (m.other.on && m.other.value) { values.__other = m.other.value; goals.__other = 0; }
  const full = rebalance(values, goals);

  // ---- the stacked sliders ----
  const drawers = new Map(); // list key → [draw(pcts)]
  const slider = (key, list, item, name, color, sub) => {
    const stack = list.filter(isPct);
    const k = stack.indexOf(item);
    const band = el("div", { class: "stk-band" }, el("span", { class: "stk-lab" }));
    const last = k === stack.length - 1;
    const thumb = last ? null : el("div", { class: "stk-thumb", tabindex: "0", role: "slider", "aria-label": `${name} target %`, "aria-valuemin": "0", "aria-valuemax": "100",
      "data-focus": `thumb:${key}:${item.id}`, "data-next": sub ? `${key}:${stack[k + 1].id}` : null, title: "Drag (or ← →) to move this edge; it pushes the ones next to it" });
    const track = el("div", { class: `stk ${sub ? "stk-sub" : "stk-cat"}`, style: `--c:${color}`, "data-id": `${key}:${item.id}` }, band, thumb);
    let cur = stack.map((x) => x.pct);
    const draw = (pcts) => {
      cur = pcts;
      const start = pcts.slice(0, k).reduce((a, b) => a + b, 0), p = pcts[k];
      band.style.left = `${start}%`;
      band.style.width = `${p}%`;
      band.firstChild.textContent = `${p}%`;
      band.classList.toggle("narrow", p < 10);
      band.classList.toggle("zero", p === 0);
      if (thumb) { thumb.style.left = `${start + p}%`; thumb.setAttribute("aria-valuenow", String(start + p)); thumb.setAttribute("aria-valuetext", `${p}%`); }
    };
    draw(cur);
    if (!drawers.has(key)) drawers.set(key, []);
    drawers.get(key).push(draw);
    const done = (pcts) => {
      focusAfter = `thumb:${key}:${item.id}`;
      if (pcts.every((p, i) => p === stack[i].pct)) { rerender(); return; }
      save((a) => setPcts(levelList(a, key), pcts));
    };
    if (thumb) {
      let from = null; // the percents when the drag started (so dragging back un-pushes)
      const at = (e) => { const r = track.getBoundingClientRect(); return r.width ? ((e.clientX - r.left) / r.width) * 100 : null; };
      thumb.addEventListener("pointerdown", (e) => { e.preventDefault(); thumb.setPointerCapture?.(e.pointerId); from = cur; thumb.classList.add("active"); });
      thumb.addEventListener("pointermove", (e) => { if (!from) return; const v = at(e); if (v != null) { const next = pushPct(from, k, v); for (const f of drawers.get(key)) f(next); } });
      const end = () => { if (!from) return; from = null; thumb.classList.remove("active"); done(cur); };
      thumb.addEventListener("pointerup", end);
      thumb.addEventListener("pointercancel", end);
      thumb.addEventListener("keydown", (e) => {
        const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
        if (!dir) return;
        e.preventDefault();
        done(pushPct(cur, k, cur.slice(0, k + 1).reduce((a, b) => a + b, 0) + dir * STEP));
      });
    }
    return track;
  };

  /** The Target cell: "% | $", then a slider or a fixed amount. base: what the list's targets share. */
  const targetCell = (key, list, item, name, color, target, base, sub) => {
    const usdMode = item.mode === "usd";
    const toUsd = () => save((a) => {
      const l = levelList(a, key);
      const it = l.find((x) => x.id === item.id);
      it.mode = "usd";
      it.usd = Math.round(target / 10000) * 10000 || null; // starts at today's target, to the $100
      fitStack(l);
    });
    const toPct = () => save((a) => {
      // back to a slider, at about the share its amount was (the others make room)
      const l = levelList(a, key);
      const it = l.find((x) => x.id === item.id);
      const share = base ? (target / base) * 100 : STEP;
      const others = l.filter((x) => isPct(x) && x !== it).map((x) => x.pct);
      it.mode = "pct";
      it.usd = null;
      setPcts(l, insertPct(others, l.filter(isPct).indexOf(it), Math.max(STEP, share)));
    });
    const pBtn = el("button", { class: `kind${usdMode ? "" : " on"}`, "aria-pressed": String(!usdMode), "aria-label": `${name}: percent target`, title: "A percent" }, "%");
    const dBtn = el("button", { class: `kind${usdMode ? " on" : ""}`, "aria-pressed": String(usdMode), "aria-label": `${name}: fixed dollar target`, title: "A fixed dollar amount" }, "$");
    pBtn.onclick = () => { if (usdMode) toPct(); };
    dBtn.onclick = () => { if (!usdMode) toUsd(); };
    let ctl;
    if (usdMode) {
      const inp = el("input", { class: "nw-input dollars", inputmode: "decimal", value: item.usd ? String(item.usd / 100) : "", placeholder: "0", "aria-label": `${name} target $`, "data-focus": `usd:${key}:${item.id}` });
      inp.onchange = () => {
        const cents = inp.value.trim() ? parseMoneyInput(inp.value) : 0;
        if (cents == null) { ctx.setStatus(`"${inp.value}" isn't an amount.`, "bad"); inp.value = item.usd ? String(item.usd / 100) : ""; return; }
        save((a) => { levelList(a, key).find((x) => x.id === item.id).usd = cents || null; });
      };
      inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); };
      ctl = el("div", { class: "usd-box" }, "$", inp);
    } else ctl = slider(key, list, item, name, color, sub);
    return el("td", { class: "tgt" }, el("div", { class: "tgt-in" }, el("span", { class: "kinds" }, pBtn, dBtn), ctl));
  };

  const moveCells = {}; // subcategory id, "g:<id>" or "__other" → td
  const fmtMove = (v) => (v ? `${v > 0 ? "Buy" : "Sell"} ${dollars(Math.abs(v))}` : "—");
  const NCOLS = 7;

  // ---- rows ----
  const rows = [];
  /** The left part of a row (name, value, now): clicking it opens / closes the row's settings. */
  const hit = (rowKey, name, ...content) => {
    const open = openRow === rowKey;
    const td = el("td", { class: "c-name hit", tabindex: "0", role: "button", "aria-expanded": String(open), "aria-label": `${name} settings`, "data-focus": `row:${rowKey}`, title: open ? "Close settings (Esc)" : "Settings" },
      el("div", { class: "nm" }, icon(`chev${open ? " open" : ""}`, CHEVRON), content));
    td.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleRow(rowKey); } });
    return td;
  };
  const toggleRow = (rowKey) => { openRow = openRow === rowKey ? null : rowKey; focusAfter = `row:${rowKey}`; rerender(); };
  const mainRow = (rowKey, attrs, cells) => {
    const tr = el("tr", { ...attrs, "data-row": rowKey, class: `${attrs.class}${openRow === rowKey ? " is-open" : ""}` }, cells);
    tr.addEventListener("click", (e) => { if (e.target.closest("td.hit")) toggleRow(rowKey); });
    return tr;
  };
  /** The drag grip at the right end of a row. */
  const grip = (kind, id, name) => {
    const g = icon("grip", GRIP);
    g.title = `Drag to move ${name}`;
    g.dataset.drag = `${kind}:${id}`;
    return el("td", { class: "grip-cell" }, g);
  };
  const nameInput = (value, label, focusKey, onSave) => {
    const i = el("input", { class: "set-name", value, "aria-label": label, "data-focus": focusKey });
    i.onchange = () => { const v = i.value.trim(); if (!v) { i.value = value; return; } if (v !== value) onSave(v); };
    i.onkeydown = (e) => { if (e.key === "Enter") i.blur(); };
    return i;
  };
  const delButton = (id, what, onDelete) => {
    const b = el("button", { class: `danger-lite${armed === id ? " armed" : ""}` }, armed === id ? `Click again to delete this ${what}` : `Delete ${what}`);
    b.onclick = () => {
      if (armed !== id) { armed = id; rerender(); setTimeout(() => { if (armed === id) { armed = null; if (body.isConnected) rerender(); } }, 4000); return; }
      armed = null;
      onDelete();
    };
    return b;
  };
  const countBox = (name, on, onChange) => {
    const box = el("input", { type: "checkbox", class: "type-on", "aria-label": `Count ${name}` });
    box.checked = on;
    box.onchange = () => onChange(box.checked);
    return el("label", { class: "inc" }, box, on ? "Counted in the totals" : "Left out of every total");
  };
  const settingsRow = (rowKey, gid, color, ...content) => el("tr", { class: "dist-settings", "data-row": rowKey, "data-g": gid }, el("td", { colspan: String(NCOLS) }, el("div", { class: "set-box", style: `--c:${color}` }, content)));

  m.groups.forEach((x, gi) => {
    const g = x.g;
    const color = SERIES_COLORS[gi % SERIES_COLORS.length];
    rows.push(mainRow(`g:${g.id}`, { class: `dist-class${x.on ? "" : " off"}`, "data-g": g.id, style: `--c:${color}` }, [
      hit(`g:${g.id}`, g.name, el("span", { class: "dot" }), el("span", { class: "cat-name", title: g.name }, g.name),
        g.types.length ? null : el("span", { class: "muted hint" }, "no subcategories yet")),
      el("td", { class: "num hit" }, dollars(x.value)),
      el("td", { class: "num hit" }, x.on ? `${pct(x.value).toFixed(1)}%` : "—"),
      targetCell("groups", alloc.groups, g, g.name, color, x.target, total, false),
      el("td", { class: "num tgt-val" }, x.on ? dollars(x.target) : "—"),
      (moveCells[`g:${g.id}`] = el("td", { class: "num move-cell", title: "Net for this category" })),
      grip("g", g.id, g.name)]));
    if (openRow === `g:${g.id}`) {
      const addType = el("button", {}, "+ Subcategory");
      addType.onclick = () => {
        const id = newId("t");
        openRow = `t:${id}`;
        focusAfter = `name:t:${id}`;
        save((a) => {
          const gg = a.groups.find((y) => y.id === g.id);
          const pcts = insertPct(gg.types.filter(isPct).map((y) => y.pct), gg.types.filter(isPct).length, STEP);
          gg.types.push({ id, name: "New subcategory", mode: "pct", pct: 0, usd: null, funds: [] });
          setPcts(gg.types, pcts);
        });
      };
      rows.push(settingsRow(`g:${g.id}`, g.id, color,
        el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Category"),
          nameInput(g.name, "Category name", `name:g:${g.id}`, (v) => save((a) => { a.groups.find((y) => y.id === g.id).name = v; })),
          addType, el("span", { class: "spacer" }),
          delButton(g.id, "category", () => { openRow = null; save((a) => { a.groups = a.groups.filter((y) => y.id !== g.id); fitStack(a.groups); }); })),
        g.types.length ? el("div", { class: "muted set-note" }, "Deleting it puts its subcategories' funds in Other.") : null));
    }
    for (const y of x.types) {
      const t = y.t;
      rows.push(mainRow(`t:${t.id}`, { class: `dist-sub${y.on ? "" : " off"}${y.value || y.target ? "" : " empty"}`, "data-g": g.id, style: `--c:${color}` }, [
        hit(`t:${t.id}`, t.name, el("span", { class: "type-name", title: t.funds.map((k) => catalog.get(k)?.label || k).join("\n") || "No funds yet" }, t.name),
          y.on ? null : el("span", { class: "muted hint" }, "left out")),
        el("td", { class: "num hit" }, y.value ? dollars(y.value) : "—"),
        el("td", { class: "num hit" }, y.on && y.value ? `${pct(y.value).toFixed(1)}%` : ""),
        targetCell(`types:${g.id}`, g.types, t, t.name, color, y.target, x.target, true),
        el("td", { class: "num tgt-val" }, y.on ? dollars(y.target) : "—"),
        (moveCells[t.id] = el("td", { class: "num move-cell" })),
        grip("t", t.id, t.name)]));
      if (openRow === `t:${t.id}`) {
        const empty = Math.max(extraSlots[t.id] || 0, t.funds.length ? 0 : 1); // at least one picker
        const slots = [...t.funds, ...Array(empty).fill("")];
        const pickers = slots.map((key, i) => {
          const s = el("select", { class: "fund-pick", "aria-label": `${t.name} fund ${i + 1}` },
            el("option", { value: "" }, "— pick a fund —"),
            [...catalog.values()].sort((a, b) => a.label.localeCompare(b.label)).map((f) => {
              const o = owner.get(f.key);
              const taken = !!o && f.key !== key; // already in a subcategory (this one or another): can't count twice
              return el("option", { value: f.key, disabled: taken || null, class: taken ? "taken" : null }, fundText(f) + (taken ? ` (in ${o.name})` : ""));
            }));
          s.value = key;
          s.onchange = () => save((a) => {
            const tt = findT(a, t.id).t;
            if (key) { if (s.value) tt.funds[tt.funds.indexOf(key)] = s.value; else tt.funds = tt.funds.filter((k) => k !== key); }
            else if (s.value) { tt.funds.push(s.value); extraSlots[t.id] = Math.max(0, empty - 1); }
          });
          const rm = el("button", { class: "icon", "aria-label": `Remove ${t.name} fund ${i + 1}`, title: "Remove this fund (it goes back to Other)" }, "✕");
          rm.onclick = () => {
            if (key) save((a) => { const tt = findT(a, t.id).t; tt.funds = tt.funds.filter((k) => k !== key); });
            else { extraSlots[t.id] = Math.max(0, empty - 1); rerender(); }
          };
          const f = key ? catalog.get(key) : null;
          return el("div", { class: "fund-slot" }, s, key || slots.length > 1 ? rm : null,
            f && f.where.size ? el("span", { class: "muted fund-where" }, `held in ${[...f.where].join(", ")}`) : null);
        });
        const add = el("button", { class: "link-btn", "aria-label": `Add a fund to ${t.name}` }, "+ Add a fund");
        add.onclick = () => { extraSlots[t.id] = empty + 1; rerender(); };
        rows.push(settingsRow(`t:${t.id}`, g.id, color,
          el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Subcategory"),
            nameInput(t.name, "Subcategory name", `name:t:${t.id}`, (v) => save((a) => { findT(a, t.id).t.name = v; })),
            countBox(t.name, y.on, (on) => save((a) => { const tt = findT(a, t.id).t; if (on) delete tt.off; else tt.off = true; })),
            el("span", { class: "spacer" }),
            delButton(t.id, "subcategory", () => { openRow = null; save((a) => { const f = findT(a, t.id); f.g.types.splice(f.i, 1); fitStack(f.g.types); }); })),
          el("div", { class: "fund-list" }, el("span", { class: "set-label" }, "Funds"), pickers, add)));
      }
    }
  });

  // Other: every fund that isn't in a subcategory (no target, not draggable; its funds are only listed)
  {
    const o = m.other;
    rows.push(mainRow("other", { class: `dist-class other${o.on ? "" : " off"}`, style: `--c:${OTHER_COLOR}` }, [
      hit("other", "Other", el("span", { class: "dot" }), el("span", { class: "cat-name" }, "Other"),
        el("span", { class: "muted hint" }, `${o.funds.length} fund${o.funds.length === 1 ? "" : "s"} not in a subcategory`)),
      el("td", { class: "num hit" }, o.value ? dollars(o.value) : "—"),
      el("td", { class: "num hit" }, o.on && o.value ? `${pct(o.value).toFixed(1)}%` : ""),
      el("td", { class: "muted tgt other-note" }, o.funds.length ? "No target: put these funds in a subcategory" : ""),
      el("td", { class: "num tgt-val" }, "—"),
      (moveCells.__other = el("td", { class: "num move-cell" })),
      el("td", { class: "grip-cell" })]));
    if (openRow === "other") {
      const list = o.funds.map((k) => catalog.get(k)).sort((a, b) => b.cents - a.cents);
      rows.push(settingsRow("other", "", OTHER_COLOR,
        el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Other"),
          countBox("Other", o.on, (on) => save((a) => { if (on) delete a.otherOff; else a.otherOff = true; }))),
        el("div", { class: "fund-list" }, el("span", { class: "set-label" }, "Funds not in any subcategory"),
          list.length ? el("ul", { class: "other-funds" }, list.map((f) => el("li", {}, f.label, el("span", { class: "muted" }, ` · ${dollars(f.cents)} · ${[...f.where].join(", ")}`))))
            : el("span", { class: "muted" }, "None: every fund is in a subcategory."),
          list.length ? el("span", { class: "muted" }, "Add one to a subcategory (click its row) and it leaves this list.") : null)));
    }
  }

  // ---- Sell / buy, from one "Total to move" ----
  const amt = el("input", { class: "nw-input", inputmode: "decimal", value: moveAmount, placeholder: full.needed ? dollars(full.needed).replace("$", "") : "0", "aria-label": "Total to move" });
  const moveNote = el("span", { class: "muted" });
  const drawMoves = () => {
    const raw = moveAmount.trim();
    const cents = raw ? parseMoneyInput(raw) : null;
    if (raw && cents == null) { moveNote.textContent = "That isn't an amount."; moveNote.className = "bad"; return; }
    const p = rebalance(values, goals, cents);
    const paint = (td, v) => { if (!td) return; td.textContent = fmtMove(v); td.className = `num move-cell ${v > 0 ? "good" : v < 0 ? "bad" : "muted"}`; };
    for (const x of m.groups) {
      for (const y of x.types) paint(moveCells[y.t.id], y.on ? p.moves[y.t.id] : 0);
      paint(moveCells[`g:${x.g.id}`], x.types.reduce((a, y) => a + (y.on ? p.moves[y.t.id] : 0), 0));
    }
    paint(moveCells.__other, p.moves.__other || 0);
    moveNote.className = "muted";
    moveNote.textContent = !p.needed ? "Everything is on target."
      : cents == null ? `Blank = a full rebalance: ${dollars(p.needed)} moves.`
      : cents > p.needed ? `Only ${dollars(p.needed)} needs to move to reach the target; showing that.`
      : `${dollars(p.amount)} sold, ${dollars(p.amount)} bought, each in proportion to how far it is from its target.`;
  };
  amt.oninput = () => { moveAmount = amt.value; drawMoves(); };
  drawMoves();

  const addCat = el("button", { title: "Add a category (it starts at 5%; the others make room)" }, "+ Category");
  addCat.onclick = () => {
    const id = newId("g");
    openRow = `g:${id}`;
    focusAfter = `name:g:${id}`;
    save((a) => {
      const pcts = insertPct(a.groups.filter(isPct).map((g) => g.pct), a.groups.filter(isPct).length, STEP);
      a.groups.push({ id, name: "New category", mode: "pct", pct: 0, usd: null, types: [] });
      setPcts(a.groups, pcts);
    });
  };

  const head = el("tr", {}, el("th", { class: "c-name" }, "Category"), el("th", { class: "num" }, "Value"), el("th", { class: "num" }, "Now"),
    el("th", { class: "tgt", title: "A category's slider is its share of the total; a subcategory's is its share of its category. Each list adds up to 100%." }, "Target"),
    el("th", { class: "num" }, "Target $"), el("th", { class: "num" }, "Sell / buy"), el("th", {}));
  const colgroup = el("colgroup", {}, ["c-name", "c-val", "c-now", "c-tgt", "c-tgtv", "c-move", "c-grip"].map((c) => el("col", { class: c })));
  const tbody = el("tbody", {}, rows);
  const table = el("table", { class: "nw-table alloc" }, colgroup, el("thead", {}, head), tbody);
  wireDrag(tbody, save);

  body.append(el("div", { class: "card dist-card" },
    el("div", { class: "dist-top" },
      el("div", {}, el("div", { class: "dist-kicker" }, "Distributed"), el("div", { class: "nw-total" }, dollars(total))),
      el("div", { class: "move-box" }, el("span", { class: "dist-kicker" }, "Total to move"), el("span", { class: "money-in" }, "$", amt), moveNote),
      addCat),
    table,
    el("div", { class: "muted dist-help" }, "Click a row for its settings (Esc closes) · drag ⠿ to reorder; a subcategory can move to another category · % or $ per target")));

  body.append(fundHistoryCard(accts));
  layoutSpans(body);
  if (focusAfter) {
    const f = body.querySelector(`[data-focus="${focusAfter}"]`);
    focusAfter = null;
    if (f) { f.focus(); if (f.classList.contains("set-name")) f.select(); }
  }
}

/**
 * A subcategory's slider line is the edge between its band and the next one's, so it's drawn down through
 * the next row to that row's track (only when that row is right below: not across an open settings panel).
 */
function layoutSpans(body) {
  for (const th of body.querySelectorAll(".stk-thumb[data-next]")) {
    const next = body.querySelector(`.stk[data-id="${th.dataset.next}"]`);
    if (!next || th.closest("tr").nextElementSibling !== next.closest("tr")) continue;
    const a = th.parentElement.getBoundingClientRect(), b = next.getBoundingClientRect();
    if (b.bottom > a.top) { th.style.height = `${b.bottom - a.top + 6}px`; th.classList.add("span"); }
  }
}

/** A fund's name for lists and pickers. */
function fundLabel(p, accts) {
  if (p.key.startsWith("ACCOUNT:")) { const a = accts.get(p.accountId); return a ? `${accountLabel(a)}${a.last4 ? ` …${a.last4}` : ""}` : p.key.slice(8); }
  if (p.key === "CASH") return "Uninvested cash";
  return p.symbol && p.symbol !== p.name ? `${p.symbol} · ${p.name}` : p.name;
}

/**
 * Drag and drop of rows by their grip. A category lands before the category it's dropped on (or after it,
 * when dropped on one of its subcategories). A subcategory lands before / after the one it's dropped on, or
 * first in a category when dropped on that category's row.
 */
function wireDrag(tbody, save) {
  let mark = null;
  const clear = () => { mark?.classList.remove("drop-before", "drop-after"); mark = null; };
  const groupRows = (gid) => [...tbody.querySelectorAll(`tr[data-g="${gid}"]`)];
  /** Where the dragged row would land with the pointer over `tr`: { row, pos, place } or null. */
  const target = (tr, e) => {
    const key = tr?.dataset.row;
    if (!key || key === "other" || !dragging) return null;
    const r = tr.getBoundingClientRect();
    const upper = e.clientY < r.top + r.height / 2;
    const gid = tr.dataset.g;
    if (dragging.kind === "g") {
      if (gid === dragging.id) return null;
      return key === `g:${gid}` && upper ? { row: tr, pos: "before", place: { before: gid } } : { row: groupRows(gid).at(-1), pos: "after", place: { after: gid } };
    }
    if (key.startsWith("g:")) return { row: tr, pos: "after", place: { g: gid, first: true } };
    const tid = key.slice(2);
    if (tid === dragging.id) return null;
    const settings = tr.classList.contains("dist-settings");
    return { row: tr, pos: upper && !settings ? "before" : "after", place: { g: gid, t: tid, after: !upper || settings } };
  };
  tbody.addEventListener("pointerdown", (e) => {
    const h = e.target.closest?.("[data-drag]");
    if (h) h.closest("tr").draggable = true;
  });
  // a press on the grip that didn't become a drag: the row mustn't stay draggable (it would steal a slider drag)
  tbody.addEventListener("pointerup", () => { for (const tr of tbody.querySelectorAll("tr[draggable]")) tr.draggable = false; });
  tbody.addEventListener("dragstart", (e) => {
    const tr = e.target.closest?.("tr");
    const h = tr?.querySelector("[data-drag]");
    if (!h || !tr.draggable) return;
    const [kind, id] = h.dataset.drag.split(":");
    dragging = { kind, id };
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", id); } catch (_) {} }
    tr.classList.add("dragging");
  });
  tbody.addEventListener("dragover", (e) => {
    const t = target(e.target.closest?.("tr"), e);
    clear();
    if (!t) return;
    e.preventDefault();
    mark = t.row;
    mark.classList.add(t.pos === "before" ? "drop-before" : "drop-after");
  });
  tbody.addEventListener("dragleave", (e) => { if (!tbody.contains(e.relatedTarget)) clear(); });
  tbody.addEventListener("dragend", () => {
    clear();
    for (const tr of tbody.querySelectorAll("tr[draggable]")) { tr.draggable = false; tr.classList.remove("dragging"); }
    dragging = null;
  });
  tbody.addEventListener("drop", (e) => {
    const t = target(e.target.closest?.("tr"), e);
    clear();
    const drag = dragging;
    dragging = null;
    if (!t || !drag) return;
    e.preventDefault();
    save((a) => moveRow(a, drag, t.place));
  });
}

/**
 * Applies a drop to the allocation. A subcategory moved to another category comes in there at 5% (the
 * others make room, keeping their ratios), and the ones it left grow back to 100%, keeping theirs; both
 * in 5% steps.
 */
function moveRow(a, drag, place) {
  if (drag.kind === "g") {
    const [g] = a.groups.splice(a.groups.findIndex((x) => x.id === drag.id), 1);
    const j = a.groups.findIndex((x) => x.id === (place.before || place.after));
    a.groups.splice(place.before ? j : j + 1, 0, g);
    return;
  }
  const src = a.groups.find((g) => g.types.some((t) => t.id === drag.id));
  const [t] = src.types.splice(src.types.findIndex((x) => x.id === drag.id), 1);
  const dst = a.groups.find((g) => g.id === place.g);
  const at = place.first ? 0 : dst.types.findIndex((x) => x.id === place.t) + (place.after ? 1 : 0);
  if (src === dst) { dst.types.splice(at, 0, t); return; }
  fitStack(src.types);
  if (!isPct(t)) { dst.types.splice(at, 0, t); return; }
  const pcts = insertPct(dst.types.filter(isPct).map((x) => x.pct), dst.types.slice(0, at).filter(isPct).length, STEP);
  dst.types.splice(at, 0, t);
  setPcts(dst.types, pcts);
}

/** Every saved balance of every fund, per account, newest first (collapsed until opened). */
function fundHistoryCard(accts) {
  const name = (h) => (h.a ? accountLabel(h.a) : h.accountId);
  const hist = fundHistory(snaps).map((h) => ({ ...h, a: accts.get(h.accountId) })).sort((x, y) => name(x).localeCompare(name(y)));
  const MAX = 12;
  const width = Math.min(MAX, Math.max(1, ...hist.map((h) => h.dates.length)));
  const rows = [];
  for (const h of hist) {
    const dates = h.dates.slice(0, MAX);
    rows.push(el("tr", { class: "fh-acct" }, el("td", {}, `${name(h)}${h.a?.last4 ? ` …${h.a.last4}` : ""}`),
      Array.from({ length: width }, (_, i) => el("td", { class: "num" }, dates[i] ? fmtDate(dates[i]) : ""))));
    for (const f of h.funds) {
      rows.push(el("tr", {}, el("td", { class: "fh-fund" }, f.symbol && f.symbol !== f.name ? el("b", {}, `${f.symbol} `) : null, f.name),
        Array.from({ length: width }, (_, i) => el("td", { class: "num" }, dates[i] && f.values[dates[i]] != null ? dollars(f.values[dates[i]]) : ""))));
    }
  }
  const nFunds = hist.reduce((a, h) => a + h.funds.length, 0);
  const nSaves = hist.reduce((a, h) => a + h.dates.length, 0);
  const det = el("details", { class: "card funds", open: historyOpen || null },
    el("summary", {}, el("b", {}, `Fund history (${nFunds})`), el("span", { class: "muted" }, ` · every balance the extension saved, newest first (${nSaves} saves; one per account per day)`)),
    hist.length ? el("div", { class: "table-scroll" }, el("table", { class: "nw-table fund-history" }, el("tbody", {}, rows)))
      : el("div", { class: "muted" }, "Nothing saved yet: save balances from the extension."));
  det.addEventListener("toggle", () => { historyOpen = det.open; });
  return det;
}
