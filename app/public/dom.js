// DOM (Level 2): the order book drawn as a column at the right of the price pane, like ATAS's MBO DOM.
// ATAS draws one block per order from a market-by-order feed and, on a Level 2 feed, one block per price
// (the total resting size). Binance only publishes Level 2, so every block here is one real price level: no
// order count and no guessed orders.
//
// Book: REST snapshot + the @depth@100ms diff stream, synced the way Binance documents it (spot: U/u chain,
// USDⓈ-M futures: pu chain); a hole in the chain fetches a new snapshot. Symbols the server records
// (DEPTH_SYMBOLS, src/depth.js) come from the server's full book in price buckets; for the others the browser
// talks to Binance directly (public market data, CORS allowed) and only the snapshot span is known.
import { fmtCompact, fmtPrice } from './lib.js';

export const HOSTS = {
  spot: { ws: 'wss://data-stream.binance.vision/ws/', rest: 'https://data-api.binance.vision/api/v3/depth?limit=5000&symbol=' },
  perp: { ws: 'wss://fstream.binance.com/public/ws/', rest: 'https://fapi.binance.com/fapi/v1/depth?limit=1000&symbol=' },
};
const SNAPSHOT_GAP_MS = 2000; // spot depth 5000 costs 250 weight; at most one snapshot per 2 s
const STALE_MS = 30_000;      // the stream sends every 100 ms; this much silence means reconnect
const MIN_ROW_PX = 3;
const TEXT_ROW_PX = 10;

const side = (rows, t) => new Map(rows.map(([p, q]) => [Number(p), { q: Number(q), t }]));

// lo..hi: the prices the snapshot spans. Beyond them the stream only reports levels that change, so the book
// is incomplete there and nothing outside is drawn.
export function bookFromSnapshot(snap, market, time) {
  const bids = side(snap.bids, time);
  const asks = side(snap.asks, time);
  return { market, id: snap.lastUpdateId, synced: false, bids, asks, lo: Math.min(...bids.keys()), hi: Math.max(...asks.keys()) };
}

// The server's bucketed book (src/depth.js) as a book of levels. Each bucket sits at its lowest price (bid bucket
// b holds [b, b + 1) x step, ask bucket b holds (b - 1, b] x step), so rows of whole buckets add up the same way
// as the levels of the direct feed. The server keeps the whole book, so there is no span limit. s: stale size.
export function bookFromBuckets(d, tick) {
  return {
    bids: new Map(d.bids.map(([b, q, s = 0]) => [b * d.step, { q, t: 0, s }])),
    asks: new Map(d.asks.map(([b, q, s = 0]) => [(b - 1) * d.step + tick, { q, t: 0, s }])),
    lo: -Infinity,
    hi: Infinity,
  };
}

// The best bid or ask left the snapshot span: the book near the price is no longer complete.
export const outOfRange = (book) => Math.max(...book.bids.keys()) < book.lo || Math.min(...book.asks.keys()) > book.hi;

// One diff event: 'old' (already in the book), 'gap' (an update is missing: resync) or 'ok' (applied).
export function applyDepth(book, e) {
  if (book.market === 'perp') {
    if (!book.synced) {
      if (e.u < book.id) return 'old';
      if (e.U > book.id) return 'gap';
    } else if (e.pu !== book.id) return 'gap';
  } else {
    if (e.u <= book.id) return 'old';
    if (e.U > book.id + 1) return 'gap';
  }
  for (const [levels, rows] of [[book.bids, e.b], [book.asks, e.a]]) {
    for (const [p, q] of rows) {
      const qty = Number(q);
      if (qty === 0) levels.delete(Number(p));
      else levels.set(Number(p), { q: qty, t: e.E });
    }
  }
  book.id = e.u;
  book.synced = true;
  return 'ok';
}

// Price rows of k ticks: total size, stale size (server book) and newest update per row. Bids round down and asks
// up, so the best bid and best ask never share a row. Rows reaching outside the snapshot span are left out
// (incomplete).
export function domRows(book, tick, k) {
  const decimals = Math.max(0, -Math.floor(Math.log10(tick) + 1e-9));
  const price = (n) => Number((n * tick).toFixed(decimals));
  const rows = new Map();
  const loTick = Math.round(book.lo / tick);
  const hiTick = Math.round(book.hi / tick);
  for (const [name, levels, round] of [['bid', book.bids, Math.floor], ['ask', book.asks, Math.ceil]]) {
    for (const [p, l] of levels) {
      const b = round(Math.round(p / tick) / k) * k;
      if (name === 'bid' ? b < loTick : b > hiTick) continue;
      const key = `${name}${b}`;
      const row = rows.get(key);
      if (row) {
        row.size += l.q;
        row.stale += l.s ?? 0;
        row.time = Math.max(row.time, l.t);
      } else {
        const [lo, hi] = name === 'bid' ? [b, b + k - 1] : [b - k + 1, b];
        rows.set(key, { side: name, lo: price(lo), hi: price(hi), size: l.q, stale: l.s ?? 0, time: l.t });
      }
    }
  }
  return [...rows.values()];
}

