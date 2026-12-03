// Crypto screener: 24h statistics for every trading pair (spot and perpetual), refreshed on an interval.
// Filtering and sorting happen in the browser (a few hundred rows per group).
import { fetchTickers } from './binance.js';
import { groupOf } from './symbols.js';

const REFRESH_MS = 60_000;

export function createScreener({ getSymbol }) {
  let rows = [];
  let updatedAt = null;
  const volume = new Map(); // symbol -> 24h quote volume (also ranks symbol search)
  const lastPrice = new Map(); // symbol -> last price at refresh time

  async function refresh() {
    const [spot, perp] = await Promise.allSettled([fetchTickers('spot'), fetchTickers('perp')]);
    for (const r of [spot, perp]) if (r.status === 'rejected') console.error('[screener] refresh failed:', r.reason.message);
    if (spot.status === 'rejected' && perp.status === 'rejected') return;
    // A market whose refresh failed keeps its previous rows.
    const next = rows.filter((r) => (r.symbol.endsWith('.P') ? perp : spot).status === 'rejected');
    for (const t of [...(spot.value ?? []), ...(perp.value ?? [])]) {
      const info = getSymbol(t.symbol);
      if (!info) continue; // delisted, not trading, or not a perpetual contract
      next.push({
        symbol: t.symbol, base: info.base, quote: info.quote, tickSize: info.tickSize,
        price: t.price, changePct: t.open ? ((t.price - t.open) / t.open) * 100 : 0,
        high: t.high, low: t.low, quoteVolume: t.quoteVolume, trades: t.trades,
      });
      volume.set(t.symbol, t.quoteVolume);
      lastPrice.set(t.symbol, t.price);
    }
    rows = next;
    updatedAt = Date.now();
  }

  refresh();
  setInterval(refresh, REFRESH_MS);

  return {
    query: (group) => ({ updatedAt, rows: rows.filter((r) => groupOf(r) === group) }),
    volumeOf: (symbol) => volume.get(symbol) ?? 0,
    priceOf: (symbol) => lastPrice.get(symbol) ?? null,
  };
}
