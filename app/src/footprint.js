// Footprint: taker buy and sell volume per price level per bar, built from Binance aggregate trades.
//   live:    aggTrade streams of the recorded symbols (onTrade)
//   history: daily archives from data.binance.vision (importDay), also replacing recorded days once published
//   holes:   REST aggTrades by id after a reconnect or restart (repair); at start, the current UTC day is
//            rebuilt from REST when its stored minutes are not complete (dayComplete)
// Storage: fp_minutes = one minute at tick resolution (for per-tick indicators); fp_bars = closed bars of every
// chart timeframe at the symbol's fixed price step (for the chart). Open bars live in memory.
import * as db from './db.js';
import { fetchAggTrades, fetchKlines, marketOf } from './binance.js';
import { readArchiveDay, ArchiveMissing } from './archive.js';
import { detect, IMBALANCE_DEFAULTS as IMB } from '../public/imbalance.js';

export const FP_TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const FP_TFS = Object.keys(FP_TF_MS);
const DAY = 86400e3;
const GRACE_MS = 10_000;          // a closed bucket waits this long for late trades before it is written
const FLUSH_MS = 5_000;
const BAR_RETENTION_DAYS = 180;
// aggTrades request weight: spot 4, perp 20. One request per pace per market, shared by all symbols repairing at
// once: spot 960, perp 1,200 weight/min, half the IP limits (6,000 and 2,400) or less.
const REPAIR_PACE_MS = { spot: 250, perp: 1000 };
const REPAIR_TRIES = 10;          // failed requests in a row before the rest of a hole is left for the archive
const REPAIR_RETRY_MS = 30_000;
const IMBALANCE_CHUNK_MS = 6 * 3600e3; // minutes read per query, so a long range never sits in memory at once
const IMBALANCE_FINAL_MS = 60e3;       // a bar this long past its close is written and no longer changes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const floorTo = (t, ms) => Math.floor(t / ms) * ms;
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);

// ---------------------------------------------------------------- one bucket and its encoding

// level -> [buyQty, sellQty, buyTrades, sellTrades]; sell = taker sold (buyer was maker).
class Book {
  constructor() { this.levels = new Map(); this.firstId = null; this.lastId = null; }
  add(level, t) {
    let v = this.levels.get(level);
    if (!v) this.levels.set(level, (v = [0, 0, 0, 0]));
    if (t.isSell) { v[1] += t.qty; v[3]++; } else { v[0] += t.qty; v[2]++; }
    if (this.firstId == null || t.id < this.firstId) this.firstId = t.id;
    if (this.lastId == null || t.id > this.lastId) this.lastId = t.id;
  }
  merge(rows) {
    for (const [level, b, s, bn, sn] of rows) {
      let v = this.levels.get(level);
      if (!v) this.levels.set(level, (v = [0, 0, 0, 0]));
      v[0] += b; v[1] += s; v[2] += bn; v[3] += sn;
    }
  }
  rows() { return [...this.levels].sort((a, b) => a[0] - b[0]).map(([l, v]) => [l, ...v]); }
}

// count:u32, then per level ascending: level:i32, buy:f64, sell:f64, buyTrades:u32, sellTrades:u32
const ENTRY = 28;
function encode(book) {
  const rows = book.rows();
  const buf = Buffer.alloc(4 + rows.length * ENTRY);
  buf.writeUInt32LE(rows.length, 0);
  rows.forEach(([l, b, s, bn, sn], i) => {
    const o = 4 + i * ENTRY;
    buf.writeInt32LE(l, o); buf.writeDoubleLE(b, o + 4); buf.writeDoubleLE(s, o + 12);
    buf.writeUInt32LE(bn, o + 20); buf.writeUInt32LE(sn, o + 24);
  });
  return buf;
}
export function decode(buf) {
  const out = [];
  for (let i = 0, n = buf.readUInt32LE(0); i < n; i++) {
    const o = 4 + i * ENTRY;
    out.push([buf.readInt32LE(o), buf.readDoubleLE(o + 4), buf.readDoubleLE(o + 12), buf.readUInt32LE(o + 20), buf.readUInt32LE(o + 24)]);
  }
  return out;
}

