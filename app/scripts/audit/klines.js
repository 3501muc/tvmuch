// Audit A1 (docs/audit-footprint-orderflow.md): every stored footprint bar against Binance's own klines.
//   Σ(buy + sell) = kline volume, Σ buy = kline taker buy base volume,
//   lowest row holds the kline low, highest row holds the kline high.
// Independent of the app code on purpose: reads the app's public /api/footprint and Binance REST only.
//
//   node scripts/audit/klines.js SYMBOL TF [--from 2026-11-30] [--to 2026-12-02T03:00] [--base http://127.0.0.1:3000]
const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const SETTLE_MS = 60e3; // a bar this long past its close is final on both sides

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i < 0 ? def : args.splice(i, 2)[1]; };
const base = opt('base', 'http://127.0.0.1:3000');
const fromArg = opt('from', null);
const toArg = opt('to', null);
const [symbol, tf] = args;
if (!symbol || !TF_MS[tf]) {
  console.error('usage: node scripts/audit/klines.js SYMBOL TF [--from ISO] [--to ISO] [--base URL]');
  process.exit(2);
}
const ms = TF_MS[tf];
const parseTime = (s) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`); // dates are UTC
const sleep = (t) => new Promise((r) => setTimeout(r, t));

async function getJson(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt < 3 && (res.status === 429 || res.status >= 500)) { await sleep(2000 * (attempt + 1)); continue; }
    throw new Error(`HTTP ${res.status} ${url}: ${(await res.text()).slice(0, 200)}`);
  }
}

// Footprint bars, newest page first, back to `from` or the start of the recorded coverage.
async function footprintBars(from, to) {
  const out = new Map();
  let before = to;
  let step = null;
  let coverageFrom = null;
  for (;;) {
    const r = await getJson(`${base}/api/footprint?symbol=${encodeURIComponent(symbol)}&tf=${tf}&before=${before}&limit=1000`);
    if (!r.recorded) throw new Error(`${symbol} is not recorded by the app`);
    step = r.step;
    coverageFrom = r.coverageFrom;
    if (!r.bars.length) break;
    for (const b of r.bars) if (b.t >= from && b.t < to) out.set(b.t, b);
    before = r.bars[0].t;
    if (before <= from || r.bars.length < 1000) break;
  }
  return { bars: out, step, coverageFrom };
}

// Binance klines with the taker buy base volume (field 9), which the app does not keep.
async function klines(from, to) {
  const perp = symbol.endsWith('.P');
  const wire = perp ? symbol.slice(0, -2) : symbol;
  const url = perp ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://api.binance.com/api/v3/klines';
  const out = [];
  for (let start = from; start < to;) {
    const rows = await getJson(`${url}?symbol=${wire}&interval=${tf}&startTime=${start}&endTime=${to - 1}&limit=1000`);
    if (!rows.length) break;
    for (const k of rows) {
      out.push({ t: k[0], high: k[2], low: k[3], volume: Number(k[5]), takerBuy: Number(k[9]), closeTime: k[6] });
    }
    start = rows.at(-1)[0] + ms;
    await sleep(200);
  }
  return out;
}

// Row of a price with integer arithmetic (prices are whole ticks): floor(price / step), no float epsilon.
function decimals(s) { const i = String(s).indexOf('.'); return i < 0 ? 0 : String(s).length - i - 1; }
function rowOf(priceText, step) {
  const d = Math.max(decimals(priceText), decimals(step));
  const scale = 10n ** BigInt(d);
  const toInt = (v) => {
    const [w, f = ''] = String(v).split('.');
    return BigInt(w) * scale + BigInt((f + '0'.repeat(d)).slice(0, d) || '0');
  };
  const p = toInt(priceText);
  const s = toInt(Number(step).toFixed(d));
  return Number(p / s); // prices are positive: BigInt division floors
}

const now = Date.now();
const to = Math.min(toArg ? parseTime(toArg) : now, Math.floor((now - SETTLE_MS) / ms) * ms); // closed + settled bars only
const fp = await footprintBars(fromArg ? parseTime(fromArg) : 0, to);
const from = Math.max(fromArg ? parseTime(fromArg) : 0, fp.coverageFrom ?? to);
const ks = (await klines(from, to)).filter((k) => k.closeTime + SETTLE_MS < now);

const days = new Map(); // UTC day -> counts
const fails = [];
let maxVolErr = 0;
let maxBuyErr = 0;
for (const k of ks) {
  const day = new Date(k.t).toISOString().slice(0, 10);
  if (!days.has(day)) days.set(day, { bars: 0, ok: 0, missing: 0, volume: 0, buy: 0, range: 0 });
  const c = days.get(day);
  c.bars++;
  const f = fp.bars.get(k.t);
  if (!f || !f.b.length) {
    if (k.volume === 0) c.ok++;
    else { c.missing++; fails.push({ t: k.t, kind: 'missing', kVol: k.volume }); }
    continue;
  }
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const buy = sum(f.b);
  const vol = buy + sum(f.s);
  const tol = 1e-8 * Math.max(1, k.volume);
  const volErr = vol - k.volume;
  const buyErr = buy - k.takerBuy;
  maxVolErr = Math.max(maxVolErr, Math.abs(volErr) / Math.max(1, k.volume));
  maxBuyErr = Math.max(maxBuyErr, Math.abs(buyErr) / Math.max(1, k.volume));
  const lowRow = rowOf(k.low, fp.step);
  const highRow = rowOf(k.high, fp.step);
  const rangeOk = lowRow === f.lo && highRow === f.lo + f.b.length - 1;
  const bad = [];
  if (Math.abs(volErr) > tol) { c.volume++; bad.push('volume'); }
  if (Math.abs(buyErr) > tol) { c.buy++; bad.push('takerBuy'); }
  if (!rangeOk) { c.range++; bad.push('range'); }
  if (bad.length) {
    fails.push({
      t: k.t, kind: bad.join('+'), kVol: k.volume, fpVol: vol, volErr, buyErr,
      rows: `${f.lo}..${f.lo + f.b.length - 1}`, kRows: `${lowRow}..${highRow}`,
    });
  } else c.ok++;
}

const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
console.log(`A1 ${symbol} ${tf}  step ${fp.step}  ${iso(from)} .. ${iso(to)} UTC  (footprint coverage from ${fp.coverageFrom ? iso(fp.coverageFrom) : '-'})`);
console.table([...days].map(([day, c]) => ({ day, ...c })));
const total = [...days.values()].reduce((a, c) => ({ bars: a.bars + c.bars, ok: a.ok + c.ok }), { bars: 0, ok: 0 });
console.log(`pass ${total.ok}/${total.bars} (${total.bars ? ((100 * total.ok) / total.bars).toFixed(2) : '-'}%)  max relative error: volume ${maxVolErr.toExponential(1)}, taker buy ${maxBuyErr.toExponential(1)}`);
if (fails.length) {
  console.log(`failures (first 20 of ${fails.length}):`);
  console.table(fails.slice(0, 20).map((x) => ({ ...x, t: iso(x.t) })));
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ symbol, tf, days: Object.fromEntries(days), fails }));
process.exitCode = fails.length ? 1 : 0;
