// Server order book recorder for the DOM column (docs/audit-dom-full-depth.md, milestone M1).
//
// A REST snapshot only spans the levels nearest the price (perpetual 1,000, spot 5,000 per side), but the
// @depth@100ms diff stream reports changes at every price. A recorder that stays connected therefore learns the
// whole book, as CoinGlass's servers do. The browser cannot: it starts from scratch on every page load.
//
// Gap or reconnect: a new snapshot replaces the book inside its span. Levels outside it are kept, marked stale
// (the time of the resync), become fresh again on their next update, and are dropped after DEPTH_STALE_TTL_HOURS
// or once the fresh book has traded through them. Unlike the browser feed, the price leaving the snapshot span
// is not a reason to resync. The book is saved to depth_state every 5 min and on shutdown; after a restart it is
// loaded with every level stale (it may have changed while the server was down), unless it is older than the TTL.
//
// Clients get the book in fixed price buckets (BTC: 10 USD), the newest at most once a second. The bucketed book
// at every minute boundary is stored (depth_columns, DEPTH_RETENTION_DAYS) for the heatmap's history.
import zlib from 'node:zlib';
import WebSocket from 'ws';
import * as db from './db.js';
import { HOSTS, bookFromSnapshot, bookFromBuckets, applyDepth } from '../public/dom.js';
import { heatLevels } from '../public/heatmap.js';
import { chooseStep } from './footprint.js';

const SNAPSHOT_GAP_MS = 2000; // spot depth 5000 costs 250 weight; at most one snapshot per 2 s per symbol
const SILENT_MS = 30_000;     // the stream sends every 100 ms; this much silence means reconnect
const RETRY_MS = 5000;
const PURGE_MS = 5000;
const SAVE_MS = 5 * 60e3;
const MINUTE = 60e3;
const DAY = 86400e3;
const STEP_FACTOR = 2e-4;     // bucket ~ 2/10,000 of the price: BTC 50k-100k -> 10 USD, like CoinGlass

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The book after a resync: the snapshot inside its span, the old far levels (bids below it, asks above it)
// outside, stale since `time` unless they already were.
export function mergeSnapshot(old, snap, market, time) {
  const book = bookFromSnapshot(snap, market, time);
  if (!old) return book;
  for (const [levels, prev, far] of [[book.bids, old.bids, (p) => p < book.lo], [book.asks, old.asks, (p) => p > book.hi]]) {
    for (const [p, l] of prev) if (far(p)) levels.set(p, { q: l.q, t: l.t, stale: l.stale ?? time });
  }
  return book;
}

// Drops stale levels older than ttl, and stale levels the fresh book has traded through (a bid at or above the
// best fresh ask, an ask at or below the best fresh bid).
export function purgeStale(book, now, ttl) {
  let bestBid = -Infinity;
  let bestAsk = Infinity;
  for (const [p, l] of book.bids) if (!l.stale && p > bestBid) bestBid = p;
  for (const [p, l] of book.asks) if (!l.stale && p < bestAsk) bestAsk = p;
  for (const [levels, crossed] of [[book.bids, (p) => p >= bestAsk], [book.asks, (p) => p <= bestBid]]) {
    for (const [p, l] of levels) if (l.stale && (now - l.stale >= ttl || crossed(p))) levels.delete(p);
  }
}

// Sizes per bucket of `step`: bid bucket b = floor(price / step) holds [b, b + 1) x step, ask bucket
// b = ceil(price / step) holds (b - 1, b] x step, so the best bid and ask never share one. Nearest the price
// first; sizes to 5 significant digits. [bucket, size], or [bucket, size, stale size] when part of it is stale.
export function bucketsOf(book, step, tick) {
  const ticks = Math.round(step / tick);
  const round5 = (v) => Number(v.toPrecision(5));
  const out = { bids: [], asks: [], levels: 0, stale: 0 };
  for (const [name, levels, round] of [['bids', book.bids, Math.floor], ['asks', book.asks, Math.ceil]]) {
    const sums = new Map(); // bucket -> [size, stale size]
    for (const [p, l] of levels) {
      const b = round(Math.round(p / tick) / ticks);
      const sum = sums.get(b) ?? [0, 0];
      sum[0] += l.q;
      if (l.stale) sum[1] += l.q;
      sums.set(b, sum);
      out.levels++;
      if (l.stale) out.stale++;
    }
    out[name] = [...sums].sort((x, y) => (name === 'bids' ? y[0] - x[0] : x[0] - y[0]))
      .map(([b, [q, s]]) => (s ? [b, round5(q), round5(s)] : [b, round5(q)]));
  }
  return out;
}

