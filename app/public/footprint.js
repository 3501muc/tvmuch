// Footprint layer: a series primitive that paints every bar of a transparent candle series itself, with the
// taker sell x buy volume per price row where footprint data exists (CoinGlass / ATAS style).
// Level of detail by bar width: < 24 px plain candle; 24-60 px thin candle + delta heat column;
// >= 60 px with rows >= 12 px also the "sell  buy" numbers. Row size = server step x factor.
// Recording holes (gaps, also without footprint mode) are shaded: those bars miss trades.
import { TF_MS } from './orderflow.js';

export const ROW_SIZES = ['auto', 1, 2, 5, 10, 25];
const AUTO_FACTORS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];
const IMBALANCE_RATIO = 3; // diagonal: buy at a row > 3x sell one row below, sell > 3x buy one row above

// 1234 -> 1.2K, 12.3, 1.23, 0.012
function qty(v) {
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  if (v >= 100) return v.toFixed(0);
  if (v >= 10) return v.toFixed(1);
  if (v >= 1) return v.toFixed(2);
  return v ? v.toFixed(3) : '0';
}

export class FootprintLayer {
  source = null; // { map: Map<open time ms, {t, lo, b[], s[]}>, step } while footprint mode shows a recorded symbol
  gaps = []; // [[from, to]] ms: recording holes of the shown symbol (/api/footprint/gaps)
  row = 'auto';
  cache = new WeakMap(); // footprint bar -> its rows summed to the current row factor

  constructor({ state, font, colors }) { Object.assign(this, { state, font, colors }); }
  attached({ chart, series, requestUpdate }) { Object.assign(this, { chart, series, requestUpdate }); }
  detached() { this.requestUpdate = null; }
  update() { this.requestUpdate?.(); }

