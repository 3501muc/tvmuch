// Candle history. Base symbols (spot or SYMBOL.P perpetual) are persisted (live stream + gap fill); any
// other symbol is served straight from Binance, because nothing keeps its stored history free of holes.
import * as db from './db.js';
import { fetchKlines, MAX_KLINES } from './binance.js';

const GAP_FILL_MAX_PAGES = 20;
const FLUSH_INTERVAL_MS = 1000;

export function createCandles({ symbols, tfMs }) {
  const base = new Set(symbols);
  const pending = new Map(); // "SYMBOL|tf|time" -> { symbol, tf, bar } awaiting DB write

  // Fill bars missing since the newest stored bar (first start, or after the stream dropped).
  // Only bars older than the bucket open at connect time count: the live stream starts writing
  // that bucket immediately and would otherwise hide the gap behind it.
  async function gapFill(symbol, tf, connectedAt) {
    const bucketStart = Math.floor(connectedAt / tfMs[tf]) * tfMs[tf];
    const last = await db.latestTimeBefore(symbol, tf, bucketStart);
    const missing = last == null ? Infinity : (Date.now() - last) / tfMs[tf];
    if (missing > GAP_FILL_MAX_PAGES * MAX_KLINES) {
      // Empty, or down too long: take the latest page; older history loads on demand.
      await db.upsertBars(symbol, tf, await fetchKlines(symbol, tf));
      return;
    }
    for (let start = last; ;) {
      const bars = await fetchKlines(symbol, tf, { startTime: start });
      await db.upsertBars(symbol, tf, bars);
      if (bars.length < MAX_KLINES) return;
      start = bars.at(-1).time + 1;
    }
  }

  // `list`: the base symbols of the market whose stream just (re)connected.
  async function syncAll(connectedAt, list = symbols) {
    for (const symbol of list) {
      for (const tf of Object.keys(tfMs)) {
        await gapFill(symbol, tf, connectedAt).catch((err) => console.error(`[sync] ${symbol} ${tf}:`, err.message));
      }
    }
    console.log('[sync] gap fill done');
  }

  async function flush() {
    const items = [...pending.values()];
    pending.clear();
    for (const { symbol, tf, bar } of items) await db.upsertBars(symbol, tf, [bar]);
  }

  let flushing = false;
  setInterval(async () => {
    if (flushing || !pending.size) return;
    flushing = true;
    try { await flush(); }
    catch (err) { console.error('[db] flush failed:', err.message); }
    finally { flushing = false; }
  }, FLUSH_INTERVAL_MS);

  return {
    syncAll,
    flush,
    onKline(symbol, tf, bar) {
      // Keyed by bar time so a closing bar is not overwritten by the next bar before it is written.
      if (base.has(symbol)) pending.set(`${symbol}|${tf}|${bar.time}`, { symbol, tf, bar });
    },
    // Up to `limit` bars older than `before`, oldest first
    // (TradingView equivalent: timescale_update, then request_more_data when scrolling back).
    async history(symbol, tf, before, limit) {
      if (!base.has(symbol)) {
        const bars = await fetchKlines(symbol, tf, { endTime: before - 1, limit });
        return bars;
      }
      let bars = await db.barsBefore(symbol, tf, before, limit);
      if (bars.length < limit) {
        // DB ran out: pull the next older page from Binance and keep it.
        const older = await fetchKlines(symbol, tf, { endTime: (bars[0]?.time ?? before) - 1 });
        if (older.length) {
          await db.upsertBars(symbol, tf, older);
          bars = await db.barsBefore(symbol, tf, before, limit);
        }
      }
      // Rows stored before the taker buy volume was kept: fetch their page again, once.
      const old = bars.filter((b) => b.takerBuy == null);
      if (old.length) {
        await db.upsertBars(symbol, tf, await fetchKlines(symbol, tf, { startTime: old[0].time, endTime: old.at(-1).time }));
        bars = await db.barsBefore(symbol, tf, before, limit);
      }
      return bars;
    },
  };
}
