// Symbol universe (all trading Binance spot pairs and USDⓈ-M perpetuals as SYMBOL.P) and search.
import { fetchUniverse } from './binance.js';

let bySymbol = new Map();

// Spot must load. Perpetuals are optional (Binance futures blocks some regions): on failure the previous
// perpetual list is kept, or the app runs spot-only.
export async function loadUniverse() {
  const [spot, perp] = await Promise.allSettled([fetchUniverse('spot'), fetchUniverse('perp')]);
  if (spot.status === 'rejected') throw spot.reason;
  let perps = perp.value;
  if (perp.status === 'rejected') {
    console.error('[symbols] perpetual futures unavailable:', perp.reason.message);
    perps = [...bySymbol.values()].filter((s) => s.symbol.endsWith('.P'));
  }
  bySymbol = new Map([...spot.value, ...perps].map((s) => [s.symbol, s]));
  return { spot: spot.value.length, perp: perps.length };
}

export const getSymbol = (symbol) => bySymbol.get(symbol);

// Screener group: the quote asset, with ".P" for perpetuals (USDT, USDT.P, TRY, ...).
export const groupOf = (s) => (s.symbol.endsWith('.P') ? `${s.quote}.P` : s.quote);

// Groups ordered by how many pairs use them.
export function quoteAssets() {
  const counts = new Map();
  for (const s of bySymbol.values()) counts.set(groupOf(s), (counts.get(groupOf(s)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([group]) => group);
}

// Rank: exact symbol, symbol prefix, base prefix, substring; then USDT pairs first, then 24h volume of the
// spot pair, with a perpetual right after its spot pair (TradingView equivalent: symbol_search/v3).
export function searchSymbols(query, volumeOf, limit = 20) {
  const q = String(query).toUpperCase().replace(/[^A-Z0-9.]/g, '');
  if (!q) return [];
  const hits = [];
  for (const s of bySymbol.values()) {
    const rank = s.symbol === q ? 0
      : s.symbol.startsWith(q) ? 1
        : s.base.startsWith(q) ? 2
          : s.symbol.includes(q) ? 3 : -1;
    if (rank < 0) continue;
    const perp = s.symbol.endsWith('.P');
    const vol = (perp && volumeOf(s.symbol.slice(0, -2))) || volumeOf(s.symbol);
    hits.push({ s, rank, usdt: s.quote === 'USDT' ? 0 : 1, vol, perp: perp ? 1 : 0 });
  }
  hits.sort((a, b) => a.rank - b.rank || a.usdt - b.usdt || b.vol - a.vol || a.perp - b.perp);
  return hits.slice(0, limit).map((h) => h.s);
}
