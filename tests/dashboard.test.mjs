// Drives the real web dashboard (web/index.html + dashboard.js) in jsdom: no extension APIs, just
// localStorage and fetch, wired to the real store + outbox over a fake GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import { fakeGitHub } from "./helpers/fake-github.mjs";

const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8").replace(/<script[^>]*><\/script>/, "");
const dom = new JSDOM(html, { url: "https://someone.github.io/finance-dashboard/" });
const { window } = dom;
Object.assign(globalThis, { document: window.document, window, Option: window.Option, Event: window.Event, localStorage: window.localStorage, location: window.location, history: window.history });
delete globalThis.chrome;
// the page's 1s save-status ticker and 60s auto-save timer must not keep the test process alive
const realSetInterval = globalThis.setInterval, realSetTimeout = globalThis.setTimeout;
globalThis.setInterval = (fn, ms) => realSetInterval(fn, ms).unref();
globalThis.setTimeout = (fn, ms) => { const t = realSetTimeout(fn, ms); if (ms > 1000) t.unref(); return t; };

const gh = fakeGitHub();
// GitHub goes to the fake repo; api.anthropic.com to a fake Claude that streams `claude.reply`
const claude = { reply: "", requests: [] };
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith("https://api.gold-api.com/price/")) {
    const sym = String(url).split("/").pop();
    return new Response(JSON.stringify({ symbol: sym, price: sym === "XAG" ? 40 : 60000, updatedAt: "2026-11-30T12:00:00Z" }), { status: 200 });
  }
  if (!String(url).startsWith("https://api.anthropic.com/")) return gh.fetch(url, opts);
  claude.requests.push(JSON.parse(opts.body));
  const ev = (e) => `event: ${e.type}
data: ${JSON.stringify(e)}

`;
  return new Response([
    ev({ type: "message_start", message: { usage: { input_tokens: 900, output_tokens: 1 } } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: claude.reply } }),
    ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 30 } }),
  ].join(""), { status: 200 });
};
localStorage.setItem("fd:settings", JSON.stringify({ ghOwner: "me", ghRepo: "finance-data", ghBranch: "main", ghToken: "t" }));
const outboxNow = () => JSON.parse(localStorage.getItem("fd:outbox") || "{}");

const store = await import("../extension/src/lib/store.js");
const acct = { id: "wf-card-4242", institution: "wellsfargo", type: "credit_card", name: "Active Cash", last4: "4242" };
await store.commitImport({
  accountId: acct.id, newAccount: acct, updates: [], removeIds: [], meta: {},
  add: [
    { date: "2026-11-13", amountCents: -8000, description: "SAFEWAY #1439 SANTA CLARA CA", status: "posted" },
    { date: "2026-11-10", amountCents: -1299, description: "NETFLIX.COM", status: "posted" },
  ],
});

const $ = (s) => window.document.querySelector(s);
const $$ = (s) => [...window.document.querySelectorAll(s)];
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 5)); };
const fire = (node, type) => node.dispatchEvent(new window.Event(type, { bubbles: true }));
const rowOf = (text) => $$("tr.tx").find((r) => r.textContent.includes(text));
const onGitHub = async (text) => (await store.getAllTransactions()).find((t) => t.description.includes(text));
const pending = () => Object.keys(outboxNow().tx || {}).length + (outboxNow().categories ? 1 : 0) + (outboxNow().budget ? 1 : 0);

await import("../web/dashboard.js");
await settle();
const commitsAtStart = gh.log().length;

const go = async (hash) => { window.location.hash = hash; await settle(); };
const labelText = (td) => [...(td?.childNodes || [])].filter((n) => !n.classList?.contains("note-btn")).map((n) => n.textContent).join("");
const sumRow = (label) => $$("#summaryBody tr").find((r) => labelText(r.querySelector("td.label")) === label);
const sumCells = (label) => [...sumRow(label).children].slice(1).map((td) => td.textContent);
const button = (scope, text) => [...$$(`${scope} button`)].find((b) => b.textContent === text);

test("tabs: opens on Summary; Transactions and Settings are separate pages", async () => {
  assert.equal($("#tab-summary").hidden, false);
  assert.equal($("#tab-transactions").hidden, true);
  assert.ok($(".tabs a.active").textContent === "Summary");
  await go("#transactions");
  assert.equal($("#tab-summary").hidden, true);
  assert.equal($("#tab-transactions").hidden, false);
  assert.ok($(".tabs a.active").textContent === "Transactions");
});

test("table: column order, MM-DD-YYYY, account badge, faint Uncategorized", () => {
  assert.deepEqual($$("#txns thead th").map((th) => th.textContent), ["Account", "Date", "Description", "Amount", "Note", "Category"]);
  const cells = [...rowOf("SAFEWAY").children].map((td) => td.textContent.trim());
  assert.equal(cells[0], "…4242");
  assert.equal(cells[1], "11-13-2026");
  assert.equal(cells[3], "-$80.00");
  assert.ok(rowOf("NETFLIX").querySelector("select").classList.contains("uncat"));
});

test("category + note edits are instant and local: nothing is committed yet", async () => {
  const sel = rowOf("NETFLIX").querySelector("select");
  sel.value = "subscriptions";
  fire(sel, "change");
  assert.ok(!sel.classList.contains("uncat"), "turns normal immediately");
  const note = rowOf("NETFLIX").querySelector("input.cell-input");
  note.value = "family plan";
  fire(note, "change");
  await settle();
  assert.equal(pending(), 1, "both edits coalesce into one outbox entry");
  assert.equal(gh.log().length, commitsAtStart, "no GitHub commit yet");
  assert.equal((await onGitHub("NETFLIX")).category, null);
  assert.match($("#saveState").textContent, /1 unsaved change · auto-save in (1:00|0:[0-5]\d)/);
  assert.equal($("#saveNow").disabled, false);
});

test("closing the tab with unsaved changes asks for confirmation AND starts saving immediately", async () => {
  const ev = new window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  await settle();
  assert.equal(pending(), 0);
  assert.equal(gh.log().length, commitsAtStart + 1);
  assert.equal((await onGitHub("NETFLIX")).note, "family plan");
});

test("split with a Remaining row: only one remainder, live math, applied locally", async () => {
  rowOf("SAFEWAY").children[2].click(); // expand
  button("tr.detail", "Split transaction…").click();
  const rows = () => $$("tr.detail .split-table tr");
  assert.equal(rows().length, 2);
  assert.ok(rows()[1].querySelector(".rem-toggle.on"), "second row starts as Remaining");

  const amt = rows()[0].querySelector(".split-amount");
  amt.value = "12.50"; fire(amt, "input");
  assert.equal(rows()[1].querySelector(".rem-amount").textContent, "67.50");
  rows()[0].querySelector(".split-select").value = "health"; fire(rows()[0].querySelector(".split-select"), "change");
  rows()[1].querySelector(".split-select").value = "groceries"; fire(rows()[1].querySelector(".split-select"), "change");

  button("tr.detail", "+ Add row").click();
  rows()[2].querySelector(".rem-toggle").click();
  assert.equal($$("tr.detail .rem-toggle.on").length, 1);
  const a2 = rows()[1].querySelector(".split-amount");
  a2.value = "70"; fire(a2, "input");
  assert.equal(button("tr.detail", "Save split").disabled, true);
  assert.match($("tr.detail .split-summary").textContent, /more than/);
  a2.value = "60"; fire(a2, "input");
  assert.equal(rows()[2].querySelector(".rem-amount").textContent, "7.50");
  button("tr.detail", "Save split").click();
  assert.match(rowOf("SAFEWAY").textContent, /Split · 3/, "instant");
  await settle();
  assert.equal(pending(), 1);
  assert.equal(gh.log().length, commitsAtStart + 1, "split not pushed yet");
});

