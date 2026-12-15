// Fidelity (digital.fidelity.com/ftgw/digital/portfolio/positions). Built from a capture taken 2026-12-01.
// Balances + holdings (net worth / distribution). The positions grid is ag-Grid: the pinned Symbol
// column and the value columns are separate containers whose rows pair up by aria-rowindex.
// Row types (class): posweb-row-account (header: .posweb-cell-account_primary "ROTH IRA",
// .posweb-cell-account_secondary = account number), posweb-row-position (symbol in
// .posweb-cell-symbol-name_container, description in .posweb-cell-symbol-description; value in
// .posweb-cell-current_value), posweb-row-total (account total), posweb-row-grand_total.
// The account selector (left) groups accounts: "Retirement" = yours, "Authorized" = someone else's
// you can see (e.g. a spouse's IRA): it's added to the name so the two ROTH IRAs are told apart.
(() => {
  const FD = globalThis.FD;

  function groups() {
    // account number -> group name ("Retirement", "Authorized", ...)
    const map = new Map();
    for (const g of document.querySelectorAll(".acct-selector__group")) {
      const name = FD.clean(g.querySelector(".acct-selector__group-name"));
      for (const n of g.querySelectorAll(".acct-selector__acct-num")) map.set(FD.lastDigits(FD.clean(n)), name);
    }
    return map;
  }

  function extractFidelity() {
    const rows = FD.allElements(document).filter((e) => e.getAttribute?.("role") === "row" && /posweb-row-/.test(e.className || ""));
    const byIdx = new Map();
    for (const r of rows) {
      const i = +r.getAttribute("aria-rowindex");
      if (!byIdx.has(i)) byIdx.set(i, []);
      byIdx.get(i).push(r);
    }
    const group = groups();
    const snapshots = [];
    const warnings = [];
    let cur = null;
    const q = (parts, sel) => parts.map((p) => p.querySelector(sel)).find(Boolean);
    for (const i of [...byIdx.keys()].sort((a, b) => a - b)) {
      const parts = byIdx.get(i);
      const cls = parts.map((p) => p.className).join(" ");
      const value = () => FD.parseAmountCents(FD.clean(q(parts, ".posweb-cell-current_value")));
      if (/posweb-row-account\b/.test(cls)) {
        const kind = FD.clean(q(parts, ".posweb-cell-account_primary")) || "Account";
        const last4 = FD.lastDigits(FD.clean(q(parts, ".posweb-cell-account_secondary")));
        const g = group.get(last4);
        cur = { account: { name: g && !/retirement|investment/i.test(g) ? `${kind} (${g})` : kind, last4, type: /roth/i.test(kind) ? "ira_roth" : /ira/i.test(kind) ? "ira" : /hsa/i.test(kind) ? "hsa" : "brokerage" }, balanceCents: null, holdings: [] };
        snapshots.push(cur);
      } else if (/posweb-row-position\b/.test(cls) && cur) {
        // the ticker only: the cell can also hold a note ("FXAIX Not Priced Today")
        const symbol = FD.clean(q(parts, ".posweb-cell-symbol-name_container")).split(" ")[0] || null;
        const name = FD.clean(q(parts, ".posweb-cell-symbol-description")) || symbol;
        const v = value();
        if (v != null) cur.holdings.push({ symbol: /^cash$/i.test(symbol || "") ? "CASH" : symbol, name, valueCents: v });
      } else if (/posweb-row-total\b/.test(cls) && cur) {
        cur.balanceCents = value();
      }
    }
    for (const s of snapshots) {
      if (s.balanceCents == null) s.balanceCents = s.holdings.reduce((a, h) => a + h.valueCents, 0);
      if (!s.holdings.length) warnings.push(`No positions read for ${s.account.name} …${s.account.last4 || "?"}.`);
    }
    return { method: "fidelity-positions", transactions: [], account: null, snapshots, warnings };
  }

  FD.registerExtractor({
    id: "fidelity",
    institution: "fidelity",
    priority: 10,
    matches: (loc) => /(^|\.)fidelity\.com$/i.test(loc.hostname),
    extract: () => {
      const r = extractFidelity();
      if (r.snapshots.length) return r;
      return { ...r, warnings: ["No accounts found. Open Accounts → Positions (all accounts) and try again, or capture this page.", ...r.warnings] };
    },
  });
})();