// Rows of one bar for the client: dense arrays from the lowest level, quantities rounded to 1e-8.
const r8 = (v) => Math.round(v * 1e8) / 1e8;
function dense(ts, rows) {
  if (!rows.length) return { t: ts, lo: 0, b: [], s: [], bn: [], sn: [] };
  const lo = rows[0][0];
  const n = rows.at(-1)[0] - lo + 1;
  const bar = { t: ts, lo, b: new Array(n).fill(0), s: new Array(n).fill(0), bn: new Array(n).fill(0), sn: new Array(n).fill(0) };
  for (const [l, b, s, bn, sn] of rows) {
    const i = l - lo;
    bar.b[i] = r8(b); bar.s[i] = r8(s); bar.bn[i] = bn; bar.sn[i] = sn;
  }
  return bar;
}

// Price row for the chart: about 1/10,000 of the price (factor), a 1-2-5 number, a multiple of the tick
// (BTC ~60k -> 5, like CoinGlass). Fixed per symbol once chosen.
export function chooseStep(price, tick, factor = 1e-4) {
  const target = price * factor;
  const e = Math.floor(Math.log10(target));
  let step = 10 ** e;
  for (const m of [2, 5]) if (m * 10 ** e <= target) step = m * 10 ** e;
  return Number(Math.max(tick, Math.round(step / tick) * tick).toPrecision(12));
}

// Imbalance Levels settings from untrusted input (query string or JSON body), clamped. ticks 0 = AUTO.
export function imbalanceSettings(raw = {}) {
  const int = (v, def, min, max) => {
    const n = Math.round(Number(v));
    return v == null || v === '' || !Number.isFinite(n) ? def : Math.min(max, Math.max(min, n));
  };
  return {
    ratio: int(raw.ratio, IMB.ratio, 1, 100_000),
    range: int(raw.range, IMB.range, 1, 1000),
    volume: Math.max(0, Number(raw.volume) || 0),
    ignoreZero: raw.ignoreZero === true || raw.ignoreZero === '1',
    ticks: int(raw.ticks, IMB.ticks, 0, 10_000),
  };
}

// Holes between stored minutes ([{ts, first, last}] oldest first): aggregate trade ids have no gaps, so a jump
// means trades are missing somewhere from the earlier minute to the later one. Returns [[from, to]] in ms.
export function minuteGaps(minutes) {
  const out = [];
  for (let i = 1; i < minutes.length; i++) {
    if (minutes[i].first !== minutes[i - 1].last + 1) out.push([minutes[i - 1].ts, minutes[i].ts + 60e3]);
  }
  return out;
}

// Stored minutes of one UTC day hold every trade from the day's first one (firstId) on.
export function dayComplete(firstId, minutes) {
  return minutes.length > 0 && minutes[0].first === firstId && !minuteGaps(minutes).length;
}

// ---------------------------------------------------------------- recorder

