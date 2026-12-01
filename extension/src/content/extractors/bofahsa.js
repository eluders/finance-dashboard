// Bank of America HSA (myhealth.bankofamerica.com, run by WEX Health). Built from captures taken 2026-12-01.
// The HSA is one account in two parts, a cash account and an investment account; both count toward
// its balance and each is a holding (cash / "HSA investment account").
//   Main.aspx (home): rows with a.NestedSectionItemLink "Cash Account" / "Investment Account" and the
//     amount in span[id$=lblAmount] in the same row.
//   AccountsActivity/Activity.aspx: Balance Detail, span[id$=balanceDetail_lblActualBalance] (cash) and
//     span[id$=lblFairMarketValue] (investments, one per investment account) "current as of"
//     span[id$=lblAsOfDate]; plus "Processed Transactions" (.ProcessedTransactions table): Processed Date |
//     Description | Method | Contribution (Deposit) | Distribution (Withdrawal) | Actual Cash Balance.
//     Contributions = "Employer Contribution" and "Payroll Deduction" rows (interest is left out).
// ASP.NET ids are long but stable at the end: match on the suffix.
(() => {
  const FD = globalThis.FD;
  const ACCOUNT = { name: "HSA", last4: null, key: "bofa-hsa", type: "hsa" };
  const money = (el) => (el ? FD.parseAmountCents(FD.clean(el)) : null);

  function balances() {
    let cash = money(document.querySelector('[id$="balanceDetail_lblActualBalance"]'));
    const fmv = [...document.querySelectorAll('[id$="lblFairMarketValue"]')].map(money).filter((v) => v != null);
    let invest = fmv.length ? fmv.reduce((a, b) => a + b, 0) : null;
    const asOf = FD.parseDate(FD.clean(document.querySelector('[id$="lblAsOfDate"]'))) || null;
    if (cash == null && invest == null) {
      // home page
      for (const a of document.querySelectorAll("a.NestedSectionItemLink")) {
        const v = money(a.closest("tr")?.querySelector('[id$="lblAmount"]'));
        if (v == null) continue;
        if (/cash/i.test(FD.clean(a))) cash = (cash || 0) + v;
        else if (/invest/i.test(FD.clean(a))) invest = (invest || 0) + v;
      }
    }
    if (cash == null && invest == null) return null;
    const holdings = [];
    if (cash != null) holdings.push({ symbol: "CASH", name: "HSA cash account", valueCents: cash });
    if (invest != null) holdings.push({ symbol: "HSA-INVEST", name: "HSA investment account", valueCents: invest });
    return { account: ACCOUNT, balanceCents: (cash || 0) + (invest || 0), ...(asOf && cash == null ? { asOf } : {}), holdings };
  }

  function contributions() {
    const table = document.querySelector(".ProcessedTransactions table");
    if (!table) return [];
    const cDate = FD.colIndex(table, /processed date/i), cDesc = FD.colIndex(table, /^description$/i), cAmt = FD.colIndex(table, /^contribution/i);
    const out = [];
    for (const tr of table.querySelectorAll("tr")) {
      if (tr.cells.length <= cAmt || tr.querySelector("th")) continue;
      const desc = FD.clean(tr.cells[cDesc]);
      if (!/contribution|payroll deduction/i.test(desc)) continue;
      const date = FD.parseDate(FD.clean(tr.cells[cDate]));
      const cents = FD.parseAmountCents(FD.clean(tr.cells[cAmt]));
      if (date && cents) out.push({ date, description: desc.replace(/^\d{1,2}\/\d{1,2}\/\d{4}\s+/, ""), amountCents: -Math.abs(cents), status: "posted", signSource: "contribution", rawText: FD.clean(tr) });
    }
    return out;
  }

  FD.registerExtractor({
    id: "bofahsa",
    institution: "bofahsa",
    priority: 10,
    matches: (loc) => /^myhealth\.bankofamerica\.com$/i.test(loc.hostname),
    extract: () => {
      const snap = balances();
      const transactions = contributions();
      const warnings = [];
      if (!snap && !transactions.length) warnings.push("Nothing found. Open the Home page (balances) or Accounts → Activity (balances and contributions).");
      return { method: "bofahsa", transactions, account: ACCOUNT, snapshots: snap ? [snap] : [], warnings };
    },
  });
})();