test("summary: per-category monthly sums (split parts counted separately), group + subtotal rows", async () => {
  await go("#summary");
  assert.deepEqual($$("#summaryBody thead th").map((th) => th.textContent), ["Category", "Nov", "Dec", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Total", "Avg / mo", "Last year"], "all 12 months of the financial year, even ones still ahead; Monthly only while editing predictions");
  assert.deepEqual(sumCells("Subscriptions"), ["$13", ...Array(11).fill(""), "$13", "$13", ""]);
  assert.deepEqual(sumCells("Groceries"), ["$60", ...Array(11).fill(""), "$60", "$60", ""]);
  assert.deepEqual(sumCells("Health & Medical"), ["$13", ...Array(11).fill(""), "$13", "$13", ""]); // the $12.50 split part
  assert.equal(sumRow("Food").classList.contains("group-row"), true);
  assert.deepEqual(sumCells("Food"), ["$60", ...Array(11).fill(""), "$60", "$60", ""]);
  assert.equal(sumRow("Subtotal"), undefined, "the group header row is the subtotal");
  assert.equal(sumRow("Food").closest(".sum-block").querySelector("tr"), sumRow("Food"), "each group is its own table, header row first");
  assert.ok($$("#summaryBody .sum-block").length > 3);
  assert.equal($$("#summaryBody .sum-head thead th").length, 16, "one column header for all the tables");
  assert.deepEqual(sumCells("Uncategorized"), ["$8", ...Array(11).fill(""), "$8", "$8", ""]); // the $7.50 remainder has no category
  assert.equal(sumCells("Travel").join(""), "", "unused categories are listed, blank");
});

test("summary: clicking a cell opens Transactions filtered to that category and month", async () => {
  sumRow("Groceries").children[1].click();
  await settle();
  assert.equal($("#tab-transactions").hidden, false);
  const checked = $$("#filterCategory input[data-id]").filter((c) => c.checked).map((c) => c.dataset.id);
  assert.deepEqual(checked, ["groceries"]);
  assert.match($("#filterCategory summary").textContent, /Categories: Groceries/);
  assert.equal($("#filterDate").value, "2026-11");
  assert.deepEqual($$("tr.tx").map((r) => r.children[2].textContent), ["SAFEWAY #1439 SANTA CLARA CA"], "split part matches");
  button("#filterCategory", "All but Archive").click();
  $("#filterDate").value = ""; fire($("#filterDate"), "change");
  assert.equal($$("tr.tx").length, 2);
});

test("category filter: bold group boxes select a whole group; custom date range", async () => {
  const groupBox = $$("#filterCategory label.cb.group").find((l) => l.textContent === "Food").querySelector("input");
  button("#filterCategory", "None").click();
  assert.equal($$("tr.tx").length, 0);
  groupBox.checked = true; fire(groupBox, "change");
  assert.deepEqual($$("#filterCategory input[data-id]").filter((c) => c.checked).map((c) => c.dataset.id), ["groceries", "dining"]);
  assert.equal($$("tr.tx").length, 1, "SAFEWAY (its groceries part)");
  button("#filterCategory", "All but Archive").click();
  $("#filterDate").value = "custom"; fire($("#filterDate"), "change");
  assert.equal($("#dateRange").hidden, false);
  $("#dateFrom").value = "2026-11-11"; fire($("#dateFrom"), "change");
  assert.deepEqual($$("tr.tx").map((r) => r.children[1].textContent), ["11-13-2026"]);
  $("#dateFrom").value = ""; $("#filterDate").value = ""; fire($("#filterDate"), "change");
  assert.equal($$("tr.tx").length, 2);
});

// jsdom has no layout (every rect is 0x0), so clientY -1 = "above everything", +1 = "below everything"
function dragTo(handle, target, clientY) {
  const item = handle.closest(".cat-row, .cat-group");
  fire(handle, "pointerdown");
  assert.equal(item.draggable, true, "only the handle makes the row draggable");
  fire(item, "dragstart");
  target.dispatchEvent(new window.MouseEvent("dragover", { bubbles: true, cancelable: true, clientY }));
  fire(item, "dragend");
}

test("Edit categories (on Summary): drag handles reorder groups and move categories between groups", async () => {
  await go("#summary");
  $("#editCategories").click();
  assert.equal($("#editCategories").hidden, true);
  const groups = () => $$("#summaryBody .cat-group");
  const names = (g) => [...g.querySelectorAll(".cat-row input")].map((i) => i.value);
  assert.equal($$("#summaryBody select").length, 0, "no move-to-group dropdown");
  assert.ok(!$("#summaryBody").textContent.match(/[▲▼]/), "no arrow buttons");
  assert.ok(groups().every((g) => g.querySelector(".drag-handle").textContent === "☰"));

  // drag the first group to the bottom
  const firstGroupName = groups()[0].querySelector(".cat-group-name").value;
  dragTo(groups()[0].querySelector(":scope > .row .drag-handle"), $("#summaryBody .cat-groups"), 1);
  assert.equal(groups().at(-1).querySelector(".cat-group-name").value, firstGroupName);

  // drag "Subscriptions" to the top of the first group: its group follows where it was dropped
  const subs = $$("#summaryBody .cat-row").find((r) => r.querySelector("input").value === "Subscriptions");
  dragTo(subs.querySelector(".drag-handle"), groups()[0].querySelector(".cat-list"), -1);
  assert.equal(names(groups()[0])[0], "Subscriptions");
  assert.equal($$("#summaryBody .cat-row input").filter((i) => i.value === "Subscriptions").length, 1, "moved, not copied");

  [...groups()[0].querySelectorAll("button")].find((b) => b.textContent === "+ Category").click();
  const inputs = groups()[0].querySelectorAll(".cat-row input");
  inputs[inputs.length - 1].value = "Pharmacy";
  fire(inputs[inputs.length - 1], "input");
  const subsRow = $$("#summaryBody .cat-row").find((r) => r.querySelector("input").value === "Subscriptions");
  assert.equal(subsRow.querySelector("button[title^='Used by']").disabled, true, "in-use category can't be deleted");

  // a section break before the 4th group leaves a bigger gap there
  const g4 = groups()[3].querySelector(".cat-group-name").value;
  [...groups()[3].querySelectorAll("button")].find((b) => b.textContent === "Section break").click();
  assert.ok(groups()[3].classList.contains("section-start"));

  button("#summaryBody", "Save categories").click();
  assert.equal($("#editCategories").hidden, false, "back to the summary");
  assert.ok(sumRow(g4).closest(".sum-block").classList.contains("section-start"));
  assert.equal(sumRow("Pharmacy") != null, true);
  await settle();
  assert.equal(pending(), 2);
  await go("#transactions");
  assert.ok([...rowOf("NETFLIX").querySelectorAll("option")].some((o) => o.textContent === "Pharmacy"), "row dropdowns updated instantly");
});

test("Cancel in the category editor throws the draft away", async () => {
  await go("#summary");
  $("#editCategories").click();
  $("#summaryBody .cat-group-name").value = "Renamed"; fire($("#summaryBody .cat-group-name"), "input");
  assert.equal($("#catDirty").textContent, "Unsaved changes");
  button("#summaryBody", "Cancel").click();
  assert.equal(sumRow("Renamed"), undefined);
  assert.equal(pending(), 2, "nothing new queued");
});

test("Save now pushes everything as ONE commit, then shows saved", async () => {
  $("#saveNow").click();
  await settle();
  assert.equal(gh.log().length, commitsAtStart + 2);
  assert.match(gh.log()[0], /1 transaction edit \+ categories/);
  const nf = await onGitHub("NETFLIX");
  assert.equal(nf.category, "subscriptions");
  assert.equal(nf.note, "family plan");
  const sw = await onGitHub("SAFEWAY");
  assert.deepEqual(sw.splits.map((s) => [s.amountCents, s.category, !!s.remainder]), [[-1250, "health", false], [-6000, "groceries", false], [-750, null, true]]);
  const saved = await store.getCategories();
  assert.ok(saved.groups[0].categories.some((c) => c.name === "Pharmacy"));
  assert.equal(saved.groups[0].categories[0].name, "Subscriptions", "group membership saved from the drop position");
  assert.equal(saved.groups[3].sectionBreak, true);
  assert.equal(pending(), 0);
  assert.match($("#saveState").textContent, /All changes saved/);
  assert.equal($("#saveNow").disabled, true);
  const ev = new window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, false, "no warning once saved");
});

test("unsaved edits survive a reload (overlaid from the outbox)", async () => {
  await go("#transactions");
  const sel = rowOf("NETFLIX").querySelector("select");
  sel.value = "entertainment"; fire(sel, "change");
  await settle();
  $("#reload").click();
  await settle();
  assert.equal(rowOf("NETFLIX").querySelector("select").value, "entertainment", "still shown after reload, before saving");
  assert.equal((await onGitHub("NETFLIX")).category, "subscriptions");
});

test("counted-amount override from the expanded row: struck-through bank amount, summary counts the override", async () => {
  await go("#transactions");
  rowOf("NETFLIX").children[2].click(); // expand
  const detail = () => rowOf("NETFLIX").nextElementSibling;
  const btn = (text) => [...detail().querySelectorAll(".override-editor button")].find((b) => b.textContent === text);
  btn("Don't count ($0)").click();
  assert.match(rowOf("NETFLIX").children[3].textContent, /-\$12\.99\s+\$0\.00/);
  await go("#summary");
  assert.equal(sumRow("Entertainment").children[1].textContent, "", "not counted any more");
  await go("#transactions");
  detail().querySelector(".override-editor input").value = "5";
  btn("Set").click();
  assert.match(rowOf("NETFLIX").children[3].textContent, /-\$5\.00$/);
  btn("Use bank amount").click();
  assert.equal(rowOf("NETFLIX").children[3].textContent, "-$12.99");
  // a split transaction can't be zeroed until the split is removed (and nothing half-applies)
  const sw = rowOf("SAFEWAY").nextElementSibling;
  [...sw.querySelectorAll(".override-editor button")].find((b) => b.textContent === "Don't count ($0)").click();
  assert.match(rowOf("SAFEWAY").nextElementSibling.querySelector(".override-editor .bad").textContent, /can't be split/);
  assert.match(rowOf("SAFEWAY").textContent, /Split · 3/);
});

test("Archive: hidden from the list and the summary unless ticked in the category filter", async () => {
  await go("#transactions");
  const sel = rowOf("NETFLIX").querySelector("select");
  sel.value = "archive"; fire(sel, "change");
  fire($("#search"), "input"); // re-render the list
  assert.equal(rowOf("NETFLIX"), undefined, "hidden by default");
  assert.match($("#count").textContent, /1 archived hidden/);
  const arch = $("#filterCategory input[data-id='archive']");
  arch.checked = true; fire(arch, "change");
  assert.ok(rowOf("NETFLIX"), "shown when Archive is ticked");
  assert.ok(rowOf("NETFLIX").querySelector("select").classList.contains("archived"));
  await go("#summary");
  assert.equal(sumRow("Archive"), undefined);
  assert.equal(sumCells("Entertainment").join(""), "", "not counted anywhere");
});

test("AI categorize panel: scope = table rows → Claude → table review with After column → apply category + notes", async () => {
  await go("#settings");
  $("#sAnthropicKey").value = "sk-test";
  button("#aiSettingsPanel", "Save").click();
  await settle();
  assert.equal(JSON.parse(localStorage.getItem("fd:settings")).anthropicKey, "sk-test");
  assert.equal($("#sAnthropicKey").value, "", "key not shown back");
  assert.equal($("#sAiModel").value, "claude-haiku-5-5", "cheap model by default");

  await go("#transactions"); // Archive is still ticked from the previous test, so both rows show
  assert.equal($$("tr.tx").length, 2);
  $("#aiOpen").click();
  await settle();
  assert.ok(document.body.classList.contains("ai-open"));
  assert.equal($$("#aiPanel textarea").length, 2, "session notes + (collapsed) AI notes; no user notes");
  assert.equal($("#aiPanel details.notes-editor").open, false, "AI notes collapsed by default");
  assert.match($("#aiPanel .notes-editor textarea").value, /Categorization notes/);
  assert.match($("#aiPanel .ai-scope").textContent, /^0 transactions .* 1 split skipped · 1 already categorized skipped/);
  const only = [...$$("#aiPanel label.cb")].find((l) => /Only uncategorized/.test(l.textContent)).querySelector("input");
  only.checked = false; fire(only, "change");
  await settle();
  assert.match($("#aiPanel .ai-scope").textContent, /^1 transaction from the table/);
  $("#aiSession").value = "Netflix is a subscription, not archived. Streaming services are always Subscriptions."; fire($("#aiSession"), "input");

  claude.reply = 'SET subscriptions WHERE text "NETFLIX"  # streaming\nSET bogus WHERE ids 1\n\nNOTES:\n- Streaming services (Netflix etc.) are Subscriptions, never Archive.\n';
  $("#aiRun").click();
  await settle();
  const body = claude.requests.at(-1);
  assert.equal(body.model, "claude-haiku-5-5");
  assert.match(body.messages[0].content, /NETFLIX\.COM/);
  assert.doesNotMatch(body.messages[0].content, /SAFEWAY #1439 SANTA CLARA CA\|/, "split transaction not sent");
  assert.match(body.messages[0].content, /My notes for this session:\nNetflix is a subscription/);
  assert.match(body.messages[0].content, /AI NOTES:\n# Categorization notes/);

  // review happens in the table: only affected rows, with an After column
  assert.ok(document.body.classList.contains("reviewing"));
  assert.equal($("#reviewBanner").hidden, false);
  assert.deepEqual($$("#txns thead th").map((th) => th.textContent).slice(-2), ["Before", "After (AI)"]);
  assert.deepEqual($$("tr.tx").map((r) => r.children[2].textContent), ["NETFLIX.COM"]);
  assert.equal(rowOf("NETFLIX").querySelector("td.after-col").textContent, "Subscriptions");
  const panelApply = () => [...$$("#aiPanel button")].find((b) => b.textContent.startsWith("Apply"));
  assert.equal(panelApply().textContent, "Apply 1 change + notes", "approve button at the top of the panel");
  assert.match($("#aiPanel .notes-diff").textContent, /\+ - Streaming services \(Netflix etc\.\) are Subscriptions/);
  assert.match($("#aiPanel").textContent, /1 line of the reply couldn't be used/);
  const after = rowOf("NETFLIX").querySelector("td.after-col input");
  after.checked = false; fire(after, "change");
  await settle();
  assert.equal(panelApply().textContent, "Apply 0 changes + notes");
  rowOf("NETFLIX").querySelector("td.after-col input").checked = true; fire(rowOf("NETFLIX").querySelector("td.after-col input"), "change");
  await settle();
  assert.equal($("#aiSession"), null, "panel shows the review, not the form");

  panelApply().click();
  await settle();
  assert.ok(!document.body.classList.contains("reviewing"), "back to the normal table");
  const r = rowOf("NETFLIX");
  assert.equal(r.querySelector("select").value, "subscriptions");
  assert.equal(r.querySelector("input.cell-input").value, "family plan", "note untouched");
  assert.match(gh.files().get("ai-notes.md"), /Streaming services \(Netflix etc\.\) are Subscriptions/, "AI notes grew");
  assert.equal($("#aiSession").value, "", "session notes cleared after the run");

  await go("#logs");
  const card = $("#logsList .ai-run");
  assert.match(card.querySelector(".pill").textContent, /applied/);
  assert.match(card.textContent, /AI notes saved/);
});

test("one-time only: the AI isn't asked to remember, and NOTES in the reply are ignored", async () => {
  await go("#transactions");
  $("#aiOpen").click(); // (already open: no-op)
  await settle();
  const oneTime = $("#aiOneTime");
  oneTime.checked = true; fire(oneTime, "change");
  $("#aiSession").value = "Archive everything before 2026-11-12."; fire($("#aiSession"), "input");
  claude.reply = 'SET archive WHERE dates 2000-01-01..2026-11-11\nNOTES:\n- archive old stuff\n';
  $("#aiRun").click();
  await settle();
  const body = claude.requests.at(-1);
  assert.match(body.system, /one-time only: do NOT write NOTES/);
  assert.match(body.messages[0].content, /My notes for this session \(one-time only, don't remember them\)/);
  assert.equal($("#aiPanel .notes-change"), null, "no notes update offered");
  assert.equal([...$$("#aiPanel button")].find((b) => b.textContent.startsWith("Apply")).textContent, "Apply 1 change");
  [...$$("#aiPanel button")].find((b) => b.textContent === "Discard").click();
  await settle();
  assert.equal(rowOf("NETFLIX").querySelector("select").value, "subscriptions", "discarded: nothing changed");
  oneTime.checked = false;
  const o2 = $("#aiOneTime"); o2.checked = false; fire(o2, "change");
});

test("Notes only: nothing from the table is sent; the reply becomes a notes update to approve", async () => {
  await go("#transactions");
  await settle();
  const cb = $("#aiNotesOnly");
  cb.checked = true; fire(cb, "change");
  await settle();
  assert.equal($("#aiPanel .ai-scope"), null, "no scope / category picker in notes-only mode");
  assert.equal($("#aiPanel .cat-picker"), null);
  assert.equal($("#aiRun").textContent, "Update notes");
  assert.equal($("#aiRun").disabled, true, "needs something to remember");
  $("#aiSession").value = "Venmo to my mom is Hangout with family."; fire($("#aiSession"), "input");
  assert.equal($("#aiRun").disabled, false);

  const before = gh.files().get("ai-notes.md");
  claude.reply = "```\n" + before.trim() + "\n- Venmo to mom: Hangout with family.\n```";
  $("#aiRun").click();
  await settle();
  const body = claude.requests.at(-1);
  assert.match(body.system, /Merge it into the current notes/);
  assert.doesNotMatch(body.messages[0].content, /NETFLIX|SAFEWAY|COFFEE/, "no transactions sent");
  assert.match(body.messages[0].content, /What I want you to remember:\nVenmo to my mom/);

  assert.ok(!document.body.classList.contains("reviewing"), "the table isn't put into review mode");
  assert.equal($("#reviewBanner").hidden, true, "table unchanged");
  assert.deepEqual([...$$("#aiPanel .notes-diff .add")].map((d) => d.textContent), ["+ - Venmo to mom: Hangout with family."], "code fences stripped; only the new line is added");
  const apply = [...$$("#aiPanel button")].find((b) => b.textContent.startsWith("Apply"));
  assert.equal(apply.textContent, "Apply 0 changes + notes");
  apply.click();
  await settle();
  assert.match(gh.files().get("ai-notes.md"), /Venmo to mom: Hangout with family/);

  await go("#logs");
  assert.match($("#logsList .ai-run").textContent, /notes only/);
  await go("#transactions");
  await settle();
  const cb2 = $("#aiNotesOnly"); cb2.checked = false; fire(cb2, "change");
  await settle();
});

test("Logs: long results collapse to the first few rows, actions sit above them", async () => {
  const proposals = Array.from({ length: 8 }, (_, i) => ({ key: `x/${i}`, date: "2026-11-0" + (i + 1), description: `SHOP ${i}`, note: "", amountCents: -100 * (i + 1), from: null, to: "groceries", rule: 0, selected: true }));
  const runs = JSON.parse(localStorage.getItem("fd:aiRuns"));
  runs.unshift({ id: "big", at: new Date().toISOString(), status: "review", model: "claude-haiku-5-5", scope: { label: "all" }, instructions: "", txCount: 8, rules: [{ text: 'SET groceries WHERE text "SHOP"', category: "groceries", matched: 8 }], errors: [], proposals, usage: { input_tokens: 1, output_tokens: 1 }, cost: 0 });
  localStorage.setItem("fd:aiRuns", JSON.stringify(runs));
  await go("#summary"); await go("#logs");
  const card = $("#logsList .ai-run");
  assert.equal(card.querySelectorAll(".ai-table tr").length, 5);
  const apply = [...card.querySelectorAll("button")].find((b) => b.textContent === "Apply 8 changes");
  const table = card.querySelector(".ai-table");
  assert.ok(apply.compareDocumentPosition(table) & window.Node.DOCUMENT_POSITION_FOLLOWING, "Apply comes before the rows");
  [...card.querySelectorAll("button")].find((b) => b.textContent === "Show all 8").click();
  await settle();
  assert.equal($("#logsList .ai-run").querySelectorAll(".ai-table tr").length, 8);
  [...$("#logsList .ai-run").querySelectorAll("button")].find((b) => b.textContent === "Discard").click();
  await settle();
});

test("Category column: blank strip + drag select; instant Ctrl+C / Ctrl+V with no bar; Undo; Delete; shift/ctrl-click", async () => {
  await store.commitImport({
    accountId: acct.id, updates: [], removeIds: [], meta: {},
    add: [
      { date: "2026-11-05", amountCents: -500, description: "COFFEE ONE", status: "posted" },
      { date: "2026-11-04", amountCents: -600, description: "COFFEE TWO", status: "posted" },
      { date: "2026-11-03", amountCents: -700, description: "COFFEE THREE", status: "posted" },
    ],
  });
  $("#reload").click();
  await settle();
  await go("#transactions");
  const cell = (text) => rowOf(text).querySelector("td.cat-cell");
  const mouse = (node, type, opts = {}) => node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...opts }));
  const key = (k, opts = {}) => document.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
  const coffees = () => ["COFFEE ONE", "COFFEE TWO", "COFFEE THREE"].map((d) => rowOf(d).querySelector("select").value);

  // a plain click on the dropdown opens the search popup (not the native list) and selects that cell
  const down = new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  cell("NETFLIX").querySelector("select").dispatchEvent(down);
  assert.equal(down.defaultPrevented, true, "native dropdown held back until we know it isn't a drag");
  mouse(document.body, "mouseup");
  assert.equal(document.activeElement, $(".cat-pop .cat-pop-q"), "search box focused");
  assert.equal($(".cat-pop .cat-pop-item.hi").textContent, "Subscriptions", "the current category is highlighted");
  document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal($(".cat-pop"), null, "Esc closes it");
  assert.ok(cell("NETFLIX").classList.contains("selected"), "...and keeps the cell selected");
  key("c", { ctrlKey: true });
  assert.ok(cell("NETFLIX").classList.contains("copied"), "copied cell is outlined");

  // clicking the blank strip (the cell itself, not the dropdown) only selects
  mouse(cell("COFFEE ONE"), "mousedown"); mouse(document.body, "mouseup");
  assert.notEqual(document.activeElement?.tagName, "SELECT", "no dropdown from the blank strip");
  assert.equal($$("#txns td.cat-cell.selected").length, 1);

  // drag down the column, then paste: instant, no toolbar or prompt
  mouse(cell("COFFEE ONE"), "mousedown");
  mouse(cell("COFFEE TWO"), "mouseover");
  mouse(rowOf("COFFEE THREE").children[2], "mouseover"); // anywhere on the row counts
  mouse(document.body, "mouseup");
  assert.equal($$("#txns td.cat-cell.selected").length, 3);
  key("v", { ctrlKey: true });
  assert.deepEqual(coffees(), ["subscriptions", "subscriptions", "subscriptions"], "applied synchronously");
  assert.equal($("#selBar"), null, "no bar");
  assert.equal($$("#txns td.cat-cell.flash").length, 3, "changed cells flash");
  assert.equal($$("#txns td.cat-cell.selected").length, 3, "selection survives the paste");

  key("z", { ctrlKey: true });
  assert.deepEqual(coffees(), ["", "", ""], "Ctrl+Z undoes the paste");
  key("v", { ctrlKey: true });
  key("Delete");
  assert.deepEqual(coffees(), ["", "", ""]);
  assert.ok(rowOf("COFFEE ONE").querySelector("select").classList.contains("uncat"));

  // shift-click extends from the last clicked cell; split rows are skipped on paste
  mouse(cell("SAFEWAY"), "mousedown"); mouse(document.body, "mouseup");
  mouse(cell("COFFEE TWO"), "mousedown", { shiftKey: true });
  assert.equal($$("#txns td.cat-cell.selected").length, 4);
  key("v", { ctrlKey: true });
  assert.deepEqual(coffees(), ["subscriptions", "subscriptions", ""]);
  assert.match(rowOf("SAFEWAY").textContent, /Split · 3/, "split untouched");
  mouse(cell("NETFLIX"), "mousedown", { ctrlKey: true });
  assert.equal($$("#txns td.cat-cell.selected").length, 3, "ctrl-click toggles one cell");

  // clicking elsewhere clears the selection; Esc clears the copy too
  mouse($(".brand"), "mousedown");
  assert.equal($$("#txns td.cat-cell.selected").length, 0);
  key("Escape");
  assert.equal($$("#txns td.cat-cell.copied").length, 0);

  // the whole paste went to the outbox in one write
  await settle();
  const states = Object.values(outboxNow().tx).map((e) => e.state.category);
  assert.ok(states.filter((c) => c === "subscriptions").length >= 2);
});

test("Category column keyboard: arrows move like Excel; typing searches anywhere in the name; Enter picks and moves down", async () => {
  await go("#transactions");
  const cell = (text) => rowOf(text).querySelector("td.cat-cell");
  const mouse = (node, type, opts = {}) => node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...opts }));
  const kev = (k, opts = {}) => new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts });
  const key = (k, opts = {}) => document.dispatchEvent(kev(k, opts));
  const popKey = (k) => $(".cat-pop .cat-pop-q").dispatchEvent(kev(k));
  const typeIn = (text) => { const q = $(".cat-pop .cat-pop-q"); q.value = text; fire(q, "input"); };
  const first = () => $(".cat-pop .cat-pop-item.hi span").textContent;
  const txRows = () => [...$$("#txns tr.tx")];
  const selRows = () => [...$$("#txns td.cat-cell.selected")].map((td) => td.closest("tr"));
  const val = (text) => rowOf(text).querySelector("select").value;

  mouse(cell("COFFEE ONE"), "mousedown"); mouse(document.body, "mouseup");
  const before = val("COFFEE ONE");
  const i = txRows().indexOf(rowOf("COFFEE ONE"));
  const down = kev("ArrowDown");
  document.dispatchEvent(down);
  assert.ok(down.defaultPrevented);
  assert.equal(val("COFFEE ONE"), before, "arrow keys never cycle the category");
  assert.deepEqual(selRows(), [txRows()[i + 1]], "↓ moves to the cell below");
  key("ArrowUp");
  assert.deepEqual(selRows(), [rowOf("COFFEE ONE")], "↑ moves back");
  key("ArrowDown", { shiftKey: true });
  assert.deepEqual(selRows(), [rowOf("COFFEE ONE"), txRows()[i + 1]], "Shift+↓ extends");
  key("ArrowUp");
  assert.deepEqual(selRows(), [rowOf("COFFEE ONE")]);

  // start typing: the search popup opens with that letter; matches anywhere in the name, in any order
  key("m");
  assert.equal($(".cat-pop .cat-pop-q").value, "m");
  typeIn("medical"); assert.equal(first(), "Health & Medical", "a word in the middle of the name");
  typeIn("health med"); assert.equal(first(), "Health & Medical", "kept typing: still matches");
  typeIn("med health"); assert.equal(first(), "Health & Medical", "any word order");
  typeIn("hm"); assert.equal(first(), "Health & Medical", "initials");
  typeIn("zzzz"); assert.ok($(".cat-pop .cat-pop-none"), "no match: says so");
  typeIn("groc");
  popKey("Enter");
  assert.equal($(".cat-pop"), null);
  assert.equal(val("COFFEE ONE"), "groceries", "Enter picks");
  assert.deepEqual(selRows(), [txRows()[i + 1]], "...and moves down, like Excel");
  key("z", { ctrlKey: true });
  assert.equal(val("COFFEE ONE"), before, "Ctrl+Z undoes it");

  // several cells selected: the pick goes to all of them
  mouse(cell("COFFEE ONE"), "mousedown"); mouse(document.body, "mouseup");
  mouse(cell("COFFEE THREE"), "mousedown", { shiftKey: true });
  key("e"); typeIn("entertain"); popKey("Enter");
  assert.deepEqual(["COFFEE ONE", "COFFEE TWO", "COFFEE THREE"].map(val), ["entertainment", "entertainment", "entertainment"]);
  key("z", { ctrlKey: true });
  key("Escape");
});

