// Ascensus (myaccount.ascensus.com/secure/accountactivity/statement, "Participant Statement").
// Built from a capture taken 2026-12-01. One plan per login, no account number on the page.
//   Balance: the row "Ending Balance as of Nov 29, 2026" in "Your Account At A Glance" (its date is
//     the statement's end date, used as the balance's as-of date).
//   Holdings: .ee-activity-by-fund table: fund name (first cell) → ending balance (last cell).
//   Contributions: the "Transaction Activity" tables (one per fund, .ee-transaction-activity) with
//     Transaction Date | Type | Dollars …; rows of type "Contributions", summed per date across funds.
(() => {
  const FD = globalThis.FD;
  const ACCOUNT = { name: "Ascensus 401(k)", last4: null, key: "ascensus-401k", type: "401k" };

  function extractAscensus() {
    const warnings = [];
    let balanceCents = null, asOf = null;
    for (const tr of document.querySelectorAll("tr")) {
      const label = FD.clean(tr.cells[0]);
      const m = label.match(/^Ending Balance as of (.+)$/i);
      if (!m) continue;
      balanceCents = FD.parseAmountCents(FD.clean(tr.cells[tr.cells.length - 1]));
      asOf = FD.parseDate(m[1]);
      break;
    }
    const holdings = [];
    const byFund = document.querySelector(".ee-activity-by-fund table");
    for (const tr of byFund?.tBodies[0]?.rows || []) {
      const name = FD.clean(tr.cells[0]);
      if (!name || /^total$/i.test(name)) continue;
      const v = FD.parseAmountCents(FD.clean(tr.cells[tr.cells.length - 1]));
      if (v != null) holdings.push({ symbol: null, name, valueCents: v });
    }
    // contributions, summed per date (a contribution is split across every fund the plan invests in)
    const perDate = new Map();
    for (const table of document.querySelectorAll(".ee-transaction-activity table")) {
      const cDate = FD.colIndex(table, /transaction date/i), cType = FD.colIndex(table, /^type$/i), cAmt = FD.colIndex(table, /^dollars$/i);
      if (cDate < 0 || cType < 0 || cAmt < 0) continue;
      for (const tr of table.tBodies[0]?.rows || []) {
        if (!/contribution/i.test(FD.clean(tr.cells[cType]))) continue;
        const date = FD.parseDate(FD.clean(tr.cells[cDate]));
        const cents = FD.parseAmountCents(FD.clean(tr.cells[cAmt]));
        if (date && cents != null) perDate.set(date, (perDate.get(date) || 0) + Math.abs(cents));
      }
    }
    const transactions = [...perDate].map(([date, cents]) => ({ date, description: "Contribution", amountCents: -cents, status: "posted", signSource: "contribution", rawText: `Contribution ${date}` }));
    if (balanceCents == null) warnings.push("No ending balance found.");
    const snapshots = balanceCents == null ? [] : [{ account: ACCOUNT, balanceCents, asOf, holdings }];
    return { method: "ascensus-statement", transactions, account: ACCOUNT, snapshots, warnings };
  }

  FD.registerExtractor({
    id: "ascensus",
    institution: "ascensus",
    priority: 10,
    matches: (loc) => /(^|\.)ascensus\.com$/i.test(loc.hostname),
    extract: () => {
      const r = extractAscensus();
      if (r.snapshots.length || r.transactions.length) return r;
      return { ...r, warnings: ["Nothing found. Open Account Activity → Statement (View Report) and try again.", ...r.warnings] };
    },
  });
})();
