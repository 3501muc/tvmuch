// Order-flow overlays ported from the Pine v6 scripts in the project root:
//   absorption_detector.pine -> absorption(), big_trade_absorption.pine -> bigTrades(),
//   hvn_profile.pine -> hvnProfile(), large_orders.pine -> largeOrders().
// Each function takes its settings object (INPUTS defaults, possibly edited in the settings menu) and returns
// drawings (Pine's box/line/label objects) in bar-index + price coordinates; chart.js paints them.
//
// "Print" = one lower-timeframe bar, what request.security_lower_tf gives the scripts: 1m on intraday
// charts, 5m on 1D. TradingView has no trade side, so the scripts guess it from the candle body; Binance klines
// carry the taker buy volume (bar.takerBuy), which Absorption and Big Trades use instead. Large Orders still
// uses the scripts' tick rule.
import { fmtCompact } from './lib.js';
import { levels, fmtRatio, fmtVolume, IMBALANCE_DEFAULTS as IMB } from './imbalance.js';

export const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
export const printTf = (tf) => (tf === '1d' ? '5m' : '1m');

// User inputs (the scripts' input.* declarations): default, bounds. The settings menu is built from these.
// int: whole numbers only; options: pick one; bool: on/off.
export const INPUTS = {
  imbalance: [
    { key: 'ratio', label: 'IMBALANCE RATIO (%)', def: IMB.ratio, min: 1, int: true },
    { key: 'range', label: 'IMBALANCE RANGE (LEVEL BERTUMPUK)', def: IMB.range, min: 1, int: true },
    { key: 'volume', label: 'VOLUME MINIMUM ZONA (0 = MATI)', def: IMB.volume, min: 0 },
    { key: 'ignoreZero', label: 'ABAIKAN SISI LAWAN 0', def: IMB.ignoreZero, bool: true },
    { key: 'ticks', label: 'TICK PER LEVEL (0 = AUTO, BARIS FOOTPRINT)', def: IMB.ticks, min: 0, int: true },
  ],
  absorption: [
    { key: 'volLen', label: 'RATA-RATA VOLUME (BAR)', def: 20, min: 2, int: true },
    { key: 'volMult', label: 'VOLUME ≥ × RATA-RATA', def: 1.5, min: 1 },
    { key: 'heavyMult', label: 'HEAVY (HA): VOLUME ≥ × RATA-RATA', def: 2.5, min: 1 },
    { key: 'rangeMax', label: 'RANGE CANDLE ≤ × ATR', def: 1, min: 0.1 },
    // The script's 0.2 applied to a delta guessed from 1m bodies, which runs about twice the real one; 0.1 on the
    // real delta keeps the same share of bars (measured on 6 symbols / timeframes, audit report C).
    { key: 'deltaMin', label: '|DELTA| ≥ × VOLUME', def: 0.1, min: 0.01, max: 1 },
    { key: 'atrLen', label: 'PANJANG ATR', def: 14, min: 1, int: true },
  ],
  bigTrades: [
    { key: 'sdMult', label: 'SENSITIVITAS (× STDEV)', def: 2, min: 0.1 },
    { key: 'lookback', label: 'LOOKBACK STATISTIK (BAR)', def: 100, min: 2, int: true },
    { key: 'minVol', label: 'VOLUME MINIMUM (0 = MATI)', def: 0, min: 0 },
  ],
  large: [
    { key: 'unit', label: 'SATUAN', def: 'NOTIONAL', options: ['NOTIONAL', 'VOLUME'] },
    { key: 'minSize', label: 'SIZE MINIMUM', def: 1e6, min: 0 },
  ],
  hvn: [
    {
      key: 'profTf', label: 'TIMEFRAME PROFILE (AUTO JIKA ≤ TF CHART)', def: 'AUTO',
      options: ['AUTO', '5m', '15m', '30m', '1H', '4H', '1D', '1W', '1M'],
    },
    { key: 'rows', label: 'JUMLAH ROW', def: 50, min: 10, max: 200, int: true },
    { key: 'thrPct', label: 'THRESHOLD HVN (% ROW TERBESAR)', def: 70, min: 1, max: 100 },
    { key: 'smooth', label: 'SMOOTHING (PASS)', def: 1, min: 0, max: 10, int: true },
    { key: 'minRows', label: 'CLUSTER MINIMUM (ROW)', def: 2, min: 1, int: true },
    { key: 'gapTol', label: 'TOLERANSI GAP (ROW)', def: 1, min: 0, int: true },
    { key: 'grace', label: 'GRACE BAR SEBELUM TOUCH', def: 3, min: 0, int: true },
    { key: 'pocExtend', label: 'PERPANJANG POC', def: true, bool: true },
    { key: 'histWidth', label: 'LEBAR HISTOGRAM (BAR, MAKS 1 PERIODE)', def: 30, min: 5, max: 200, int: true },
    { key: 'histAll', label: 'HISTOGRAM SEMUA PERIODE', def: true, bool: true },
    { key: 'histOpacity', label: 'OPACITY HISTOGRAM (%)', def: 40, min: 0, max: 100 },
  ],
};

