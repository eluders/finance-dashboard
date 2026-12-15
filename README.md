# Finance Dashboard

A personal finance tracker in two parts, with your data kept in a private GitHub repo:

- **Chrome extension** (`extension/`): for extraction. Log in to a bank yourself, then click **Extract**. The extension reads the transactions on the page (read-only), compares them with what's already saved by date and amount, shows a preview, and commits the result to your data repo.
- **Web dashboard** (`web/`): a static page hosted on GitHub Pages. It runs entirely in your browser and reads and writes the private data repo with a token you enter. It's for categories, notes, splits and, later, net worth and investments.

## Setup

1. **Create the data repo.** Make a new **private** GitHub repo, for example `finance-data`, and leave it empty.
2. **Create a token.** Go to GitHub → Settings → Developer settings → Fine-grained tokens → Generate.
   - Repository access: *Only select repositories* → `finance-data`
   - Permissions: *Contents: Read and write*. Metadata: read is added automatically.
3. **Load the extension.**
   - Open `chrome://extensions` and turn on *Developer mode*.
   - Click *Load unpacked* and pick the `extension/` folder.
   - Open the extension's **Options**, then enter the owner, repo and token.
   - Click **Test connection**, then **Initialize data repo**.
4. **Host the dashboard.**
   - Push this code repo to GitHub.
   - In that repo, go to Settings → Pages → Source and choose **GitHub Actions**.
   - `.github/workflows/pages.yml` deploys on every push to `main`. The page is at `https://<you>.github.io/<this-repo>/`.
   - Open the page, click **Settings ⚙**, and enter the same owner, repo and token. The page keeps them in its own browser storage.

After you edit the extension's code, reload it in `chrome://extensions`. To try the dashboard locally, start any static server from the repo root (for example `npx serve .`) and open `/web/`.

## Using it

- **Extract** (extension): runs the extractor that matches the site, detects the account and compares with what's saved. Then click **Save**.
- **Capture** (extension): downloads a stripped copy of the page's structure, with no scripts, amounts scrambled and account numbers masked. New site extractors are written from these captures. Put them in `samples/<institution>/`, which is gitignored.
- **Dashboard** (web): edit categories, notes and splits.
- **Save balances** (extension, on Ally, Fidelity, Guideline, Ascensus, the BofA HSA or the Wells Fargo Account Summary home page): saves each account's balance and fund holdings for the Distribution tab. Guideline Transactions, the Ascensus statement and HSA Activity also offer their contributions for saving.
- **Distribution** (web): your categories (Cash & bonds, US stocks, …) and the funds in each (VTSAX *Vanguard Total Stock Market Index*, an Ally savings account, silver, gold, …). Each category has a target percent of the total and each fund a target percent of its category; click **Target %** or **Target $** to type either one, and the other is worked out (in gray). When a category's funds are more than 1% off 100%, their sum shows in red on each of them; when the categories are, it shows above the header. **Total to move** fills the Sell / buy column (sells add up to it, buys too). Click a row for its settings (description, whether it counts, how its value is worked out, its saved values, archive; Esc closes). Drag the grip at the right end to reorder, move a fund to another category, or archive it. A category's settings have **+ Custom fund**: one you enter yourself, as a dollar amount or as a quantity × a price (typed in, or the live silver / gold / bitcoin price). Cash, home value and debt, and quantities of silver, gold or bitcoin (priced live) are typed into those funds' settings. The funds are yours: a balance the extension saves that isn't one of them shows under **Unlinked** (in red, not counted) until you link it to a fund, add it as a new one, or archive it. Archived funds are hidden and counted nowhere, but their history is kept (**Show archived**); the ones still holding money show in red. The login buttons (Wells Fargo, Ally, Fidelity, …, Other) show only the funds held there, plus that login's accounts: a link to each account's page, whether it counts, and the category retirement contributions count toward. **Fund history** lists every saved value by date.
  - Changes show instantly and are saved to GitHub as one commit about a minute later, or right away with **Save now**.
  - Drag the ☰ handles to reorder categories or move them between groups.
  - **Formula categories** (Summary, Edit categories → "+ Formula category"): a category row with no transactions of its own that adds and subtracts other categories from any group and counts in its own group, e.g. work retirement contributions shown as income in Income and as invested in Investments.
  - **Delta** (Summary): shows, in place of each amount, how it did against its prediction (green = spent less or made more, red = spent more or made less), with the prediction still under it. Differences under $10 are left blank.
  - **Predictions** (Summary): under each category's actual row is a prediction row with a box for every month, so actual and predicted sit side by side. Type in **Monthly** (the last column) to fill and lock all 12 months, or leave it blank and enter single months (one-offs); the average is their total over 12. The predicted average per month shows under **Avg / mo**, Click **Edit predictions** to get these entry rows; otherwise predicted amounts show in small gray text under the actual ones in every cell.
  - **Financial year**: Nov–Oct by default, named by the year it ends in (2027 = Nov 2026 – Oct 2027). Change the start month in Settings.
  - **Group colors**: pick a color for each group in Edit categories; the Summary tints that group's rows.
  - **Pages** (Edit categories → **+ Page**): your own Summary tabs, e.g. one per person. Each page is a column of checkboxes; tick the categories it should show. Pages appear as tabs at the top right.
  - **Last year** (Summary, far right): each row's actual total for the previous financial year, in light gray.
  - **Category notes**: click the small note icon at the left of a category row on the Summary to write a note about it. The icon turns blue when there's a note, and hovering shows it.
  - **Archive a category**: Edit categories → "Archive…", then pick the first month it's retired. Earlier years still list it; from that month on its cells are grayed out, and anything still filed under it shows red so you can reassign it. Dropdowns stop offering it for later dates. In Edit categories it moves into the collapsed ARCHIVE section at the bottom; "Unarchive" puts it back in its group.
  - **Archive**: a built-in category for things that shouldn't count, like card payments and transfers. Archived transactions are hidden from the summary and the list unless you filter to Archive.
  - **AI categorize** (button on the Transactions tab):
    - Filter the table to what you want categorized, add notes for the session if needed, and click **Categorize**.
    - The table then shows only the rows it would change, with an **After** column. Untick what you don't want, then **Apply**.
    - The AI keeps its own notes and proposes updates after each session, which you approve. Tick **One-time only** for things it shouldn't remember.
    - Tick **Notes only** to just teach it something: nothing is categorized, and you approve the change to its notes.
    - Past sessions are on the **Logs** tab.
    - It uses Claude Haiku by default (cheap; costs are shown). Add your Anthropic API key in Settings.
  - **Counted amount**: in a transaction's expanded row, count it as a different amount, e.g. $0 if it was reimbursed, or just your share. The bank amount is kept.
  - **Bulk categories**:
    - On Transactions, drag down the Category column (the blank strip left of each dropdown) to select several rows. Shift-click extends the selection and Ctrl-click adds a single row.
    - Ctrl+C copies a category and Ctrl+V pastes it into everything selected, instantly. Delete clears, Ctrl+Z undoes, Esc clears the selection.
    - ↑/↓ move between cells like Excel (Shift+↑/↓ extends). Start typing to search categories by any word in the name, in any order; Enter picks and moves to the next row.
  - **Backup** (Settings → **Export all data**): downloads a .zip of every file in the data repo plus the browser-only state (AI log, unsaved edits, connection settings). It never includes your token or API key. The zip's README explains how to restore it into a new private repo.