// Ticks per row: the smallest 1-2-5 step whose row is at least minPx tall.
export function rowTicks(pxPerTick, minPx = MIN_ROW_PX) {
  for (let base = 1; ; base *= 10) {
    for (const m of [1, 2, 5]) if (base * m * pxPerTick >= minPx) return base * m;
  }
}

// Ticks per row: MERGE buckets of bucketTicks (1 tick on the direct feed) at least, then 1-2-5 groups of that
// so a row stays tall enough when zoomed out. Rows are whole merged buckets, so their values do not depend on
// the zoom until the rows would be thinner than MIN_ROW_PX.
export const rowSize = (pxPerTick, bucketTicks, merge) => bucketTicks * merge * rowTicks(pxPerTick * bucketTicks * merge);

// Indices of the n largest values (the rows that always get a label).
export const topRows = (values, n) => new Set(values.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, n).map(([, i]) => i));

export const fmtSize = (v) => (v >= 1000 ? fmtCompact(v) : String(Number(v.toPrecision(3))));
const two = (n, w = 2) => String(n).padStart(w, '0');
const fmtTime = (ms) => {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Live book of one symbol (BTCUSDT spot, BTCUSDT.P perpetual). feed.book is null while (re)syncing.
export function createDepthFeed(symbol, onChange) {
  const market = symbol.endsWith('.P') ? 'perp' : 'spot';
  const wire = market === 'perp' ? symbol.slice(0, -2) : symbol;
  const feed = { symbol, book: null, stop };
  let ws = null;
  let buffer = []; // events while there is no book
  let stopped = false;
  let attempt = 0;
  let loading = false;
  let lastSnapshot = 0;
  let heard = 0;

  function connect() {
    feed.book = null;
    buffer = [];
    const sock = new WebSocket(`${HOSTS[market].ws}${wire.toLowerCase()}@depth@100ms`);
    ws = sock;
    sock.onopen = () => { attempt = 0; heard = Date.now(); resync(); };
    sock.onmessage = (m) => {
      heard = Date.now();
      let e;
      try { e = JSON.parse(m.data); } catch { return; }
      if (e.e !== 'depthUpdate') return;
      if (!feed.book) { buffer.push(e); return; }
      if (applyDepth(feed.book, e) === 'gap' || outOfRange(feed.book)) resync();
      else onChange();
    };
    sock.onclose = () => {
      if (stopped || ws !== sock) return;
      feed.book = null;
      onChange();
      setTimeout(() => { if (!stopped && ws === sock) connect(); }, Math.min(30_000, 1000 * 2 ** attempt++));
    };
  }

  // Snapshot, then the buffered events on top; a snapshot older than the buffer takes another one.
  async function resync() {
    feed.book = null;
    onChange();
    if (loading) return;
    loading = true;
    const sock = ws;
    try {
      while (!stopped && ws === sock) {
        const wait = lastSnapshot + SNAPSHOT_GAP_MS - Date.now();
        if (wait > 0) await sleep(wait);
        lastSnapshot = Date.now();
        const res = await fetch(HOSTS[market].rest + wire);
        if (!res.ok) throw new Error(`depth HTTP ${res.status}`);
        const snap = await res.json();
        if (stopped || ws !== sock) return;
        const book = bookFromSnapshot(snap, market, Date.now());
        const pending = buffer;
        buffer = [];
        if (pending.every((e) => applyDepth(book, e) !== 'gap')) { feed.book = book; break; }
      }
    } catch (err) {
      console.error('dom:', err);
      setTimeout(() => { if (!stopped && ws === sock) resync(); }, 5000);
    } finally {
      loading = false;
      onChange();
    }
  }

  const watchdog = setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN && Date.now() - heard > STALE_MS) ws.close();
  }, STALE_MS / 3);

  function stop() {
    stopped = true;
    clearInterval(watchdog);
    ws?.close();
  }

  connect();
  return feed;
}

// Series primitive painting the book of `feed` at the right edge of the price pane.
export class DomLayer {
  feed = null;
  info = null;
  settings = { unit: 'KOIN', big: 0, merge: 1, top: 5, width: 160 };
  hover = null; // crosshair point in the pane

  constructor({ font, colors }) { Object.assign(this, { font, colors }); }
  attached({ series, requestUpdate }) { Object.assign(this, { series, requestUpdate }); }
  detached() { this.requestUpdate = null; }
  update() { this.requestUpdate?.(); }