const TEAL = '#4fb3bf';
const RED = '#e0605a';
const AMBER = '#e8a93a';
const GRAY = '#787b86';
const rgba = (hex, a) =>
  `rgba(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)}, ${a})`;

// Prints grouped under the chart bar that contains them. `start` is the first bar fully covered by prints.
// Side: body up = aggressive buyer, body down = aggressive seller; doji uses the tick rule against the
// previous print, an unchanged price keeps the last side (Pine printFlow).
// taker: each print becomes two, its taker buy volume and its taker sell volume; prints without them are left out.
function groupPrints(bars, prints, tf, taker = false) {
  const groups = bars.map(() => []);
  if (!prints.length) return { groups, start: bars.length };
  const ms = TF_MS[tf];
  const index = new Map(bars.map((b, i) => [b.time, i]));
  let side = 0;
  prints.forEach((p, k) => {
    const prev = prints[k - 1]?.close;
    side = p.close > p.open ? 1 : p.close < p.open ? -1
      : prev !== undefined && p.close > prev ? 1 : prev !== undefined && p.close < prev ? -1 : side;
    const i = index.get(Math.floor(p.time / ms) * ms);
    if (i === undefined) return;
    if (!taker) groups[i].push({ vol: p.volume, side, price: p.close });
    else if (p.takerBuy != null) {
      groups[i].push({ vol: p.takerBuy, side: 1, price: p.close }, { vol: p.volume - p.takerBuy, side: -1, price: p.close });
    }
  });
  const start = bars.findIndex((b) => b.time >= prints[0].time);
  return { groups, start: start < 0 ? bars.length : start };
}

// ---------------------------------------------------------------- Absorption (absorption_detector.pine)

// Effort vs result on closed bars: volume >= volMult x the average of the previous `volLen` bars, a range within
// rangeMax x the previous bar's ATR, and takers pushing one way while the close sits against them. Sellers
// aggressive (delta <= -deltaMin) but the close holds the upper half: passive buyers absorbed them (bullish,
// triangle under the bar); buyers aggressive but the close stays in the lower half: bearish, over the bar.
// HA = heavy, volume >= heavyMult x average. Delta is the bar's real taker flow; the script guessed it from 1m bodies.
export function absorption(bars, tf, s, now = Date.now()) {
  const out = [];
  let atr = null; // ta.atr: Wilder average of the true range, seeded with the plain average of the first atrLen
  let trSum = 0;
  bars.forEach((b, i) => {
    if (i >= s.volLen && atr != null && b.time + TF_MS[tf] <= now && b.volume > 0 && b.takerBuy != null) {
      let sum = 0;
      for (let j = i - s.volLen; j < i; j++) sum += bars[j].volume;
      const relVol = sum > 0 ? b.volume / (sum / s.volLen) : 0;
      const delta = (2 * b.takerBuy - b.volume) / b.volume; // -1 all taker sells .. +1 all taker buys
      const mid = (b.high + b.low) / 2;
      if (relVol >= s.volMult && b.high - b.low <= s.rangeMax * atr) {
        const heavy = relVol >= s.heavyMult;
        const mark = (up, price, color) => out.push({
          kind: 'marker', i, price, up, color: rgba(color, heavy ? 1 : 0.7), size: heavy ? 10 : 7, text: heavy ? 'HA' : '',
        });
        if (delta <= -s.deltaMin && b.close >= mid) mark(true, b.low, TEAL);
        else if (delta >= s.deltaMin && b.close <= mid) mark(false, b.high, RED);
      }
    }
    const prev = bars[i - 1];
    const tr = prev ? Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close)) : b.high - b.low;
    if (i < s.atrLen) { trSum += tr; if (i === s.atrLen - 1) atr = trSum / s.atrLen; }
    else atr = (atr * (s.atrLen - 1) + tr) / s.atrLen;
  });
  return out;
}

