// Audits for the order-flow markers (docs/audit-footprint-orderflow.md, phase C), on the same Binance klines for
// the app code and for independent references written here from the Pine scripts:
//   C2: the side guessed from the 1m candle body (big_trade_absorption.pine) against the real taker side
//       (kline field 9, taker buy base volume): volume on the wrong side, and bubbles with the taker side.
//   Big Trades: public/orderflow.js bigTrades() against the reference with taker buy / taker sell parts.
//   Absorption: public/orderflow.js absorption() against absorption_detector.pine computed as Pine series
//       (ta.sma(volume)[1], ta.atr()[1]) with the real taker delta, and how many of its markers TradingView's
//       delta (guessed from the bodies of the lower-timeframe bars) would also give.
// Chart bars and prints come straight from Binance, closed bars only.
//
//   node scripts/audit/absorption.js SYMBOL TF BARS [--lookback 100] [--sd 2]
import { absorption, bigTrades } from '../../public/orderflow.js';
import { fmtCompact } from '../../public/lib.js';

const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i < 0 ? def : +args.splice(i, 2)[1]; };
const s = { lookback: opt('lookback', 100), sdMult: opt('sd', 2), minVol: 0 };
// Detector settings: the app's defaults (deltaMin 0.1 on the real delta; the script's 0.2 on its guessed delta).
const D = { volLen: 20, volMult: 1.5, heavyMult: 2.5, rangeMax: 1, deltaMin: opt('delta', 0.1), atrLen: 14 };
const TV_DELTA_MIN = 0.2;
const [symbol, tf, count] = [args[0], args[1], +args[2]];
if (!symbol || !TF_MS[tf] || !(count > s.lookback)) {
  console.error('usage: node scripts/audit/absorption.js SYMBOL TF BARS(> lookback) [--lookback N] [--sd K]');
  process.exit(2);
}
const ptf = tf === '1d' ? '5m' : '1m'; // the scripts' lower timeframe: intraday 1m, daily 5m
const sleep = (t) => new Promise((r) => setTimeout(r, t));

async function getJson(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt < 3 && (res.status === 429 || res.status >= 500)) { await sleep(2000 * (attempt + 1)); continue; }
    throw new Error(`HTTP ${res.status} ${url}: ${(await res.text()).slice(0, 200)}`);
  }
}

// Klines [from, to) of one interval, oldest first, with the taker buy base volume.
async function klines(interval, from, to) {
  const perp = symbol.endsWith('.P');
  const wire = perp ? symbol.slice(0, -2) : symbol;
  const url = perp ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
  const out = [];
  for (let start = from; start < to;) {
    const rows = await getJson(`${url}?symbol=${wire}&interval=${interval}&startTime=${start}&endTime=${to - 1}&limit=1000`);
    if (!rows.length) break;
    for (const k of rows) {
      out.push({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], takerBuy: +k[9] });
    }
    start = rows.at(-1)[0] + 1;
    await sleep(perp ? 300 : 100);
  }
  return out;
}

// ---------------------------------------------------------------- reference: big_trade_absorption.pine

// Entries of each print, as request.security_lower_tf arrays: { v, side, price, p }. Factories keep the side state.
// printFlow(): body up 1, body down -1, doji: close vs the previous print's close, unchanged keeps the side.
const body = () => {
  let side = 0;
  return (p, prev) => {
    side = p.close > p.open ? 1 : p.close < p.open ? -1
      : prev && p.close > prev.close ? 1 : prev && p.close < prev.close ? -1 : side;
    return [{ v: p.volume, side, price: p.close, p }];
  };
};
// The side of the larger taker volume in the print; a tie keeps the side.
const dominant = () => {
  let side = 0;
  return (p) => {
    side = 2 * p.takerBuy > p.volume ? 1 : 2 * p.takerBuy < p.volume ? -1 : side;
    return [{ v: p.volume, side, price: p.close, p }];
  };
};
// Big Trades: the taker buy part and the taker sell part.
const parts = () => (p) => [{ v: p.takerBuy, side: 1, price: p.close, p }, { v: p.volume - p.takerBuy, side: -1, price: p.close, p }];

