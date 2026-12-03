// Imbalance Levels touch alerts (the Pine/DLL alert "Imbalance Support touched at ..."). Each alert watches one
// recorded symbol and timeframe with the indicator settings it was created with. Open zones are rebuilt from the
// recorded footprint and the chart bars every minute; live quotes check them in between, so a touch is reported
// within about a second. Delivery: Web Push + Telegram, as for price alerts.
import * as db from './db.js';
import { tickerStream } from './binance.js';
import { HttpError, readJson, sendJson } from './http-util.js';
import { imbalanceSettings } from './footprint.js';
import { levels, fmtRatio, fmtVolume } from '../public/imbalance.js';

const REFRESH_MS = 60_000;
const BARS = 300; // chart bars scanned for zones that are still open
const MAX_ALERTS = 20;

export function createImbalanceAlerts({ stream, candles, footprint, owner, notify, tfs }) {
  const watches = new Map(); // alert id -> { row, open: zones not touched yet, notified: Set<zone key> }
  const zoneKey = (z) => `${z.t}|${z.side}|${z.top}|${z.bottom}`;

  function watch(row) {
    if (![...watches.values()].some((w) => w.row.symbol === row.symbol)) stream.acquire(tickerStream(row.symbol));
    const w = { row, open: [], notified: new Set() };
    watches.set(row.id, w);
    return w;
  }

  function unwatch(row) {
    if (!watches.delete(row.id)) return;
    if (![...watches.values()].some((w) => w.row.symbol === row.symbol)) stream.release(tickerStream(row.symbol));
  }

  // Zones of closed bars that no later bar (the forming one included) has reached yet.
  async function refresh(w) {
    const { symbol, tf } = w.row;
    const bars = await candles.history(symbol, tf, Date.now() + 1, BARS);
    if (bars.length < 2) return;
    const r = await footprint.imbalance(symbol, tf, bars[0].time, bars.at(-1).time, imbalanceSettings(w.row.settings));
    const byTime = new Map((r.bars ?? []).map((b) => [b.t, b.zones]));
    const zones = levels(bars, (t) => byTime.get(t)).map((z) => ({ ...z, t: bars[z.i].time }));
    const current = new Set(zones.map(zoneKey));
    for (const k of w.notified) if (!current.has(k)) w.notified.delete(k);
    w.open = zones.filter((z) => z.end == null && !w.notified.has(zoneKey(z)));
  }

  async function refreshAll() {
    for (const w of watches.values()) {
      await refresh(w).catch((err) => console.error(`[imbalance] ${w.row.symbol} ${w.row.tf}: refresh failed:`, err.message));
    }
  }

  function fire(row, z, price) {
    const support = z.side === 'buy';
    const title = `${row.symbol} ${row.tf.toUpperCase()}: Imbalance ${support ? 'Support' : 'Resistance'} touched at ${support ? z.top : z.bottom}`;
    const body = `${fmtRatio(z.ratio)} | Vol ${fmtVolume(z.volume)} · harga ${price}`;
    console.log(`[imbalance] ${title}`);
    notify({ title, body, url: `/?symbol=${row.symbol}&tf=${row.tf}`, tag: `imb-${row.id}-${zoneKey(z)}` })
      .catch((err) => console.error('[imbalance] notify failed:', err.message));
  }

  return {
    async load() {
      for (const row of await db.listImbalanceAlerts()) watch(row);
      if (watches.size) console.log(`[imbalance] ${watches.size} touch alerts`);
      await refreshAll();
      setInterval(refreshAll, REFRESH_MS);
    },

    onQuote(q) {
      for (const w of watches.values()) {
        if (w.row.symbol !== q.symbol) continue;
        const touched = w.open.filter((z) => (z.side === 'buy' ? q.price <= z.top : q.price >= z.bottom));
        if (!touched.length) continue;
        w.open = w.open.filter((z) => !touched.includes(z));
        for (const z of touched) {
          w.notified.add(zoneKey(z));
          fire(w.row, z, q.price);
        }
      }
    },

    // GET /api/imbalance-alerts, POST /api/imbalance-alerts {symbol, tf, settings}, DELETE /api/imbalance-alerts/:id
    async handle(req, res, pathname) {
      owner.require(req);

      if (pathname === '/api/imbalance-alerts' && req.method === 'GET') {
        return sendJson(res, 200, [...watches.values()].map((w) => ({ ...w.row, open: w.open.length })));
      }

      if (pathname === '/api/imbalance-alerts' && req.method === 'POST') {
        const body = await readJson(req);
        if (!footprint.recorded(body.symbol)) throw new HttpError(400, 'symbol has no recorded footprint');
        if (!tfs.includes(body.tf)) throw new HttpError(400, 'unknown tf');
        const same = [...watches.values()].find((w) => w.row.symbol === body.symbol && w.row.tf === body.tf);
        if (!same && watches.size >= MAX_ALERTS) throw new HttpError(409, 'too many imbalance alerts');
        const row = await db.upsertImbalanceAlert(body.symbol, body.tf, imbalanceSettings(body.settings));
        const w = watches.get(row.id) ?? watch(row);
        w.row = row;
        await refresh(w).catch((err) => console.error(`[imbalance] ${row.symbol} ${row.tf}: refresh failed:`, err.message));
        return sendJson(res, 201, { ...row, open: w.open.length });
      }

      const id = pathname.match(/^\/api\/imbalance-alerts\/(\d+)$/)?.[1];
      if (id && req.method === 'DELETE') {
        const row = await db.deleteImbalanceAlert(id);
        if (!row) throw new HttpError(404, 'not found');
        unwatch(row);
        return sendJson(res, 200, row);
      }
      throw new HttpError(405, 'method not allowed');
    },
  };
}