test("category search ranking", async () => {
  const { matchScore } = await import("../web/cat-dropdown.js");
  const rank = (q, names) => names.map((n) => [n, matchScore(q, n)]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const names = ["Groceries", "Restaurants", "Health & Medical", "Home Maintenance", "Gas", "Car Insurance", "Insurance - Home"];
  assert.deepEqual(rank("gas", names).slice(0, 1), ["Gas"], "exact first");
  assert.equal(rank("ins", names)[0], "Insurance - Home", "name that starts with it beats a later word");
  assert.equal(rank("home ins", names)[0], "Insurance - Home", "every word counts, any order");
  assert.equal(rank("aurant", names)[0], "Restaurants", "inside a word");
  assert.equal(rank("hlth", names)[0], "Health & Medical", "letters in order");
  assert.equal(matchScore("xyz", "Groceries"), -1);
  assert.equal(matchScore("food gro", "Groceries", "Food"), 400 - "groceries".length / 100, "group name helps");
});

test("predictions inline: a row under each category, Monthly at the far right; lock + one-offs; group sums; toggle", async () => {
  await go("#summary");
  assert.equal($("#sumSide"), null, "the Minimize/Maximize toggle is gone");
  assert.equal($("#sumMode"), null, "no separate Predict view");
  $("#editCategories").click();
  assert.equal($$("#summaryBody .cat-groups").length, 1, "one column of groups");
  button("#summaryBody", "Cancel").click();
  const groupName = "Food"; // Groceries' group

  // every category has a prediction row right under it; the Monthly box is the last column
  assert.equal($("#sumPred").classList.contains("on"), false, "not editing by default");
  assert.equal($("#sumPred").textContent, "Edit predictions");
  assert.equal($("#sumInline"), null, "no separate Show predicted button");
  $("#sumPred").click();
  assert.equal($("#sumPred").classList.contains("on"), true);
  const heads = $$("#summaryBody thead th").map((th) => th.textContent);
  assert.deepEqual(heads.slice(-4), ["Total", "Avg / mo", "Monthly", "Last year"], "no separate Predicted / mo column; Last year at the far right");
  const predRow = (label) => sumRow(label).nextElementSibling;
  assert.ok(predRow("Travel").classList.contains("pred-row"));
  const inputsOf = (label) => [...predRow(label).querySelectorAll("input")];
  const months = inputsOf("Travel").slice(0, 12);
  const monthly = inputsOf("Travel")[12];
  assert.equal(inputsOf("Travel").length, 13);
  assert.equal(monthly.closest("td"), predRow("Travel").lastElementChild.previousElementSibling, "Monthly is at the far right (before Last year)");
  assert.equal(predRow("Travel").lastElementChild.textContent, "", "no predictions in the Last year column");
  assert.equal(months[0].closest("td").cellIndex, sumRow("Travel").children[1].cellIndex, "months line up with the actual months");
  const year = $("#sumYear").value;

  // Monthly fills and locks all 12 months
  monthly.value = "100"; fire(monthly, "change");
  assert.ok(months.every((i) => i.value === "100" && i.readOnly), "filled and locked");
  const tds = (tr) => [...tr.children].map((td) => td.textContent);
  assert.equal(tds(predRow("Travel"))[13], "$1,200", "predicted total under Total");
  assert.equal(predRow("Travel").children[14].textContent, "$100", "predicted average per month under Avg / mo, in the prediction row");
  months[5].value = "5"; fire(months[5], "change");
  assert.equal(months[5].value, "100", "locked months can't be changed");

  // single months: a one-off spreads over the year
  const g = inputsOf("Groceries");
  g[5].value = "1,200"; fire(g[5], "change");
  g[6].value = "240.50"; fire(g[6], "change");
  assert.equal(tds(predRow("Groceries"))[13], "$1,441");
  assert.equal(predRow("Groceries").children[14].textContent, "$120");
  assert.equal(g[0].readOnly, false);
  assert.equal(sumRow(groupName).children[6].querySelector(".agg-pred").textContent, "$1,200", "the group header shows its predicted sum under the actual, per month");
  assert.ok(!predRow(groupName).classList.contains("pred-row"), "no separate group prediction row");
  assert.equal(sumRow(groupName).children[14].querySelector(".agg-pred").textContent, "$120", "group: predicted average under its Avg / mo");
  assert.ok(predRow("Groceries").children[14].classList.contains("pred") && predRow("Groceries").querySelector(".pred-input"), "predicted values are styled as predicted (gray)");
  g[7].value = "abc"; fire(g[7], "change");
  assert.equal(g[7].value, "", "bad input is put back");
  assert.match($("#status").textContent, /isn't an amount/);

  // clearing Monthly keeps the filled months, now editable
  monthly.value = ""; fire(monthly, "change");
  assert.ok(months.every((i) => i.value === "100" && !i.readOnly));
  months[0].value = "400"; fire(months[0], "change");
  assert.equal(predRow("Travel").children[14].textContent, "$125");

  // stop editing: the entry rows go, the predicted amounts stay (small, under the actual ones)
  $("#sumPred").click();
  assert.equal($$("#summaryBody tr.pred-row").length, 0);
  assert.equal(sumRow(groupName).children[6].querySelector(".agg-pred").textContent, "$1,200", "group predicted always shown");
  assert.equal(sumRow("Groceries").children[6].querySelector(".agg-pred").textContent, "$1,200", "category predicted always shown");
  $("#sumPred").click();
  assert.ok($$("#summaryBody tr.pred-row").length > 0);

  // saved with everything else: one commit with budget.json
  await settle();
  assert.ok(outboxNow().budget, "buffered in the outbox");
  $("#saveNow").click();
  await settle();
  assert.match(gh.log()[0], /budget/);
  const saved = JSON.parse(gh.files().get("budget.json"));
  assert.deepEqual(saved.years[year].travel, { months: [40000, ...Array(11).fill(10000)] });
  assert.deepEqual(saved.years[year].groceries.months.slice(5, 7), [120000, 24050]);

  // reload: budget comes back from GitHub
  $("#reload").click();
  await settle();
  assert.equal(predRow("Groceries").children[14].textContent, "$120");
  const gm = inputsOf("Groceries")[12];
  gm.value = "50"; fire(gm, "change"); // left unsaved for the export test
  assert.equal(predRow("Groceries").children[14].textContent, "$50");
});

test("financial year: Nov–Oct by default, named by the year it ends in; adjustable in Settings; group colors", async () => {
  await go("#summary");
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
  assert.equal($("#sumRange").textContent, "Nov 2026 – Oct 2027", "Nov 2026 transactions belong to 2027");
  assert.equal($$("#summaryBody thead th")[1].textContent, "Nov");
  assert.ok(sumRow("Subscriptions").children[1].textContent, "November spending shows under 2027");
  assert.ok(sumRow("Subscriptions").dataset.key === "subscriptions", "rows are keyed (keeps your place when predictions are shown or hidden)");
  assert.deepEqual($$("#summaryBody thead th").slice(1, 4).map((th) => th.textContent), ["Nov", "Dec", "Jan"]);

  // clicking a cell / the year filters Transactions by the financial year
  sumRow("Subscriptions").querySelector("td.label a").click();
  await settle();
  assert.equal($("#filterDate").value, "fy:2027");
  assert.match($("#filterDate").selectedOptions[0].textContent, /All of 2027 \(Nov 2026 – Oct 2027\)/);
  assert.ok($$("tr.tx").length >= 1);
  button("#filterCategory", "All but Archive").click();
  $("#filterDate").value = ""; fire($("#filterDate"), "change");

  // Settings: start in January = calendar years; predictions keep their calendar months
  const before = structuredClone(outboxNow().budget?.doc);
  await go("#settings");
  assert.equal($("#sFyStart").value, "11");
  assert.match($("#yearPanel").textContent, /This year is \d{4}: Nov \d{4} – Oct \d{4}/);
  $("#sFyStart").value = "1"; fire($("#sFyStart"), "change");
  await settle();
  const cal = outboxNow().budget.doc;
  assert.equal(cal.fyStart, 1);
  assert.equal(cal.years["2026"].travel.months[10], 40000, "Nov 2026's prediction is now in calendar 2026, still November");
  assert.equal(cal.years["2027"].travel.months[0], 10000);
  await go("#summary");
  $("#sumYear").value = "2026"; fire($("#sumYear"), "change");
  assert.equal($("#sumRange").textContent, "", "calendar years need no range");
  assert.deepEqual([$$("#summaryBody thead th")[1].textContent, $$("#summaryBody thead th")[12].textContent], ["Jan", "Dec"]);
  assert.ok(sumRow("Subscriptions").children[11].textContent, "Nov 2026 spending in calendar 2026's November column");
  await go("#settings");
  $("#sFyStart").value = "11"; fire($("#sFyStart"), "change");
  await settle();
  if (before) assert.deepEqual(outboxNow().budget.doc, { ...before, fyStart: 11 }, "round trip");

  // group colors: picked in Edit categories, shown on the Summary
  await go("#summary");
  $("#editCategories").click();
  const firstGroup = $("#summaryBody .cat-group");
  const gname = firstGroup.querySelector(".cat-group-name").value;
  const color = firstGroup.querySelector("input.group-color");
  color.value = "#cc3300"; fire(color, "input");
  assert.equal(firstGroup.querySelector("button[title='No color']").hidden, false);
  button("#summaryBody", "Save categories").click();
  const gRow = sumRow(gname);
  assert.match(gRow.style.background, /rgb\(245, 214, 204\)/, "group row tinted (20% of the color)");
  assert.match(gRow.querySelector("td.label").style.boxShadow, /204, 51, 0|#cc3300/i);
  await settle();
  assert.equal(outboxNow().categories.doc.groups.find((g) => g.name === gname).color, "#cc3300");
});

test("Settings → Export all data: a zip of every data-repo file + browser state, saved first, no secrets", async () => {
  const { inflateRawSync } = await import("node:zlib");
  const unzip = (buf) => { // reads the central directory
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const end = buf.length - 22;
    assert.equal(dv.getUint32(end, true), 0x06054b50);
    const out = new Map();
    let p = dv.getUint32(end + 16, true);
    for (let i = 0; i < dv.getUint16(end + 10, true); i++) {
      const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), nameLen = dv.getUint16(p + 28, true);
      const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
      const lo = dv.getUint32(p + 42, true);
      const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
      const body = buf.subarray(start, start + size);
      out.set(name, new TextDecoder().decode(method === 8 ? inflateRawSync(body) : body));
      p += 46 + nameLen;
    }
    return out;
  };
  localStorage.setItem("fd:settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("fd:settings")), anthropicKey: "sk-ant-secret" }));
  assert.ok(pending() > 0, "the previous test left unsaved edits");
  let blob = null;
  const realCreate = URL.createObjectURL;
  URL.createObjectURL = (b) => { blob = b; return "blob:fake"; };
  window.HTMLAnchorElement.prototype.click = function () { this.dataset.clicked = this.getAttribute("download"); };
  try {
    await go("#settings");
    $("#exportBackup").click();
    await settle();
  } finally { URL.createObjectURL = realCreate; }
  assert.ok(blob, "a download was started");
  assert.match($("#backupPanel .status").textContent, /Downloaded finance-backup-\d{4}-\d{2}-\d{2}\.zip/);
  assert.equal(pending(), 0, "pending edits were saved before exporting");

  const zip = unzip(new Uint8Array(await blob.arrayBuffer()));
  const repoFiles = [...gh.files().keys()].sort();
  assert.deepEqual([...zip.keys()].filter((n) => n.startsWith("data/")).map((n) => n.slice(5)).sort(), repoFiles, "every data-repo file");
  for (const f of repoFiles) assert.equal(zip.get(`data/${f}`), gh.files().get(f));
  assert.ok(repoFiles.some((f) => f.startsWith("transactions/")));
  for (const n of ["README.md", "backup.json", "browser/settings.json", "browser/ai-runs.json", "browser/unsaved-edits.json", "browser/ai-draft.json"]) assert.ok(zip.has(n), n);
  assert.ok(JSON.parse(zip.get("browser/ai-runs.json")).length > 0, "the AI log is included");
  assert.equal(JSON.parse(zip.get("backup.json")).repo, "me/finance-data");
  const all = [...zip.values()].join("\n");
  assert.doesNotMatch(all, /sk-ant-secret/, "no API key");
  assert.doesNotMatch(all, /"ghToken"|"anthropicKey"/, "no secret fields");
});

test("Settings tab: connection (token never shown back, can be forgotten) and account colors", async () => {
  await go("#settings");
  assert.equal($("#sOwner").value, "me");
  assert.equal($("#sToken").value, "", "secret not echoed into the page");
  assert.match($("#sToken").placeholder, /saved/);
  assert.ok($("#accountPanel input[type=color]"), "account colors live in Settings");
  assert.equal($("#accountPanel .acct").textContent, "…4242");
  button("#settingsPanel", "Forget token").click();
  await settle();
  assert.equal(JSON.parse(localStorage.getItem("fd:settings")).ghToken, "");
});

test("archived categories: from a chosen month; earlier years keep them; archived months gray, money left in them red", async () => {
  await go("#summary");
  const editRow = (name) => $$("#summaryBody .cat-row, #summaryBody .archived-row").find((r) => r.querySelector("input").value === name);
  const row = (name) => $$("#summaryBody tr").find((r) => r.dataset.key === name);
  const cells = (tr) => [...tr.children].slice(1, 13);

  // archive Subscriptions from Nov 2026 (its Netflix charge is from 2026-11-10) and Travel (no spending)
  $("#editCategories").click();
  editRow("Subscriptions").querySelector("button[title^='Retire']").click();
  const month = editRow("Subscriptions").querySelector("input.archive-month");
  assert.ok(month, "Archive… turns into a month picker");
  month.value = "2026-11"; fire(month, "change");
  editRow("Travel").querySelector("button[title^='Retire']").click();
  const tm = editRow("Travel").querySelector("input.archive-month");
  tm.value = "2026-11"; fire(tm, "change");
  button("#summaryBody", "Save categories").click();
  await settle();
  const saved = outboxNow().categories.doc.groups.flatMap((g) => g.categories);
  assert.equal(saved.find((c) => c.id === "subscriptions").archivedFrom, "2026-11");
  const groupOfSubs = () => outboxNow().categories.doc.groups.find((g) => g.categories.some((c) => c.id === "subscriptions"))?.id;
  const subsGroup = groupOfSubs();
  assert.ok(subsGroup, "still belongs to its group (for earlier years)");

  // in the editor, archived categories sit in the collapsed ARCHIVE section, not in their groups
  $("#editCategories").click();
  const arch = $("#summaryBody details.cat-archive");
  assert.match(arch.querySelector("summary").textContent, /ARCHIVE \(2\)/);
  assert.ok(arch.contains(editRow("Subscriptions")) && arch.contains(editRow("Travel")));
  assert.ok(!$$("#summaryBody .cat-groups .cat-row").some((r) => r.querySelector("input").value === "Subscriptions"));
  // reordering groups keeps them
  const grs = () => $$("#summaryBody .cat-groups > .cat-group");
  dragTo(grs()[0].querySelector(".drag-handle"), grs().at(-1), 99999);
  assert.match($("#summaryBody details.cat-archive summary").textContent, /ARCHIVE \(2\)/);
  button("#summaryBody", "Save categories").click();
  await settle();
  assert.equal(groupOfSubs(), subsGroup, "reordering didn't drop or move the archived category");

  // 2027 (Nov 2026 – Oct 2027): Travel is gone; Subscriptions stays because money is still in it, shown red
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
  assert.equal(row("travel"), undefined, "archived for the whole year with nothing in it: hidden");
  assert.ok(row("subscriptions"), "still has money in it: shown so it can be reassigned");
  assert.match(row("subscriptions").querySelector("td.label").textContent, /archived/);
  const [nov, dec] = cells(row("subscriptions"));
  assert.ok(nov.classList.contains("off") && nov.classList.contains("stray"), "archived month with money: gray + red");
  assert.ok(dec.classList.contains("off") && !dec.classList.contains("stray"));
  const predCells = [...row("subscriptions").nextElementSibling.querySelectorAll("input")];
  assert.ok(predCells[0].disabled && predCells[11].disabled, "no predictions in archived months");

  // 2026 (before it was archived): both are back, nothing grayed
  $("#sumYear").value = "2026"; fire($("#sumYear"), "change");
  assert.ok(row("travel") && row("subscriptions"));
  assert.ok(cells(row("subscriptions")).every((td) => !td.classList.contains("off")));

  // archived from Dec instead: Nov is a normal month again, the rest of the year is gray
  $("#editCategories").click();
  const m2 = editRow("Subscriptions").querySelector("input.archive-month");
  m2.value = "2026-12"; fire(m2, "change");
  button("#summaryBody", "Save categories").click();
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
  const [nov2, dec2] = cells(row("subscriptions"));
  assert.ok(!nov2.classList.contains("off") && !nov2.classList.contains("stray") && nov2.textContent);
  assert.ok(dec2.classList.contains("off"));
  const p2 = [...row("subscriptions").nextElementSibling.querySelectorAll("input")];
  assert.ok(!p2[0].disabled && p2[1].disabled);

  // Transactions: a category archived by a row's date isn't offered, unless the row is still in it (then red)
  $("#editCategories").click();
  const m3 = editRow("Subscriptions").querySelector("input.archive-month");
  m3.value = "2026-11"; fire(m3, "change");
  button("#summaryBody", "Save categories").click();
  await go("#transactions");
  const nf = rowOf("NETFLIX").querySelector("select");
  assert.equal(nf.value, "subscriptions");
  assert.ok(nf.classList.contains("stray"), "still in an archived category: red");
  assert.match(nf.selectedOptions[0].textContent, /\(archived\)/);
  const sw = $$("tr.tx select").find((s) => s.value !== "subscriptions" && s.value !== "travel");
  assert.ok(![...sw.options].some((o) => o.value === "subscriptions" || o.value === "travel"), "archived categories aren't offered");
  nf.value = "groceries"; fire(nf, "change");
  assert.ok(!nf.classList.contains("stray"), "reassigned");

  // AI: rules can't move a transaction into a category archived by its date
  const { evaluateRules } = await import("../web/lib/ai.js");
  const cats = { groups: [{ id: "g", name: "G", categories: [{ id: "old", name: "Old", archivedFrom: "2026-11" }] }] };
  const rules = [{ category: "old", conds: [] }];
  const r = evaluateRules(rules, [{ date: "2026-10-31", category: null }, { date: "2026-11-01", category: null }], {}, cats);
  assert.deepEqual(r.proposals.map((p) => p.t.date), ["2026-10-31"]);

  // unarchive: back for every month
  await go("#summary");
  $("#editCategories").click();
  [...$$("#summaryBody button")].filter((b) => b.textContent === "Unarchive").forEach((b) => b.click());
  assert.equal($$("#summaryBody input.archive-month").length, 0);
  button("#summaryBody", "Save categories").click();
  await settle();
  assert.ok(outboxNow().categories.doc.groups.flatMap((g) => g.categories).every((c) => !c.archivedFrom));
});

test("category notes: the note icon at the left of a category row opens a note; saved with the categories", async () => {
  await go("#summary");
  const btn = () => sumRow("Groceries").querySelector("td.label .note-btn");
  assert.ok(btn(), "every category row has a note icon");
  assert.equal(btn(), sumRow("Groceries").querySelector("td.label").firstChild, "at the very left");
  assert.equal(sumRow("Food").querySelector(".note-btn"), null, "group header rows don't");
  assert.equal(btn().classList.contains("has-note"), false);

  btn().click();
  const ta = window.document.querySelector(".note-pop textarea");
  assert.ok(ta, "a small note box opens");
  ta.value = "  Costco runs count here too  ";
  [...window.document.querySelectorAll(".note-pop button")].find((b) => b.textContent === "Save").click();
  assert.equal(window.document.querySelector(".note-pop"), null);
  assert.ok(btn().classList.contains("has-note"));
  assert.equal(btn().title, "Costco runs count here too", "hover shows the note");
  await settle();
  const saved = outboxNow().categories.doc.groups.flatMap((g) => g.categories).find((c) => c.id === "groceries");
  assert.equal(saved.note, "Costco runs count here too");

  // Esc cancels; clearing the text removes the note
  btn().click();
  window.document.querySelector(".note-pop textarea").value = "changed";
  window.document.querySelector(".note-pop textarea").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(btn().title, "Costco runs count here too");
  btn().click();
  window.document.querySelector(".note-pop textarea").value = "";
  window.document.body.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true })); // click elsewhere saves
  assert.equal(btn().classList.contains("has-note"), false);
  await settle();
  assert.equal(outboxNow().categories.doc.groups.flatMap((g) => g.categories).find((c) => c.id === "groceries").note, undefined);
});

