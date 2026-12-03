// Audit A2 + B2 + B5 + B6 (docs/audit-footprint-orderflow.md): one UTC day recomputed from the Binance archive with
// integer arithmetic, independent of the app code (only `levels`, the code under test in B5, is imported).
//   A2  fp_minutes (per tick) and fp_bars (per row, every timeframe) in PostgreSQL vs the archive.
//   B2  /api/imbalance candidate zones vs a reference port of Imbalance Levels.dll DetectStacks (ticks 1 and AUTO).
//   B5  public/imbalance.js levels() vs a reference of the DLL's close filter and touch rule (OnCalculate).
//   B6  zones (AUTO rows) whose close filter or touch changes if the zone spans the whole rows it was built from.
//
//   PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE of the app's database, then
//   node scripts/audit/archive.js SYMBOL YYYY-MM-DD [--base http://127.0.0.1:3000]
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import pg from 'pg';
import { levels as appLevels } from '../../public/imbalance.js';

const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const TFS = Object.keys(TF_MS);
const DAY = 86400e3;
const Q = 1e8; // quantities and prices as integers in units of 1e-8
const SETTINGS = [
  { name: 'default', ratio: 500, range: 3, volume: 0, ignoreZero: false },
  { name: 'r300/2/ignore0', ratio: 300, range: 2, volume: 0, ignoreZero: true },
];

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i < 0 ? def : args.splice(i, 2)[1]; };
const base = opt('base', 'http://127.0.0.1:3000');
const [symbol, day] = args;
if (!symbol || !/^\d{4}-\d\d-\d\d$/.test(day ?? '')) {
  console.error('usage: node scripts/audit/archive.js SYMBOL YYYY-MM-DD [--base URL]');
  process.exit(2);
}
const dayStart = Date.parse(`${day}T00:00:00Z`);
const perp = symbol.endsWith('.P');
const wire = perp ? symbol.slice(0, -2) : symbol;
const sleep = (t) => new Promise((r) => setTimeout(r, t));

// "123.4500" -> 12345000000 (units of 1e-8), exact.
function toInt(s) {
  const [w, f = ''] = String(s).trim().split('.');
  if (f.length > 8 && /[1-9]/.test(f.slice(8))) throw new Error(`more than 8 decimals: ${s}`);
  const v = Number(w) * Q + Number((f + '00000000').slice(0, 8));
  if (!Number.isSafeInteger(v)) throw new Error(`not a safe integer: ${s}`);
  return v;
}
const safe = (v) => { if (!Number.isSafeInteger(v)) throw new Error(`integer overflow: ${v}`); return v; };
const floorDiv = (a, b) => { let q = Math.floor(a / b); while (q * b > a) q--; while ((q + 1) * b <= a) q++; return q; };