// ---------------------------------------------------------------- Big Trades (big_trade_absorption.pine)

const BUBBLE = { sizeMin: 24, sizeMax: 60, opMin: 30, opMax: 90, maxMarks: 250 };

// Taker buy and taker sell parts of the prints >= mean + k stdev of all parts in the previous `lookback` bars,
// summed per side per bar. The bubble sits at the largest qualifying part and shows the summed volume; size and
// opacity follow sqrt(volume / largest). The script gave each whole print one side guessed from its body; that put
// ~40% of the bubble volume on the wrong side (audit C2).
export function bigTrades(bars, prints, tf, s) {
  const { groups, start } = groupPrints(bars, prints, tf, true);
  let marks = [];
  let cnt = 0; // statistics over every print of the previous `lookback` bars
  let sum = 0;
  let sq = 0;
  for (let i = start; i < bars.length; i++) {
    if (i - start >= s.lookback && cnt > 0) {
      const mean = sum / cnt;
      const threshold = mean + s.sdMult * Math.sqrt(Math.max(sq / cnt - mean * mean, 0));
      const buy = { vol: 0, top: 0, price: 0, color: TEAL };
      const sell = { vol: 0, top: 0, price: 0, color: RED };
      for (const p of groups[i]) {
        const side = p.side > 0 ? buy : p.side < 0 ? sell : null;
        if (!side || !(p.vol > 0 && p.vol >= threshold)) continue;
        side.vol += p.vol;
        if (p.vol > side.top) { side.top = p.vol; side.price = p.price; }
      }
      for (const side of [buy, sell]) if (side.vol > 0 && side.vol >= s.minVol) marks.push({ i, ...side });
    }
    for (const p of groups[i]) { cnt++; sum += p.vol; sq += p.vol * p.vol; }
    if (i - s.lookback >= start) {
      for (const p of groups[i - s.lookback]) { cnt--; sum -= p.vol; sq -= p.vol * p.vol; }
    }
  }
  marks = marks.slice(-BUBBLE.maxMarks);
  const top = Math.max(...marks.map((m) => m.vol));
  return marks.map((m) => {
    const r = Math.sqrt(m.vol / top); // 0..1, 1 = largest marker shown
    return {
      kind: 'bubble', i: m.i, price: m.price, text: fmtCompact(m.vol),
      d: Math.round(BUBBLE.sizeMin + (BUBBLE.sizeMax - BUBBLE.sizeMin) * r),
      fill: rgba(m.color, (BUBBLE.opMin + (BUBBLE.opMax - BUBBLE.opMin) * r) / 100),
    };
  });
}

// ---------------------------------------------------------------- Large Orders (large_orders.pine)

const LEVELS = { maxActive: 250, maxDrawn: 500 };

// Prints with size >= minSize become levels that extend right until price moves away and later comes back
// to touch them. Size: NOTIONAL = volume x price in the quote currency, VOLUME = base-asset amount.
export function largeOrders(bars, prints, tf, info, s) {
  const { groups, start } = groupPrints(bars, prints, tf);
  const notional = s.unit === 'NOTIONAL';
  const unit = notional ? info.quote : info.base;
  const lines = [];
  const labels = [];
  const active = [];
  for (let i = start; i < bars.length; i++) {
    const { high, low } = bars[i];
    for (let j = active.length - 1; j >= 0; j--) {
      const lv = active[j];
      const touching = low <= lv.price && high >= lv.price;
      if (lv.armed && touching) { lv.line.i2 = i; active.splice(j, 1); }
      else if (!touching) lv.armed = true;
    }
    for (const p of groups[i]) {
      const size = notional ? p.vol * p.price : p.vol;
      if (!(size > 0 && size >= s.minSize) || p.side === 0) continue;
      const color = p.side > 0 ? TEAL : RED;
      const line = { kind: 'line', i1: i, i2: null, price: p.price, color, width: 2 };
      lines.push(line);
      labels.push({ kind: 'text', i, price: p.price, text: `${fmtCompact(size)} ${unit}`, color });
      active.push({ line, price: p.price, armed: false });
      if (active.length > LEVELS.maxActive) active.shift().line.deleted = true;
    }
  }
  return [...lines.filter((l) => !l.deleted).slice(-LEVELS.maxDrawn), ...labels.slice(-LEVELS.maxDrawn)];
}

