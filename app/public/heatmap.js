// Live liquidity heatmap, like Bookmap: the resting size at each price over time, drawn under the candles. It is
// built from the same Level 2 book as the DOM column (dom.js); for symbols the server records, that is the full
// book in price buckets, and the map starts with the server's stored history: one column per candle, the book at
// its close (src/depth.js). Binance keeps no order book history, so for other symbols the map starts when the
// indicator is turned on (or the symbol or the filter changes) and is gone after a reload.
import { rowTicks, fmtSize } from './dom.js';
import { indexOf } from './drawings/geometry.js';
import { fmtCompact } from './lib.js';

const SAMPLE_MS = 1000;       // one book sample per second
const HOLE_SAMPLES = 3;       // a sample lasts until the next one, at most this many periods (resync, hidden tab)
const MAX_POINTS = 3_000_000; // levels kept over all samples (~24 MB); the oldest samples go first
const AUTO_SHARE = 0.1;       // AUTO keeps the largest 10% of the book's levels
const HISTORY_CANDLES = 300;  // stored columns loaded for the server book

// Levels of the book passing the size filter, as tick indices and sizes. Only the snapshot span is complete (see
// dom.js), so nothing outside it is kept. min: the size threshold (KOIN, AUTO); null for USD.
export function heatLevels(book, tick, s) {
  const all = [];
  for (const levels of [book.bids, book.asks]) {
    for (const [p, l] of levels) if (p >= book.lo && p <= book.hi) all.push([p, l.q]);
  }
  let min = null;
  if (s.filter === 'KOIN') min = s.minCoin;
  else if (s.filter !== 'USD') min = all.map(([, q]) => q).sort((a, b) => b - a)[Math.ceil(all.length * AUTO_SHARE) - 1] ?? Infinity;
  const kept = all.filter(([p, q]) => (min == null ? p * q >= s.minUsd : q >= min));
  return { ticks: Int32Array.from(kept, ([p]) => Math.round(p / tick)), sizes: Float32Array.from(kept, ([, q]) => q), min };
}

// Screen columns: samples less than 1 px apart share a column and each row (k ticks) keeps its largest size.
// x(t): screen x of time t (ms). rows: row index (tick / k, rounded down) -> size. A stored column lasts its
// candle (d); a live sample lasts until the next one, at most HOLE_SAMPLES periods.
export function heatColumns(samples, x, k, now, width) {
  const cols = [];
  let col = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const x0 = x(s.t);
    const x1 = x(Math.min(samples[i + 1]?.t ?? now, s.t + (s.d ?? HOLE_SAMPLES * SAMPLE_MS)));
    if (x0 == null || x1 == null || x1 < 0 || x0 > width) continue;
    if (!col || x0 - col.x0 >= 1 || x0 > col.x1) {
      col = { x0, x1, rows: new Map() };
      cols.push(col);
    } else col.x1 = Math.max(col.x1, x1);
    const { rows, sums } = rowSums(s, k);
    for (let j = 0; j < rows.length; j++) if (sums[j] > (col.rows.get(rows[j]) ?? 0)) col.rows.set(rows[j], sums[j]);
  }
  return cols;
}

// Size per row of k ticks in one sample, kept on the sample until the row height changes (zoom).
function rowSums(s, k) {
  if (s.k !== k) {
    const m = new Map();
    for (let j = 0; j < s.ticks.length; j++) {
      const r = Math.floor(s.ticks[j] / k);
      m.set(r, (m.get(r) ?? 0) + s.sizes[j]);
    }
    Object.assign(s, { k, rows: Int32Array.from(m.keys()), sums: Float32Array.from(m.values()) });
  }
  return s;
}

// Colour scale top: the 98th percentile of the sizes in view, so one giant wall does not flatten the rest.
export function clipMax(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.98) - 1] ?? 0;
}

// Thin (dark teal) to thick (amber, then pale): square root of the size over the clipped top (clipMax).
const STOPS = [[16, 58, 68], [232, 169, 58], [255, 244, 214]];
const PALETTE = Array.from({ length: 32 }, (_, i) => {
  const f = (i / 31) * (STOPS.length - 1);
  const j = Math.min(Math.floor(f), STOPS.length - 2);
  return `rgb(${STOPS[j].map((v, n) => Math.round(v + (STOPS[j + 1][n] - v) * (f - j))).join(',')})`;
});

// Series primitive: records the book of `feed` once a second and paints the map under the series.
export class HeatLayer {
  feed = null;
  info = null;
  settings = null;
  samples = []; // { t, ticks, sizes, min }, plus d (candle length) for stored columns
  points = 0;
  timer = null;
  historyKey = null; // symbol|tf|settings of the stored columns in samples
  cache = null; // rectangles of the last frame, reused while nothing moved (crosshair redraws)

  constructor({ font, colors, state, tfMs }) { Object.assign(this, { font, colors, state, tfMs }); }
  attached({ chart, series, requestUpdate }) { Object.assign(this, { chart, series, requestUpdate }); }
  detached() { this.requestUpdate = null; }
  update() { this.requestUpdate?.(); }