export function createFootprint({ symbols, getSymbol, backfillDays, retentionDays }) {
  const states = new Map(); // id -> state

  const repairSlot = { spot: 0, perp: 0 }; // when the next repair request of each market may go out
  async function paced(market) {
    const at = Math.max(Date.now(), repairSlot[market]);
    repairSlot[market] = at + REPAIR_PACE_MS[market];
    await sleep(at - Date.now());
  }

  const tickLevel = (st, price) => Math.round(price / st.tick);
  const barLevel = (st, price) => Math.floor(price / st.step + 1e-9);

  function apply(st, t) {
    const minute = floorTo(t.time, 60e3);
    let mb = st.minutes.get(minute);
    if (!mb) st.minutes.set(minute, (mb = new Book()));
    mb.add(tickLevel(st, t.price), t);
    const level = barLevel(st, t.price);
    for (const tf of FP_TFS) {
      const ts = floorTo(t.time, FP_TF_MS[tf]);
      let bb = st.bars[tf].get(ts);
      if (!bb) st.bars[tf].set(ts, (bb = new Book()));
      bb.add(level, t);
      st.dirty.add(tf);
    }
    if (t.time > st.lastTime) st.lastTime = t.time;
  }

  function onTrade(id, t) {
    const st = states.get(id);
    if (!st) return;
    if (st.lastId != null) {
      if (t.id <= st.lastId) return; // already seen (stream replay after reconnect)
      if (t.id > st.lastId + 1) {
        // time: every trade before `from` is in (the repair point, for flush); end: the hole's trades are before it
        st.holes.push({ first: st.lastId + 1, from: st.lastId + 1, to: t.id - 1, time: st.lastTime, end: t.time });
        repair(st);
      }
    }
    st.lastId = t.id;
    apply(st, t);
  }

  // Fill holes in the aggTrade id sequence from REST, oldest first, paced under Binance's weight limit. A failed
  // request is retried; after REPAIR_TRIES failures in a row the rest of the hole is left for the archive (and
  // for the next start, which rebuilds the day: init).
  async function repair(st) {
    if (st.repairing) return;
    st.repairing = true;
    let failures = 0;
    while (st.holes.length) {
      const hole = st.holes[0];
      try {
        while (hole.from <= hole.to) {
          await paced(marketOf(st.id));
          const page = await fetchAggTrades(st.id, { fromId: hole.from, limit: 1000 });
          if (!page.length) break;
          for (const t of page) if (t.id <= hole.to) { apply(st, t); hole.time = t.time; }
          hole.from = page.at(-1).id + 1;
          failures = 0;
        }
        console.log(`[footprint] ${st.id}: repaired ${Math.min(hole.from, hole.to + 1) - hole.first} trades`);
        st.holes.shift();
      } catch (err) {
        if (++failures < REPAIR_TRIES) {
          console.error(`[footprint] ${st.id}: repair request failed (${failures}/${REPAIR_TRIES}), retrying:`, err.message);
          await sleep(REPAIR_RETRY_MS);
        } else {
          console.error(`[footprint] ${st.id}: repair gave up, ${hole.to - hole.from + 1} trades left for the archive:`, err.message);
          st.holes.shift();
          failures = 0;
        }
      }
    }
    st.repairing = false;
  }

  // Write closed buckets once the stream has moved past them. While a hole is open, only buckets that end
  // before its repair point: they have all their trades, the ones after it may not.
  async function flush(st) {
    if (st.flushing) return;
    const repaired = st.holes.length ? st.holes[0].time : Infinity;
    const ready = (ts, ms) => ts + ms + GRACE_MS <= Date.now() && st.lastTime >= ts + ms && ts + ms <= repaired;
    const minutes = [];
    const bars = [];
    for (const [ts, book] of st.minutes) {
      if (ready(ts, 60e3)) minutes.push({ ts, firstId: book.firstId, lastId: book.lastId, data: encode(book) });
    }
    for (const tf of FP_TFS) {
      for (const [ts, book] of st.bars[tf]) if (ready(ts, FP_TF_MS[tf])) bars.push({ tf, ts, data: encode(book) });
    }
    if (!minutes.length && !bars.length) return;
    st.flushing = true;
    try {
      await db.writeFootprint(st.id, minutes, bars);
      // Late minutes (after a repair) can belong to bars already cached as final.
      if (minutes.some((m) => m.ts + 60e3 + IMBALANCE_FINAL_MS <= Date.now())) st.imbalance.clear();
      for (const m of minutes) st.minutes.delete(m.ts);
      for (const b of bars) st.bars[b.tf].delete(b.ts);
    } catch (err) {
      console.error(`[footprint] ${st.id}: write failed:`, err.message);
    } finally {
      st.flushing = false;
    }
  }

  // Rebuild every whole day of one symbol from its archive and replace what is stored for that day.
  async function importDay(st, day) {
    const start = Date.parse(`${day}T00:00:00Z`);
    const minuteRows = []; // encoded as soon as the minute is complete (trades come in time order)
    let minute = null;
    let mb = null;
    const closeMinute = () => { if (mb) minuteRows.push({ ts: minute, firstId: mb.firstId, lastId: mb.lastId, data: encode(mb) }); };
    const bars = Object.fromEntries(FP_TFS.map((tf) => [tf, new Map()]));
    let count = 0;
    await readArchiveDay(st.id, day, (t) => {
      if (t.time < start || t.time >= start + DAY) return;
      count++;
      const m = floorTo(t.time, 60e3);
      if (m !== minute) { closeMinute(); minute = m; mb = new Book(); }
      mb.add(tickLevel(st, t.price), t);
      const level = barLevel(st, t.price);
      for (const tf of FP_TFS) {
        const ts = floorTo(t.time, FP_TF_MS[tf]);
        let bb = bars[tf].get(ts);
        if (!bb) bars[tf].set(ts, (bb = new Book()));
        bb.add(level, t);
      }
    });
    closeMinute();
    if (!count) throw new Error('archive had no trades inside the day');
    const barRows = FP_TFS.flatMap((tf) => [...bars[tf]].map(([ts, b]) => ({ tf, ts, data: encode(b) })));
    for (let i = 0; i < Math.max(minuteRows.length, barRows.length); i += 240) {
      await db.writeFootprint(st.id, minuteRows.slice(i, i + 240), barRows.slice(i, i + 240));
    }
    await db.markFpDay(st.id, day);
    st.imbalance.clear();
    console.log(`[footprint] ${st.id} ${day}: ${count} trades from the archive`);
  }

  // Newest missing days first; a day not published yet is retried later.
  let importing = false;
  async function importMissing(days) {
    if (importing) return;
    importing = true;
    try {
      for (let d = 1; d <= days; d++) {
        const day = utcDay(Date.now() - d * DAY);
        for (const st of states.values()) {
          if (await db.fpDayImported(st.id, day)) continue;
          try { await importDay(st, day); } catch (err) {
            if (!(err instanceof ArchiveMissing)) console.error(`[footprint] ${st.id} ${day}: archive import failed:`, err.message);
          }
        }
      }
    } finally {
      importing = false;
    }
  }

  // Imbalance Levels candidates of the bars in [from, to): the per-tick footprint summed over each bar's
  // minutes, `ticks` ticks per level. Final bars are cached per setting (an archive import clears the cache).
  async function imbalance(st, tf, from, to, p) {
    const ms = FP_TF_MS[tf];
    const key = `${tf}|${p.ticks}|${p.ratio}|${p.range}|${p.volume}|${p.ignoreZero}`;
    if (!st.imbalance.has(key)) {
      if (st.imbalance.size >= 8) st.imbalance.clear();
      st.imbalance.set(key, new Map());
    }
    const cache = st.imbalance.get(key);
    const first = floorTo(from, ms);
    let start = first;
    while (start < to && cache.has(start)) start += ms;

    const fresh = new Map(); // bar ts -> zones computed by this call
    const priceOf = (level) => Number((level * p.ticks * st.tick).toPrecision(12));
    let bar = null;
    let levels = null; // level -> [buy, sell]
    const finish = () => {
      if (bar == null) return;
      const rows = [...levels].sort((a, b) => a[0] - b[0]).map(([l, [b, s]]) => [priceOf(l), b, s]);
      fresh.set(bar, detect(rows, p));
    };
    const add = (ts, entries) => {
      const b = floorTo(ts, ms);
      if (cache.has(b)) return;
      if (b !== bar) { finish(); bar = b; levels = new Map(); }
      for (const [tick, buy, sell] of entries) {
        const level = Math.floor(tick / p.ticks);
        const v = levels.get(level);
        if (v) { v[0] += buy; v[1] += sell; } else levels.set(level, [buy, sell]);
      }
    };
    let lastWritten = -Infinity;
    for (let a = start; a < to; a += IMBALANCE_CHUNK_MS) {
      for (const r of await db.fpMinutes(st.id, a, Math.min(to, a + IMBALANCE_CHUNK_MS))) {
        lastWritten = r.ts;
        add(r.ts, decode(r.data));
      }
    }
    // Minutes still in memory (the forming bar). One being written right now can already be in the DB.
    for (const [ts, book] of [...st.minutes].sort((a, b) => a[0] - b[0])) {
      if (ts >= start && ts < to && ts > lastWritten) add(ts, book.rows());
    }
    finish();

    const out = [];
    for (let t = first; t < to; t += ms) {
      const zones = fresh.get(t) ?? cache.get(t);
      if (t >= start && !cache.has(t) && t + ms + IMBALANCE_FINAL_MS < Date.now()) cache.set(t, zones ?? []);
      if (zones?.length) out.push({ t, zones });
    }
    return out;
  }

  // Id of the first aggregate trade of the UTC day starting at `day` (null if none in its first hour).
  async function firstIdOfDay(id, day) {
    const [t] = await fetchAggTrades(id, { startTime: day, endTime: day + 3600e3 - 1, limit: 1 });
    return t?.id ?? null;
  }

  // Load the step, the resume id, and the open bars that were built from already-written minutes.
  // Today is rebuilt from REST when its stored minutes are not complete (a new symbol, a stop since before
  // midnight UTC, or a hole a repair did not fill): repair starts at the day's first trade, and today's stored
  // buckets are rewritten as it goes, not merged. Earlier days come from the archive.
  async function init(id) {
    const info = getSymbol(id);
    if (!info) { console.error(`[footprint] unknown symbol ${id}, not recorded`); return; }
    let row = await db.getFpSymbol(id);
    if (!row) {
      const [last] = (await fetchKlines(id, '1m', { limit: 1 })).slice(-1);
      const tick = Number(info.tickSize);
      row = await db.insertFpSymbol(id, tick, chooseStep(last.close, tick));
    }
    const today = floorTo(Date.now(), DAY);
    let lastId = await db.fpLastId(id);
    const firstId = await firstIdOfDay(id, today).catch((err) => {
      console.error(`[footprint] ${id}: first trade of today unknown, resuming after the last stored one:`, err.message);
      return null;
    });
    const stored = await db.fpMinuteIds(id, today);
    const rebuild = firstId != null && !dayComplete(firstId, stored);
    if (rebuild) {
      lastId = firstId - 1;
      console.log(`[footprint] ${id}: today is incomplete, rebuilding it from REST`);
    }
    // lastTime: no trade before it is missing, so a hole found by the first live trade starts there
    const st = {
      id, tick: row.tick, step: row.step, minutes: new Map(), bars: Object.fromEntries(FP_TFS.map((tf) => [tf, new Map()])),
      lastId, lastTime: rebuild ? today : (stored.at(-1)?.ts ?? 0), holes: [], repairing: false, flushing: false, dirty: new Set(),
      imbalance: new Map(), // "tf|settings" -> Map<bar ts, zones> of final bars
    };
    for (const tf of FP_TFS.slice(1)) {
      const latest = await db.fpLatestBar(id, tf);
      for (const r of await db.fpBarsSince(id, '1m', latest == null ? 0 : latest + FP_TF_MS[tf])) {
        if (rebuild && r.ts >= today) break;
        const ts = floorTo(r.ts, FP_TF_MS[tf]);
        let bb = st.bars[tf].get(ts);
        if (!bb) st.bars[tf].set(ts, (bb = new Book()));
        bb.merge(decode(r.data));
      }
    }
    states.set(id, st);
  }

  return {
    symbols: () => [...states.keys()],
    recorded: (id) => states.has(id),
    onTrade,

    async start() {
      for (const id of symbols) await init(id).catch((err) => console.error(`[footprint] ${id}: init failed:`, err.message));
      console.log(`[footprint] recording ${states.size} symbols, backfill ${backfillDays} days`);
      setInterval(() => { for (const st of states.values()) flush(st); }, FLUSH_MS);
      setInterval(() => importMissing(1), 3600e3); // yesterday's archive lands the next morning (UTC)
      setInterval(() => db.deleteOldFootprint(Date.now() - retentionDays * DAY, Date.now() - BAR_RETENTION_DAYS * DAY)
        .catch((err) => console.error('[footprint] retention failed:', err.message)), 3600e3);
      importMissing(backfillDays);
    },

    // Bars older than `before` (stored plus open ones in memory), oldest first.
    async query(id, tf, before, limit) {
      const st = states.get(id);
      if (!st || !FP_TF_MS[tf]) return { recorded: false };
      const byTs = new Map((await db.fpBarsBefore(id, tf, before, limit)).map((r) => [r.ts, decode(r.data)]));
      for (const [ts, book] of st.bars[tf]) if (ts < before) byTs.set(ts, book.rows());
      const bars = [...byTs].sort((a, b) => a[0] - b[0]).slice(-limit).map(([ts, rows]) => dense(ts, rows));
      return { recorded: true, symbol: id, tf, step: st.step, coverageFrom: await db.fpCoverageFrom(id, tf), bars };
    },

    // Imbalance Levels candidate zones per bar in [from, to) (close filter and touch rule: public/imbalance.js).
    // ticks 0 = AUTO: the footprint chart's row (BTC: 5 USD = 50 ticks). One exchange tick per level, as in
    // ATAS, flags a hundred tiny zones per bar on symbols with very small ticks.
    async imbalance(id, tf, from, to, settings) {
      const st = states.get(id);
      if (!st || !FP_TF_MS[tf]) return { recorded: false };
      const p = { ...settings, ticks: settings.ticks || Math.max(1, Math.round(st.step / st.tick)) };
      return { recorded: true, symbol: id, tf, ticks: p.ticks, bars: await imbalance(st, tf, from, to, p) };
    },

    // Time ranges [from, to] overlapping [from, to) where recorded trades are missing: holes between stored
    // minutes (until the daily archive replaces the day) and holes being repaired, from the repair point on.
    async gaps(id, from, to) {
      const st = states.get(id);
      if (!st) return { recorded: false };
      const out = minuteGaps(await db.fpMinuteIds(id, from, to));
      for (const h of st.holes) out.push([floorTo(h.time, 60e3), floorTo(h.end, 60e3) + 60e3]);
      return { recorded: true, symbol: id, gaps: out.filter(([a, b]) => a < to && b > from) };
    },

    // The open bar if trades changed it since the last call (for the live push), else null.
    takeChanged(id, tf) {
      const st = states.get(id);
      if (!st?.dirty.delete(tf) || !st.bars[tf].size) return null;
      const ts = Math.max(...st.bars[tf].keys());
      return dense(ts, st.bars[tf].get(ts).rows());
    },
  };
}
