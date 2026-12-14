// The Net worth and Distribution tabs.
//   Net worth: total, a stacked area chart of every line over time (each point = the last known value of
//   every line on that day), and a table of lines → accounts with when each was fetched. Cash, home
//   (value − debt), silver and bitcoin (quantity × live price) are entered here.
//   Distribution: how today's net worth splits across the user's categories and the funds in each,
//   the long-term target (sliders), what to sell / buy to move toward it, where each type is held, and
//   every saved fund balance.
// Data: networth.json (edited here, saved through the outbox as a whole doc) + balances.json (from the
// extension). See extension/src/lib/networth.js.
import { el, fmtMoney, fmtDate } from "../extension/src/lib/ui.js";
import { parseMoneyInput } from "../extension/src/lib/splits.js";
import {
  emptyNetworth, snapshotsByAccount, effectiveLines, lineValue, series, putDated, asOf, priceOn, ASSETS, qtyKey,
  positions, balanceKey, cleanLink, accountLabel, defaultAlloc, upgradeAlloc, allocModel, rebalance, listPcts, fundHistory, FUND_NAMES,
} from "../extension/src/lib/networth.js";
import { stackedAreaChart } from "./lib/stack-chart.js";

let ctx = null;
let nw = emptyNetworth();
let snaps = new Map();
let live = { XAG: null, XAU: null, BTC: null };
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
  live = { XAG: p.XAG || null, XAU: p.XAU || null, BTC: p.BTC || null };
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

  /** An account's name cell: the name links to the account's page when you've added one; 🔗 adds / changes it. */
  const acctCell = (id, extra = null) => {
    const a = accts.get(id);
    const label = `${a ? accountLabel(a) : id}${a?.last4 ? ` …${a.last4}` : ""}`;
    const url = nw.links?.[id] || null;
    const nameEl = url
      ? el("a", { class: "nw-acct-name nw-acct-link", href: url, target: "_blank", rel: "noopener noreferrer", title: `Open ${url}` }, label)
      : el("span", { class: "nw-acct-name" }, label);
    const btn = el("button", { class: `icon nw-link-btn${url ? "" : " empty"}`, title: url ? "Change or remove this account's link" : "Add a link to this account's page", "aria-label": `Link for ${label}` }, "🔗");
    btn.onclick = () => {
      const inp = el("input", { class: "nw-input nw-link-input", value: url || "", placeholder: "https://… (empty removes it)", "aria-label": `Link for ${label}` });
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        const raw = inp.value.trim();
        const link = raw ? cleanLink(raw) : null;
        if (save && raw && !link) ctx.setStatus(`"${raw}" isn't a web address.`, "bad");
        else if (save && link !== url) {
          const next = structuredClone(nw);
          next.links = { ...(next.links || {}) };
          if (link) next.links[id] = link; else delete next.links[id];
          commit(next);
        }
        rerender();
      };
      inp.onkeydown = (e) => { if (e.key === "Enter") finish(true); else if (e.key === "Escape") { e.stopPropagation(); finish(false); } };
      inp.onblur = () => finish(true);
      btn.replaceWith(inp);
      inp.focus();
      inp.select();
    };
    return el("td", {}, nameEl, extra, btn);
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
          acctCell(id, a?.type === "credit_card" ? el("span", { class: "muted" }, " (owed)") : null),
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
      const k = qtyKey(l);
      const unit = l.asset ? ASSETS[l.asset].unit : "units";
      const q = asOf(nw.qty[k], d);
      const inp = el("input", { class: "nw-input", inputmode: "decimal", value: q ? String(q.qty) : "", placeholder: "0", "aria-label": `${l.asset ? ASSETS[l.asset].name : l.name} quantity` });
      inp.onchange = () => {
        const n = Number(inp.value.replace(/,/g, ""));
        if (!(n >= 0)) { ctx.setStatus(`"${inp.value}" isn't a quantity.`, "bad"); return; }
        const next = structuredClone(nw);
        next.qty[k] = putDated(next.qty[k], { date: d, qty: n });
        if (l.asset && live[l.asset] && n > 0) next.prices[k] = putDated(next.prices[k], { date: d, usd: live[l.asset].usd });
        commit(next);
        rerender();
      };
      inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); };
      const p = (l.asset && live[l.asset]?.usd) ?? priceOn(nw, k, d);
      rows.push(el("tr", { class: "nw-acct" }, el("td", { class: "muted" }, `Quantity (${unit})`),
        el("td", { class: "num" }, inp),
        el("td", { class: "muted", title: l.asset ? "Spot price from api.gold-api.com" : "A price you enter (on the Distribution tab, in the fund's settings)" },
          p != null ? `× ${usd(p)}/${unit}${l.asset ? (live[l.asset] ? " (live)" : " (last saved)") : " (entered)"}` : l.asset ? "price unavailable" : "no price entered yet"),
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
      rows.push(el("tr", { class: "nw-acct" }, acctCell(id),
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
// Categories, each a list of funds (nw.alloc v2; see networth.js). Clicking the left part of a row (name,
// value, now) opens its settings under it (one at a time; Esc closes). A fund's settings show what it is,
// where its value comes from ("How it's valued"), its saved values, its category, and Archive; a fund you
// enter yourself (cash, silver, bitcoin, "+ Custom fund") is edited there too, as a dollar amount or as a
// quantity × a price (a live one, or one you enter). A fund's category is the one it's in: the grip at the
// right end drags a row (a fund to another category, or into / out of Archived). There's no "Other": a held
// fund in no category counts as archived. Archived funds count nowhere and are hidden unless "Show archived"
// is on (they keep their history); the ones still holding money are shown in red.
// Targets: two columns, Target % and Target $. Click either to type it; the other is worked out from it and
// shown lighter (the one you typed is the target, mode "pct" | "usd"). A category's percent is of the
// total, a fund's of its category's target. When a category's funds are more than 1% off 100, every fund
// row in it shows their sum (% and $) in red; when the categories are, the sum shows above the header.
// (The stacked sliders that were here are in archive/distribution-sliders.)
let moveAmount = ""; // "Total to move" (kept while you click around)
let openRow = null; // "g:<id>" or "f:<fund key>": the one row whose settings are open
let historyOpen = false;
let focusAfter = null; // data-focus of the element to focus after the next render
let dragging = null; // { kind: "g" | "f", id, from: "archived" | null }
let armed = null; // id whose Delete was clicked once (a second click deletes)
let escClose = null; // closes the open settings (set by the latest render)
let escWired = false;
const ARCH_KEY = "fd:showArchived";
let showArchived = (() => { try { return localStorage.getItem(ARCH_KEY) === "1"; } catch (_) { return false; } })();

const CHEVRON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const GRIP = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g fill="currentColor"><circle cx="5.5" cy="3.5" r="1.4"/><circle cx="10.5" cy="3.5" r="1.4"/><circle cx="5.5" cy="8" r="1.4"/><circle cx="10.5" cy="8" r="1.4"/><circle cx="5.5" cy="12.5" r="1.4"/><circle cx="10.5" cy="12.5" r="1.4"/></g></svg>';
const icon = (cls, svg) => { const s = el("span", { class: cls }); s.innerHTML = svg; return s; };
// where the extension reads each institution's balances (shown under "How it's valued")
const INST_PAGE = {
  wellsfargo: "the Wells Fargo Account Summary or account page", ally: "Ally's Snapshot page (the Current column)", fidelity: "Fidelity's Positions page",
  guideline: "Guideline's Portfolio page", ascensus: "the Ascensus statement (dated by the statement)", bofahsa: "the BofA HSA Activity page (cash + investments)",
};
const ACCOUNT_KIND = { checking: "checking balance", savings: "savings balance", credit_card: "credit card balance (owed)", rewards: "rewards balance", brokerage: "brokerage cash" };
const PRICE_SOURCE = (asset) => `https://api.gold-api.com/price/${asset}`;
const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;

const newId = (p) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const isPct = (x) => x.mode !== "usd";
const idOf = (x) => x.id ?? x.key;
const levelList = (a, key) => (key === "groups" ? a.groups : a.groups.find((g) => `funds:${g.id}` === key)?.funds || []);
/** A percent for display: up to `dp` decimals, no trailing zeros. */
const fmtPct = (p, dp = 1) => `${Number(p.toFixed(dp))}%`;
const acctName = (a) => `${accountLabel(a)}${a.last4 ? ` …${a.last4}` : ""}`;
/** "FIDELITY 500 INDEX FUND" → "Fidelity 500 Index Fund" (names some pages shout). */
const nice = (s) => (s && s === s.toUpperCase() && /[A-Z]{3}/.test(s)
  ? s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Of|And|The|In|For)\b/g, (w) => w.toLowerCase())
  : s);

/**
 * Moves a fund (in a category, or archived) to a place in a category. place: { g, first } | { g, f: key,
 * after } | { g, end }. In another category a percent target starts at 0% (it was a share of the old one);
 * a fixed amount is kept. Nothing else changes: a list that no longer adds up to 100% is flagged.
 */
function moveFund(a, key, place) {
  const src = a.groups.find((g) => g.funds.some((f) => f.key === key));
  let f = { key, mode: "pct", pct: 0, usd: null };
  if (src) [f] = src.funds.splice(src.funds.findIndex((x) => x.key === key), 1);
  a.archived = (a.archived || []).filter((x) => x.key !== key);
  const dst = a.groups.find((g) => g.id === place.g);
  const at = place.first ? 0 : place.end ? dst.funds.length : dst.funds.findIndex((x) => x.key === place.f) + (place.after ? 1 : 0);
  if (src !== dst && isPct(f)) f.pct = 0;
  dst.funds.splice(at, 0, f);
}
/** Archives a fund: out of its category (remembered, for Unarchive), counted nowhere. */
function archiveFund(a, key) {
  const src = a.groups.find((g) => g.funds.some((f) => f.key === key));
  if (src) src.funds = src.funds.filter((f) => f.key !== key);
  a.archived = [...(a.archived || []).filter((x) => x.key !== key), { key, group: src?.id || null }];
}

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
  const pos = positions(L, nw, snaps, d, accts).filter((p) => p.cents);
  // a line you enter yourself is a fund even before it has a value (e.g. a new custom fund)
  for (const l of L) {
    if (l.kind !== "accounts" && !pos.some((p) => p.lineId === l.id)) {
      pos.push({ lineId: l.id, key: `LINE:${l.id}`, name: l.name, symbol: null, sub: l.kind === "home" ? "home" : l.kind === "qty" && l.asset ? (l.asset === "BTC" ? "crypto" : "metals") : "cash", cents: 0, src: l.kind });
    }
  }
  const alloc = upgradeAlloc(nw.alloc || defaultAlloc(nw, pos), pos, L);
  const m = allocModel(alloc, pos);
  const total = m.total;
  const pct = (c) => (total ? (c / total) * 100 : 0);
  const hist = fundHistory(snaps);
  const lineOf = (key) => (key.startsWith("LINE:") ? L.find((l) => l.id === key.slice(5)) : null);

  /** Saves a change to the categories / funds / targets (the first one also saves the converted setup). */
  const save = (fn) => {
    const next = structuredClone(nw);
    next.alloc = structuredClone(alloc);
    fn(next.alloc, next);
    commit(next);
    rerender();
  };
  /** Same, for changes that also touch the net worth lines (automatic lines are saved as real ones). */
  const saveLines = (fn) => {
    const next = editable();
    next.alloc = structuredClone(alloc);
    fn(next.alloc, next);
    commit(next);
    rerender();
  };

  // ---- every fund: what it is (ticker / name) and where today's value comes from ----
  const info = new Map(); // key → { symbol, name, cents, pos: [] }
  const infoOf = (key) => {
    if (!info.has(key)) info.set(key, { key, symbol: null, name: null, cents: 0, pos: [] });
    return info.get(key);
  };
  for (const p of pos) {
    const f = infoOf(p.key);
    f.cents += p.cents;
    f.pos.push(p);
    if (p.src === "holding") { f.symbol ||= p.symbol; f.name ||= p.name; }
  }
  for (const h of hist) for (const r of h.funds) if (r.key !== "BALANCE") { const f = infoOf(r.key); f.symbol ||= r.symbol; f.name ||= r.name; }
  /** { main, sub }: the ticker (or name) and a lighter description. */
  const labelOf = (key, own = true) => {
    const desc = own ? alloc.desc?.[key] : null;
    const l = lineOf(key);
    if (key.startsWith("LINE:")) return { main: l?.name || key.slice(5), sub: desc || lineSub(l) };
    if (key.startsWith("ACCOUNT:")) { const a = accts.get(key.slice(8)); return { main: a ? acctName(a) : key.slice(8), sub: desc || ACCOUNT_KIND[a?.type] || "account balance" }; }
    if (key === "CASH") return { main: "Cash", sub: desc || "money market and cash not in a fund" };
    const f = info.get(key);
    const sym = f?.symbol || (TICKER.test(key) ? key : null);
    if (sym && TICKER.test(sym)) return { main: sym, sub: desc || (f?.name && f.name.toUpperCase() !== sym ? nice(f.name) : FUND_NAMES[sym] || "") };
    return { main: nice(f?.name || key), sub: desc || "" };
  };
  /** A qty line's price today: live for a linked asset, else the last saved / entered one. */
  const priceNow = (l) => (l.asset && live[l.asset]?.usd) ?? priceOn(nw, qtyKey(l), d);
  const lineSub = (l) => {
    if (!l) return "no longer on the Net worth tab";
    if (l.kind === "manual") return "you enter the amount";
    if (l.kind === "home") return "home value − debt";
    if (l.kind === "qty") {
      const q = asOf(nw.qty[qtyKey(l)], d)?.qty;
      const p = priceNow(l);
      const unit = l.asset ? ` ${ASSETS[l.asset].unit}` : "";
      return q != null && p != null ? `${q}${unit} × ${usd(p)}` : l.asset ? `quantity × ${ASSETS[l.asset].name.toLowerCase()} price` : "quantity × a price you enter";
    }
    return "";
  };
  const nameCell = (key, extra) => { const lb = labelOf(key); return [el("span", { class: "f-main" }, lb.main), lb.sub ? el("span", { class: "f-sub", title: lb.sub }, lb.sub) : null, extra]; };

  // ---- what to sell / buy: per fund that counts ----
  const values = {}, goals = {};
  for (const x of m.groups) for (const y of x.funds) if (y.on) { values[y.f.key] = y.value; goals[y.f.key] = y.target; }
  const full = rebalance(values, goals);

  // ---- targets: Target % and Target $, either one typed, the other worked out (lighter) ----
  /** A target you click to edit: plain text until clicked; Enter / leaving saves, Esc cancels. */
  const clickEdit = ({ label, focusKey, text, raw, dep, title, parse, bad, onSave }) => {
    const show = el("span", { class: `tgt-edit${dep ? " dep" : ""}`, tabindex: "0", role: "button", "aria-label": label, "data-focus": focusKey, title }, text);
    const open = () => {
      const input = el("input", { class: "tgt-input", inputmode: "decimal", value: raw, "aria-label": label });
      let done = false;
      const finish = (keep) => {
        if (done) return;
        done = true;
        const t = input.value.trim();
        if (keep && t !== raw && t !== "") {
          const v = parse(t);
          if (v == null) ctx.setStatus(`"${t}" isn't ${bad}.`, "bad");
          else { focusAfter = focusKey; onSave(v); return; }
        }
        input.replaceWith(show);
        if (keep !== null) show.focus();
      };
      input.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      };
      input.onblur = () => finish(true);
      show.replaceWith(input);
      input.focus();
      input.select();
    };
    show.addEventListener("click", open);
    show.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " " || e.key === "F2") { e.preventDefault(); open(); } });
    return show;
  };
  const parsePct = (t) => { const n = Number(t.replace(/[%\s,]/g, "")); return Number.isFinite(n) && n >= 0 && n <= 1000 ? n : null; };
  const parseUsd = (t) => { const c = parseMoneyInput(t); return c != null && c >= 0 ? c : null; };
  /** A list's sum in red, under each of its targets, when its percents are more than 1% off 100. */
  const sumNote = (text) => el("div", { class: "sum-off", title: "This category's funds add up to this, not 100% of its target" }, text);
  /**
   * The two target cells of one row. key: the list ("groups" or "funds:<id>"); item: the category / fund;
   * target: its target in cents; share: its percent of the list's base (null if it doesn't count);
   * on: whether it counts; note: { pct, cents }, the list's sums, when they're more than 1% off 100.
   */
  const targetCells = (key, item, name, target, share, on, note) => {
    const usdMode = item.mode === "usd";
    const find = (a) => levelList(a, key).find((x) => idOf(x) === idOf(item));
    const pctText = usdMode ? (on && share != null ? fmtPct(share) : "—") : fmtPct(item.pct || 0, 2);
    const usdText = usdMode ? dollars(item.usd || 0) : on ? dollars(target) : "—";
    const pctCell = el("td", { class: "num c-tgtp" }, clickEdit({
      label: `${name} target %`, focusKey: `pct:${key}:${idOf(item)}`, text: pctText, dep: usdMode,
      raw: usdMode ? (share != null ? String(Number(share.toFixed(2))) : "") : String(item.pct || 0),
      title: usdMode ? "Worked out from the dollar target; click to set a percent instead" : key === "groups" ? "Percent of the total; click to change" : "Percent of its category's target; click to change",
      parse: parsePct, bad: "a percent",
      onSave: (v) => save((a) => { const it = find(a); it.mode = "pct"; it.pct = v; it.usd = null; }),
    }), note ? sumNote(fmtPct(note.pct)) : null);
    const usdCell = el("td", { class: "num c-tgtv" }, clickEdit({
      label: `${name} target $`, focusKey: `usd:${key}:${idOf(item)}`, text: usdText, dep: !usdMode,
      raw: usdMode ? String((item.usd || 0) / 100) : on ? String(Math.round(target / 100)) : "",
      title: usdMode ? "A fixed amount; click to change" : "Worked out from the percent; click to set a fixed amount instead",
      parse: parseUsd, bad: "an amount",
      onSave: (c) => save((a) => { const it = find(a); it.mode = "usd"; it.usd = c; }),
    }), note ? sumNote(dollars(note.cents)) : null);
    return [pctCell, usdCell];
  };
  // each list's percents (fixed amounts as the percent they come to): flagged when more than 1% off 100
  const off100 = (sum) => Math.abs(sum - 100) > 1;
  const catPcts = listPcts(m.groups.map((x) => x.g), total);
  const catCents = m.groups.reduce((a, x) => a + x.target, 0);

  const moveCells = {}; // fund key or "g:<id>" → td
  const fmtMove = (v) => (v ? `${v > 0 ? "Buy" : "Sell"} ${dollars(Math.abs(v))}` : "—");
  const NCOLS = 7;

  // ---- row building blocks ----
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
  const textInput = (value, label, focusKey, onSave, placeholder) => {
    const i = el("input", { class: "set-name", value, "aria-label": label, "data-focus": focusKey, placeholder: placeholder || null });
    i.onchange = () => { const v = i.value.trim(); if (v !== value) onSave(v); };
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
  const moneyBox = (cents, label, onSave) => {
    const i = el("input", { class: "nw-input", inputmode: "decimal", value: cents != null ? (cents / 100).toFixed(2) : "", placeholder: "0.00", "aria-label": label });
    i.onchange = () => { const c = parseMoneyInput(i.value); if (c == null) { ctx.setStatus(`"${i.value}" isn't an amount.`, "bad"); return; } onSave(c); };
    i.onkeydown = (e) => { if (e.key === "Enter") i.blur(); };
    return i;
  };
  const settingsRow = (rowKey, attrs, color, ...content) => el("tr", { class: "dist-settings", "data-row": rowKey, ...attrs }, el("td", { colspan: String(NCOLS) }, el("div", { class: "set-box", style: `--c:${color}` }, content)));
  const section = (title, ...content) => el("div", { class: "set-sec" }, el("div", { class: "set-label" }, title), content);

  /** "How it's valued": where today's number comes from, one line per source. */
  const howValued = (key) => {
    const l = lineOf(key);
    const out = [];
    if (l?.kind === "manual") {
      const e = asOf(nw.manual[l.id], d);
      out.push(`You enter the amount, here or on the Net worth tab${e ? ` (last entered ${fmtDate(e.date)})` : ""}. Each change is kept with its date.`);
    } else if (l?.kind === "home") {
      const h = asOf(nw.home, d);
      out.push(h ? `Home value ${dollars(h.valueCents)} − debt ${dollars(h.debtCents)} = ${dollars(h.valueCents - h.debtCents)}, entered ${fmtDate(h.date)} (here or on the Net worth tab).` : "Home value − debt: enter them below.");
    } else if (l?.kind === "qty") {
      const k = qtyKey(l);
      const q = asOf(nw.qty[k], d);
      const p = priceNow(l);
      const unit = l.asset ? ASSETS[l.asset].unit : "each";
      const per = l.asset ? `per ${unit}` : "each";
      out.push(q && p != null ? `${q.qty}${l.asset ? ` ${unit}` : ""} (entered ${fmtDate(q.date)}) × ${usd(p)} ${per} = ${dollars(Math.round(q.qty * p * 100))}.` : "Quantity × price: enter them above.");
      if (l.asset) {
        out.push(el("span", {}, `Price: the ${ASSETS[l.asset].name.toLowerCase()} spot price (${live[l.asset] ? "live" : "last saved"}) from `,
          el("a", { href: PRICE_SOURCE(l.asset), target: "_blank", rel: "noopener" }, PRICE_SOURCE(l.asset).replace("https://", "")),
          ", fetched each time this page opens and saved once a day while you hold any. A different source needs a code change."));
      } else {
        const e = asOf(nw.prices[k], d);
        out.push(`Price: entered by you${e ? ` (last on ${fmtDate(e.date)})` : ""}; each change is kept with its date. It isn't linked to a price source: to look it up automatically, ask Claude to link it (a code change), and how it's looked up will show here.`);
      }
    }
    for (const p of info.get(key)?.pos || []) {
      if (!p.accountId) continue;
      const a = accts.get(p.accountId);
      const where = a ? acctName(a) : p.accountId;
      const page = INST_PAGE[a?.institution] || "the account's page";
      if (p.src === "holding") out.push(`${where}: ${dollars(p.cents)}, read by the extension from ${page}; saved ${fmtDate(p.date)}.`);
      else if (p.src === "uninvested") out.push(`${where}: ${dollars(p.cents)} = the account's balance minus its funds (cash not in a fund); saved ${fmtDate(p.date)}.`);
      else if (p.src === "balance") out.push(`${where}: the account's balance, ${dollars(p.cents)}, read by the extension from ${page}; saved ${fmtDate(p.date)}.${a?.type === "credit_card" ? " A card's balance is owed, so it counts as negative." : a?.type === "rewards" && key !== `ACCOUNT:${p.accountId}` ? " Rewards count as cash in the checking account on their net worth line." : ""}`);
    }
    if (!out.length) {
      const seen = savedValues(key)[0];
      out.push(seen ? `Not held now: no saved balance has it since ${fmtDate(seen.date)}. Archive it to hide it and keep its history.` : "Not held now: no saved balance has it.");
    }
    return out;
  };
  /** Saved values of a fund, newest first: [{ date, where, cents }]. */
  const savedValues = (key) => {
    const out = [];
    const l = lineOf(key);
    if (l?.kind === "manual") for (const e of nw.manual[l.id] || []) out.push({ date: e.date, where: "entered", cents: e.cents });
    else if (l?.kind === "home") for (const e of nw.home) out.push({ date: e.date, where: "entered", cents: e.valueCents - e.debtCents });
    else if (l?.kind === "qty") {
      const k = qtyKey(l);
      const dates = [...new Set([...(nw.qty[k] || []).map((e) => e.date), ...(nw.prices[k] || []).map((e) => e.date)])].filter((x) => x <= d).sort();
      for (const dt of dates) { const q = asOf(nw.qty[k], dt); const p = priceOn(nw, k, dt); if (q && p != null) out.push({ date: dt, where: `${q.qty} × ${usd(p)}`, cents: Math.round(q.qty * p * 100) }); }
    } else {
      for (const h of hist) {
        const a = accts.get(h.accountId);
        for (const r of h.funds) {
          const k = r.key === "BALANCE" ? balanceKey(h.accountId, L, accts) : r.key;
          if (k !== key) continue;
          for (const [dt, c] of Object.entries(r.values)) out.push({ date: dt, where: a ? acctName(a) : h.accountId, cents: c });
        }
      }
    }
    return out.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  };

  /** A fund's settings. where: { gid } (in a category) or "archived". */
  const fundPanel = (key, where, color, attrs) => {
    const l = lineOf(key);
    const lb = labelOf(key);
    const archivedHere = where === "archived";
    const gid = where?.gid || null;
    const archive = el("button", {}, archivedHere ? "Unarchive" : "Archive");
    const was = (alloc.archived || []).find((x) => x.key === key)?.group;
    const back = alloc.groups.find((g) => g.id === was) || alloc.groups[0];
    archive.title = archivedHere ? (back ? `Back into ${back.name}${back.id === was ? "" : " (drag it to another category after)"}` : "Add a category first") : "Hide it and leave it out of every category and total; its history is kept";
    if (archivedHere && !back) archive.disabled = true;
    archive.onclick = () => {
      openRow = null;
      save((a) => { if (archivedHere) moveFund(a, key, { g: back.id, end: true }); else archiveFund(a, key); });
    };
    const head = el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Fund"),
      el("span", { class: "f-title" }, el("span", { class: "f-main" }, lb.main), lb.sub ? el("span", { class: "f-sub" }, lb.sub) : null),
      el("span", { class: "spacer" }), archive);
    const ident = el("div", { class: "set-line" });
    if (l && l.kind !== "home") {
      ident.append(el("span", { class: "set-label" }, "Name"),
        textInput(l.name, "Fund name", `name:f:${key}`, (v) => { if (!v) return rerender(); saveLines((a, next) => { next.lines.find((x) => x.id === l.id).name = v; }); }));
    } else if (!l) {
      const def = labelOf(key, false).sub;
      ident.append(el("span", { class: "set-label" }, "Description"),
        textInput(alloc.desc?.[key] || "", `${lb.main} description`, `desc:${key}`, (v) => save((a) => { a.desc ||= {}; if (v) a.desc[key] = v; else delete a.desc[key]; }), def || "a short description"));
    }
    if (gid) {
      const f = alloc.groups.find((g) => g.id === gid).funds.find((x) => x.key === key);
      ident.append(countBox(lb.main, !f.off, (on) => save((a) => { const ff = a.groups.find((g) => g.id === gid).funds.find((x) => x.key === key); if (on) delete ff.off; else ff.off = true; })));
    }
    // a fund you enter: a dollar amount, or a quantity × a price (a live spot price, or one you enter)
    let entry = null;
    if (l && (l.kind === "manual" || l.kind === "qty")) {
      const asDollars = el("button", { class: `kind wide${l.kind === "manual" ? " on" : ""}`, "aria-pressed": String(l.kind === "manual") }, "$ amount");
      const asQty = el("button", { class: `kind wide${l.kind === "qty" ? " on" : ""}`, "aria-pressed": String(l.kind === "qty") }, "Quantity × price");
      asDollars.onclick = () => { if (l.kind === "manual") return; saveLines((a, next) => {
        const ln = next.lines.find((x) => x.id === l.id);
        const v = info.get(key)?.cents;
        ln.kind = "manual"; delete ln.asset;
        if (v) next.manual[l.id] = putDated(next.manual[l.id], { date: d, cents: v }); // carries on from today's value
      }); };
      // to a quantity: 1 × today's value, priced by you (so the value carries on)
      asQty.onclick = () => { if (l.kind === "qty") return; saveLines((a, next) => {
        const ln = next.lines.find((x) => x.id === l.id);
        const v = info.get(key)?.cents;
        ln.kind = "qty"; delete ln.asset;
        if (v) { next.qty[l.id] = putDated(next.qty[l.id], { date: d, qty: 1 }); next.prices[l.id] = putDated(next.prices[l.id], { date: d, usd: v / 100 }); }
      }); };
      const parts = [el("span", { class: "set-label" }, "Enter as"), el("span", { class: "kinds" }, asDollars, asQty)];
      if (l.kind === "manual") {
        parts.push(el("span", { class: "money-in" }, "$", moneyBox(asOf(nw.manual[l.id], d)?.cents ?? null, `${l.name} amount`, (c) => { const next = structuredClone(nw); next.manual[l.id] = putDated(next.manual[l.id], { date: d, cents: c }); commit(next); rerender(); })));
        entry = el("div", { class: "set-line" }, parts);
      } else {
        const k = qtyKey(l);
        const unit = l.asset ? ASSETS[l.asset].unit : "";
        const q = asOf(nw.qty[k], d);
        const qi = el("input", { class: "nw-input", inputmode: "decimal", value: q ? String(q.qty) : "", placeholder: "0", "aria-label": `${l.name} quantity` });
        qi.onchange = () => {
          const n = Number(qi.value.replace(/,/g, ""));
          if (!(n >= 0)) { ctx.setStatus(`"${qi.value}" isn't a quantity.`, "bad"); return; }
          const next = structuredClone(nw);
          next.qty[k] = putDated(next.qty[k], { date: d, qty: n });
          if (l.asset && live[l.asset] && n > 0) next.prices[k] = putDated(next.prices[k], { date: d, usd: live[l.asset].usd });
          commit(next);
          rerender();
        };
        qi.onkeydown = (e) => { if (e.key === "Enter") qi.blur(); };
        parts.push(qi, unit ? el("span", { class: "muted" }, unit) : null);
        // the price: entered by you, or a live spot price (one fund per asset)
        const free = Object.keys(ASSETS).filter((s) => s === l.asset || !L.some((x) => x.kind === "qty" && x.asset === s));
        const src = el("select", { "aria-label": `${l.name} price source` }, el("option", { value: "" }, "price you enter"), free.map((s) => el("option", { value: s }, `${ASSETS[s].name} spot price (${s})`)));
        src.value = l.asset || "";
        src.onchange = () => saveLines((a, next) => {
          const ln = next.lines.find((x) => x.id === l.id);
          const from = qtyKey(ln), to = src.value || ln.id;
          const p = priceNow(l);
          // the quantity carries on, unless the new source already has its own (e.g. back to silver: its ounces)
          const q = asOf(next.qty[from], d)?.qty;
          if (from !== to && !(next.qty[to] || []).length && q != null) next.qty[to] = putDated([], { date: d, qty: q });
          if (src.value) ln.asset = src.value;
          else { delete ln.asset; if (p != null) next.prices[ln.id] = putDated(next.prices[ln.id], { date: d, usd: p }); } // carries on at today's price
        });
        const line2 = [el("span", { class: "set-label" }, "Price"), src];
        if (l.asset) line2.push(el("span", { class: "muted" }, (() => { const p = priceNow(l); return p != null ? `${usd(p)}/${unit}${live[l.asset] ? " (live)" : " (last saved)"}` : "price unavailable"; })()));
        else {
          const cur = asOf(nw.prices[k], d) || (nw.prices[k] || [])[0];
          const pi = el("input", { class: "nw-input", inputmode: "decimal", value: cur ? String(cur.usd) : "", placeholder: "0.00", "aria-label": `${l.name} price` });
          pi.onchange = () => {
            const v = Number(pi.value.replace(/[$,\s]/g, ""));
            if (!(v >= 0)) { ctx.setStatus(`"${pi.value}" isn't a price.`, "bad"); return; }
            const next = structuredClone(nw);
            next.prices[k] = putDated(next.prices[k], { date: d, usd: v });
            commit(next);
            rerender();
          };
          pi.onkeydown = (e) => { if (e.key === "Enter") pi.blur(); };
          line2.push(el("span", { class: "money-in" }, "$", pi), el("span", { class: "muted" }, "each"));
        }
        entry = [el("div", { class: "set-line" }, parts), el("div", { class: "set-line" }, line2)];
      }
    } else if (l?.kind === "home") {
      const h = asOf(nw.home, d);
      const put = (patch) => { const next = structuredClone(nw); const cur = asOf(next.home, d) || { valueCents: 0, debtCents: 0 }; next.home = putDated(next.home, { date: d, valueCents: cur.valueCents, debtCents: cur.debtCents, ...patch }); commit(next); rerender(); };
      entry = el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Home value"), el("span", { class: "money-in" }, "$", moneyBox(h?.valueCents ?? null, "Home value", (c) => put({ valueCents: c }))),
        el("span", { class: "set-label" }, "Debt on it"), el("span", { class: "money-in" }, "$", moneyBox(h?.debtCents ?? null, "Home debt", (c) => put({ debtCents: c }))));
    }
    const saved = savedValues(key);
    return settingsRow(`f:${key}`, attrs, color, head, ident.childNodes.length ? ident : null, ...[entry].flat(),
      section("How it's valued", el("ul", { class: "how" }, howValued(key).map((t) => el("li", {}, t)))),
      saved.length ? section(`Saved values (${saved.length})`, el("table", { class: "mini-hist" }, el("tbody", {}, saved.slice(0, 8).map((v) =>
        el("tr", {}, el("td", {}, fmtDate(v.date)), el("td", { class: "muted" }, v.where), el("td", { class: "num" }, dollars(v.cents))))))) : null);
  };

  // ---- categories and their funds ----
  m.groups.forEach((x, gi) => {
    const g = x.g;
    const color = SERIES_COLORS[gi % SERIES_COLORS.length];
    rows.push(mainRow(`g:${g.id}`, { class: `dist-class${x.on ? "" : " off"}`, "data-g": g.id, style: `--c:${color}` }, [
      hit(`g:${g.id}`, g.name, el("span", { class: "dot" }), el("span", { class: "cat-name", title: g.name }, g.name),
        g.funds.length ? null : el("span", { class: "muted hint" }, "no funds yet: drag some here")),
      el("td", { class: "num hit" }, dollars(x.value)),
      el("td", { class: "num hit" }, x.on ? `${pct(x.value).toFixed(1)}%` : "—"),
      ...targetCells("groups", g, g.name, x.target, catPcts.pcts[gi], true, null),
      (moveCells[`g:${g.id}`] = el("td", { class: "num move-cell", title: "Net for this category" })),
      grip("g", g.id, g.name)]));
    if (openRow === `g:${g.id}`) {
      const addFund = el("button", { title: "A fund you enter yourself: a dollar amount, or a quantity × a price (it also counts on the Net worth tab)" }, "+ Custom fund");
      addFund.onclick = () => {
        let n = 1;
        while (L.some((l) => l.id === `manual-${n}`)) n++;
        const id = `manual-${n}`;
        openRow = `f:LINE:${id}`;
        focusAfter = `name:f:LINE:${id}`;
        saveLines((a, next) => {
          const at = next.lines.findIndex((l) => l.kind === "home" || l.kind === "qty");
          next.lines.splice(at < 0 ? next.lines.length : at, 0, { id, name: "New fund", kind: "manual" });
          a.groups.find((y) => y.id === g.id).funds.push({ key: `LINE:${id}`, mode: "pct", pct: 0, usd: null });
        });
      };
      rows.push(settingsRow(`g:${g.id}`, { "data-g": g.id }, color,
        el("div", { class: "set-line" }, el("span", { class: "set-label" }, "Category"),
          textInput(g.name, "Category name", `name:g:${g.id}`, (v) => { if (!v) return rerender(); save((a) => { a.groups.find((y) => y.id === g.id).name = v; }); }),
          el("span", { class: "spacer" }), addFund,
          delButton(g.id, "category", () => { openRow = null; save((a) => { const gone = a.groups.find((y) => y.id === g.id); a.groups = a.groups.filter((y) => y.id !== g.id); for (const f of gone.funds) archiveFund(a, f.key); }); })),
        el("div", { class: "muted set-note" }, g.funds.length ? "Deleting it archives its funds." : "Drag funds here by their grip (⠿), from another category or from Archived.")));
    }
    const fp = listPcts(x.funds.map((y) => y.f), x.target, x.funds.map((y) => y.on));
    const fundNote = x.funds.some((y) => y.on) && off100(fp.sum) ? { pct: fp.sum, cents: x.funds.reduce((a, y) => a + y.target, 0) } : null;
    x.funds.forEach((y, fi) => {
      const f = y.f;
      const lb = labelOf(f.key);
      const held = info.get(f.key)?.pos.length;
      rows.push(mainRow(`f:${f.key}`, { class: `dist-sub${y.on ? "" : " off"}${y.value || y.target ? "" : " empty"}`, "data-g": g.id, style: `--c:${color}` }, [
        hit(`f:${f.key}`, lb.main, ...nameCell(f.key, !y.on ? el("span", { class: "muted hint" }, "left out") : !held ? el("span", { class: "muted hint" }, "not held now") : null)),
        el("td", { class: "num hit" }, y.value ? dollars(y.value) : "—"),
        el("td", { class: "num hit" }, y.on && y.value ? `${pct(y.value).toFixed(1)}%` : ""),
        ...targetCells(`funds:${g.id}`, f, lb.main, y.target, fp.pcts[fi], y.on, fundNote),
        (moveCells[f.key] = el("td", { class: "num move-cell" })),
        grip("f", f.key, lb.main)]));
      if (openRow === `f:${f.key}`) rows.push(fundPanel(f.key, { gid: g.id }, color, { "data-g": g.id }));
    });
  });

  // ---- Archived (only when shown): explicitly archived funds and held funds in no category ----
  if (showArchived) {
    rows.push(el("tr", { class: "dist-class archived-head", "data-row": "archived", "data-archived": "1", style: `--c:${OTHER_COLOR}` },
      el("td", { class: "c-name" }, el("div", { class: "nm" }, el("span", { class: "dot" }), el("span", { class: "cat-name" }, "Archived"), el("span", { class: "muted hint" }, m.archived.length ? "not counted anywhere · drag a fund here to archive it" : "nothing archived · drag a fund here to archive it"))),
      el("td", { class: "num" }, ""), el("td", {}), el("td", { class: "c-tgtp" }), el("td", {}), el("td", {}), el("td", {})));
    for (const x of m.archived) {
      const lb = labelOf(x.key);
      rows.push(mainRow(`f:${x.key}`, { class: "dist-sub archived", "data-archived": "1", style: `--c:${OTHER_COLOR}` }, [
        hit(`f:${x.key}`, lb.main, ...nameCell(x.key, x.implicit ? el("span", { class: "muted hint" }, "new: in no category") : null)),
        el("td", { class: "num hit" }, x.value ? el("span", { class: "stray-bal", title: "Still holds money, but archived funds aren't counted" }, dollars(x.value)) : "—"),
        el("td", { class: "num hit" }, ""),
        el("td", { class: "c-tgtp" }), el("td", {}), el("td", {}), grip("f", x.key, lb.main)]));
      if (openRow === `f:${x.key}`) rows.push(fundPanel(x.key, "archived", OTHER_COLOR, { "data-archived": "1" }));
    }
  }

  // ---- Sell / buy, from one "Total to move" ----
  const amt = el("input", { class: "nw-input", inputmode: "decimal", value: moveAmount, placeholder: full.needed ? dollars(full.needed).replace("$", "") : "0", "aria-label": "Total to move" });
  const moveNote = el("span", { class: "move-note muted" });
  const drawMoves = () => {
    const raw = moveAmount.trim();
    const cents = raw ? parseMoneyInput(raw) : null;
    if (raw && cents == null) { moveNote.textContent = "That isn't an amount."; moveNote.className = "move-note bad"; return; }
    const p = rebalance(values, goals, cents);
    const paint = (td, v) => { if (!td) return; td.textContent = fmtMove(v); td.className = `num move-cell ${v > 0 ? "good" : v < 0 ? "bad" : "muted"}`; };
    for (const x of m.groups) {
      for (const y of x.funds) paint(moveCells[y.f.key], y.on ? p.moves[y.f.key] : 0);
      paint(moveCells[`g:${x.g.id}`], x.funds.reduce((a, y) => a + (y.on ? p.moves[y.f.key] : 0), 0));
    }
    moveNote.className = "move-note muted";
    moveNote.textContent = !p.needed ? "Everything is on target."
      : cents == null ? `Blank = a full rebalance: ${dollars(p.needed)} moves.`
      : cents > p.needed ? `Only ${dollars(p.needed)} needs to move to reach the target; showing that.`
      : `${dollars(p.amount)} sold, ${dollars(p.amount)} bought, each in proportion to how far it is from its target.`;
  };
  amt.oninput = () => { moveAmount = amt.value; drawMoves(); };
  drawMoves();

  const addCat = el("button", { title: "Add a category (it starts at 0%)" }, "+ Category");
  addCat.onclick = () => {
    const id = newId("g");
    openRow = `g:${id}`;
    focusAfter = `name:g:${id}`;
    save((a) => { a.groups.push({ id, name: "New category", mode: "pct", pct: 0, usd: null, funds: [] }); });
  };
  const catNote = m.groups.length && off100(catPcts.sum)
    ? el("tr", { class: "cat-sum" }, el("th", {}), el("th", {}), el("th", {}),
      el("th", { class: "num c-tgtp", title: "The categories' targets add up to this, not 100% of the total" }, el("span", { class: "sum-off" }, fmtPct(catPcts.sum))),
      el("th", { class: "num", title: "The categories' targets add up to this, not the total" }, el("span", { class: "sum-off" }, dollars(catCents))), el("th", {}), el("th", {}))
    : null;
  const head = el("tr", {}, el("th", { class: "c-name" }, "Category / fund"), el("th", { class: "num" }, "Value"), el("th", { class: "num" }, "Now"),
    el("th", { class: "num c-tgtp", title: "A category's percent is of the total; a fund's is of its category's target. Each list should add up to 100%." }, "Target %"),
    el("th", { class: "num", title: "Click a target to change it; the other column follows (lighter)" }, "Target $"), el("th", { class: "num" }, "Sell / buy"), el("th", {}));
  const colgroup = el("colgroup", {}, ["c-name", "c-val", "c-now", "c-tgtp", "c-tgtv", "c-move", "c-grip"].map((c) => el("col", { class: c })));
  const tbody = el("tbody", {}, rows);
  const table = el("table", { class: "nw-table alloc" }, colgroup, el("thead", {}, catNote, head), tbody);
  wireDrag(tbody, save);

  const nArch = m.archived.length;
  const stray = m.archived.filter((x) => x.value);
  const archBtn = nArch || showArchived ? el("button", { class: "link-btn" }, showArchived ? "Hide archived" : `Show archived (${nArch})`) : null;
  const strayNote = stray.length ? el("span", { class: "stray-note", title: stray.map((x) => `${labelOf(x.key).main}: ${dollars(x.value)}`).join("\n") },
    `${stray.length} archived fund${stray.length === 1 ? " holds" : "s hold"} ${dollars(stray.reduce((a, x) => a + x.value, 0))} that isn't counted`) : null;
  if (archBtn) archBtn.onclick = () => { showArchived = !showArchived; try { localStorage.setItem(ARCH_KEY, showArchived ? "1" : "0"); } catch (_) {} rerender(); };

  body.append(el("div", { class: "card dist-card" },
    el("div", { class: "dist-top" },
      el("div", {}, el("div", { class: "dist-kicker" }, "Distributed"), el("div", { class: "nw-total" }, dollars(total))),
      el("div", { class: "move-box" }, el("span", { class: "dist-kicker" }, "Total to move"), el("span", { class: "money-in" }, "$", amt), moveNote),
      el("div", { class: "row top-btns" }, addCat)),
    table,
    el("div", { class: "row dist-foot" }, el("span", { class: "muted dist-help" }, "Click a row for its settings (Esc closes) · click a target % or $ to change it · drag ⠿ to move a row"), el("span", { class: "spacer" }), strayNote, archBtn)));

  body.append(fundHistoryCard(accts, labelOf, new Map(m.archived.map((x) => [x.key, x.value]))));
  if (focusAfter) {
    const f = body.querySelector(`[data-focus="${focusAfter.replace(/["\\]/g, "\\$&")}"]`);
    focusAfter = null;
    if (f) { f.focus(); if (f.classList.contains("set-name")) f.select(); }
  }
}