  // feed null stops recording. A new feed (symbol) or filter starts an empty map.
  set(feed, info, settings) {
    if (feed !== this.feed || JSON.stringify(settings) !== JSON.stringify(this.settings)) {
      this.samples = [];
      this.points = 0;
    }
    Object.assign(this, { feed, info, settings });
    if (feed && !this.timer) this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    if (!feed && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.loadHistory();
    this.update();
  }

  // Server book: its stored columns of the chart timeframe go before the live samples. A new timeframe swaps them.
  async loadHistory() {
    const key = this.feed?.server ? [this.feed.symbol, this.state.tf, JSON.stringify(this.settings)].join('|') : null;
    if (key === this.historyKey) return;
    this.historyKey = key;
    this.samples = this.samples.filter((s) => !s.d);
    this.points = this.samples.reduce((n, s) => n + s.ticks.length, 0);
    if (!key) return;
    const q = new URLSearchParams({ symbol: this.feed.symbol, tf: this.state.tf, limit: HISTORY_CANDLES, ...this.settings });
    try {
      const res = await fetch(`/api/depth/heatmap?${q}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { columns } = await res.json();
      if (key !== this.historyKey) return;
      for (const c of columns) {
        this.samples.push({ t: c.t, d: c.d, ticks: Int32Array.from(c.ticks), sizes: Float32Array.from(c.sizes), min: c.min });
        this.points += c.ticks.length;
      }
      this.samples.sort((a, b) => a.t - b.t);
      while (this.points > MAX_POINTS) this.points -= this.samples.shift().ticks.length;
      this.update();
    } catch (err) {
      console.error('heatmap history:', err);
    }
  }

  sample() {
    const book = this.feed?.book;
    if (!book) return; // resyncing: the map gets a hole
    const s = { t: Date.now(), ...heatLevels(book, Number(this.info.tickSize), this.settings) };
    this.samples.push(s);
    this.points += s.ticks.length;
    while (this.points > MAX_POINTS) this.points -= this.samples.shift().ticks.length;
    this.update();
  }

  paneViews() {
    return [{
      zOrder: () => 'bottom',
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => this.draw(context, mediaSize.width, mediaSize.height)),
      }),
    }];
  }

  // Screen x of time t (ms): bar i spans logical i - 0.5 .. i + 0.5, like its candle.
  x(t) {
    const { bars, tf } = this.state;
    if (!bars.length) return null;
    const i = indexOf(bars, this.tfMs[tf], t) - 0.5;
    const ts = this.chart.timeScale();
    const lo = Math.floor(i);
    const x0 = ts.logicalToCoordinate(lo);
    const x1 = ts.logicalToCoordinate(lo + 1);
    return x0 == null || x1 == null ? null : x0 + (i - lo) * (x1 - x0);
  }

  draw(ctx, W, H) {
    if (!this.feed || !this.info) return;
    const last = this.samples.at(-1);
    ctx.font = `10px ${this.font}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = this.colors.text;
    ctx.fillText(last ? `HEATMAP ${this.label(last)}` : 'HEATMAP: MEREKAM…', 4, 10);
    const tick = Number(this.info.tickSize);
    const top = this.series.coordinateToPrice(0);
    const bot = this.series.coordinateToPrice(H);
    if (!last || top == null || bot == null || top <= bot) return;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const key = [this.samples.length, last.t, W, H, top, bot, range?.from, range?.to, this.state.bars.length, this.state.tf].join();
    if (this.cache?.key !== key) this.cache = { key, rects: this.rects(W, H, tick, top, bot) };
    for (const [x, y, w, h, color] of this.cache.rects) {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    }
  }

  rects(W, H, tick, top, bot) {
    const pxTick = (H * tick) / (top - bot);
    // Server book: rows of whole buckets (an ask bucket's row starts one tick below it, see bookFromBuckets).
    const S = Math.round((this.feed.step ?? tick) / tick);
    const k = S * rowTicks(pxTick * S);
    const cols = heatColumns(this.samples, (t) => this.x(t), k, Date.now(), W);
    const all = [];
    for (const c of cols) for (const v of c.rows.values()) all.push(v);
    const max = clipMax(all) || 1;
    const y = (p) => this.series.priceToCoordinate(p);
    const out = [];
    for (const c of cols) {
      for (const [r, v] of c.rows) {
        const yTop = y((r * k + k - 1) * tick) - pxTick / 2;
        const yBot = y(r * k * tick) + pxTick / 2;
        if (yBot < 0 || yTop > H) continue;
        out.push([c.x0, yTop, Math.max(1, c.x1 - c.x0), Math.max(1, yBot - yTop), PALETTE[Math.round(Math.sqrt(Math.min(1, v / max)) * 31)]]);
      }
    }
    return out;
  }

  label(s) {
    const { filter, minUsd } = this.settings;
    return filter === 'USD' ? `≥ ${fmtCompact(minUsd)} USD` : `${filter} ≥ ${fmtSize(s.min)} ${this.info.base}`;
  }
}