  paneViews() {
    return [{
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => this.draw(context, mediaSize.width, mediaSize.height)),
      }),
    }];
  }

  draw(ctx, W, H) {
    if (!this.feed || !this.info) return;
    const C = this.colors;
    const colW = Math.min(this.settings.width, W / 2);
    const x0 = W - colW;
    ctx.font = `10px ${this.font}`;
    ctx.textBaseline = 'middle';
    const book = this.feed.book;
    if (!book) {
      ctx.fillStyle = C.text;
      ctx.textAlign = 'right';
      ctx.fillText('DOM: SINKRON…', W - 4, 10);
      return;
    }
    ctx.fillStyle = C.text;
    ctx.textAlign = 'right';
    ctx.fillText(this.coverage(), W - 4, 10);
    const tick = Number(this.info.tickSize);
    const y = (p) => this.series.priceToCoordinate(p);
    const ref = book.bids.keys().next().value ?? book.asks.keys().next().value;
    const y0 = ref == null ? null : y(ref);
    const y1 = ref == null ? null : y(ref + 1000 * tick);
    if (y0 == null || y1 == null) return;
    const pxTick = Math.abs(y0 - y1) / 1000;
    const { unit, big, merge, top: topN } = this.settings;
    const S = Math.round((this.feed.step ?? tick) / tick); // server book: rows of whole buckets
    const k = rowSize(pxTick, S, merge);
    const top = this.series.coordinateToPrice(0);
    const bot = this.series.coordinateToPrice(H);
    const rows = domRows(book, tick, k).filter((r) => r.lo <= top && r.hi >= bot);
    if (!rows.length) return;
    const value = (r, q) => (unit === 'USD' ? (q * (r.lo + r.hi)) / 2 : q); // USD: size x row mid-price
    const values = rows.map((r) => value(r, r.size));
    const max = Math.max(...values);
    const labelled = topRows(values, topN);
    const labels = []; // [y, value]: drawn after the bars, largest first, none within a text line of another
    let hit = null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const v = values[i];
      const yTop = y(r.hi) - pxTick / 2;
      const yBot = y(r.lo) + pxTick / 2;
      const h = yBot - yTop;
      const fill = Math.max(1, h >= 4 ? h - 1 : h);
      const w = Math.max(1, (v / max) * colW);
      const wStale = Math.min(w, (value(r, r.stale) / max) * colW); // unconfirmed since a resync: the far end, dimmed
      const strong = big > 0 && v >= big;
      ctx.globalAlpha = strong ? 0.9 : 0.4;
      ctx.fillStyle = r.side === 'bid' ? C.up : C.down;
      ctx.fillRect(W - w + wStale, yTop, w - wStale, fill);
      ctx.globalAlpha *= 0.35;
      ctx.fillRect(W - w, yTop, wStale, fill);
      ctx.globalAlpha = 1;
      if (strong) {
        ctx.strokeStyle = C.alert;
        ctx.lineWidth = 1;
        ctx.strokeRect(W - w + 0.5, yTop + 0.5, w - 1, fill - 1);
      }
      if (h >= TEXT_ROW_PX || labelled.has(i)) labels.push([yTop + fill / 2, v]);
      if (this.hover && this.hover.x >= x0 && this.hover.y >= yTop && this.hover.y < yTop + Math.max(h, 1)) hit = r;
    }
    // The bid row and the ask row around the spread cover almost the same prices: only the larger is labelled.
    const drawn = [];
    ctx.fillStyle = C.cellText;
    ctx.textAlign = 'right';
    for (const [ly, v] of labels.sort((a, b) => b[1] - a[1])) {
      if (drawn.some((d) => Math.abs(d - ly) < TEXT_ROW_PX)) continue;
      drawn.push(ly);
      ctx.fillText(unit === 'USD' ? fmtCompact(v) : fmtSize(v), W - 3, ly);
    }
    if (hit) this.tooltip(ctx, hit, k, x0);
  }

  // Which part of the book is known: unknown is not zero (docs/audit-dom-full-depth.md 4.7).
  coverage() {
    const s = this.feed.status;
    if (!s) return 'DOM: RENTANG SNAPSHOT SAJA';
    return [`DOM SERVER SEJAK ${fmtTime(s.learningSince).slice(0, 5)}`, s.staleLevels && `${s.staleLevels} LEVEL STALE`, s.syncing && 'SINKRON…']
      .filter(Boolean).join(' · ');
  }

  tooltip(ctx, r, k, x0) {
    const fmt = (v) => fmtPrice(this.info.tickSize, v);
    const lines = [
      `HARGA ${r.lo === r.hi ? fmt(r.lo) : `${fmt(r.lo)}–${fmt(r.hi)} (${k} TICK)`}`,
      `${r.side === 'bid' ? 'BID' : 'ASK'} ${fmtSize(r.size)} ${this.info.base} ≈ ${fmtCompact((r.size * (r.lo + r.hi)) / 2)} USD`,
      r.stale > 0 && `STALE ${fmtSize(r.stale)} (BELUM DIKONFIRMASI SEJAK SINKRON ULANG)`,
      r.time && `UPDATE ${fmtTime(r.time)}`, // server buckets carry no time
    ].filter(Boolean);
    const w = Math.max(...lines.map((s) => ctx.measureText(s).width)) + 12;
    const h = lines.length * 14 + 6;
    const x = Math.max(0, x0 - w - 6);
    const y = Math.max(0, this.hover.y - h / 2);
    ctx.fillStyle = this.colors.bg;
    ctx.strokeStyle = this.colors.line;
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.fillStyle = this.colors.cellText;
    ctx.textAlign = 'left';
    lines.forEach((s, i) => ctx.fillText(s, x + 6, y + 10 + i * 14));
  }
}