async function getJson(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt < 3 && (res.status === 429 || res.status >= 500)) { await sleep(2000 * (attempt + 1)); continue; }
    throw new Error(`HTTP ${res.status} ${url}: ${(await res.text()).slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------- symbol settings and stored footprint

const db = new pg.Client();
await db.connect();
const sym = (await db.query('SELECT tick, step FROM fp_symbols WHERE symbol = $1', [symbol])).rows[0];
if (!sym) throw new Error(`${symbol} not in fp_symbols`);
const imported = (await db.query(`SELECT 1 FROM fp_days WHERE symbol = $1 AND day = $2`, [symbol, day])).rows.length > 0;
const tickInt = toInt(Number(sym.tick).toFixed(8));
const stepTicks = Math.round(Number(sym.step) / Number(sym.tick));
if (Math.abs(stepTicks * Number(sym.tick) - Number(sym.step)) > 1e-12) throw new Error('step is not a whole number of ticks');
const AUTO = Math.max(1, stepTicks); // the app's AUTO: one footprint row

// Stored rows: count:u32, then level:i32 buy:f64 sell:f64 buyTrades:u32 sellTrades:u32.
function decode(buf) {
  const out = new Map();
  for (let i = 0, n = buf.readUInt32LE(0); i < n; i++) {
    const o = 4 + i * 28;
    out.set(buf.readInt32LE(o), [buf.readDoubleLE(o + 4), buf.readDoubleLE(o + 12), buf.readUInt32LE(o + 20), buf.readUInt32LE(o + 24)]);
  }
  return out;
}
const range = [new Date(dayStart), new Date(dayStart + DAY)];
const dbMinutes = new Map((await db.query(
  `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, first_id, last_id, data FROM fp_minutes
   WHERE symbol = $1 AND ts >= $2 AND ts < $3`, [symbol, ...range],
)).rows.map((r) => [Number(r.ts), { firstId: Number(r.first_id), lastId: Number(r.last_id), levels: decode(r.data) }]));
const dbBars = new Map(TFS.map((tf) => [tf, new Map()]));
for (const r of (await db.query(
  `SELECT tf, (extract(epoch FROM ts) * 1000)::bigint AS ts, data FROM fp_bars WHERE symbol = $1 AND ts >= $2 AND ts < $3`,
  [symbol, ...range],
)).rows) dbBars.get(r.tf)?.set(Number(r.ts), decode(r.data));
await db.end();

// ---------------------------------------------------------------- archive

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}
const url = `https://data.binance.vision/data/${perp ? 'futures/um' : 'spot'}/daily/aggTrades/${wire}/${wire}-aggTrades-${day}.zip`;
const zip = await download(url);
const checksum = (await download(`${url}.CHECKSUM`)).toString().trim().split(/\s+/)[0];
if (createHash('sha256').update(zip).digest('hex') !== checksum) throw new Error('archive checksum mismatch');

function zipEntry(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  const cd = buf.readUInt32LE(e + 16);
  const method = buf.readUInt16LE(cd + 10);
  const size = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  return { method, data: buf.subarray(start, start + size) };
}

// ---------------------------------------------------------------- recompute

// minute -> {levels: Map<tick, [buy, sell, buyTrades, sellTrades]>, firstId, lastId}, compared and dropped per minute
// bars at row resolution: tf -> Map<ts, Map<row, [...]>>
// open bars at tick resolution for the zones: tf -> {ts, levels: Map<tick, [buy, sell]>}
const add = (map, key, isSell, q) => {
  let v = map.get(key);
  if (!v) map.set(key, (v = [0, 0, 0, 0]));
  if (isSell) { v[1] = safe(v[1] + q); v[3]++; } else { v[0] = safe(v[0] + q); v[2]++; }
};
const refBars = new Map(TFS.map((tf) => [tf, new Map()]));
const open = new Map();
const zones = new Map(TFS.map((tf) => [tf, new Map()])); // tf -> Map<`${ticks}|${setting}`, Map<ts, zones>>
const a2 = { minutes: 0, minuteFails: [], idFails: 0, trades: 0, outside: 0 };
let minute = null;

const tolOk = (stored, exact) => Math.abs(stored - exact / Q) <= 1e-9 * Math.max(1, exact / Q);
function compareLevels(stored, exact) {
  const bad = [];
  if (!stored) return ['missing'];
  for (const [l, v] of exact) {
    const s = stored.get(l);
    if (!s) { bad.push(`level ${l} missing`); continue; }
    if (s[2] !== v[2] || s[3] !== v[3]) bad.push(`level ${l} trades ${s[2]}/${s[3]} vs ${v[2]}/${v[3]}`);
    if (!tolOk(s[0], v[0]) || !tolOk(s[1], v[1])) bad.push(`level ${l} qty ${s[0]}/${s[1]} vs ${v[0] / Q}/${v[1] / Q}`);
  }
  for (const l of stored.keys()) if (!exact.has(l)) bad.push(`level ${l} extra`);
  return bad;
}
function finishMinute() {
  if (!minute) return;
  a2.minutes++;
  const s = dbMinutes.get(minute.ts);
  const bad = compareLevels(s?.levels, minute.levels);
  if (s && (s.firstId !== minute.firstId || s.lastId !== minute.lastId)) { a2.idFails++; bad.push('first/last id'); }
  if (bad.length) a2.minuteFails.push({ t: minute.ts, bad: bad.slice(0, 3).join('; ') });
  dbMinutes.delete(minute.ts);
}

// Reference of DetectStacks: rows [{lvl, buy, sell}] ascending (traded levels only), integers.
// Zone edges as in the DLL (level prices = lower edge of the level). `cover` = levels start..last+1 as whole rows.
function refDetect(rows, s) {
  const out = [];
  out.ties = 0; // pairs exactly at the threshold (aggr = ratio% x other): not flagged, strict >
  const n = rows.length;
  for (const bull of [true, false]) {
    const flag = new Array(n).fill(false);
    const r = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) {
      const other = bull ? rows[i].sell : rows[i + 1].buy;
      const aggr = bull ? rows[i + 1].buy : rows[i].sell;
      if (s.ignoreZero && other === 0) continue;
      if (other > 0 && aggr * 100 === other * s.ratio) out.ties++;
      if (safe(aggr * 100) > safe(other * s.ratio)) { flag[i] = true; r[i] = other > 0 ? floorDiv(aggr * 100, other) : s.ratio; }
    }
    let count = 0;
    let start = 0;
    for (let j = 0; j <= n; j++) {
      if (j < n && flag[j]) { if (count === 0) start = j; count++; continue; }
      if (count >= s.range) {
        const last = j - 1;
        let lo = bull ? rows[start].lvl : rows[start > 0 ? start - 1 : 0].lvl;
        let hi = bull ? rows[last + 1 < n ? last + 1 : last].lvl : rows[last].lvl;
        let vol = 0;
        let maxR = 0;
        for (let k = start; k <= last; k++) {
          vol += bull ? rows[k + 1 < n ? k + 1 : k].buy : rows[k].sell;
          if (r[k] > maxR) maxR = r[k];
        }
        if (lo > hi) [lo, hi] = [hi, lo];
        if (vol >= s.volume * Q) {
          out.push({ side: bull ? 'buy' : 'sell', lo, hi, ratio: maxR, volume: vol, cover: [rows[start].lvl, rows[Math.min(last + 1, n - 1)].lvl + 1] });
        }
      }
      count = 0;
    }
  }
  return out;
}
function finishOpen(tf) {
  const o = open.get(tf);
  if (!o) return;
  for (const ticks of new Set([1, AUTO])) {
    const grouped = new Map();
    for (const [t, [b, s]] of o.levels) {
      const l = Math.floor(t / ticks);
      const v = grouped.get(l);
      if (v) { v[0] += b; v[1] += s; } else grouped.set(l, [b, s]);
    }
    const rows = [...grouped].sort((a, b) => a[0] - b[0]).map(([lvl, [buy, sell]]) => ({ lvl, buy, sell }));
    for (const s of SETTINGS) {
      const key = `${ticks}|${s.name}`;
      if (!zones.get(tf).has(key)) zones.get(tf).set(key, new Map());
      const z = refDetect(rows, s);
      if (z.length || z.ties) zones.get(tf).get(key).set(o.ts, z);
    }
  }
  open.delete(tf);
}