test("predicted amounts always show, small under the actual ones; Edit predictions adds the entry rows (remembered)", async () => {
  await go("#summary");
  if ($("#sumPred").classList.contains("on")) $("#sumPred").click();
  const groceries = () => sumRow("Groceries");
  const food = () => sumRow("Food");
  const preds = [...groceries().querySelectorAll(".agg-pred")];
  assert.equal(preds.length, 14, "a predicted line in every month cell, under Total and under Avg / mo");
  assert.equal(groceries().children[14].querySelector(".agg-pred").textContent, "$50", "predicted average per month under Avg / mo");
  assert.ok(food().querySelector(".agg-pred"), "group headers too");
  assert.equal($$("#summaryBody input.pred-input").length, 0, "no entry boxes until Edit predictions");

  $("#sumPred").click();
  assert.equal($("#sumPred").textContent, "Done editing predictions");
  assert.ok($$("#summaryBody input.pred-input").length > 0);
  assert.equal(groceries().querySelector(".agg-pred"), null, "while editing, the entry row shows them");
  assert.ok(food().querySelector(".agg-pred"), "group sums still shown while editing");
  assert.equal(JSON.parse(localStorage.getItem("fd:summaryView")).predict, true, "remembered");
  $("#sumPred").click();
  assert.equal(groceries().querySelectorAll(".agg-pred").length, 14);
  assert.equal(JSON.parse(localStorage.getItem("fd:summaryView")).predict, false);
});

