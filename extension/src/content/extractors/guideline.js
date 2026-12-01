// Guideline (my.guideline.com, a 401(k) shown under the Gusto brand). Built from captures taken 2026-12-01.
//   /savers/portfolio/<id>: h1 "<Plan name> portfolio"; "Total retirement savings" followed by the
//     balance; a <table> with "Fund" … "Market value" columns (fund = ticker button).
//   /savers/transactions: table[data-test-id=transactions-table] with Type | Account | Fulfilled | Amount;
//     rows tr[data-test-id="Transaction-TXN-…"] (the TXN id is kept as bankRef). Only contributions
//     ("Payroll contribution") are taken; dividends, fees and rebalancing are left out.
// No account number is shown: the account is identified by the plan name (account.key).
// Class names are emotion hashes (css-xxxx): never match on them.
(() => {
  const FD = globalThis.FD;
  const account = (name) => ({ name: name || "Guideline 401(k)", last4: null, key: FD.keyOf(name || "guideline-401k"), type: "401k" });

  function portfolio() {
    const h1 = [...document.querySelectorAll("h1")].map(FD.clean).find((t) => /portfolio$/i.test(t));
    const plan = h1 ? h1.replace(/\s*portfolio$/i, "") : null;
    const bal = FD.valueAfter(document.body, /^total retirement savings$/i);
    const balanceCents = bal ? FD.parseAmountCents(FD.clean(bal)) : null;
    const holdings = [];
    for (const table of document.querySelectorAll("table")) {
      const fund = FD.colIndex(table, /^fund$/i), val = FD.colIndex(table, /^market value$/i);
      if (fund < 0 || val < 0) continue;
      for (const tr of table.tBodies[0]?.rows || []) {
        const symbol = FD.clean(tr.cells[fund]);
        const v = FD.parseAmountCents(FD.clean(tr.cells[val]));
        if (symbol && v != null) holdings.push({ symbol, name: symbol, valueCents: v });
      }
    }
    if (balanceCents == null && !holdings.length) return null;
    return { account: account(plan), balanceCents: balanceCents ?? holdings.reduce((a, h) => a + h.valueCents, 0), holdings };
  }

  function contributions(warnings) {
    const table = document.querySelector('table[data-test-id="transactions-table"]');
    if (!table) return null;
    const cType = FD.colIndex(table, /^type$/i), cAcct = FD.colIndex(table, /^account$/i);
    const cDate = FD.colIndex(table, /^fulfilled|^date$/i), cAmt = FD.colIndex(table, /^amount$/i);
    const out = [];
    let plan = null;
    for (const tr of table.tBodies[0]?.rows || []) {
      const type = FD.clean(tr.cells[cType]);
      plan ||= FD.clean(tr.cells[cAcct]) || null;
      if (!/contribution/i.test(type)) continue;
      const date = FD.parseDate(FD.clean(tr.cells[cDate]));
      const cents = FD.parseAmountCents(FD.clean(tr.cells[cAmt]));
      if (!date || cents == null) { warnings.add("Some contributions have no date or amount yet (still processing?) and were skipped."); continue; }
      const ref = (tr.getAttribute("data-test-id") || "").replace(/^Transaction-/, "") || null;
      out.push({ date, description: type, amountCents: -Math.abs(cents), status: "posted", bankRef: ref, signSource: "contribution", rawText: FD.clean(tr) });
    }
    return { plan, transactions: out };
  }

  FD.registerExtractor({
    id: "guideline",
    institution: "guideline",
    priority: 10,
    matches: (loc) => /(^|\.)guideline\.com$/i.test(loc.hostname),
    extract: () => {
      const warnings = new Set();
      const snap = portfolio();
      const c = contributions(warnings);
      if (!snap && !c) return { method: "guideline", transactions: [], account: null, snapshots: [], warnings: ["Nothing found. Open Portfolio (balance and funds) or Transactions (contributions)."] };
      if (c && !c.transactions.length) warnings.add("No contributions on this page.");
      return {
        method: snap ? "guideline-portfolio" : "guideline-transactions",
        transactions: c?.transactions || [],
        account: account(c?.plan || snap?.account.name),
        snapshots: snap ? [snap] : [],
        hasMorePages: !!c,
        warnings: [...warnings],
      };
    },
  });
})();