// Marks of every chart bar: { i, side, vol, price, prints: [qualifying prints] }.
function bigRef(bars, prints, entriesOf) {
  const ms = TF_MS[tf];
  const at = new Map(bars.map((b, i) => [b.time, i]));
  const per = bars.map(() => []);
  prints.forEach((p, k) => {
    const list = entriesOf(p, prints[k - 1]);
    const i = at.get(Math.floor(p.time / ms) * ms);
    if (i !== undefined) per[i].push(...list);
  });
  const size = per.map((a) => a.length);
  const barSum = per.map((a) => a.reduce((t, x) => t + x.v, 0));
  const barSq = per.map((a) => a.reduce((t, x) => t + x.v * x.v, 0));
  // math.sum(x, lookback)[1] at bar i: x[i - lookback] + ... + x[i - 1]; na while that window is incomplete.
  const window = (x, i) => { let t = 0; for (let j = i - s.lookback; j < i; j++) t += x[j]; return t; };
  const marks = [];
  for (let i = s.lookback; i < bars.length; i++) {
    const cnt = window(size, i);
    if (!cnt) continue; // mean = na
    const mean = window(barSum, i) / cnt;
    const threshold = mean + s.sdMult * Math.sqrt(Math.max(window(barSq, i) / cnt - mean * mean, 0));
    const buy = { i, side: 1, vol: 0, top: 0, price: null, prints: [] };
    const sell = { i, side: -1, vol: 0, top: 0, price: null, prints: [] };
    for (const x of per[i]) {
      if (!(x.v > 0 && x.v >= threshold)) continue;
      const m = x.side > 0 ? buy : x.side < 0 ? sell : null;
      if (!m) continue;
      m.vol += x.v;
      m.prints.push(x.p);
      if (x.v > m.top) { m.top = x.v; m.price = x.price; }
    }
    for (const m of [buy, sell]) if (m.vol > 0 && m.vol >= s.minVol) marks.push(m);
  }
  return marks;
}

// ---------------------------------------------------------------- reference: absorption_detector.pine

// Pine series: ta.sma(volume, volLen), ta.atr(atrLen) = pine_rma(true range); [1] reads the previous bar.
// Markers: { i, up, heavy }.
function detectorRef(bars, deltaOf, deltaMin = D.deltaMin) {
  const n = bars.length;
  const sma = new Array(n).fill(null);
  for (let i = D.volLen - 1; i < n; i++) {
    let t = 0;
    for (let j = i - D.volLen + 1; j <= i; j++) t += bars[j].volume;
    sma[i] = t / D.volLen;
  }
  const tr = bars.map((b, i) => (i === 0 ? b.high - b.low
    : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))));
  const atr = new Array(n).fill(null);
  const alpha = 1 / D.atrLen;
  for (let i = 0; i < n; i++) {
    if (i > 0 && atr[i - 1] != null) atr[i] = alpha * tr[i] + (1 - alpha) * atr[i - 1];
    else if (i >= D.atrLen - 1) { let t = 0; for (let j = i - D.atrLen + 1; j <= i; j++) t += tr[j]; atr[i] = t / D.atrLen; }
  }
  const out = [];
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    if (sma[i - 1] == null || atr[i - 1] == null) continue;
    const relVol = b.volume / sma[i - 1];
    const delta = deltaOf(i);
    if (!(relVol >= D.volMult && b.high - b.low <= D.rangeMax * atr[i - 1]) || delta == null) continue;
    const hl2 = (b.high + b.low) / 2;
    const heavy = relVol >= D.heavyMult;
    if (delta <= -deltaMin && b.close >= hl2) out.push({ i, up: true, heavy });
    else if (delta >= deltaMin && b.close <= hl2) out.push({ i, up: false, heavy });
  }
  return out;
}

// ---------------------------------------------------------------- run

const ms = TF_MS[tf];
const end = Math.floor(Date.now() / ms) * ms; // closed bars only
const from = end - count * ms;
const bars = await klines(tf, from, end);
const prints = await klines(ptf, from, end);
const pct = (a, b) => `${((100 * a) / b).toFixed(2)}%`;
const iso = (i) => new Date(bars[i].time).toISOString().slice(0, 16);
console.log(`${symbol} ${tf}: ${bars.length} bars ${new Date(from).toISOString()} .. ${new Date(end).toISOString()}, `
  + `${prints.length} ${ptf} prints`);

// C2a. Volume on the wrong side with the body guess. Giving a whole print one side always misplaces its smaller
// taker side, so `floor` is the least any one-side-per-print rule could reach.
function wrongSide(list) {
  let total = 0;
  let wrong = 0;
  let floor = 0;
  let flipped = 0; // prints whose larger taker side is the other one
  for (const { p, side } of list) {
    const sell = p.volume - p.takerBuy;
    total += p.volume;
    wrong += side > 0 ? sell : p.takerBuy;
    floor += Math.min(sell, p.takerBuy);
    if (side > 0 ? sell > p.takerBuy : p.takerBuy > sell) flipped++;
  }
  return `${pct(wrong, total)} of volume (floor ${pct(floor, total)}), `
    + `larger taker side opposite in ${flipped}/${list.length} prints (${pct(flipped, list.length)})`;
}
const guess = body();
const sided = prints.map((p, k) => guess(p, prints[k - 1])[0]).filter((x) => x.side);
console.log(`C2 all ${ptf} prints, body side: wrong side ${wrongSide(sided)}`);
const bodyMarks = bigRef(bars, prints, body());
console.log(`C2 prints inside body-side bubbles: wrong side ${
  wrongSide(bodyMarks.flatMap((m) => m.prints.map((p) => ({ p, side: m.side }))))}`);

