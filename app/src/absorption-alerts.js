// Absorption alerts on heavy absorption (HA marker of public/orderflow.js absorption()) in closed bars of one symbol
// and timeframe. Two modes, either or both:
// - heavy: every HA;
// - zone: an HA whose bar reaches a zone of the zone timeframe on the side the absorbed takers pushed into:
//   buyers absorbed (bearish HA) at a sell imbalance zone or HVN above the close, sellers absorbed (bullish HA) at a
//   buy imbalance zone or HVN below it. Imbalance zones need the recorded footprint; other symbols use HVN only.
// One message per bar; with both modes on, an HA at a zone says which zone. Each alert keeps the indicator settings
// it was created with. A bar is checked shortly after it closes. Delivery: Web Push + Telegram, as for price alerts.
import * as db from './db.js';
import { HttpError, readJson, sendJson } from './http-util.js';
import { imbalanceSettings } from './footprint.js';
import { levels } from '../public/imbalance.js';
import { absorption, hvnProfile, printTf, INPUTS, TF_MS } from '../public/orderflow.js';
import { fmtPrice } from '../public/lib.js';

const CHECK_MS = 5_000;
const SETTLE_MS = 10_000; // a closed bar's last kline update reaches the database within about a second
const RETRY_MS = 60_000;
const BARS = 500; // the chart's first page
const PRINT_BARS = 300; // HVN profiles come from prints over the last 300 zone bars, at most 40k, as on the chart
const PRINT_MAX = 40_000;
const MAX_ALERTS = 20;

// Owner input clamped to the indicator's bounds; a missing or wrong-typed value takes the default.
function clean(inputs, raw = {}) {
  return Object.fromEntries(inputs.map((i) => {
    const v = raw?.[i.key];
    if (i.bool) return [i.key, typeof v === 'boolean' ? v : i.def];
    if (i.options) return [i.key, i.options.includes(v) ? v : i.def];
    if (typeof v !== 'number' || !Number.isFinite(v)) return [i.key, i.def];
    return [i.key, Math.min(i.max ?? Infinity, Math.max(i.min ?? 0, i.int ? Math.round(v) : v))];
  }));
}

export function absorptionAlertSettings(raw = {}) {
  return {
    heavy: raw.heavy === true,
    zone: raw.zone === true,
    zoneTf: TF_MS[raw.zoneTf] ? raw.zoneTf : null,
    absorption: clean(INPUTS.absorption, raw.absorption),
    imbalance: imbalanceSettings(raw.imbalance),
    hvn: clean(INPUTS.hvn, raw.hvn),
  };
}

// Zones of the zone timeframe with the span they were open, [from, until): from the moment they exist (the bar that
// made an imbalance zone closed; an HVN period ended) until the zone bar that touched them closed.
export function imbalanceZones(zbars, ztf, zonesAt) {
  const ms = TF_MS[ztf];
  return levels(zbars, zonesAt).map((z) => ({
    kind: 'IMBALANCE', side: z.side, top: z.top, bottom: z.bottom,
    from: zbars[z.i].time + ms, until: z.end == null ? Infinity : zbars[z.end].time + ms,
  }));
}

export function hvnZones(zbars, ztf, s, prints) {
  const ms = TF_MS[ztf];
  return hvnProfile(zbars, ztf, s, prints).filter((d) => d.born != null).map((b) => ({
    kind: 'HVN', side: null, top: b.top, bottom: b.bot,
    from: zbars[b.born].time, until: b.i2 == null ? Infinity : zbars[b.i2].time + ms,
  }));
}

// The zone a heavy absorption bar meets: open when the bar opened, within the bar's range, and on the side the
// absorbed takers pushed into. up = bullish (sellers absorbed): a buy zone or HVN with its middle under the close;
// bearish: a sell zone or HVN with its middle over the close.
export function zoneHit(bar, up, zones) {
  return zones.find((z) => {
    const mid = (z.top + z.bottom) / 2;
    return z.from <= bar.time && bar.time < z.until && bar.low <= z.top && bar.high >= z.bottom
      && (up ? z.side !== 'sell' && mid < bar.close : z.side !== 'buy' && mid > bar.close);
  });
}

