// Live silver, gold and bitcoin prices (USD) from api.gold-api.com: free, no key, and it allows browser
// requests from other sites (CORS). JM Bullion's own pages can't be read from the dashboard (the
// browser blocks reading another site's page), so this is the market spot price; JM Bullion's
// displayed "ask" is typically ~1% above it. The page asks for these only once a day; each day's price
// is kept in networth.json so the chart has history.
export const PRICE_URL = (sym) => `https://api.gold-api.com/price/${sym}`;

/** { XAG: { usd, at } | null, XAU: …, BTC: …, errors: [] } */
export async function fetchPrices(fetchFn = globalThis.fetch) {
  const out = { errors: [] };
  await Promise.all(["XAG", "XAU", "BTC"].map(async (sym) => {
    try {
      const r = await fetchFn(PRICE_URL(sym), { headers: { accept: "application/json" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const usd = Number(j.price);
      if (!(usd > 0)) throw new Error("no price in the reply");
      out[sym] = { usd, at: j.updatedAt || new Date().toISOString() };
    } catch (e) {
      out[sym] = null;
      out.errors.push(`${sym}: ${e.message}`);
    }
  }));
  return out;
}