/**
 * Drag and drop of rows by their grip. A category lands before the category it's dropped on (or after it,
 * when dropped on one of its funds). A fund lands before / after the fund it's dropped on, first in a
 * category dropped on that category's row, or is archived when dropped anywhere in Archived.
 */
function wireDrag(tbody, save) {
  let mark = null;
  const clear = () => { mark?.classList.remove("drop-before", "drop-after"); mark = null; };
  const groupRows = (gid) => [...tbody.querySelectorAll(`tr[data-g="${gid}"]`)];
  /** Where the dragged row would land with the pointer over `tr`: { row, pos, place } or null. */
  const target = (tr, e) => {
    const key = tr?.dataset.row;
    if (!key || !dragging) return null;
    const r = tr.getBoundingClientRect();
    const upper = e.clientY < r.top + r.height / 2;
    const inArchived = !!tr.dataset.archived;
    if (dragging.kind === "g") {
      const gid = tr.dataset.g;
      if (inArchived || !gid || gid === dragging.id) return null;
      return key === `g:${gid}` && upper ? { row: tr, pos: "before", place: { before: gid } } : { row: groupRows(gid).at(-1), pos: "after", place: { after: gid } };
    }
    if (inArchived) return dragging.from === "archived" ? null : { row: tbody.querySelector('tr[data-row="archived"]'), pos: "after", place: { archive: true } };
    const gid = tr.dataset.g;
    if (key === `g:${gid}`) return { row: tr, pos: "after", place: { g: gid, first: true } };
    const fkey = key.slice(2);
    if (fkey === dragging.id) return null;
    const settings = tr.classList.contains("dist-settings");
    return { row: tr, pos: upper && !settings ? "before" : "after", place: { g: gid, f: fkey, after: !upper || settings } };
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
    const s = h.dataset.drag;
    const i = s.indexOf(":");
    dragging = { kind: s.slice(0, i), id: s.slice(i + 1), from: tr.dataset.archived ? "archived" : null };
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragging.id); } catch (_) {} }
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
    save((a) => {
      if (drag.kind === "f") { if (t.place.archive) archiveFund(a, drag.id); else moveFund(a, drag.id, t.place); return; }
      const [g] = a.groups.splice(a.groups.findIndex((x) => x.id === drag.id), 1);
      const j = a.groups.findIndex((x) => x.id === (t.place.before || t.place.after));
      a.groups.splice(t.place.before ? j : j + 1, 0, g);
    });
  });
}