export function createAbsorptionAlerts({ candles, footprint, owner, notify, isSymbol, getSymbol, tfs }) {
  const watches = new Map(); // alert id -> { row, last: time of the newest bar checked, due, busy }

  // HVN builds a period's profile from its 1m prints (5m on 1D) where they cover it, like the chart.
  async function loadPrints(symbol, ztf, zbars) {
    const target = Math.max(zbars[0].time, zbars.at(-1).time - PRINT_BARS * TF_MS[ztf]);
    let out = [];
    while (!(out[0]?.time <= target) && out.length < PRINT_MAX) {
      const rows = await candles.history(symbol, printTf(ztf), out[0]?.time ?? Date.now() + 1, 1000);
      if (!rows.length) break;
      out = rows.concat(out);
    }
    return out;
  }

  async function zonesOf(symbol, s) {
    const zbars = await candles.history(symbol, s.zoneTf, Date.now() + 1, BARS);
    if (zbars.length < 2) return [];
    const zones = hvnZones(zbars, s.zoneTf, s.hvn, await loadPrints(symbol, s.zoneTf, zbars));
    if (footprint.recorded(symbol)) {
      const r = await footprint.imbalance(symbol, s.zoneTf, zbars[0].time, zbars.at(-1).time, s.imbalance);
      const byTime = new Map((r.bars ?? []).map((b) => [b.t, b.zones]));
      zones.push(...imbalanceZones(zbars, s.zoneTf, (t) => byTime.get(t)));
    }
    return zones;
  }

  // Bars closed since the last check; the first check only notes where to start.
  async function check(w) {
    const { symbol, tf, settings: s } = w.row;
    const now = Date.now() - SETTLE_MS;
    const bars = await candles.history(symbol, tf, Date.now() + 1, BARS);
    const last = bars.findLast((b) => b.time + TF_MS[tf] <= now)?.time;
    if (last == null) return;
    const since = w.last;
    w.last = last;
    if (since == null) return;
    // HA = heavy: volume >= heavyMult x average (orderflow.js marks it with that text)
    const heavy = absorption(bars, tf, s.absorption, now).filter((m) => m.text === 'HA' && bars[m.i].time > since);
    if (!heavy.length) return;
    const zones = s.zone ? await zonesOf(symbol, s) : [];
    for (const m of heavy) {
      const zone = zoneHit(bars[m.i], m.up, zones);
      if ((zone || s.heavy) && watches.get(w.row.id) === w) fire(w.row, bars[m.i], m.up, zone);
    }
  }

  function fire(row, bar, up, zone) {
    const price = (v) => fmtPrice(getSymbol(row.symbol)?.tickSize ?? '0.01', v);
    const where = !zone ? ''
      : ` di ${zone.kind === 'HVN' ? 'HVN' : `Imbalance ${zone.side === 'buy' ? 'Support' : 'Resistance'}`}`
        + ` ${row.settings.zoneTf.toUpperCase()} ${price(zone.bottom)}–${price(zone.top)}`;
    const title = `${row.symbol} ${row.tf.toUpperCase()}: HEAVY absorption ${up ? 'bullish (seller diserap)' : 'bearish (buyer diserap)'}${where}`;
    const body = `Close ${price(bar.close)} · bar ${new Date(bar.time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    console.log(`[absorption] ${title}`);
    notify({ title, body, url: `/?symbol=${row.symbol}&tf=${row.tf}`, tag: `abs-${row.id}-${bar.time}` })
      .catch((err) => console.error('[absorption] notify failed:', err.message));
  }

  // Each alert is checked once its next bar has closed and settled.
  function tick() {
    for (const w of watches.values()) {
      if (w.busy || Date.now() < w.due) continue;
      w.busy = true;
      const ms = TF_MS[w.row.tf];
      check(w)
        .then(() => { w.due = Math.floor((Date.now() - SETTLE_MS) / ms) * ms + ms + SETTLE_MS; })
        .catch((err) => {
          w.due = Date.now() + RETRY_MS;
          console.error(`[absorption] ${w.row.symbol} ${w.row.tf}: check failed:`, err.message);
        })
        .finally(() => { w.busy = false; });
    }
  }

  const watch = (row) => {
    const w = { row, last: null, due: 0, busy: false };
    watches.set(row.id, w);
    return w;
  };

  return {
    async load() {
      for (const row of await db.listAbsorptionAlerts()) watch(row);
      if (watches.size) console.log(`[absorption] ${watches.size} alerts`);
      setInterval(tick, CHECK_MS);
      tick();
    },

    // GET /api/absorption-alerts, POST /api/absorption-alerts {symbol, tf, heavy, zone, zoneTf, absorption,
    // imbalance, hvn}, DELETE /api/absorption-alerts/:id
    async handle(req, res, pathname) {
      owner.require(req);

      if (pathname === '/api/absorption-alerts' && req.method === 'GET') {
        return sendJson(res, 200, [...watches.values()].map((w) => w.row));
      }

      if (pathname === '/api/absorption-alerts' && req.method === 'POST') {
        const body = await readJson(req);
        if (!isSymbol(body.symbol)) throw new HttpError(400, 'unknown symbol');
        if (!tfs.includes(body.tf)) throw new HttpError(400, 'unknown tf');
        const settings = absorptionAlertSettings(body);
        if (!settings.heavy && !settings.zone) throw new HttpError(400, 'pick a mode: heavy, zone or both');
        if (settings.zone && !tfs.includes(settings.zoneTf)) throw new HttpError(400, 'unknown zone tf');
        const same = [...watches.values()].find((w) => w.row.symbol === body.symbol && w.row.tf === body.tf);
        if (!same && watches.size >= MAX_ALERTS) throw new HttpError(409, 'too many absorption alerts');
        const row = await db.upsertAbsorptionAlert(body.symbol, body.tf, settings);
        const w = watches.get(row.id) ?? watch(row);
        w.row = row;
        tick();
        return sendJson(res, 201, row);
      }

      const id = pathname.match(/^\/api\/absorption-alerts\/(\d+)$/)?.[1];
      if (id && req.method === 'DELETE') {
        const row = await db.deleteAbsorptionAlert(id);
        if (!row) throw new HttpError(404, 'not found');
        watches.delete(row.id);
        return sendJson(res, 200, row);
      }
      throw new HttpError(405, 'method not allowed');
    },
  };
}