// ---------------------------------------------------------------- HVN Profile (hvn_profile.pine)
//
// Two changes from the script, to come closer to the ATAS HVN Profile it is modelled on:
// - a period's profile is built from its prints (1m bars) when they cover the period, instead of from the
//   chart bars: volume lands near the price it traded at. Periods before print coverage use the chart bars.
// - every period can show its histogram (ATAS draws them all; the script only drew the live one).

const HVN = { maxBack: 5000, maxZones: 200, maxBoxes: 500, maxLines: 500 };
const DAY = 86400e3;
// AUTO profile timeframe per chart timeframe. The script's own 30m default only fits a 1m chart.
const PROFILE_TF = { '1m': '30m', '5m': '1D', '15m': '1D', '1h': '1W', '4h': '1W', '1d': '1M' };
// Period length: for the "> chart timeframe" check and the histogram width cap (1M: shortest month).
const PERIOD_MS = {
  '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1H': 3600e3, '4H': 14400e3, '1D': DAY, '1W': 7 * DAY, '1M': 28 * DAY,
};
const PERIOD = {
  '5m': (t) => Math.floor(t / 300e3),
  '15m': (t) => Math.floor(t / 900e3),
  '30m': (t) => Math.floor(t / 1800e3),
  '1H': (t) => Math.floor(t / 3600e3),
  '4H': (t) => Math.floor(t / 14400e3), // 00:00, 04:00, ... UTC, like Binance 4h bars
  '1D': (t) => Math.floor(t / DAY),
  '1W': (t) => Math.floor((t - 4 * DAY) / (7 * DAY)), // weeks start Monday 00:00 UTC
  '1M': (t) => { const d = new Date(t); return d.getUTCFullYear() * 12 + d.getUTCMonth(); },
};

// Volume of each bar spread evenly over the rows its high-low range crosses.
function profileRows(hs, ls, vs, lo, step, n) {
  const rows = new Array(n).fill(0);
  vs.forEach((v, k) => {
    const a = Math.min(Math.trunc((ls[k] - lo) / step), n - 1);
    const b = Math.min(Math.trunc((hs[k] - lo) / step), n - 1);
    for (let r = a; r <= b; r++) rows[r] += v / (b - a + 1);
  });
  return rows;
}

// Average of 3 neighbouring rows, repeated `passes` times.
function smoothRows(src, passes) {
  let out = src;
  for (let p = 0; p < passes; p++) {
    const prev = out;
    out = prev.map((v, i) => (prev[Math.max(i - 1, 0)] + v + prev[Math.min(i + 1, prev.length - 1)]) / 3);
  }
  return out;
}