const { method, data } = zipEntry(zip);
const stream = method === 8 ? zlib.createInflateRaw() : null;
if (stream) stream.end(data);
let rest = '';
const onLine = (text) => {
  const f = text.split(',');
  if (f.length < 7 || !/^\d/.test(f[0])) return; // header
  let time = Number(f[5]);
  if (time > 1e14) time = Math.floor(time / 1000); // spot archives: microseconds
  if (time < dayStart || time >= dayStart + DAY) { a2.outside++; return; }
  a2.trades++;
  const id = Number(f[0]);
  const priceInt = toInt(f[1]);
  if (priceInt % tickInt) throw new Error(`price ${f[1]} not on the tick grid`);
  const tick = priceInt / tickInt;
  const q = toInt(f[2]);
  const isSell = f[6].trim().toLowerCase() === 'true';

  const m = Math.floor(time / 60e3) * 60e3;
  if (!minute || minute.ts !== m) {
    if (minute && m < minute.ts) throw new Error('archive not in time order');
    finishMinute();
    minute = { ts: m, levels: new Map(), firstId: id, lastId: id };
  }
  add(minute.levels, tick, isSell, q);
  minute.firstId = Math.min(minute.firstId, id);
  minute.lastId = Math.max(minute.lastId, id);

  const row = Math.floor(tick / stepTicks);
  for (const tf of TFS) {
    const ts = Math.floor(time / TF_MS[tf]) * TF_MS[tf];
    const bars = refBars.get(tf);
    if (!bars.has(ts)) bars.set(ts, new Map());
    add(bars.get(ts), row, isSell, q);
    if (open.get(tf)?.ts !== ts) { finishOpen(tf); open.set(tf, { ts, levels: new Map() }); }
    const lv = open.get(tf).levels;
    const v = lv.get(tick);
    if (!v) lv.set(tick, isSell ? [0, q] : [q, 0]);
    else if (isSell) v[1] += q;
    else v[0] += q;
  }
};
for await (const chunk of stream ?? [data]) {
  const lines = (rest + chunk.toString('latin1')).split('\n');
  rest = lines.pop();
  for (const l of lines) onLine(l);
}
if (rest) onLine(rest);
finishMinute();
for (const tf of TFS) finishOpen(tf);

// ---------------------------------------------------------------- A2 report