test("Delta view: each amount becomes predicted − actual (green = better, red = worse), the prediction still under it; groups and categories; remembered", async () => {
  await go("#summary");
  if ($("#sumPred").classList.contains("on")) $("#sumPred").click();
  if ($("#sumDelta").classList.contains("on")) $("#sumDelta").click();
  const num = (t) => (t ? Number(t.replace(/[^0-9]/g, "")) * (/^[−-]/.test(t.trim()) ? -1 : 1) : 0);
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const now = new Date();
  const nowYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const happened = [...$$("#summaryBody .sum-head thead th")].slice(1, 13).map((th) => { const [mo, y] = th.title.split(" "); return `${y}-${String(MON.indexOf(mo) + 1).padStart(2, "0")}` <= nowYm; });
  const cells = (name) => [...sumRow(name).children].slice(1, 13);
  // before: actual on line 1, predicted on line 2
  const before = cells("Groceries").map((td) => ({ actual: num(td.firstChild?.nodeType === 3 ? td.firstChild.textContent : ""), pred: num(td.querySelector(".agg-pred")?.textContent) }));
  assert.ok(before.some((x, m) => happened[m] && (x.actual || x.pred)), "test data has a month that happened");

  $("#sumDelta").click();
  assert.ok($("#sumDelta").classList.contains("on"));
  assert.equal(JSON.parse(localStorage.getItem("fd:summaryView")).delta, true, "remembered");
  cells("Groceries").forEach((td, m) => {
    const sp = td.querySelector(".delta-main");
    assert.ok(sp, "a delta line in each month");
    assert.equal(num(td.querySelector(".agg-pred")?.textContent), before[m].pred, "the prediction stays under it");
    if (!happened[m]) { assert.equal(sp.textContent, "", "no delta for a month still ahead"); return; }
    if (!before[m].actual && !before[m].pred) { assert.equal(sp.textContent, ""); return; }
    const d = before[m].pred - before[m].actual;
    if (Math.abs(d) < 10) { assert.equal(sp.textContent, "", "under $10: nothing"); return; }
    assert.equal(num(sp.textContent), d, `month ${m}: predicted − spent`);
    assert.equal(sp.classList.contains("good"), d > 0);
    assert.equal(sp.classList.contains("bad"), d < 0);
    if (d > 0) assert.match(sp.textContent, /^\+\$/);
  });
  const totalD = before.reduce((a, x, m) => a + (happened[m] ? x.pred - x.actual : 0), 0);
  assert.equal(num(sumRow("Groceries").children[13].querySelector(".delta-main").textContent), Math.abs(totalD) < 10 ? 0 : totalD, "Total: the months so far");
  assert.ok(sumRow("Food").querySelector(".delta-main"), "group rows too");
  assert.ok(sumRow("Food").classList.contains("delta-row"));

  // while editing predictions the deltas follow the entries
  $("#sumPred").click();
  const m0 = happened.findIndex(Boolean);
  const monthly = $('#summaryBody input[aria-label="Groceries monthly prediction"]');
  const was = monthly.value;
  monthly.value = String(before[m0].actual / 1 + 100); fire(monthly, "change");
  await settle();
  assert.equal(cells("Groceries")[m0].querySelector(".delta-main").textContent, "+$100", "predicted $100 more than spent: green");
  assert.ok(cells("Groceries")[m0].querySelector(".delta-main").classList.contains("good"));
  monthly.value = String(before[m0].actual / 1 + 5); fire(monthly, "change");
  await settle();
  assert.equal(cells("Groceries")[m0].querySelector(".delta-main").textContent, "", "off by only $5: nothing shown");
  const m1 = before.findIndex((x, m) => happened[m] && x.actual > 0);
  if (m1 >= 0) {
    monthly.value = "0"; fire(monthly, "change");
    await settle();
    assert.equal(num(cells("Groceries")[m1].querySelector(".delta-main").textContent), -before[m1].actual, "nothing predicted: all of it is over");
    assert.ok(cells("Groceries")[m1].querySelector(".delta-main").classList.contains("bad"), "spent more than predicted: red");
  }
  monthly.value = was; fire(monthly, "change");
  await settle();
  $("#sumPred").click();
  $("#sumDelta").click();
  assert.equal(sumRow("Groceries").querySelector(".delta-main"), null, "off again: the actual amounts");
  assert.equal(JSON.parse(localStorage.getItem("fd:summaryView")).delta, false);
});

test("Last year: the previous financial year's actual total at the far right, gray, no predictions", async () => {
  await go("#summary");
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
  const total2027 = sumRow("Groceries").children[13].firstChild.textContent; // (the predicted line is under it)
  const groupTotal2027 = sumRow("Food").children[13].firstChild.textContent;
  assert.ok(total2027);
  assert.equal($("#summaryBody .sum-head thead tr").lastElementChild.textContent, "Last year");
  assert.match($("#summaryBody .sum-head thead tr").lastElementChild.title, /2026 \(Nov 2025 – Oct 2026\)/);

  $("#sumYear").value = "2028"; fire($("#sumYear"), "change");
  const last = sumRow("Groceries").lastElementChild;
  assert.equal(last.textContent, total2027, "2028's Last year = 2027's total");
  assert.ok(last.classList.contains("last-year"));
  assert.equal(last.querySelector(".agg-pred"), null);
  assert.equal(sumRow("Food").lastElementChild.textContent, groupTotal2027, "groups too");
  last.click();
  await settle();
  assert.equal($("#filterDate").value, "fy:2027", "clicking it opens last year's transactions");
  await go("#summary");
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
});

