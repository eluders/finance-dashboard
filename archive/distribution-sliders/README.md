# Archived: Distribution target sliders

Until 2026-12-06 the Distribution tab set targets with stacked sliders: one bar per list (the categories;
each category's funds), bands edge to edge in 5% steps, dragging an edge pushed its neighbours so a list
always added up to 100%, fixed-dollar targets were bands at the right end of the bar, and a "% | $" toggle
on each row. It was replaced by two plain, click-to-edit columns (Target % and Target $).

- `sliders.js`: the page code (geom, fixedBar, slider, targetCell), as it was in `web/networth-page.js`.
- `sliders.css`: its styles.
- Git tag `distribution-sliders` (commit 4d877e7) is the last full working version:
  `git checkout distribution-sliders -- web/networth-page.js web/styles.css` to look at it.
- The math helpers (`pushPct`, `insertPct`, `removePct`, `fitPcts`, `fitStack`) are still in
  `extension/src/lib/networth.js`, with tests.

Nothing loads these files; the dashboard deploy only publishes `web/` and `extension/src/lib/`.
