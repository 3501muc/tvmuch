// Indicator math, computed in the browser (TradingView computes built-ins server-side via create_study).
// Every function returns an array aligned with its input; null marks the warm-up period.
import { absorption, bigTrades, hvnProfile, largeOrders, imbalanceLevels, INPUTS } from './orderflow.js';

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

// Seeded with the SMA of the first n defined values; tolerates leading nulls (used by MACD signal).
export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  const start = values.findIndex((v) => v != null);
  if (start < 0 || values.length - start < n) return out;
  let prev = 0;
  for (let i = start; i < start + n; i++) prev += values[i];
  prev /= n;
  out[start + n - 1] = prev;
  const k = 2 / (n + 1);
  for (let i = start + n; i < values.length; i++) out[i] = prev = values[i] * k + prev * (1 - k);
  return out;
}

export function bollinger(values, n = 20, mult = 2) {
  const mid = sma(values, n);
  const upper = new Array(values.length).fill(null);
  const lower = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let sq = 0;
    for (let j = i - n + 1; j <= i; j++) sq += (values[j] - mid[i]) ** 2;
    const sd = Math.sqrt(sq / n);
    upper[i] = mid[i] + mult * sd;
    lower[i] = mid[i] - mult * sd;
  }
  return { upper, mid, lower };
}

// Wilder smoothing, as in TradingView's built-in RSI.
export function rsi(values, n = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= n;
  loss /= n;
  const value = () => {
    if (loss === 0) return gain === 0 ? 50 : 100; // flat price: neutral
    return 100 - 100 / (1 + gain / loss);
  };
  out[n] = value();
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = value();
  }
  return out;
}

export function macd(values, fast = 12, slow = 26, signalLen = 9) {
  const f = ema(values, fast);
  const s = ema(values, slow);
  const line = values.map((_, i) => (f[i] != null && s[i] != null ? f[i] - s[i] : null));
  const signal = ema(line, signalLen);
  const hist = line.map((v, i) => (v != null && signal[i] != null ? v - signal[i] : null));
  return { line, signal, hist };
}

// Terminal palette: amber for the primary line, teal for the second, dim amber for bands.
const AMBER = '#e8a93a';
const TEAL = '#4fb3bf';
const DIM = '#8a6a1f';

// cmd: name used by the IND command. overlay: drawn on the price pane; otherwise each indicator
// gets its own pane. plots[i] matches calc(closes)[i].
// draw(data, settings): order-flow overlay painted as drawings instead of series; prints: needs lower-timeframe
// bars, printBars(settings): chart bars those must cover; inputs: editable settings (see orderflow.js INPUTS);
// footprint: needs the server's footprint (recorded symbols only); dom: the live order book column (dom.js);
// heat: the live liquidity heatmap of that book (heatmap.js).
export const INDICATORS = [
  { id: 'sma20', cmd: 'SMA', label: 'SMA 20', overlay: true, plots: [{ color: AMBER }], calc: (c) => [sma(c, 20)] },
  { id: 'ema50', cmd: 'EMA', label: 'EMA 50', overlay: true, plots: [{ color: TEAL }], calc: (c) => [ema(c, 50)] },
  {
    id: 'bb', cmd: 'BB', label: 'BB 20,2', overlay: true,
    plots: [{ color: DIM }, { color: DIM, dashed: true }, { color: DIM }],
    calc: (c) => { const b = bollinger(c); return [b.upper, b.mid, b.lower]; },
  },
  {
    id: 'rsi', cmd: 'RSI', label: 'RSI 14', plots: [{ color: AMBER }], levels: [70, 30],
    format: { type: 'price', precision: 2, minMove: 0.01 },
    calc: (c) => [rsi(c)],
  },
  {
    id: 'macd', cmd: 'MACD', label: 'MACD 12,26,9', plots: [{ histogram: true }, { color: TEAL }, { color: AMBER }],
    calc: (c) => { const m = macd(c); return [m.hist, m.line, m.signal]; },
  },
  {
    id: 'hvn', cmd: 'HVN', label: 'HVN PROFILE', overlay: true, inputs: INPUTS.hvn,
    prints: true, printBars: () => 300, // older periods fall back to chart-bar profiles
    draw: (d, s) => hvnProfile(d.bars, d.tf, s, d.prints),
  },
  {
    id: 'large', cmd: 'LARGE', label: 'LARGE ORDERS', overlay: true, inputs: INPUTS.large,
    prints: true, printBars: () => 300,
    draw: (d, s) => largeOrders(d.bars, d.prints, d.tf, d.info, s),
  },
  {
    // id from when these bubbles were called ABSORPTION, so saved layouts and settings carry over
    id: 'absorption', cmd: 'BIG', label: 'BIG TRADES', overlay: true, inputs: INPUTS.bigTrades,
    prints: true, printBars: (s) => s.lookback + 200, // statistics warm-up, then bars with markers
    draw: (d, s) => bigTrades(d.bars, d.prints, d.tf, s),
  },
  {
    id: 'absorb', cmd: 'ABS', label: 'ABSORPTION', overlay: true, inputs: INPUTS.absorption,
    draw: (d, s) => absorption(d.bars, d.tf, s), // chart bars only: their taker buy volume gives the delta
  },
  {
    id: 'imbalance', cmd: 'IMB', label: 'IMBALANCE LEVELS', overlay: true, inputs: INPUTS.imbalance,
    footprint: true, // zones come from the server's recorded footprint (/api/imbalance)
    draw: (d) => imbalanceLevels(d.bars, d.imbalance),
  },
  {
    // ATAS MBO DOM on a Level 2 feed: Binance has no per-order data, so one block per price level
    id: 'dom', cmd: 'DOM', label: 'DOM (LEVEL 2)', overlay: true, dom: true,
    inputs: [
      { key: 'unit', label: 'SATUAN (USD = SIZE × HARGA)', def: 'KOIN', options: ['KOIN', 'USD'] },
      { key: 'big', label: 'SOROT BARIS ≥ NILAI DALAM SATUAN DI ATAS (0 = MATI)', def: 0, min: 0 },
      { key: 'merge', label: 'GABUNG BUCKET PER BARIS (BTC: 1 = $10)', def: 1, min: 1, max: 10, int: true },
      { key: 'top', label: 'ANGKA DI N BARIS TERBESAR (0 = MATI)', def: 5, min: 0, max: 20, int: true },
      { key: 'width', label: 'LEBAR KOLOM (PX)', def: 160, min: 40, max: 600, int: true },
    ],
  },
  {
    // Bookmap-style heatmap of the same book, recorded in the browser from the moment it is turned on
    id: 'heatmap', cmd: 'HEAT', label: 'LIQUIDITY HEATMAP', overlay: true, heat: true,
    inputs: [
      { key: 'filter', label: 'FILTER SIZE (AUTO = 10% LEVEL TERBESAR)', def: 'AUTO', options: ['AUTO', 'KOIN', 'USD'] },
      { key: 'minCoin', label: 'MIN SIZE KOIN (FILTER KOIN)', def: 10, min: 0 },
      { key: 'minUsd', label: 'MIN NILAI USD (FILTER USD)', def: 500_000, min: 0 },
    ],
  },
];

// Saved settings over the input defaults; a saved value that no longer fits falls back to the default.
export const inputValues = (ind, saved = {}) => Object.fromEntries((ind.inputs ?? []).map((i) => {
  const v = saved[i.key];
  return [i.key, (i.options ? i.options.includes(v) : typeof v === typeof i.def) ? v : i.def];
}));