// C2b. The same prints with the dominant taker side.
const keyed = (list) => new Map(list.map((m) => [`${m.i}|${m.side}`, m]));
const a = keyed(bodyMarks);
const b = keyed(bigRef(bars, prints, dominant()));
let same = 0;
let changed = 0;
for (const [k, m] of a) if (b.has(k)) { if (Math.abs(b.get(k).vol - m.vol) < 1e-9 * m.vol) same++; else changed++; }
console.log(`C2 bubbles body ${a.size} vs dominant taker side ${b.size}: same ${same}, other volume ${changed}, `
  + `gone ${[...a.keys()].filter((k) => !b.has(k)).length}, new ${[...b.keys()].filter((k) => !a.has(k)).length}`);

// Big Trades: app vs reference with taker parts. The app keeps the last 250 marks (Pine's label limit).
const COLOR = { 'rgba(79, 179, 191': 1, 'rgba(224, 96, 90': -1 };
const sideOf = (fill) => COLOR[fill.slice(0, fill.lastIndexOf(','))];
const bigKey = (m) => `${m.i}|${m.side}|${m.price}|${m.text}`;
const appBig = bigTrades(bars, prints, tf, s).map((m) => ({ i: m.i, side: sideOf(m.fill), price: m.price, text: m.text }));
const refBig = bigRef(bars, prints, parts());
const refBigShown = refBig.slice(-250).map((m) => ({ i: m.i, side: m.side, price: m.price, text: fmtCompact(m.vol) }));
const diffs = (x, y, key) => { const ys = new Set(y.map(key)); return x.filter((m) => !ys.has(key(m))); };
const bigOnlyApp = diffs(appBig, refBigShown, bigKey);
const bigOnlyRef = diffs(refBigShown, appBig, bigKey);
console.log(`BIG TRADES app ${appBig.length}, reference ${refBigShown.length} (of ${refBig.length}): `
  + `only app ${bigOnlyApp.length}, only reference ${bigOnlyRef.length}`);
for (const [who, m] of [...bigOnlyApp.map((x) => ['app', x]), ...bigOnlyRef.map((x) => ['ref', x])].slice(0, 6)) {
  console.log(`  ${who} ${iso(m.i)} ${m.side > 0 ? 'buy' : 'sell'} ${m.text} @ ${m.price}`);
}

// Absorption: app vs reference with the real delta, then the reference with TradingView's guessed delta.
const detKey = (m) => `${m.i}|${m.up}|${m.heavy}`;
const appAbs = absorption(bars, tf, D).map((m) => ({ i: m.i, up: m.up, heavy: m.text === 'HA' }));
const real = detectorRef(bars, (i) => (bars[i].volume > 0 ? (2 * bars[i].takerBuy - bars[i].volume) / bars[i].volume : null));
const absOnlyApp = diffs(appAbs, real, detKey);
const absOnlyRef = diffs(real, appAbs, detKey);
const heavyCount = real.filter((m) => m.heavy).length;
console.log(`ABSORPTION app ${appAbs.length}, reference ${real.length} (${real.filter((m) => m.up).length} bullish, `
  + `${heavyCount} heavy): only app ${absOnlyApp.length}, only reference ${absOnlyRef.length}`);
for (const [who, m] of [...absOnlyApp.map((x) => ['app', x]), ...absOnlyRef.map((x) => ['ref', x])].slice(0, 6)) {
  console.log(`  ${who} ${iso(m.i)} ${m.up ? 'bullish' : 'bearish'}${m.heavy ? ' heavy' : ''}`);
}
// intrabarFlow(): dir = body, doji: sign(close - previous close); deltaRatio = sum(dir x vol) / sum(vol).
const tvDelta = bars.map(() => ({ d: 0, v: 0 }));
const at = new Map(bars.map((x, i) => [x.time, i]));
prints.forEach((p, k) => {
  const prev = prints[k - 1];
  const dir = p.close > p.open ? 1 : p.close < p.open ? -1 : Math.sign(prev ? p.close - prev.close : 0);
  const i = at.get(Math.floor(p.time / ms) * ms);
  if (i !== undefined) { tvDelta[i].d += dir * p.volume; tvDelta[i].v += p.volume; }
});
const tv = detectorRef(bars, (i) => (tvDelta[i].v > 0 ? tvDelta[i].d / tvDelta[i].v : null), TV_DELTA_MIN);
const both = real.filter((m) => tv.some((t) => t.i === m.i && t.up === m.up)).length;
console.log(`ABSORPTION real delta (>= ${D.deltaMin}) ${real.length} vs TradingView's guessed delta (>= ${TV_DELTA_MIN}) `
  + `${tv.length}: both ${both}, only real ${real.length - both}, only guessed ${tv.length - both}`);