// Saved book: gzip of JSON { step, learningSince, bids: [[price, size, stale time or 0]], asks }.
export function encodeBook(book, step, learningSince) {
  const side = (levels) => [...levels].map(([p, l]) => [p, l.q, l.stale ?? 0]);
  return zlib.gzipSync(JSON.stringify({ step, learningSince, bids: side(book.bids), asks: side(book.asks) }));
}

// Loaded, every level is stale since the save unless it already was. No snapshot span: it is only the old book
// of the next mergeSnapshot.
export function decodeBook(buf, savedAt) {
  const d = JSON.parse(zlib.gunzipSync(buf));
  const side = (rows) => new Map(rows.map(([p, q, stale]) => [p, { q, t: 0, stale: stale || savedAt }]));
  return { step: d.step, learningSince: d.learningSince, book: { bids: side(d.bids), asks: side(d.asks), lo: null, hi: null } };
}

// One stored column: gzip of JSON { step, bids: [[bucket, size(, stale size)]], asks }.
export const encodeColumn = ({ step, bids, asks }) => zlib.gzipSync(JSON.stringify({ step, bids, asks }));

// Stored columns (book at minute boundary t, oldest first) as heatmap samples of a timeframe of tfMs: one per
// candle, the book at its close drawn over the candle (CoinGlass), filtered on the server like the live map so
// only the kept levels travel.
export function historyColumns(rows, tfMs, tick, settings) {
  return rows.map(({ t, data }) => {
    const r = heatLevels(bookFromBuckets(JSON.parse(zlib.gunzipSync(data)), tick), tick, settings);
    return { t: t - tfMs, d: tfMs, ticks: [...r.ticks], sizes: Array.from(r.sizes, (v) => Number(v.toPrecision(5))), min: r.min };
  });
}

export function createDepth({ symbols, getSymbol, staleTtl, retentionDays }) {
  const tickOf = (s) => Number(getSymbol(s).tickSize);
  const recorders = new Map(symbols.map((s) => [s, createRecorder(s, tickOf(s), staleTtl)]));
  const save = () => Promise.all([...recorders.values()].map((r) => r.save()));
  setInterval(() => save().catch((err) => console.error('[depth] save failed:', err.message)), SAVE_MS);
  setInterval(() => {
    db.deleteOldDepthColumns(Date.now() - retentionDays * DAY).catch((err) => console.error('[depth] cleanup failed:', err.message));
  }, 3600e3);

  // The book of every live recorder at each minute boundary; a recorder resyncing leaves a hole.
  function scheduleColumns() {
    const t = (Math.floor(Date.now() / MINUTE) + 1) * MINUTE;
    setTimeout(() => {
      scheduleColumns();
      const rows = [];
      for (const [symbol, r] of recorders) {
        const c = r.column();
        if (c) rows.push({ symbol, data: encodeColumn(c) });
      }
      if (rows.length) db.insertDepthColumns(t, rows).catch((err) => console.error('[depth] column write failed:', err.message));
    }, t - Date.now());
  }

  return {
    symbols: () => [...recorders.keys()],
    recorded: (symbol) => recorders.has(symbol),
    async start() {
      await Promise.all([...recorders.values()].map((r) => r.start()));
      scheduleColumns();
    },
    save,
    // { columns: [{ t, d, ticks, sizes, min }] }: the newest `limit` candles of the timeframe, oldest first
    history: async (symbol, tfMs, limit, settings) => ({
      columns: historyColumns(await db.depthColumns(symbol, tfMs, limit), tfMs, tickOf(symbol), settings),
    }),
    // { symbol, t, step, bids: [[bucket, size]...], asks, status }, or null before the first sync
    payload: (symbol) => recorders.get(symbol)?.payload() ?? null,
  };
}