## Privacy and safety

- The extension uses `activeTab`, so it can only see a bank page when you click its button. It has no standing access to any bank site.
- Content scripts only read the DOM. They never click, type or submit anything.
- **No financial data ever goes into this code repo or onto the Pages site.** The site is only code. Your transactions are fetched from the private data repo by your browser, using your token.
- Your token is stored in browser storage: `chrome.storage.local` for the extension and `localStorage` for the dashboard site. It is never written to a repo.
  - On the web, every Pages site under your `github.io` address shares that storage. Don't host untrusted pages there.
  - Use a fine-grained token limited to the data repo. **Forget token** in Settings removes it from the browser.
- The dashboard's Content-Security-Policy only lets the page talk to `api.github.com` and `api.anthropic.com`. AI categorize sends only the transactions you select: date, amount, description, note and category.
- The extension and the dashboard both refuse to use a data repo that is public.

## Development

```
npm test          # parsing, dedupe, store, outbox, and the dashboard driven in jsdom (Node 20+)
```

See [CLAUDE.md](CLAUDE.md) for the architecture and [DATA_LAYOUT.md](DATA_LAYOUT.md) for the data schema.

## Roadmap

- [x] Extension skeleton, GitHub storage, atomic commits, dedupe/preview
- [x] Page capture tool for writing extractors
- [x] Wells Fargo extractor, checking and credit card; Account Summary balances (checking, savings, cards, rewards)
- [x] Web dashboard on GitHub Pages: categories, notes, splits, buffered saves
- [ ] Ally extractor, checking and credit card
- [x] AI categorize: user-directed, rule-based suggestions with before/after review (Claude Haiku)
- [x] AI notes that grow from sessions (with one-time-only sessions)
- [ ] Balance snapshots → net worth over time
- [ ] Fidelity (Roth IRA), Ascensus, 401k, HSA: holdings and contribution extractors
- [ ] Investment tracker: positions, cost basis, money-weighted return (XIRR), allocation vs. target, DCA suggestions
