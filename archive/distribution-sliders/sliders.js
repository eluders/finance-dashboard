// ARCHIVED (2026-12-06): the Distribution tab's stacked target sliders, removed at the user's request ("too complicated").
// Not loaded by anything. These lived inside renderDistribution() in web/networth-page.js and use its locals
// (save, rerender, focusAfter, levelList, isPct, idOf, setPcts, ctx, el, parseMoneyInput). The full working
// version is the git tag distribution-sliders (commit 4d877e7). The pure helpers they call (pushPct,
// insertPct, fitPcts, fitStack, STEP) are still in extension/src/lib/networth.js.

  // ---- the stacked bars ----
  // One bar per list (the categories; a category's funds), drawn on each row. Fixed amounts take their share
  // of `base` (the total, or the category's target) at the right end of the bar; the percent entries share
  // what's left, so their bands shrink to make room (a percent is of what's left; labels show the share of
  // the whole bar). Mirrors levelTargets: fixed amounts beyond the base are scaled to fit.
  const geom = (list, base, onOf) => {
    const fx = list.filter((x) => !isPct(x) && onOf(x));
    const fsum = fx.reduce((a, x) => a + Math.max(0, x.usd || 0), 0);
    const scale = base > 0 && fsum > base ? base / fsum : 1;
    const share = new Map(fx.map((x) => [idOf(x), base > 0 ? ((Math.max(0, x.usd || 0) * scale) / base) * 100 : 0]));
    const restW = Math.max(0, 100 - [...share.values()].reduce((a, b) => a + b, 0));
    const start = new Map();
    let c = restW;
    for (const x of fx) { start.set(idOf(x), c); c += share.get(idOf(x)); }
    return { rest: restW / 100, restW, share, start };
  };
  const fmtShare = (v) => `${Math.abs(v - Math.round(v)) < 0.05 ? Math.round(v) : v.toFixed(1)}%`;
  const fixedZone = (G) => (G.restW < 100 ? el("div", { class: "stk-fixed-zone", style: `left:${G.restW}%` }) : null);
  /** A fixed amount's band: its width is its share of the base; the amount is edited right on it. */
  const fixedBar = (key, item, name, color, sub, G, find) => {
    const w = G.share.get(idOf(item)) ?? 0, s = G.start.get(idOf(item)) ?? G.restW;
    const inp = el("input", { class: "stk-usd", inputmode: "decimal", value: item.usd ? (item.usd / 100).toLocaleString("en-US") : "", placeholder: "0", "aria-label": `${name} target $`, "data-focus": `usd:${key}:${idOf(item)}`, title: `${fmtShare(w)} of the bar` });
    inp.onchange = () => {
      const cents = inp.value.trim() ? parseMoneyInput(inp.value) : 0;
      if (cents == null) { ctx.setStatus(`"${inp.value}" isn't an amount.`, "bad"); inp.value = item.usd ? (item.usd / 100).toLocaleString("en-US") : ""; return; }
      focusAfter = null;
      save((a) => { find(a).usd = cents || null; });
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); };
    return el("div", { class: `stk ${sub ? "stk-sub" : "stk-cat"}`, style: `--c:${color};--rest:${G.restW}%` }, fixedZone(G),
      el("div", { class: "stk-band fixed", style: `left:${s}%;width:${w}%` }),
      el("div", { class: "stk-usd-wrap", style: `left:min(${s}%, calc(100% - 96px))` }, "$", inp));
  };
  const drawers = new Map(); // list key → [draw(pcts)]
  const slider = (key, list, item, name, color, sub, G) => {
    const stack = list.filter(isPct);
    const k = stack.indexOf(item);
    const band = el("div", { class: "stk-band" }, el("span", { class: "stk-lab" }));
    const edgeOf = (pcts, e) => pcts.slice(0, e + 1).reduce((a, b) => a + b, 0); // where boundary e is (in percent units)
    let cur = stack.map((x) => x.pct);
    const thumbs = [];
    const mk = (edge, label, cls) => {
      const t = el("div", { class: `stk-thumb ${cls}`, tabindex: "0", role: "slider", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100",
        "data-focus": `thumb:${key}:${idOf(item)}:${cls}`, title: "Drag (or ← →) to move this edge; it pushes the ones next to it" });
      thumbs.push({ t, edge });
      let from = null; // the percents when the drag started (so dragging back un-pushes)
      // pointer → percent of what's left after the fixed amounts
      const at = (e) => { const r = track.getBoundingClientRect(); return r.width && G.rest ? ((e.clientX - r.left) / r.width) * 100 / G.rest : null; };
      t.addEventListener("pointerdown", (e) => { e.preventDefault(); t.setPointerCapture?.(e.pointerId); from = cur; t.classList.add("active"); });
      t.addEventListener("pointermove", (e) => { if (!from) return; const v = at(e); if (v != null) { const next = pushPct(from, edge, v); for (const f of drawers.get(key)) f(next); } });
      const end = () => { if (!from) return; from = null; t.classList.remove("active"); done(cur, cls); };
      t.addEventListener("pointerup", end);
      t.addEventListener("pointercancel", end);
      t.addEventListener("keydown", (e) => {
        const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
        if (!dir) return;
        e.preventDefault();
        done(pushPct(cur, edge, edgeOf(cur, edge) + dir * STEP), cls);
      });
      return t;
    };
    // the end of this band; for a fund, also its start (the end of the one above: the two move together)
    const endT = k < stack.length - 1 ? mk(k, `${name} target %`, "end") : null;
    const startT = sub && k > 0 ? mk(k - 1, `${name} target % (start)`, "start") : null;
    const track = el("div", { class: `stk ${sub ? "stk-sub" : "stk-cat"}`, style: `--c:${color};--rest:${G.restW}%` }, fixedZone(G), band, startT, endT);
    const R = G.rest;
    const draw = (pcts) => {
      cur = pcts;
      const start = pcts.slice(0, k).reduce((a, b) => a + b, 0), p = pcts[k];
      band.style.left = `${start * R}%`;
      band.style.width = `${p * R}%`;
      band.firstChild.textContent = fmtShare(p * R);
      band.title = R < 1 ? `${p}% of what's left after the fixed amounts` : "";
      band.classList.toggle("narrow", p * R < 10);
      band.classList.toggle("zero", p === 0);
      for (const { t, edge } of thumbs) { const b = edgeOf(pcts, edge); t.style.left = `${b * R}%`; t.setAttribute("aria-valuenow", String(b)); t.setAttribute("aria-valuetext", `${p}%`); }
    };
    draw(cur);
    if (!drawers.has(key)) drawers.set(key, []);
    drawers.get(key).push(draw);
    const done = (pcts, cls) => {
      focusAfter = `thumb:${key}:${idOf(item)}:${cls}`;
      if (pcts.every((p, i) => p === stack[i].pct)) { rerender(); return; }
      save((a) => setPcts(levelList(a, key), pcts));
    };
    return track;
  };

  /** The Target cell: "% | $", then the list's bar: a slider, or a fixed amount. base: what the list's targets share. */
  const targetCell = (key, list, item, name, color, target, base, sub, onOf) => {
    const usdMode = item.mode === "usd";
    const find = (a) => levelList(a, key).find((x) => idOf(x) === idOf(item));
    const toUsd = () => save((a) => {
      const it = find(a);
      it.mode = "usd";
      it.usd = Math.round(target / 10000) * 10000 || null; // starts at today's target, to the $100
      fitStack(levelList(a, key));
    });
    const toPct = () => save((a) => {
      // back to a slider, at about the share its amount was (the others make room)
      const l = levelList(a, key);
      const it = find(a);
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
    const G = geom(list, base, onOf);
    const ctl = usdMode ? fixedBar(key, item, name, color, sub, G, find) : slider(key, list, item, name, color, sub, G);
    return el("td", { class: "tgt" }, el("div", { class: "tgt-in" }, el("span", { class: "kinds" }, pBtn, dBtn), ctl));
  };
