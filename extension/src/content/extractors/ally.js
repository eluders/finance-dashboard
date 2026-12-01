// Ally (secure.ally.com/dashboard, the "Snapshot" page). Built from a capture taken 2026-12-01.
// Balances only (net worth): each accounts table ("Information about your Ally Bank accounts",
// "... Ally Self-Directed Investment accounts") has one row per account, with
//   a[data-testid=account-link][aria-label="Main Savings account ending in 7120"]
// and value columns named by the header: Bank → "Current" (not "Available"), Invest → "Account Value".
// The first header cell names the account type ("Savings", "Spending", "Self-Directed", "CDs").
// Class names are styled-components hashes: never match on them.
(() => {
  const FD = globalThis.FD;
  const TYPES = [[/saving/i, "savings"], [/spending|checking/i, "checking"], [/self-directed|invest|robo/i, "brokerage"], [/\bcd/i, "cd"]];

  function extractAlly() {
    const snapshots = [];
    const warnings = [];
    for (const table of document.querySelectorAll("table")) {
      const links = table.querySelectorAll('tbody a[data-testid="account-link"]');
      if (!links.length) continue;
      const kind = FD.clean(table.tHead?.rows[0]?.cells[0]);
      const type = (TYPES.find(([re]) => re.test(kind)) || [null, "other"])[1];
      let col = FD.colIndex(table, /^current$/i);
      if (col < 0) col = FD.colIndex(table, /^account value$/i);
      if (col < 0) { warnings.push(`No balance column in the "${kind}" table.`); continue; }
      for (const a of links) {
        const row = a.closest("tr");
        const label = a.getAttribute("aria-label") || FD.clean(a);
        let balanceCents = FD.parseAmountCents(FD.clean(row?.cells[col]));
        if (balanceCents == null) {
          // an investment account with no value shows "Add money" there: add up securities + cash instead
          const parts = [FD.colIndex(table, /^total securities$/i), FD.colIndex(table, /^cash$/i)].filter((i) => i >= 0)
            .map((i) => FD.parseAmountCents(FD.clean(row?.cells[i]))).filter((v) => v != null);
          if (parts.length) balanceCents = parts.reduce((x, y) => x + y, 0);
        }
        if (balanceCents == null) { warnings.push(`No balance for ${FD.clean(a)}.`); continue; }
        snapshots.push({ account: { name: FD.clean(a), last4: FD.findLast4(label) || FD.lastDigits(label), type }, balanceCents });
      }
    }
    return { method: "ally-dashboard", transactions: [], account: null, snapshots, warnings };
  }

  FD.registerExtractor({
    id: "ally",
    institution: "ally",
    priority: 10,
    matches: (loc) => /(^|\.)ally\.com$/i.test(loc.hostname),
    extract: () => {
      const r = extractAlly();
      if (r.snapshots.length) return r;
      return { ...r, warnings: ["No Ally accounts found. Open the Snapshot (dashboard) page and try again, or capture this page.", ...r.warnings] };
    },
  });
})();
