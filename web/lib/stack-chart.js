// A stacked area chart in plain SVG (no library: the page has no build step).
// Bands stack in series order with a 2px surface-colored gap between them; a dark line marks the total.
// Hovering shows a crosshair and a tooltip with every series on that date. A legend sits above.
// Values below zero are drawn as zero in the stack (the total line still shows the true sum).
const NS = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  return e;
};
const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const DAY = 86400000;
const toT = (d) => Date.parse(`${d}T00:00:00Z`);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDay = (d) => `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}`;
const short = (c) => {
  const v = Math.abs(c) / 100;
  const s = v >= 1e6 ? `$${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M` : v >= 1e3 ? `$${Math.round(v / 1e3)}k` : `$${Math.round(v)}`;
  return c < 0 ? `−${s}` : s;
};
const full = (c) => (c < 0 ? "−" : "") + "$" + Math.round(Math.abs(c) / 100).toLocaleString("en-US");

function niceMax(v) {
  if (v <= 0) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/**
 * dates: ["YYYY-MM-DD"] ascending; series: [{ name, color, values: [cents|null] }] (one value per date).
 * Returns a <div class="stack-chart"> (re-renders itself to its container's width).
 */
export function stackedAreaChart({ dates, series, height = 300, label = "Chart" }) {
  const root = h("div", "stack-chart");
  const legend = h("div", "sc-legend");
  for (const s of series) {
    const item = h("span", "sc-key");
    const sw = h("span", "sc-swatch"); sw.style.background = s.color;
    item.append(sw, s.name);
    legend.append(item);
  }
  const plot = h("div", "sc-plot");
  const tip = h("div", "sc-tip"); tip.hidden = true;
  plot.append(tip);
  root.append(legend, plot);

  // one date only: draw a flat band over the previous week so there's something to see
  if (dates.length === 1) {
    const prev = new Date(toT(dates[0]) - 7 * DAY).toISOString().slice(0, 10);
    dates = [prev, dates[0]];
    series = series.map((s) => ({ ...s, values: [s.values[0], s.values[0]] }));
  }
  const n = dates.length;
  const val = (s, i) => Math.max(0, s.values[i] ?? 0);
  const tops = [];
  const acc = Array(n).fill(0);
  for (const s of series) { for (let i = 0; i < n; i++) acc[i] += val(s, i); tops.push([...acc]); }
  const totals = dates.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0));

  let drawn = 0;
  function draw() {
    const W = Math.max(320, plot.clientWidth || 900);
    if (W === drawn) return;
    drawn = W;
    plot.querySelector("svg")?.remove();
    const m = { l: 56, r: 12, t: 10, b: 26 };
    const iw = W - m.l - m.r, ih = height - m.t - m.b;
    const t0 = toT(dates[0]), t1 = Math.max(toT(dates[n - 1]), t0 + DAY);
    const yMax = niceMax(Math.max(...acc, ...totals, 1));
    const x = (i) => m.l + ((toT(dates[i]) - t0) / (t1 - t0)) * iw;
    const y = (c) => m.t + ih - (c / yMax) * ih;
    const s = svg("svg", { width: W, height, role: "img", "aria-label": label, class: "sc-svg" });

    // grid + y axis labels (recessive)
    for (let k = 0; k <= 4; k++) {
      const v = (yMax * k) / 4, yy = y(v);
      s.append(svg("line", { x1: m.l, x2: W - m.r, y1: yy, y2: yy, class: k ? "sc-grid" : "sc-base" }));
      const t = svg("text", { x: m.l - 8, y: yy + 4, class: "sc-ylab", "text-anchor": "end" }); t.textContent = short(v); s.append(t);
    }
    // x axis: month ticks (or a few dates for short ranges)
    const spanDays = (t1 - t0) / DAY;
    const ticks = [];
    const first = new Date(t0);
    if (spanDays > 60) {
      const step = spanDays > 900 ? 6 : spanDays > 400 ? 3 : spanDays > 180 ? 2 : 1;
      let d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
      while (d.getTime() <= t1) {
        if (d.getUTCMonth() % step === 0) ticks.push([d.getTime(), d.getUTCMonth() === 0 || ticks.length === 0 ? `${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}` : MON[d.getUTCMonth()]]);
        d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
      }
    } else {
      for (let k = 0; k <= 4; k++) { const t = t0 + ((t1 - t0) * k) / 4; const iso = new Date(t).toISOString().slice(0, 10); ticks.push([t, `${MON[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}`]); }
    }
    for (const [t, text] of ticks) {
      const xx = m.l + ((t - t0) / (t1 - t0)) * iw;
      const e = svg("text", { x: xx, y: height - 8, class: "sc-xlab", "text-anchor": "middle" }); e.textContent = text; s.append(e);
    }
    // bands, bottom up; the 2px surface stroke is the gap between neighbors
    const bands = svg("g");
    series.forEach((ser, k) => {
      const lo = k ? tops[k - 1] : Array(n).fill(0), hi = tops[k];
      if (hi.every((v, i) => v === lo[i])) return;
      let d = `M${x(0)},${y(hi[0])}`;
      for (let i = 1; i < n; i++) d += `L${x(i)},${y(hi[i])}`;
      for (let i = n - 1; i >= 0; i--) d += `L${x(i)},${y(lo[i])}`;
      bands.append(svg("path", { d: `${d}Z`, fill: ser.color, class: "sc-band" }));
    });
    s.append(bands);
    let td = `M${x(0)},${y(Math.max(0, totals[0]))}`;
    for (let i = 1; i < n; i++) td += `L${x(i)},${y(Math.max(0, totals[i]))}`;
    s.append(svg("path", { d: td, class: "sc-total" }));

    // hover: crosshair + tooltip at the nearest date
    const cross = svg("line", { y1: m.t, y2: m.t + ih, class: "sc-cross", visibility: "hidden" });
    const dot = svg("circle", { r: 4, class: "sc-dot", visibility: "hidden" });
    s.append(cross, dot);
    const hit = svg("rect", { x: m.l, y: m.t, width: iw, height: ih, fill: "transparent" });
    s.append(hit);
    const show = (ev) => {
      const r = s.getBoundingClientRect();
      const px = ev.clientX - r.left;
      let best = 0;
      for (let i = 1; i < n; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
      const xx = x(best);
      cross.setAttribute("x1", xx); cross.setAttribute("x2", xx); cross.setAttribute("visibility", "visible");
      dot.setAttribute("cx", xx); dot.setAttribute("cy", y(Math.max(0, totals[best]))); dot.setAttribute("visibility", "visible");
      tip.replaceChildren(h("div", "sc-tip-date", fmtDay(dates[best])));
      for (const ser of [...series].reverse()) {
        const v = ser.values[best];
        if (v == null) continue;
        const row = h("div", "sc-tip-row");
        const sw = h("span", "sc-swatch"); sw.style.background = ser.color;
        row.append(sw, h("span", "sc-tip-name", ser.name), h("span", "sc-tip-val", full(v)));
        tip.append(row);
      }
      const tot = h("div", "sc-tip-row sc-tip-total");
      tot.append(h("span", "sc-tip-name", "Total"), h("span", "sc-tip-val", full(totals[best])));
      tip.append(tot);
      tip.hidden = false;
      const left = xx + 14 + 220 > W ? xx - 14 - tip.offsetWidth : xx + 14;
      tip.style.left = `${Math.max(0, left)}px`;
      tip.style.top = `${m.t}px`;
    };
    hit.addEventListener("mousemove", show);
    hit.addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); });
    plot.prepend(s);
  }
  // draw once attached (needs the width), and again when the width changes
  (globalThis.requestAnimationFrame || ((f) => f()))(draw);
  if (typeof ResizeObserver === "function") new ResizeObserver(() => { drawn = 0; draw(); }).observe(plot);
  root.draw = () => { drawn = 0; draw(); };
  return root;
}