/**
 * Every saved balance of every fund, newest first (collapsed until opened): per account (what the extension
 * saved), then the funds you enter (cash, home, silver, bitcoin, …). Archived funds only with "Show archived";
 * an archived fund's latest balance is red when it isn't zero (it still holds money that isn't counted).
 * archived: Map fund key → today's value.
 */
function fundHistoryCard(accts, labelOf, archived) {
  const MAX = 12;
  const sections = []; // { title, dates, rows: [{ key, values }] }
  const name = (h) => (h.a ? accountLabel(h.a) : h.accountId);
  for (const h of fundHistory(snaps).map((x) => ({ ...x, a: accts.get(x.accountId) })).sort((x, y) => name(x).localeCompare(name(y)))) {
    sections.push({ title: h.a ? acctName(h.a) : h.accountId, dates: h.dates.slice(0, MAX), rows: h.funds.map((r) => ({ key: r.key === "BALANCE" ? `ACCOUNT:${h.accountId}` : r.key, values: r.values })) });
  }
  // the funds you enter: one section, dates = when anything about them changed
  const d = today();
  const own = lines().filter((l) => l.kind !== "accounts");
  const ownRows = [];
  const ownDates = new Set();
  for (const l of own) {
    const values = {};
    const put = (dt) => { const v = lineValue(l, dt, nw, snaps).cents; if (v != null) { values[dt] = v; ownDates.add(dt); } };
    if (l.kind === "manual") (nw.manual[l.id] || []).forEach((e) => put(e.date));
    if (l.kind === "home") nw.home.forEach((e) => put(e.date));
    if (l.kind === "qty") [...(nw.qty[qtyKey(l)] || []), ...(nw.prices[qtyKey(l)] || [])].forEach((e) => { if (e.date <= d) put(e.date); });
    if (Object.keys(values).length) ownRows.push({ key: `LINE:${l.id}`, values });
  }
  if (ownRows.length) {
    const dates = [...ownDates].sort().reverse().slice(0, MAX);
    // a value that didn't change on a date (another fund did) carries forward, so fill each row from its latest one
    for (const r of ownRows) { const ks = Object.keys(r.values).sort(); for (const dt of dates) if (r.values[dt] == null) { const prev = ks.filter((k) => k <= dt).at(-1); if (prev) r.values[dt] = r.values[prev]; } }
    sections.push({ title: "Entered by you", dates, rows: ownRows });
  }
  const width = Math.min(MAX, Math.max(1, ...sections.map((s) => s.dates.length)));
  const rows = [];
  let nFunds = 0, hidden = 0;
  for (const s of sections) {
    const shown = s.rows.filter((r) => showArchived || !archived.has(r.key));
    hidden += s.rows.length - shown.length;
    if (!shown.length) continue;
    rows.push(el("tr", { class: "fh-acct" }, el("td", {}, s.title), Array.from({ length: width }, (_, i) => el("td", { class: "num" }, s.dates[i] ? fmtDate(s.dates[i]) : ""))));
    for (const r of shown) {
      nFunds++;
      const lb = labelOf(r.key);
      rows.push(el("tr", { class: archived.has(r.key) ? "fh-archived" : null },
        el("td", { class: "fh-fund" }, el("span", { class: "f-main" }, lb.main), lb.sub ? el("span", { class: "f-sub" }, lb.sub) : null, archived.has(r.key) ? el("span", { class: "muted hint" }, "archived") : null),
        Array.from({ length: width }, (_, i) => {
          const v = s.dates[i] ? r.values[s.dates[i]] : null;
          const stray = i === 0 && v && archived.get(r.key);
          return el("td", { class: "num" }, v != null ? (stray ? el("span", { class: "stray-bal", title: "Archived, but still holds money that isn't counted" }, dollars(v)) : dollars(v)) : "");
        })));
    }
  }
  const det = el("details", { class: "card funds", open: historyOpen || null },
    el("summary", {}, el("b", {}, `Fund history (${nFunds})`), el("span", { class: "muted" }, ` · every saved value, newest first (one per account per day)${hidden ? ` · ${hidden} archived hidden` : ""}`)),
    rows.length ? el("div", { class: "table-scroll" }, el("table", { class: "nw-table fund-history" }, el("tbody", {}, rows)))
      : el("div", { class: "muted" }, "Nothing saved yet: save balances from the extension."));
  det.addEventListener("toggle", () => { historyOpen = det.open; });
  return det;
}
