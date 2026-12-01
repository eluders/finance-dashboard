// The category dropdown of the transaction table: a small popup with a search box, used instead of the
// browser's native <select> list (whose type-ahead only matches from the start of a name and resets
// after a pause). Typing filters and ranks categories (see matchScore); ↑/↓ move, Enter or Tab picks,
// Esc closes. The row's <select> stays as the visible cell and as the source of the options.

/** Lowercase, accents stripped, punctuation (& / - etc.) turned into spaces. */
const norm = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim();

/** True when every char of `q` appears in `s` in order; returns the number of gaps (lower = tighter), or -1. */
function subsequence(q, s) {
  let i = 0, gaps = 0, last = -1;
  for (let j = 0; j < s.length && i < q.length; j++) {
    if (s[j] !== q[i]) continue;
    if (last >= 0 && j !== last + 1) gaps++;
    last = j; i++;
  }
  return i === q.length ? gaps : -1;
}

/**
 * How well `query` matches a category called `name` in group `group`: higher is better, -1 = no match.
 * In order: exact name; name starts with the query; every typed word starts a word of the name, in any
 * order ("med" or "health med" → Health & Medical); the query appears anywhere in the name; the initials
 * ("hm"); words matching the group's name too ("food gro"); the letters in order ("hlth").
 */
export function matchScore(query, name, group = "") {
  const q = norm(query);
  if (!q) return 0;
  const n = norm(name);
  const words = n.split(" ");
  const qc = q.replace(/ /g, ""), nc = n.replace(/ /g, "");
  const tokens = q.split(" ");
  const short = -n.length / 100; // prefer shorter names on ties
  if (n === q) return 1000;
  if (n.startsWith(q)) return 900 + short;
  const wordIdx = (tok, ws) => ws.findIndex((w) => w.startsWith(tok));
  if (tokens.every((tok) => wordIdx(tok, words) >= 0)) return 800 - Math.min(...tokens.map((tok) => wordIdx(tok, words))) + short;
  if (nc.includes(qc)) return 700 - nc.indexOf(qc) / 10 + short;
  if (tokens.every((tok) => n.includes(tok))) return 600 + short;
  if (words.map((w) => w[0]).join("").startsWith(qc) && qc.length > 1) return 500 + short;
  const gw = norm(group).split(" ").filter(Boolean);
  if (gw.length && tokens.every((tok) => wordIdx(tok, words) >= 0 || wordIdx(tok, gw) >= 0)) return 400 + short;
  const gaps = qc.length > 1 ? subsequence(qc, nc) : -1;
  if (gaps >= 0 && gaps < qc.length) return 200 - gaps + short;
  return -1;
}

/** Options from a <select>: [{ value, label, group }] in their order. */
export function optionsOf(select) {
  return [...select.options].map((o) => ({
    value: o.value, label: o.textContent,
    group: o.parentElement?.tagName === "OPTGROUP" ? o.parentElement.label : "",
  }));
}

let open = null; // { pop, close }

export const isDropdownOpen = () => !!open;
export function closeDropdown() { open?.close(); }

/**
 * Opens the popup under `anchor`. onPick(value, how) is called with how = "enter" | "tab" | "click";
 * onClose() whenever it closes (picked or not).
 */
export function openCatDropdown({ anchor, options, value = "", query = "", onPick, onClose = () => {} }) {
  closeDropdown();
  const pop = document.createElement("div");
  pop.className = "cat-pop";
  const input = document.createElement("input");
  input.className = "cat-pop-q";
  input.placeholder = "Type to search…";
  input.setAttribute("aria-label", "Search categories");
  input.autocomplete = "off";
  input.spellcheck = false;
  const list = document.createElement("div");
  list.className = "cat-pop-list";
  list.setAttribute("role", "listbox");
  pop.append(input, list);

  let shown = [];   // options currently listed, in order
  let hi = 0;       // highlighted index into shown

  function paint() {
    const q = input.value;
    list.textContent = "";
    if (!q.trim()) {
      shown = options;
      let group = null;
      for (const o of options) {
        if (o.group !== group) {
          group = o.group;
          if (group) list.append(Object.assign(document.createElement("div"), { className: "cat-pop-group", textContent: group }));
        }
        list.append(item(o, false));
      }
    } else {
      shown = options.map((o, i) => ({ o, i, s: matchScore(q, o.label, o.group) }))
        .filter((x) => x.s >= 0).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.o);
      for (const o of shown) list.append(item(o, true));
      if (!shown.length) list.append(Object.assign(document.createElement("div"), { className: "cat-pop-none", textContent: "No matching category" }));
    }
    highlight(q.trim() ? 0 : Math.max(0, shown.findIndex((o) => o.value === value)));
  }

  function item(o, withGroup) {
    const d = document.createElement("div");
    d.className = `cat-pop-item${o.value === value ? " current" : ""}${o.value ? "" : " uncat"}`;
    d.setAttribute("role", "option");
    d.dataset.value = o.value;
    d.append(Object.assign(document.createElement("span"), { textContent: o.label }));
    if (withGroup && o.group) d.append(Object.assign(document.createElement("span"), { className: "cat-pop-g", textContent: o.group }));
    d.onmousedown = (e) => e.preventDefault(); // keep the search box focused
    d.onmousemove = () => { const i = shown.indexOf(o); if (i !== hi) highlight(i, false); };
    d.onclick = () => pick(o, "click");
    return d;
  }

  function highlight(i, scroll = true) {
    hi = Math.max(0, Math.min(i, shown.length - 1));
    const items = list.querySelectorAll(".cat-pop-item");
    items.forEach((d, j) => d.classList.toggle("hi", j === hi));
    if (scroll) items[hi]?.scrollIntoView?.({ block: "nearest" });
  }

  function pick(o, how) {
    close();
    onPick(o.value, how);
  }

  function close() {
    if (open?.pop !== pop) return;
    open = null;
    pop.remove();
    document.removeEventListener("mousedown", outside, true);
    onClose();
  }

  function outside(e) { if (!pop.contains(e.target)) close(); }

  input.addEventListener("input", paint);
  input.addEventListener("keydown", (e) => {
    const k = e.key;
    if (k === "ArrowDown" || k === "ArrowUp") highlight(hi + (k === "ArrowDown" ? 1 : -1));
    else if (k === "PageDown" || k === "PageUp") highlight(hi + (k === "PageDown" ? 8 : -8));
    else if ((k === "Enter" || k === "Tab") && !e.isComposing) { if (shown[hi]) pick(shown[hi], k === "Enter" ? "enter" : "tab"); else close(); }
    else if (k === "Escape") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  document.body.append(pop);
  input.value = query;
  paint();
  place(pop, anchor);
  open = { pop, close };
  document.addEventListener("mousedown", outside, true);
  input.focus();
  input.setSelectionRange?.(input.value.length, input.value.length);
  return open;
}

/** Under the anchor, or above it if there's no room below. */
function place(pop, anchor) {
  const r = anchor.getBoundingClientRect();
  pop.style.minWidth = `${Math.max(220, r.width)}px`;
  pop.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - Math.max(220, r.width) - 8)) + window.scrollX}px`;
  const h = pop.offsetHeight || 320;
  const below = r.bottom + h + 8 <= window.innerHeight || r.top < h + 8;
  pop.style.top = `${(below ? r.bottom + 2 : r.top - h - 2) + window.scrollY}px`;
}