  paneViews() {
    return [{
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context }) => this.draw(context)),
      }),
    }];
  }

  // Rows of one bar summed into groups of k server rows: dense from group g0, with POC and max |delta|.
  rows(f, k) {
    const hit = this.cache.get(f);
    if (hit?.k === k) return hit;
    const g0 = Math.floor(f.lo / k);
    const n = Math.floor((f.lo + f.b.length - 1) / k) - g0 + 1;
    const b = new Float64Array(n);
    const s = new Float64Array(n);
    for (let i = 0; i < f.b.length; i++) {
      const j = Math.floor((f.lo + i) / k) - g0;
      b[j] += f.b[i];
      s[j] += f.s[i];
    }
    let poc = 0;
    let maxDelta = 0;
    for (let j = 0; j < n; j++) {
      if (b[j] + s[j] > b[poc] + s[poc]) poc = j;
      maxDelta = Math.max(maxDelta, Math.abs(b[j] - s[j]));
    }
    const out = { k, g0, b, s, poc, maxDelta };
    this.cache.set(f, out);
    return out;
  }

  // AUTO: the smallest factor whose rows are tall enough for the current level of detail.
  factor(barSpacing, price) {
    if (this.row !== 'auto') return this.row;
    const step = this.source.step;
    const px = Math.abs(this.series.priceToCoordinate(price) - this.series.priceToCoordinate(price + step));
    const want = barSpacing >= 60 ? 14 : 4;
    return AUTO_FACTORS.find((k) => k * px >= want) ?? AUTO_FACTORS.at(-1);
  }

  candle(ctx, bar, x, width) {
    const y = (p) => this.series.priceToCoordinate(p);
    const [top, bot] = [y(Math.max(bar.open, bar.close)), y(Math.min(bar.open, bar.close))];
    ctx.fillStyle = bar.close >= bar.open ? this.colors.up : this.colors.down;
    ctx.fillRect(Math.round(x), y(bar.high), 1, y(bar.low) - y(bar.high));
    ctx.fillRect(Math.round(x - width / 2 + 0.5), top, width, Math.max(1, bot - top));
  }

  inGap(bar) {
    const end = bar.time + TF_MS[this.state.tf];
    return this.gaps.some(([a, b]) => a < end && b > bar.time);
  }

  // Bars missing trades: a shaded column each, and a label where a run of them starts.
  drawGaps(ctx, from, to, bs) {
    const ts = this.chart.timeScale();
    let run = false;
    for (let i = from; i <= to; i++) {
      const hit = this.inGap(this.state.bars[i]);
      const x = ts.logicalToCoordinate(i);
      if (hit && x != null) {
        ctx.fillStyle = this.colors.gap;
        ctx.fillRect(x - bs / 2, 0, bs, ctx.canvas.height);
        if (!run) {
          ctx.fillStyle = this.colors.alert;
          ctx.textAlign = 'left';
          ctx.fillText('DATA BELUM LENGKAP', Math.round(x - bs / 2) + 4, 22);
        }
      }
      run = hit;
    }
  }

  draw(ctx) {
    const bars = this.state.bars;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range || !bars.length) return;
    const ts = this.chart.timeScale();
    const bs = ts.options().barSpacing;
    const from = Math.max(0, Math.floor(range.from));
    const to = Math.min(bars.length - 1, Math.ceil(range.to));
    if (to < from) return; // scrolled past the data
    ctx.font = `10px ${this.font}`;
    ctx.textBaseline = 'middle';
    if (this.gaps.length) this.drawGaps(ctx, from, to, bs);
    if (!this.source) return;
    const map = this.source.map;
    const k = this.source.step ? this.factor(bs, bars[to].close) : 1;
    const unit = this.source.step * k;
    const y = (p) => this.series.priceToCoordinate(p);
    const rowPx = this.source.step ? Math.abs(y(bars[to].close) - y(bars[to].close + unit)) : 0;
    const numbers = bs >= 60 && rowPx >= 12;

    for (let i = from; i <= to; i++) {
      const bar = bars[i];
      const x = ts.logicalToCoordinate(i);
      if (x == null) continue;
      const f = map.get(bar.time);
      // recording starts here (after a hole the data resumes, it does not start)
      if (f && i > 0 && !map.has(bars[i - 1].time) && !this.inGap(bars[i - 1])) this.boundary(ctx, x - bs / 2);
      if (!f?.b.length || bs < 24) { this.candle(ctx, bar, x, Math.max(1, Math.floor(bs * 0.7))); continue; }

      const left = x - bs / 2 + 1;
      this.candle(ctx, bar, left + 2, 3);
      const cellX = left + 6;
      const cellW = x + bs / 2 - 1 - cellX;
      const r = this.rows(f, k);
      const pocTop = y((r.g0 + r.poc + 1) * unit);
      for (let j = 0; j < r.b.length; j++) {
        const buy = r.b[j];
        const sell = r.s[j];
        if (!buy && !sell) continue;
        const top = y((r.g0 + j + 1) * unit);
        const h = y((r.g0 + j) * unit) - top;
        const delta = buy - sell;
        const strength = r.maxDelta ? Math.abs(delta) / r.maxDelta : 0;
        ctx.globalAlpha = numbers ? 0.08 + 0.37 * strength : 0.15 + 0.6 * strength;
        ctx.fillStyle = delta >= 0 ? this.colors.up : this.colors.down;
        ctx.fillRect(cellX, top, cellW, h > 3 ? h - 1 : h);
        ctx.globalAlpha = 1;
        if (!numbers) continue;
        const buyImb = j > 0 && buy > IMBALANCE_RATIO * r.s[j - 1];
        const sellImb = j < r.b.length - 1 && sell > IMBALANCE_RATIO * r.b[j + 1];
        const mid = cellX + cellW / 2;
        ctx.font = `${sellImb ? 'bold ' : ''}10px ${this.font}`;
        ctx.fillStyle = sellImb ? this.colors.down : this.colors.cellText;
        ctx.textAlign = 'right';
        ctx.fillText(qty(sell), mid - 3, top + h / 2);
        ctx.font = `${buyImb ? 'bold ' : ''}10px ${this.font}`;
        ctx.fillStyle = buyImb ? this.colors.up : this.colors.cellText;
        ctx.textAlign = 'left';
        ctx.fillText(qty(buy), mid + 3, top + h / 2);
      }
      ctx.strokeStyle = this.colors.poc;
      ctx.lineWidth = 1;
      ctx.strokeRect(cellX + 0.5, pocTop + 0.5, cellW - 1, y((r.g0 + r.poc) * unit) - pocTop - 1);
    }
  }

  // Where recorded footprint data starts: bars to the left are plain candles.
  boundary(ctx, x) {
    ctx.strokeStyle = this.colors.text;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, ctx.canvas.height);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = this.colors.text;
    ctx.textAlign = 'left';
    ctx.fillText('FOOTPRINT ▸', Math.round(x) + 4, 10);
  }
}