const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
console.log(`${symbol} ${day}  tick ${sym.tick}  step ${sym.step} (${stepTicks} ticks)  archive ${(zip.length / 1e6).toFixed(1)} MB, ${a2.trades} aggTrades`
  + `${a2.outside ? `, ${a2.outside} outside the day` : ''}  day imported: ${imported}`);
console.log(`A2 fp_minutes: ${a2.minutes - a2.minuteFails.length}/${a2.minutes} minutes identical (levels, trade counts, quantities ≤1e-9, first/last id)`
  + `${dbMinutes.size ? `; ${dbMinutes.size} stored minutes without trades in the archive` : ''}`);
for (const f of a2.minuteFails.slice(0, 5)) console.log(`   ${iso(f.t)} ${f.bad}`);
for (const tf of TFS) {
  let ok = 0;
  const fails = [];
  for (const [ts, exact] of refBars.get(tf)) {
    const bad = compareLevels(dbBars.get(tf).get(ts), exact);
    if (bad.length) fails.push(`${iso(ts)} ${bad.slice(0, 2).join('; ')}`); else ok++;
    dbBars.get(tf).delete(ts);
  }
  const extra = dbBars.get(tf).size;
  console.log(`A2 fp_bars ${tf.padEnd(3)}: ${ok}/${refBars.get(tf).size} bars identical${extra ? `, ${extra} extra stored bars` : ''}${fails.length ? `  e.g. ${fails[0]}` : ''}`);
}

// ---------------------------------------------------------------- B2: API zones vs reference

const priceOf = (lvl, ticks) => (lvl * ticks * tickInt) / Q;
const near = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
const apiZones = new Map(); // `${tf}|${ticks}|${setting}` -> Map<ts, zones>
let b2Total = 0;
const b2Fails = [];
for (const tf of TFS) {
  const ms = TF_MS[tf];
  for (const ticks of new Set([1, AUTO])) {
    for (const s of SETTINGS) {
      const got = new Map();
      for (let from = dayStart; from < dayStart + DAY; from += 1000 * ms) {
        const to = Math.min(dayStart + DAY, from + 1000 * ms);
        const q = `symbol=${encodeURIComponent(symbol)}&tf=${tf}&from=${from}&to=${to}&ratio=${s.ratio}&range=${s.range}`
          + `&volume=${s.volume}&ignoreZero=${s.ignoreZero ? 1 : 0}&ticks=${ticks === AUTO && AUTO > 1 ? 0 : ticks}`;
        const r = await getJson(`${base}/api/imbalance?${q}`);
        if (r.ticks !== ticks) throw new Error(`API used ${r.ticks} ticks per level, expected ${ticks}`);
        for (const b of r.bars) got.set(b.t, b.zones);
      }
      apiZones.set(`${tf}|${ticks}|${s.name}`, got);
      const want = zones.get(tf).get(`${ticks}|${s.name}`) ?? new Map();
      for (const ts of new Set([...want.keys(), ...got.keys()])) {
        const w = want.get(ts) ?? [];
        const g = got.get(ts) ?? [];
        b2Total += w.length;
        const sameZone = (z, a) => z.side === a.side && near(a.bottom, priceOf(z.lo, ticks)) && near(a.top, priceOf(z.hi, ticks))
          && near(a.volume, z.volume / Q);
        const same = w.length === g.length && w.every((z, i) => sameZone(z, g[i]) && g[i].ratio === z.ratio);
        // Only the integer ratio is one lower: (aggr / other) * 100 in floating point just under a whole number.
        const ratioOnly = !same && w.length === g.length && w.every((z, i) => sameZone(z, g[i]) && (g[i].ratio === z.ratio || g[i].ratio === z.ratio - 1));
        if (!same) {
          const fmt = (side, bottom, top, ratio, volume) => `${side} ${bottom}-${top} r${ratio} v${Number(volume.toPrecision(10))}`;
          const ws = w.map((z) => fmt(z.side, priceOf(z.lo, ticks), priceOf(z.hi, ticks), z.ratio, z.volume / Q));
          const gs = g.map((z) => fmt(z.side, z.bottom, z.top, z.ratio, z.volume));
          b2Fails.push({
            kind: ratioOnly ? 'ratio-1' : (want.get(ts)?.ties ? 'zones-at-tie' : 'zones'), tf, ticks, setting: s.name, t: iso(ts),
            referenceOnly: ws.filter((x) => !gs.includes(x)), apiOnly: gs.filter((x) => !ws.includes(x)),
          });
        }
      }
    }
  }
}
const zoneFails = b2Fails.filter((f) => f.kind === 'zones');
const tieFails = b2Fails.filter((f) => f.kind === 'zones-at-tie');
console.log(`B2 /api/imbalance: ${b2Total} reference zones over ${TFS.length} tf × ticks {${[...new Set([1, AUTO])].join(', ')}} × ${SETTINGS.length} settings;`
  + ` ${b2Fails.length - zoneFails.length - tieFails.length} bars differ only by ratio one lower, ${tieFails.length} bars differ in a bar with a pair`
  + ` exactly at the threshold, ${zoneFails.length} bars differ otherwise`);