test("formula groups: a row that adds and subtracts other groups' totals; ordered and noted like groups", async () => {
  await go("#summary");
  if ($("#sumPred").classList.contains("on")) $("#sumPred").click();
  $("#editCategories").click();
  const last = () => $$("#summaryBody .formula-group").at(-1);
  const formulaNamed = (name) => $$("#summaryBody .formula-group").find((g) => g.querySelector(".cat-group-name").value === name);
  const setVal = (node, v, ev = "change") => { node.value = v; fire(node, ev); };
  /** Adds a formula group named `name` with terms [[sign, groupId], ...]. */
  const addFormula = (name, terms) => {
    button("#summaryBody", "+ Formula group").click();
    setVal(last().querySelector(".cat-group-name"), name, "input");
    for (let i = 1; i < terms.length; i++) [...last().querySelectorAll("button")].find((b) => b.textContent === "+ Group term").click();
    [...last().querySelectorAll(".term-row")].forEach((row, i) => {
      setVal(row.querySelector("select.term-sign"), String(terms[i][0]));
      setVal(row.querySelector("select.term-group"), terms[i][1]);
    });
  };
  addFormula("Same as Food", [[1, "food"]]);
  assert.equal(last().querySelector(".formula-preview").textContent, "= Food");
  addFormula("Zero", [[1, "food"], [-1, "food"]]);
  assert.equal(last().querySelector(".formula-preview").textContent, "= Food − Food");
  addFormula("Minus Lifestyle", [[-1, "lifestyle"]]);
  assert.equal(last().querySelector(".formula-preview").textContent, "= −Lifestyle");
  assert.equal(last().querySelectorAll(".cat-row").length, 0, "no categories in a formula group");

  // renaming a group updates the formulas that use it
  const food = $$("#summaryBody .cat-group:not(.formula-group)").find((g) => g.querySelector(".cat-group-name").value === "Food");
  setVal(food.querySelector(".cat-group-name"), "Food!", "input");
  assert.equal(formulaNamed("Same as Food").querySelector(".formula-preview").textContent, "= Food!");
  assert.equal(formulaNamed("Same as Food").querySelector("select.term-group").selectedOptions[0].textContent, "Food!");
  setVal(food.querySelector(".cat-group-name"), "Food", "input");

  // deleting a group drops it from formulas
  button("#summaryBody", "+ Group").click();
  addFormula("Uses new group", [[1, "food"], [1, "group"]]);
  const newGroup = $$("#summaryBody .cat-group:not(.formula-group)").find((g) => g.querySelector(".cat-group-name").value === "New group");
  newGroup.querySelector("button[title='Delete group']").click();
  assert.equal(formulaNamed("Uses new group").querySelectorAll(".term-row").length, 1);
  formulaNamed("Uses new group").querySelector("button[title='Delete formula group']").click();

  // drag a formula group to the top, like any group
  dragTo(formulaNamed("Same as Food").querySelector(":scope > .row .drag-handle"), $("#summaryBody .cat-groups"), -1);
  assert.equal($("#summaryBody .cat-group .cat-group-name").value, "Same as Food");
  button("#summaryBody", "Save categories").click();

  // Summary: a group-style row with the signed sums, no links
  const row = sumRow("Same as Food");
  assert.ok(row.classList.contains("group-row") && row.classList.contains("formula-row"));
  assert.equal(row.closest(".sum-block"), $$("#summaryBody .sum-block")[0], "first, as ordered");
  assert.equal(row.querySelector("td.label").title, "= Food");
  assert.ok(sumCells("Food").some((v) => v), "(Food has money in it)");
  assert.deepEqual(sumCells("Same as Food"), sumCells("Food"), "months, Total, Avg / mo and Last year");
  assert.equal(row.querySelector("td.link, td.label a"), null, "nothing to click through to");
  assert.ok(sumCells("Zero").every((v) => !v), "Food − Food is empty");
  const lif = [...sumRow("Lifestyle").children].slice(1), neg = [...sumRow("Minus Lifestyle").children].slice(1);
  // a formula shows its sign: below zero is "−$X" in red, never a plain amount
  const actual = (td) => (td.firstChild?.nodeType === 3 ? td.firstChild.textContent : ""); // (predicted lines sit under it)
  lif.forEach((td, i) => {
    if (!actual(td)) { assert.equal(actual(neg[i]), ""); return; }
    const spent = !td.classList.contains("good");
    assert.equal(actual(neg[i]), (spent ? "−" : "") + actual(td));
    assert.equal(neg[i].classList.contains("neg"), spent, "red below zero");
    assert.equal(neg[i].classList.contains("good"), false, "never green");
  });

  // predicted sums sit under the actual ones, like a group's, also with their sign
  const predEls = (label) => [...sumRow(label).querySelectorAll(".agg-pred")];
  const preds = (label) => predEls(label).map((p) => p.textContent);
  assert.equal(preds("Same as Food").length, 14);
  assert.deepEqual(preds("Same as Food"), preds("Food"));
  assert.ok(preds("Zero").every((v) => !v));
  assert.ok(preds("Lifestyle").some((v) => v), "(Lifestyle has predictions)");
  assert.deepEqual(preds("Minus Lifestyle"), preds("Lifestyle").map((v) => (v ? `−${v}` : "")));
  assert.ok(predEls("Minus Lifestyle").every((p) => p.classList.contains("neg") === !!p.textContent), "predicted shortfall is red");

  // a note, like a category's
  const btn = () => sumRow("Same as Food").querySelector("td.label .note-btn");
  btn().click();
  window.document.querySelector(".note-pop textarea").value = "groceries + restaurants";
  [...window.document.querySelectorAll(".note-pop button")].find((b) => b.textContent === "Save").click();
  assert.ok(btn().classList.contains("has-note"));
  assert.equal(btn().title, "groceries + restaurants");
  await settle();
  assert.deepEqual(outboxNow().categories.doc.groups[0], { id: "formula", name: "Same as Food", formula: [{ sign: 1, group: "food" }], categories: [], note: "groceries + restaurants" });

  // not a place to put transactions
  await go("#transactions");
  assert.ok(![...$("#txns select.cell-select").querySelectorAll("optgroup")].some((o) => o.label === "Same as Food"), "no dropdown entry");
  assert.ok(!$$("#filterCategory .cat-picker-group label.group").some((l) => l.textContent === "Same as Food"), "not in the category filter");
});

test("formula categories: a category row that adds up other categories (from any group) and counts in its own group", async () => {
  await go("#summary");
  if ($("#sumPred").classList.contains("on")) $("#sumPred").click();
  if ($("#sumDelta").classList.contains("on")) $("#sumDelta").click();
  const actual = (td) => (td.firstChild?.nodeType === 3 ? td.firstChild.textContent : "");
  const num = (t) => Number(String(t).replace(/[^0-9]/g, "")) || 0;
  const lifeTotal = num(actual(sumRow("Lifestyle").children[13]));
  const grocTotal = num(actual(sumRow("Groceries").children[13]));
  assert.ok(grocTotal, "(Groceries has money in it)");

  $("#editCategories").click();
  const groupEl = (name) => $$("#summaryBody .cat-group:not(.formula-group)").find((g) => g.querySelector(".cat-group-name").value === name);
  [...groupEl("Lifestyle").querySelectorAll(":scope > .row button")].find((b) => b.textContent === "+ Formula category").click();
  const row = () => groupEl("Lifestyle").querySelector(".fcat-row");
  assert.ok(row(), "a formula category row in the group");
  const name = row().querySelector("input");
  name.value = "Food mirror"; fire(name, "input");
  const cat = row().querySelector("select.term-cat");
  assert.ok([...cat.querySelectorAll("optgroup")].some((o) => o.label === "Food"), "any group's categories");
  cat.value = "groceries"; fire(cat, "change");
  button("#summaryBody", "Save categories").click();
  await settle();
  const saved = outboxNow().categories.doc.groups.find((g) => g.id === "lifestyle").categories.find((c) => c.name === "Food mirror");
  assert.deepEqual(saved.formula, [{ sign: 1, category: "groceries" }]);

  // Summary: the same amounts as Groceries (actual, predicted, Last year), no links; counted in Lifestyle
  const r = sumRow("Food mirror");
  assert.ok(r.classList.contains("formula-cat"));
  assert.equal(r.querySelector("td.label").title, "= Groceries");
  assert.deepEqual(sumCells("Food mirror"), sumCells("Groceries"));
  assert.equal(r.querySelector("td.link, td.label a"), null, "nothing to click through to");
  assert.equal(num(actual(sumRow("Lifestyle").children[13])), lifeTotal + grocTotal, "its group's total includes it");
  // editing predictions: no entry row of its own, its predicted line stays
  $("#sumPred").click();
  assert.equal($$('#summaryBody input[aria-label^="Food mirror"]').length, 0, "no entry boxes of its own");
  assert.ok(sumRow("Food mirror").querySelector(".agg-pred"), "its predicted line stays");
  $("#sumPred").click();

  // not a place to put transactions
  await go("#transactions");
  assert.ok(![...$("#txns select.cell-select").options].some((o) => o.textContent === "Food mirror"), "no dropdown entry");
  assert.ok(!$$("#filterCategory label").some((l) => l.textContent.includes("Food mirror")), "not in the category filter");

  // clean up
  await go("#summary");
  $("#editCategories").click();
  groupEl("Lifestyle").querySelector(".fcat-row button[title='Delete category']").click();
  button("#summaryBody", "Save categories").click();
  await settle();
  assert.equal(sumRow("Food mirror"), undefined);
});

test("custom pages: a checkbox column per page in Edit categories; each page is a tab at the top right showing only its categories", async () => {
  await go("#summary");
  $("#sumYear").value = "2027"; fire($("#sumYear"), "change");
  assert.equal($("#pageTabs").hidden, true, "no pages yet: no tab strip");
  $("#editCategories").click();
  button("#summaryBody", "+ Page").click();
  const pageName = $("#summaryBody .page-head .page-name");
  pageName.value = "Alex"; fire(pageName, "input");
  const catRow = (name) => $$("#summaryBody .cat-row").find((r) => r.querySelector("input").value === name);
  const groupBox = (name) => $$("#summaryBody .cat-group > .row").find((r) => r.querySelector(".cat-group-name")?.value === name).querySelector(".page-checks input");
  const box = catRow("Groceries").querySelector(".page-checks input");
  assert.ok(box, "every category row has a checkbox per page");
  box.checked = true; fire(box, "change");
  const food = groupBox("Food");
  assert.ok(food.indeterminate || food.checked, "the group box shows its categories' state");
  button("#summaryBody", "Save categories").click();
  await settle();

  const tabLink = $("#pageTabs a");
  assert.equal($("#pageTabs").hidden, false);
  assert.equal(tabLink.textContent, "Alex", "the page is a tab");
  await go(tabLink.getAttribute("href"));
  assert.ok(tabLink.classList.contains("active"));
  assert.ok(!$('.tabs a[data-tab="summary"]').classList.contains("active"), "Summary isn't highlighted on a page");
  assert.equal($("#tab-summary").hidden, false, "a page is the Summary, filtered");
  assert.ok(sumRow("Groceries") && sumRow("Food"), "ticked category and its group");
  // compact, for a phone: no toolbar, notes, totals or Last year; two months back, this one, next
  assert.equal($("#tab-summary > .toolbar").hidden, true, "no filters, year, predictions or Edit categories");
  const d = new Date();
  const mon = (k) => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][new Date(d.getFullYear(), d.getMonth() + k, 1).getMonth()];
  assert.deepEqual($$("#summaryBody .sum-head thead th").map((th) => th.textContent), ["Category", mon(-2), mon(-1), mon(0), mon(1)]);
  assert.equal(sumRow("Groceries").children.length, 5);
  assert.equal($$("#summaryBody .note-btn").length, 0, "no notes");
  assert.equal($$("#summaryBody input").length, 0, "nothing to edit");
  assert.equal(sumRow("Subscriptions"), undefined, "unticked categories are left out");
  assert.equal(sumRow("Uncategorized"), undefined);
  assert.deepEqual(outboxNow().categories.doc.pages, [{ id: "page", name: "Alex", categories: ["groceries"] }], "saved with the categories");

  // a group's box ticks the whole group
  $("#editCategories").click();
  const subGroup = catRow("Subscriptions").closest(".cat-group").querySelector(".cat-group-name").value;
  const sub = groupBox(subGroup);
  sub.checked = true; fire(sub, "change");
  assert.ok(groupBox(subGroup).checked);
  assert.ok(catRow("Subscriptions").querySelector(".page-checks input").checked, "ticks its categories");
  button("#summaryBody", "Save categories").click();
  await settle();
  assert.ok(sumRow("Subscriptions"), "the whole group is on the page now");

  // deleting the page removes its tab; its link falls back to the Summary
  $("#editCategories").click();
  $("#summaryBody .page-head .page-col button").click();
  button("#summaryBody", "Save categories").click();
  await settle();
  assert.equal($("#pageTabs").hidden, true, "deleted: no tab");
  assert.equal(outboxNow().categories.doc.pages, undefined);
  await go("#page/page");
  assert.equal(window.location.hash, "#summary", "a deleted page falls back to the Summary");
});