// Per profile period: rows >= thrPct% of the largest smoothed row form clusters (HVN zones, POC = largest raw
// row inside). Zones extend right until price touches them again. Histograms: every period (histAll) or only
// the live one. Zones, touches and histograms are placed on the chart bars; only the profile uses the prints.
export function hvnProfile(bars, tf, s, prints = []) {
  const profTf = s.profTf !== 'AUTO' && PERIOD_MS[s.profTf] > TF_MS[tf] ? s.profTf : PROFILE_TF[tf];
  const key = PERIOD[profTf];
  const histWidth = Math.min(s.histWidth, Math.round(PERIOD_MS[profTf] / TF_MS[tf])); // stay inside the period
  const histFill = rgba(GRAY, s.histOpacity / 100);
  const firstPrint = prints[0]?.time ?? Infinity;
  const printsOf = new Map(); // period key -> prints
  for (const p of prints) {
    const k = key(p.time);
    if (!printsOf.has(k)) printsOf.set(k, []);
    printsOf.get(k).push(p);
  }
  const boxes = [];
  const lines = [];
  const hist = [];
  const zones = [];
  let ph = [];
  let pl = [];
  let pv = [];
  let periodStart = 0;

  // The period's profile: from its prints when they cover the whole period, else from its chart bars.
  function profile() {
    const ps = bars[periodStart].time >= firstPrint ? printsOf.get(key(bars[periodStart].time)) : null;
    const [hs, ls, vs] = ps?.length ? [ps.map((p) => p.high), ps.map((p) => p.low), ps.map((p) => p.volume)] : [ph, pl, pv];
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < hs.length; k++) { lo = Math.min(lo, ls[k]); hi = Math.max(hi, hs[k]); }
    if (!(hi > lo)) return null;
    const step = (hi - lo) / s.rows;
    return { lo, step, raw: profileRows(hs, ls, vs, lo, step, s.rows) };
  }

  function histogram({ lo, step, raw }) {
    const top = Math.max(...raw);
    raw.forEach((v, r) => {
      if (v > 0) {
        hist.push({
          kind: 'box', i1: periodStart, i2: periodStart + Math.round((histWidth * v) / top),
          top: lo + (r + 1) * step, bot: lo + r * step, fill: histFill,
        });
      }
    });
  }

  function addZone(a, b, raw, lo, step, i) {
    let poc = a;
    for (let r = a; r <= b; r++) if (raw[r] > raw[poc]) poc = r;
    const top = lo + (b + 1) * step;
    const bot = lo + a * step;
    // born: the bar where the zone appears (its period complete); the absorption alerts read it
    const box = { kind: 'box', i1: periodStart, i2: null, born: i, top, bot, fill: rgba(AMBER, 0.2), border: rgba(AMBER, 0.5) };
    const line = {
      kind: 'line', i1: periodStart, i2: s.pocExtend ? null : i - 1, price: lo + (poc + 0.5) * step, color: AMBER, width: 1,
    };
    boxes.push(box);
    lines.push(line);
    zones.push({ box, line, top, bot, born: i });
    if (zones.length > HVN.maxZones) { const old = zones.shift(); old.box.deleted = true; old.line.deleted = true; }
  }

  // Period complete at bar i (the first bar of the next period).
  function buildZones(i) {
    const prof = profile();
    if (!prof || !(prof.raw.some((v) => v > 0))) return;
    if (s.histAll) histogram(prof);
    const { lo, step, raw } = prof;
    const sm = smoothRows(raw, s.smooth);
    const cut = (Math.max(...sm) * s.thrPct) / 100;
    let start = -1;
    let last = -1;
    for (let r = 0; r < s.rows; r++) {
      if (sm[r] < cut) continue;
      if (start >= 0 && r - last - 1 > s.gapTol) {
        if (last - start + 1 >= s.minRows) addZone(start, last, raw, lo, step, i);
        start = -1;
      }
      if (start < 0) start = r;
      last = r;
    }
    if (start >= 0 && last - start + 1 >= s.minRows) addZone(start, last, raw, lo, step, i);
  }

  const first = bars.length - 1 - HVN.maxBack;
  bars.forEach((bar, i) => {
    if (i >= first) {
      if (i > 0 && pv.length && key(bar.time) !== key(bars[i - 1].time)) {
        buildZones(i);
        ph = [];
        pl = [];
        pv = [];
      }
      if (!pv.length) periodStart = i;
      ph.push(bar.high);
      pl.push(bar.low);
      pv.push(bar.volume);
    }
    for (let j = zones.length - 1; j >= 0; j--) {
      const z = zones[j];
      if (i - z.born >= s.grace && bar.high >= z.bot && bar.low <= z.top) {
        z.box.i2 = i;
        if (s.pocExtend) z.line.i2 = i;
        zones.splice(j, 1);
      }
    }
  });

  const live = pv.length ? profile() : null; // the period still forming
  if (live) histogram(live);
  // Histograms first so zones and POC lines draw over them.
  return [
    ...hist,
    ...boxes.filter((b) => !b.deleted).slice(-HVN.maxBoxes),
    ...lines.filter((l) => !l.deleted).slice(-HVN.maxLines),
  ];
}

// Imbalance Levels (Imbalance Levels.dll look): green support / red resistance boxes, opacity by ratio 5x..15x,
// label "6.5x | 120k" at the right end. zonesAt(time) gives a bar's candidate zones from /api/imbalance.
const BULL = [0, 180, 80];
const BEAR = [200, 40, 40];
const shade = ([r, g, b], ratio, extra) => {
  const t = (Math.max(500, Math.min(1500, ratio)) - 500) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${(Math.min(255, Math.trunc(25 + t * 95) + extra) / 255).toFixed(3)})`;
};

export function imbalanceLevels(bars, zonesAt) {
  return levels(bars, zonesAt).flatMap((z) => {
    const base = z.side === 'buy' ? BULL : BEAR;
    return [
      { kind: 'box', i1: z.i, i2: z.end, top: z.top, bot: z.bottom, fill: shade(base, z.ratio, 0), border: shade(base, z.ratio, 40) },
      { kind: 'text', i: z.end, price: (z.top + z.bottom) / 2, text: `${fmtRatio(z.ratio)} | ${fmtVolume(z.volume)}`, color: '#ffffff' },
    ];
  });
}