for (const f of [...zoneFails.slice(0, 5), ...b2Fails.filter((x) => x.kind !== 'zones').slice(0, 1)]) console.log('  ', JSON.stringify(f));

// ---------------------------------------------------------------- B5 + B6: close filter and touch rule

async function klines(tf) {
  const host = perp ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://api.binance.com/api/v3/klines';
  const out = [];
  for (let start = dayStart; start < dayStart + DAY;) {
    const rows = await getJson(`${host}?symbol=${wire}&interval=${tf}&startTime=${start}&endTime=${dayStart + DAY - 1}&limit=1000`);
    if (!rows.length) break;
    for (const k of rows) out.push({ time: k[0], high: Number(k[2]), low: Number(k[3]), close: Number(k[4]) });
    start = rows.at(-1)[0] + TF_MS[tf];
  }
  return out;
}
// Reference of OnCalculate: zones of earlier bars end at the first bar that reaches them, then the bar's own
// candidates are kept by the close filter (support below close, resistance above).
function refLevels(bars, zonesAt) {
  const all = [];
  bars.forEach((b, i) => {
    for (const z of all) if (z.end === null && z.i < i && (z.side === 'buy' ? b.low <= z.top : b.high >= z.bottom)) z.end = i;
    for (const c of zonesAt(b.time) ?? []) {
      const mid = (c.top + c.bottom) / 2;
      if (c.side === 'buy' ? mid < b.close : mid > b.close) all.push({ ...c, i, end: null });
    }
  });
  return all;
}
const key = (z) => `${z.i}|${z.end}|${z.side}|${z.bottom}|${z.top}`;
let b5Zones = 0;
let b5Fails = 0;
const b6 = { zones: 0, filter: 0, touch: 0 };
for (const tf of TFS) {
  const bars = await klines(tf);
  for (const ticks of new Set([1, AUTO])) {
    const ref = zones.get(tf).get(`${ticks}|default`) ?? new Map();
    const at = (t) => ref.get(t)?.map((z) => ({ side: z.side, bottom: priceOf(z.lo, ticks), top: priceOf(z.hi, ticks), ratio: z.ratio, volume: z.volume / Q }));
    const want = refLevels(bars, at).map(key).sort();
    const got = appLevels(bars, at).map(key).sort();
    b5Zones += want.length;
    if (want.join() !== got.join()) { b5Fails++; console.log(`B5 ${tf} ticks ${ticks}: levels() ${got.length} zones, reference ${want.length}`); }
    if (ticks === AUTO) {
      // B6: the same candidates with edges spanning whole rows start..last+1; matched by candidate id.
      const tagged = (edges) => (t) => ref.get(t)?.map((z, k) => ({ id: `${t}|${k}`, side: z.side, ...edges(z) }));
      const dll = refLevels(bars, tagged((z) => ({ bottom: priceOf(z.lo, ticks), top: priceOf(z.hi, ticks) })));
      const rows = refLevels(bars, tagged((z) => ({ bottom: priceOf(z.cover[0], ticks), top: priceOf(z.cover[1], ticks) })));
      const endOf = new Map(rows.map((z) => [z.id, z.end]));
      b6.zones += [...ref.values()].reduce((n, zs) => n + zs.length, 0);
      b6.filter += dll.filter((z) => !endOf.has(z.id)).length + rows.filter((z) => !dll.some((d) => d.id === z.id)).length;
      b6.touch += dll.filter((z) => endOf.has(z.id) && endOf.get(z.id) !== z.end).length;
    }
  }
}
console.log(`B5 levels(): ${b5Fails ? `${b5Fails} tf/ticks differ` : 'identical to the reference'} (${b5Zones} zones after the close filter)`);
console.log(`B6 AUTO (${AUTO} ticks per row): of ${b6.zones} candidates, close filter changes ${b6.filter}, touch bar changes ${b6.touch} if zones span whole rows`);
process.exitCode = a2.minuteFails.length || b2Fails.length || b5Fails ? 1 : 0;