test("Distribution: cash / home / quantities in the fund settings; filter by login with that login's accounts (link, counted, contributions); no Net worth tab", async () => {
  localStorage.setItem("fd:settings", JSON.stringify({ ghOwner: "me", ghRepo: "finance-data", ghBranch: "main", ghToken: "t" })); // an earlier test forgets the token
  await store.saveSnapshots({ institution: "fidelity", snapshots: [{ account: { name: "ROTH IRA", last4: "3333", type: "ira_roth" }, balanceCents: 1000000, holdings: [{ symbol: "FXAIX", name: "FIDELITY 500 INDEX FUND", valueCents: 800000 }, { symbol: "ZZZZ", name: "Mystery fund", valueCents: 200000 }] }] });
  await store.commitImport({ accountId: "guideline-401k-acme-401-k", newAccount: { id: "guideline-401k-acme-401-k", institution: "guideline", type: "401k", name: "Acme 401(k)", last4: null, key: "acme-401-k" }, updates: [], removeIds: [], meta: {},
    add: [{ date: "2026-11-18", amountCents: -60000, description: "Payroll contribution", status: "posted" }] });
  await store.saveSnapshots({ institution: "guideline", snapshots: [{ account: { name: "Acme 401(k)", last4: null, key: "acme-401-k", type: "401k" }, balanceCents: 500000, holdings: [{ symbol: "VTSAX", name: "VTSAX", valueCents: 500000 }] }] });
  $("#reload").click();
  await settle();
  assert.ok(!$('.tabs a[data-tab="networth"]'), "no Net worth tab");
  await go("#networth");
  assert.equal(location.hash, "#distribution", "its old address opens Distribution");
  assert.ok($('.tabs a[data-tab="distribution"]').classList.contains("active"));
  const fundRow = (name) => $$("#distributionBody tr.dist-sub").find((r) => r.querySelector(".f-main")?.textContent === name);
  const settingsOf = (name) => $(`#distributionBody td.hit[aria-label="${name} settings"]`);
  const doc = () => outboxNow().networth.doc;

  // what used to be typed on the Net worth tab is in each fund's settings
  settingsOf("Cash").click();
  const cash = $('#distributionBody input[aria-label="Cash amount"]');
  cash.value = "2,500"; fire(cash, "change");
  await settle();
  assert.equal(doc().manual.cash.at(-1).cents, 250000);
  settingsOf("Silver").click();
  const qty = $('#distributionBody input[aria-label="Silver quantity"]');
  qty.value = "10"; fire(qty, "change");
  await settle();
  assert.equal(doc().qty.XAG.at(-1).qty, 10);
  assert.equal(doc().prices.XAG.at(-1).usd, 40, "today's live price is kept for history");
  assert.equal(fundRow("Silver").querySelector("td.num").textContent, "$400", "10 oz × $40");
  settingsOf("Home equity").click();
  const hv = $('#distributionBody input[aria-label="Home value"]'), hd = $('#distributionBody input[aria-label="Home debt"]');
  hv.value = "400,000"; fire(hv, "change");
  await settle();
  const hd2 = $('#distributionBody input[aria-label="Home debt"]');
  hd2.value = "300,000"; fire(hd2, "change");
  await settle();
  assert.deepEqual([doc().home.at(-1).valueCents, doc().home.at(-1).debtCents], [40000000, 30000000]);
  settingsOf("Home equity").click();

  // filter by login: only funds held there (full values and targets), plus that login's accounts
  const logins = () => $$("#distributionBody .login-seg button").map((b) => b.textContent);
  const pick = async (name) => { $$("#distributionBody .login-seg button").find((b) => b.textContent === name).click(); await settle(); };
  assert.ok(["All", "Fidelity", "Guideline", "Other"].every((x) => logins().includes(x)), logins().join(" | "));
  await pick("Fidelity");
  assert.ok(fundRow("FXAIX") && !fundRow("VTSAX") && !fundRow("Cash"), "Fidelity's funds only");
  assert.ok(fundRow("ZZZZ")?.classList.contains("unlinked"), "its unlinked holding too");
  assert.equal(fundRow("FXAIX").querySelector("td.num").textContent, "$8,000");
  const acctRow = () => $('#distributionBody .acct-strip tr[data-account="fidelity-ira-roth-3333"]');
  assert.match(acctRow().textContent, /Fidelity ROTH IRA …3333.*\$10,000.*fetched/);
  // its link: 🔗 → type it (no https:// needed) → the name opens it; a bad one isn't saved; Esc cancels; empty removes it
  const setLink = async (text, key = "Enter") => {
    acctRow().querySelector(".acct-link-btn").click();
    const inp = acctRow().querySelector("input.link-input");
    assert.ok(inp, "the link box opens in place");
    inp.value = text;
    inp.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
    await settle();
  };
  const URL1 = "https://digital.fidelity.com/ftgw/digital/portfolio/positions";
  assert.equal(acctRow().querySelector("a.acct-link"), null);
  await setLink("digital.fidelity.com/ftgw/digital/portfolio/positions");
  assert.equal(acctRow().querySelector("a.acct-link").getAttribute("href"), URL1);
  assert.equal(acctRow().querySelector("a.acct-link").target, "_blank");
  assert.equal(doc().links["fidelity-ira-roth-3333"], URL1);
  await setLink("javascript:alert(1)");
  assert.match($("#status").textContent, /isn't a web address/);
  assert.equal(doc().links["fidelity-ira-roth-3333"], URL1, "kept");
  await setLink("other.example.com", "Escape");
  assert.equal(acctRow().querySelector("a.acct-link").getAttribute("href"), URL1, "Esc cancels");
  await setLink("");
  assert.deepEqual(doc().links, {});
  // not counted: left out (its funds lose that value), and back
  const counted = () => acctRow().querySelector('input[type="checkbox"]');
  counted().checked = false; fire(counted(), "change");
  await settle();
  assert.ok(doc().excluded.includes("fidelity-ira-roth-3333"));
  assert.match(acctRow().textContent, /Not counted/);
  counted().checked = true; fire(counted(), "change");
  await settle();
  assert.ok(!doc().excluded.includes("fidelity-ira-roth-3333"));
  assert.equal(fundRow("FXAIX").querySelector("td.num").textContent, "$8,000");

  // a workplace account's contributions category: its contributions move there
  await pick("Guideline");
  assert.ok(fundRow("VTSAX") && !fundRow("FXAIX"));
  const contrib = $('#distributionBody select[aria-label="Category for Guideline Acme 401(k) contributions"]');
  assert.ok(contrib, "retirement accounts get a contributions category");
  const catId = [...contrib.options].map((o) => o.value).find(Boolean);
  contrib.value = catId; fire(contrib, "change");
  await settle();
  assert.equal(doc().contrib["guideline-401k-acme-401-k"], catId);
  assert.ok(Object.values(outboxNow().tx).some((e) => e.accountId === "guideline-401k-acme-401-k" && e.state.category === catId), "the contribution moved to it");

  // Other: what isn't read from an account
  await pick("Other");
  assert.ok(fundRow("Cash") && fundRow("Silver") && !fundRow("VTSAX") && !fundRow("FXAIX"));
  assert.ok(!$("#distributionBody .acct-strip"));
  await pick("All");
  assert.ok(fundRow("Cash") && fundRow("VTSAX") && fundRow("FXAIX"));
  assert.equal(localStorage.getItem("fd:distLogin"), "all");
});

test("Distribution: categories → funds, Target % / Target $ edited in place, sums more than 1% off 100 flagged, Sell / buy, fund settings, archive (no Other), custom funds with quantity × a price you enter, gold, fund history", async () => {
  await go("#distribution");
  const catRow = (name) => $$("#distributionBody tr.dist-class").find((r) => r.querySelector(".cat-name")?.textContent === name);
  const fundRow = (name) => $$("#distributionBody tr.dist-sub").find((r) => r.querySelector(".f-main")?.textContent === name);
  const settingsOf = (name) => $(`#distributionBody td.hit[aria-label="${name} settings"]`);
  const openSettings = () => $$("#distributionBody tr.dist-settings").map((r) => r.dataset.row);
  const doc = () => outboxNow().networth.doc;
  const group = (name) => doc().alloc.groups.find((g) => g.name === name);
  const keysOf = (name) => group(name).funds.map((f) => f.key);
  const pctSum = (list) => list.filter((x) => x.mode === "pct").reduce((a, x) => a + x.pct, 0);
  const tgt = (row, col) => row.querySelector(`td.${col === "%" ? "c-tgtp" : "c-tgtv"} .tgt-edit`);
  const sumNotes = () => $$("#distributionBody tbody .sum-off").map((n) => [n.closest("tr").dataset.row, n.textContent]);
  const catSum = () => $$("#distributionBody thead tr.cat-sum .sum-off").map((n) => n.textContent);
  const money = (cents) => "$" + Math.round(cents / 100).toLocaleString("en-US");
  const edit = async (row, col, text, key = "Enter") => {
    tgt(row, col).click();
    const input = row.querySelector("input.tgt-input");
    assert.ok(input, "clicking a target turns it into a box");
    input.value = text;
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
    await settle();
  };

  // funds sit right under their categories: ticker, then a lighter description
  assert.ok(catRow("US stocks") && fundRow("FXAIX") && fundRow("VTSAX"));
  assert.equal(fundRow("VTSAX").querySelector(".f-sub").textContent, "Vanguard Total Stock Market Index", "built-in description when the page gave only the ticker");
  assert.equal(fundRow("FXAIX").querySelector(".f-sub").textContent, "Fidelity 500 Index Fund", "the extracted name, tidied");
  assert.ok(/left out/.test(fundRow("Home equity").textContent), "home equity: in Real estate, left out");
  assert.ok(!$('#distributionBody tr[data-row="other"]'), "no Other");
  assert.ok(fundRow("ZZZZ").classList.contains("unlinked"), "a holding that's none of your funds: Unlinked, never added by itself");
  assert.equal(fundRow("ZZZZ").querySelector(".stray-bal").textContent, "$2,000", "held but not counted: red");
  assert.match($('#distributionBody tr[data-row="unlinked"]').textContent, /Unlinked.*not counted.*\$2,000/);
  assert.ok(!$("#distributionBody .stray-note"));
  assert.ok(catRow("Commodities") && fundRow("Gold"), "gold was added to Commodities");
  assert.match(fundRow("Gold").querySelector(".f-sub").textContent, /gold price/);
  assert.ok(fundRow("VTSAX").lastElementChild.querySelector("[data-drag]"), "the grip is at the right end");
  assert.ok(!$("#distributionBody .stk, #distributionBody .stk-thumb, #distributionBody .kinds"), "no sliders, no % | $ toggle on the rows");
  assert.deepEqual($$("#distributionBody table.alloc th").map((th) => th.textContent), ["Category / fund", "Value", "Now", "Target %", "Target $", "Sell / buy", ""]);
  const total = Number($("#distributionBody .nw-total").textContent.replace(/[^0-9]/g, "")) * 100;

  // a category's percent is of the total; its dollars follow (lighter)
  assert.deepEqual($$("#distributionBody tr.dist-class[data-g]").map((r) => tgt(r, "%").textContent), ["10%", "55%", "25%", "5%", "5%"]);
  assert.deepEqual([sumNotes(), catSum()], [[], []], "every list adds up to 100%");
  assert.ok(tgt(catRow("US stocks"), "$").classList.contains("dep") && !tgt(catRow("US stocks"), "%").classList.contains("dep"));
  assert.equal(tgt(catRow("US stocks"), "$").textContent, "$" + Math.round((total * 0.55) / 100).toLocaleString("en-US"));
  await edit(catRow("US stocks"), "%", "60");
  assert.equal(group("US stocks").pct, 60);
  assert.equal(group("International stocks").pct, 25, "nothing else moves");
  assert.equal(document.activeElement?.getAttribute("aria-label"), "US stocks target %", "focus comes back to it");
  assert.deepEqual(catSum(), ["105%", money(doc().alloc.groups.reduce((a, g) => a + Math.round((total * g.pct) / 100), 0))], "the categories' sum, above the header");
  assert.deepEqual(sumNotes(), [], "not on the category rows");
  await edit(catRow("International stocks"), "%", "20.5%");
  assert.deepEqual(catSum(), [], "within 1% of 100: no note");
  await edit(catRow("International stocks"), "%", "20");

  // a fund's percent is of its category's target
  assert.deepEqual(group("US stocks").funds.map((f) => [f.key, f.pct]), [["VTSAX", 40], ["FXAIX", 60]]);
  await edit(fundRow("VTSAX"), "%", "30");
  const usT = Math.round(total * 0.6);
  const fundSum = money(Math.round(usT * 0.3) + Math.round(usT * 0.6));
  assert.deepEqual(sumNotes(), [["f:VTSAX", "90%"], ["f:VTSAX", fundSum], ["f:FXAIX", "90%"], ["f:FXAIX", fundSum]], "on every fund of the category, % and $");
  assert.deepEqual(catSum(), []);
  await edit(fundRow("FXAIX"), "%", "70");
  assert.deepEqual(group("US stocks").funds.map((f) => f.pct), [30, 70]);
  assert.deepEqual(sumNotes(), []);
  const usTarget = Math.round(total * 0.6);
  assert.equal(tgt(fundRow("VTSAX"), "$").textContent, "$" + Math.round((usTarget * 0.3) / 100).toLocaleString("en-US"));
  await edit(fundRow("VTSAX"), "%", "99", "Escape");
  assert.equal(group("US stocks").funds[0].pct, 30, "Esc cancels");
  assert.equal(tgt(fundRow("VTSAX"), "%").textContent, "30%");

  // typing dollars makes the amount the target; the percent follows (lighter) and counts toward the 100%
  await edit(catRow("Cash & bonds"), "$", "3,000");
  assert.deepEqual([group("Cash & bonds").mode, group("Cash & bonds").usd], ["usd", 300000]);
  assert.equal(tgt(catRow("Cash & bonds"), "$").textContent, "$3,000");
  assert.ok(tgt(catRow("Cash & bonds"), "%").classList.contains("dep") && !tgt(catRow("Cash & bonds"), "$").classList.contains("dep"));
  const share = (300000 / total) * 100;
  assert.equal(tgt(catRow("Cash & bonds"), "%").textContent, `${Number(share.toFixed(1))}%`);
  assert.equal(catSum()[0], `${Number((90 + share).toFixed(1))}%`);
  await edit(catRow("Cash & bonds"), "%", "10");
  assert.deepEqual([group("Cash & bonds").mode, group("Cash & bonds").pct], ["pct", 10], "and back to a percent");
  assert.deepEqual([sumNotes(), catSum()], [[], []]);

  // clicking the left part of a row opens its settings; one at a time; Esc closes; Enter opens
  settingsOf("VTSAX").click();
  assert.deepEqual(openSettings(), ["f:VTSAX"]);
  fundRow("FXAIX").querySelector("td.num.hit").click();
  assert.deepEqual(openSettings(), ["f:FXAIX"], "only one open at a time");
  assert.match($('#distributionBody tr.dist-settings').textContent, /Fidelity ROTH IRA …3333: \$8,000, read by the extension from Fidelity's Positions page/, "how it's valued");
  assert.match($('#distributionBody tr.dist-settings .mini-hist').textContent, /\$8,000/, "its saved values");
  assert.ok($$('#distributionBody tr.dist-settings .mini-hist tr').every((tr) => tr.children.length === 3), "date, where, amount: no +/− column");
  assert.ok(!$("#distributionBody tr.dist-settings select"), "no category picker: a fund is in the category it's in");
  document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.deepEqual(openSettings(), [], "Esc closes it");
  settingsOf("VTSAX").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.deepEqual(openSettings(), ["f:VTSAX"], "Enter opens it from the keyboard");
  settingsOf("VTSAX").click();

  // an unlinked holding: link it to one of your funds (it counts there; unlink puts it back) ...
  settingsOf("ZZZZ").click();
  const linkTo = $('#distributionBody select[aria-label="Link ZZZZ to"]');
  assert.ok([...linkTo.options].some((o) => o.value === "FXAIX"), "your funds to pick from");
  linkTo.value = "FXAIX"; fire(linkTo, "change");
  await settle();
  assert.deepEqual(doc().alloc.links, { ZZZZ: "FXAIX" });
  assert.ok(!fundRow("ZZZZ") && !$('#distributionBody tr[data-row="unlinked"]'), "no longer unlinked");
  assert.equal(fundRow("FXAIX").querySelector("td.num").textContent, "$10,000", "counted as FXAIX");
  settingsOf("FXAIX").click();
  assert.match($("#distributionBody tr.dist-settings").textContent, /saved as ZZZZ, linked to this fund/);
  assert.ok(!keysOf("US stocks").includes("ZZZZ"), "linking adds no fund");
  button("#distributionBody tr.dist-settings", "Unlink").click();
  await settle();
  assert.deepEqual(doc().alloc.links, {});
  assert.ok(fundRow("ZZZZ").classList.contains("unlinked"));
  // ... or drag it into a category: a new fund there at 0%, nothing else changes
  const drag = (row, onto) => {
    row.querySelector("[data-drag]").dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    row.dispatchEvent(new window.Event("dragstart", { bubbles: true }));
    onto.dispatchEvent(new window.Event("drop", { bubbles: true, cancelable: true }));
  };
  drag(fundRow("ZZZZ"), fundRow("FXAIX"));
  await settle();
  assert.deepEqual(keysOf("US stocks"), ["VTSAX", "FXAIX", "ZZZZ"]);
  assert.equal(group("US stocks").funds[2].pct, 0);
  assert.equal(pctSum(group("US stocks").funds), 100);
  assert.ok(!$('#distributionBody tr[data-row="unlinked"]'));

  // drag a fund into Archived and back into its category
  button("#distributionBody", "Show archived (0)").click();
  assert.deepEqual(keysOf("Commodities"), ["LINE:silver", "LINE:gold", "LINE:bitcoin"]);
  drag(fundRow("Bitcoin"), $('#distributionBody tr[data-row="archived"]'));
  await settle();
  assert.deepEqual(keysOf("Commodities"), ["LINE:silver", "LINE:gold"]);
  assert.deepEqual(doc().alloc.archived, [{ key: "LINE:bitcoin", group: "commodities" }]);
  drag(fundRow("Bitcoin"), fundRow("Gold"));
  await settle();
  assert.deepEqual(keysOf("Commodities"), ["LINE:silver", "LINE:gold", "LINE:bitcoin"], "back, after Gold");
  assert.deepEqual(doc().alloc.archived, []);
  button("#distributionBody", "Hide archived")?.click();

  // Sell / buy from one Total to move
  const moves = () => $$("#distributionBody tr.dist-sub td.move-cell").map((td) => td.textContent);
  const sumOf = (word) => moves().filter((t) => t.startsWith(word)).reduce((x, t) => x + Number(t.replace(/[^0-9]/g, "")), 0);
  const amt = $('#distributionBody input[aria-label="Total to move"]');
  amt.value = "300"; fire(amt, "input");
  assert.ok(Math.abs(sumOf("Sell") - 300) <= 2 && Math.abs(sumOf("Buy") - 300) <= 2, moves().join(" | "));

  // untick a fund (in its settings): left out of every total
  const before = $("#distributionBody .nw-total").textContent;
  settingsOf("VTSAX").click();
  const box = $('#distributionBody input[aria-label="Count VTSAX"]');
  box.checked = false; fire(box, "change");
  await settle();
  assert.equal(group("US stocks").funds[0].off, true);
  assert.notEqual($("#distributionBody .nw-total").textContent, before);
  const box2 = $('#distributionBody input[aria-label="Count VTSAX"]');
  box2.checked = true; fire(box2, "change");
  await settle();

  // archive: hidden and counted nowhere, history kept; "Show archived" brings it back to look at / unarchive
  settingsOf("ZZZZ").click();
  button("#distributionBody", "Archive").click();
  await settle();
  assert.deepEqual(doc().alloc.archived, [{ key: "ZZZZ", group: "us" }]);
  assert.ok(!keysOf("US stocks").includes("ZZZZ") && !fundRow("ZZZZ"), "out of its category and hidden");
  assert.ok(!$$("#distributionBody .fund-history .f-main").some((s) => s.textContent === "ZZZZ"), "hidden in the history too");
  button("#distributionBody", "Show archived (1)").click();
  assert.ok(fundRow("ZZZZ").classList.contains("archived"));
  const zz = $$("#distributionBody .fund-history tr").find((tr) => tr.querySelector(".f-main")?.textContent === "ZZZZ");
  assert.equal(zz?.querySelector(".stray-bal")?.textContent, "$2,000", "its latest balance in red in the history: not counted");
  settingsOf("ZZZZ").click();
  button("#distributionBody", "Unarchive").click();
  await settle();
  assert.deepEqual(doc().alloc.archived, []);
  assert.equal(keysOf("US stocks").at(-1), "ZZZZ", "back where it was");
  button("#distributionBody", "Hide archived")?.click();

  // a custom fund, added in a category's settings: a dollar amount you enter
  settingsOf("Commodities").click();
  button("#distributionBody", "+ Custom fund").click();
  await settle();
  const fname = $('#distributionBody input[aria-label="Fund name"]');
  assert.equal(fname.value, "New fund");
  fname.value = "Coins"; fire(fname, "change");
  await settle();
  const line = doc().lines.find((l) => l.name === "Coins");
  assert.equal(line.kind, "manual");
  assert.equal(keysOf("Commodities").at(-1), `LINE:${line.id}`, "in that category");
  const cAmt = $('#distributionBody input[aria-label="Coins amount"]');
  cAmt.value = "1,000"; fire(cAmt, "change");
  await settle();
  assert.equal(doc().manual[line.id].at(-1).cents, 100000);
  // as a quantity × a price you enter (it carries on at today's value: 1 × $1,000)
  const qBtn = button("#distributionBody", "Quantity × price");
  assert.ok(!qBtn.disabled);
  qBtn.click();
  await settle();
  assert.deepEqual([doc().lines.find((l) => l.id === line.id).kind, doc().lines.find((l) => l.id === line.id).asset], ["qty", undefined]);
  assert.equal(fundRow("Coins").querySelector("td.num").textContent, "$1,000");
  const qIn = $('#distributionBody input[aria-label="Coins quantity"]');
  qIn.value = "4"; fire(qIn, "change");
  await settle();
  const pIn = $('#distributionBody input[aria-label="Coins price"]');
  pIn.value = "$300"; fire(pIn, "change");
  await settle();
  assert.equal(fundRow("Coins").querySelector("td.num").textContent, "$1,200", "4 × $300");
  assert.match($("#distributionBody tr.dist-settings ul.how").textContent, /entered by you.*ask Claude to link it/s);
  assert.deepEqual([...$('#distributionBody select[aria-label="Coins price source"]').options].map((o) => o.value), [""], "silver, gold and bitcoin spot prices are each used by their own fund");
  // silver: quantity × a live price, with its source
  settingsOf("Silver").click();
  const link = $("#distributionBody tr.dist-settings a");
  assert.equal(link.getAttribute("href"), "https://api.gold-api.com/price/XAG");
  button("#distributionBody", "$ amount").click();
  await settle();
  assert.equal(doc().lines.find((l) => l.id === "silver").kind, "manual");
  assert.equal(doc().manual.silver.at(-1).cents, 40000, "carries on from today's value (10 oz × $40)");
  button("#distributionBody", "Quantity × price").click();
  await settle();
  assert.deepEqual([doc().lines.find((l) => l.id === "silver").kind, doc().lines.find((l) => l.id === "silver").asset], ["qty", undefined], "a price you enter, at first");
  const srcSel = $('#distributionBody select[aria-label="Silver price source"]');
  srcSel.value = "XAG"; fire(srcSel, "change");
  await settle();
  assert.equal(doc().lines.find((l) => l.id === "silver").asset, "XAG");
  assert.equal(fundRow("Silver").querySelector("td.num").textContent, "$400", "back on the silver spot price, with its own 10 oz");
  settingsOf("Gold").click();
  assert.equal($("#distributionBody tr.dist-settings a").getAttribute("href"), "https://api.gold-api.com/price/XAU");

  // delete a fund (two clicks): a custom one loses its line; a held one shows under Unlinked again
  settingsOf("Coins").click();
  button("#distributionBody tr.dist-settings", "Delete fund").click();
  button("#distributionBody tr.dist-settings", "Click again to delete this fund").click();
  await settle();
  assert.ok(!doc().lines.some((l) => l.id === line.id) && !keysOf("Commodities").includes(`LINE:${line.id}`));
  settingsOf("ZZZZ").click();
  button("#distributionBody tr.dist-settings", "Delete fund").click();
  button("#distributionBody tr.dist-settings", "Click again to delete this fund").click();
  await settle();
  assert.ok(!keysOf("US stocks").includes("ZZZZ") && fundRow("ZZZZ").classList.contains("unlinked"), "still held, so unlinked");

  // every saved value, collapsed until opened; funds shown like the table
  const hist = $("#distributionBody details.funds");
  assert.equal(hist.open, false);
  assert.ok($$("#distributionBody .fund-history .fh-fund").some((td) => td.querySelector(".f-main")?.textContent === "FXAIX" && td.querySelector(".f-sub")?.textContent === "Fidelity 500 Index Fund"));
  assert.match(hist.textContent, /Entered by you/);
});