function createRecorder(symbol, tick, staleTtl) {
  const market = symbol.endsWith('.P') ? 'perp' : 'spot';
  const wire = market === 'perp' ? symbol.slice(0, -2) : symbol;
  let book = null;
  let live = false;
  let step = null;
  let learningSince = null; // first sync: the far book is learned from then on
  let continuousSince = null; // last sync: no update missed since
  let ws = null;
  let buffer = []; // events while not live
  let loading = false;
  let lastSnapshot = 0;
  let heard = 0;
  let attempt = 0;

  function connect() {
    live = false;
    continuousSince = null;
    buffer = [];
    const sock = new WebSocket(`${HOSTS[market].ws}${wire.toLowerCase()}@depth@100ms`);
    ws = sock;
    sock.on('open', () => { attempt = 0; heard = Date.now(); resync(); });
    sock.on('message', (raw) => {
      heard = Date.now();
      let e;
      try { e = JSON.parse(raw); } catch { return; }
      if (e.e !== 'depthUpdate') return;
      if (!live) { buffer.push(e); return; }
      if (applyDepth(book, e) === 'gap') {
        console.warn(`[depth ${symbol}] update missed, resyncing`);
        buffer = [e];
        resync();
      }
    });
    sock.on('error', (err) => console.error(`[depth ${symbol}] stream error:`, err.message));
    sock.on('close', () => {
      if (ws !== sock) return;
      live = false;
      continuousSince = null;
      const delay = Math.min(30_000, 1000 * 2 ** attempt++);
      console.warn(`[depth ${symbol}] stream closed, reconnecting in ${delay} ms`);
      setTimeout(connect, delay);
    });
  }

  // Snapshot merged into the book, then the buffered events on top; a snapshot older than the buffer takes
  // another one.
  async function resync() {
    live = false;
    continuousSince = null;
    if (loading) return;
    loading = true;
    const sock = ws;
    const current = () => ws === sock && sock.readyState === WebSocket.OPEN; // a closed socket's buffer is incomplete
    try {
      while (current()) {
        const wait = lastSnapshot + SNAPSHOT_GAP_MS - Date.now();
        if (wait > 0) await sleep(wait);
        lastSnapshot = Date.now();
        const res = await fetch(HOSTS[market].rest + wire);
        if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
        const snap = await res.json();
        if (!current()) return;
        const next = mergeSnapshot(book, snap, market, Date.now());
        const pending = buffer;
        buffer = [];
        if (pending.every((e) => applyDepth(next, e) !== 'gap')) {
          book = next;
          live = true;
          continuousSince = Date.now();
          learningSince ??= continuousSince;
          step ??= chooseStep(Number(snap.bids[0][0]), tick, STEP_FACTOR);
          console.log(`[depth ${symbol}] synced, ${book.bids.size + book.asks.size} levels, step ${step}`);
          break;
        }
      }
    } catch (err) {
      console.error(`[depth ${symbol}] resync failed:`, err.message);
      setTimeout(() => { if (current()) resync(); }, RETRY_MS);
    } finally {
      loading = false;
    }
  }

  setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN && Date.now() - heard > SILENT_MS) ws.terminate();
  }, SILENT_MS / 3);
  setInterval(() => { if (book) purgeStale(book, Date.now(), staleTtl); }, PURGE_MS);

  return {
    // The saved book first, if it is younger than the TTL; a failed load starts empty.
    async start() {
      try {
        const row = await db.getDepthState(symbol);
        if (row && Date.now() - row.savedAt < staleTtl) {
          ({ book, step, learningSince } = decodeBook(row.data, row.savedAt));
          console.log(`[depth ${symbol}] loaded ${book.bids.size + book.asks.size} levels saved ${new Date(row.savedAt).toISOString()}`);
        }
      } catch (err) {
        console.error(`[depth ${symbol}] load failed, learning from scratch:`, err.message);
      }
      connect();
    },
    async save() {
      if (book) await db.saveDepthState(symbol, Date.now(), encodeBook(book, step, learningSince));
    },
    column: () => (live ? { step, ...bucketsOf(book, step, tick) } : null),
    payload() {
      if (!book) return null;
      const { bids, asks, levels, stale } = bucketsOf(book, step, tick);
      return {
        symbol, t: Date.now(), step, bids, asks,
        status: { learningSince, continuousSince, syncing: !live, levels, staleLevels: stale, snapshotSpan: [book.lo, book.hi] },
      };
    },
  };
}
