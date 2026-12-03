// Market data source: Binance public market-data endpoints (no API key), spot and USDⓈ-M perpetual futures.
// Inside this app a perpetual carries TradingView's ".P" suffix (BTCUSDT.P); Binance itself sees BTCUSDT.
import WebSocket from 'ws';

const MARKETS = {
  spot: {
    rest: process.env.BINANCE_REST_URL || 'https://data-api.binance.vision',
    ws: process.env.BINANCE_WS_URL || 'wss://data-stream.binance.vision',
    api: '/api/v3',
    suffix: '',
  },
  perp: {
    rest: process.env.BINANCE_FUTURES_REST_URL || 'https://fapi.binance.com',
    // Kline and ticker streams live under /market; the bare host accepts subscriptions but sends no data.
    ws: process.env.BINANCE_FUTURES_WS_URL || 'wss://fstream.binance.com/market',
    api: '/fapi/v1',
    suffix: '.P',
  },
};

export const MAX_KLINES = 1000;          // page size used for /klines (spot max 1000, futures 1500)
const MAX_DYNAMIC_STREAMS = 900;         // Binance allows 1024 streams per connection
const CONTROL_INTERVAL_MS = 500;         // Binance allows 5 (spot) / 10 (futures) client messages per second
// A connection can die without closing (laptop sleep, network change) and then just goes quiet. Streams send
// every second or so (Binance also pings spot every 20 s), so this much silence means drop it and reconnect;
// a stream that is merely quiet only costs a reconnect.
const STALE_MS = 60_000;

export const marketOf = (id) => (id.endsWith('.P') ? 'perp' : 'spot');
const wireSymbol = (id) => (id.endsWith('.P') ? id.slice(0, -2) : id);

// Stream names keep the app symbol (btcusdt.p@kline_1m) so they route to the right connection;
// wireStream() is the name Binance knows.
export const klineStream = (id, tf) => `${id.toLowerCase()}@kline_${tf}`;
export const tickerStream = (id) => `${id.toLowerCase()}@miniTicker`;
export const tradeStream = (id) => `${id.toLowerCase()}@aggTrade`;
const streamMarket = (name) => (name.includes('.p@') ? 'perp' : 'spot');
const wireStream = (name) => name.replace('.p@', '@');

async function getJson(market, pathname, params = {}) {
  const m = MARKETS[market];
  const url = new URL(m.api + pathname, m.rest);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Binance ${market} ${pathname} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Every symbol of one market currently trading (perp: perpetual contracts only), with its tick size
// (TradingView equivalent: symbol-search universe + resolve_symbol pricescale/minmov).
export async function fetchUniverse(market) {
  const params = market === 'spot' ? { permissions: 'SPOT', showPermissionSets: 'false', symbolStatus: 'TRADING' } : {};
  const { symbols } = await getJson(market, '/exchangeInfo', params);
  return symbols
    .filter((s) => s.status === 'TRADING' && (market === 'spot' || s.contractType === 'PERPETUAL'))
    .map((s) => ({
      symbol: s.symbol + MARKETS[market].suffix,
      base: s.baseAsset,
      quote: s.quoteAsset,
      tickSize: s.filters.find((f) => f.filterType === 'PRICE_FILTER')?.tickSize ?? '0.01',
    }));
}

// OHLCV page. Without startTime/endTime Binance returns the most recent bars.
// takerBuy: base volume bought by takers (aggressive buyers); the rest of `volume` was sold by takers.
export async function fetchKlines(id, tf, { startTime, endTime, limit = MAX_KLINES } = {}) {
  const rows = await getJson(marketOf(id), '/klines', { symbol: wireSymbol(id), interval: tf, startTime, endTime, limit });
  return rows.map((k) => ({
    time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], takerBuy: +k[9],
  }));
}

// Aggregate trades from `fromId` (inclusive), oldest first. Request weight: spot 4, perp 20.
// isSell = buyer is maker, i.e. the taker sold.
export async function fetchAggTrades(id, { fromId, startTime, endTime, limit = 1000 }) {
  const rows = await getJson(marketOf(id), '/aggTrades', { symbol: wireSymbol(id), fromId, startTime, endTime, limit });
  return rows.map((t) => ({ id: t.a, price: +t.p, qty: +t.q, time: t.T, isSell: t.m }));
}

// 24h statistics for every symbol of one market in one call (screener source).
export async function fetchTickers(market) {
  const rows = await getJson(market, '/ticker/24hr', market === 'spot' ? { type: 'MINI' } : {});
  return rows.map((t) => ({
    symbol: t.symbol + MARKETS[market].suffix, open: +t.openPrice, high: +t.highPrice, low: +t.lowPrice,
    price: +t.lastPrice, quoteVolume: +t.quoteVolume, trades: t.count, closeTime: t.closeTime,
  }));
}

// One combined connection per market: fixed base streams in the URL plus reference-counted streams added and
// removed at runtime (TradingView equivalent: quote_add_symbols / quote_remove_symbols on one socket).
// onOpen(market) fires on every (re)connect so callers can fill gaps.
export function createStream(baseStreams, handlers) {
  const conns = {};
  for (const market of Object.keys(MARKETS)) {
    conns[market] = createConnection(market, baseStreams.filter((s) => streamMarket(s) === market), handlers);
  }
  const of = (name) => conns[streamMarket(name)];
  return {
    start: () => Object.values(conns).forEach((c) => c.start()),
    // Returns false when the connection is full; the caller must then not call release().
    acquire: (name) => of(name).acquire(name),
    release: (name) => of(name).release(name),
  };
}

function createConnection(market, baseStreams, { onOpen, onKline, onTicker, onTrade }) {
  const { ws: wsUrl, suffix } = MARKETS[market];
  const base = new Set(baseStreams);
  const refs = new Map(); // dynamic stream -> reference count
  const toSub = new Set();
  const toUnsub = new Set();
  let ws = null;
  let attempt = 0;
  let nextId = 1;
  let heard = 0; // last open, message or ping

  const connect = () => {
    const streams = [...base].map(wireStream).join('/');
    ws = new WebSocket(`${wsUrl}/stream${streams ? `?streams=${streams}` : ''}`);
    ws.on('ping', () => { heard = Date.now(); });
    ws.on('open', () => {
      heard = Date.now();
      attempt = 0;
      toUnsub.clear();
      for (const s of refs.keys()) toSub.add(s); // a fresh connection only has the base streams
      console.log(`[binance ${market}] stream open (${base.size} base + ${refs.size} dynamic streams)`);
      onOpen(market);
    });
    ws.on('message', (raw) => {
      heard = Date.now();
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.error) { console.error(`[binance ${market}] stream request failed:`, JSON.stringify(m.error)); return; }
      const d = m.data;
      if (d?.e === 'kline') {
        const k = d.k;
        onKline(d.s + suffix, k.i, {
          time: k.t, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v, takerBuy: +k.V,
        });
      } else if (d?.e === '24hrMiniTicker') {
        onTicker({ symbol: d.s + suffix, price: +d.c, open: +d.o, high: +d.h, low: +d.l, quoteVolume: +d.q, time: d.E });
      } else if (d?.e === 'aggTrade') {
        onTrade(d.s + suffix, { id: d.a, price: +d.p, qty: +d.q, time: d.T, isSell: d.m });
      }
    });
    ws.on('error', (err) => console.error(`[binance ${market}] stream error:`, err.message));
    ws.on('close', () => {
      const delay = Math.min(30_000, 1000 * 2 ** attempt++);
      console.warn(`[binance ${market}] stream closed, reconnecting in ${delay} ms`);
      setTimeout(connect, delay);
    });
  };

  // Silent too long: drop the connection; 'close' reconnects, and the callers fill the gap (onOpen, trade ids).
  setInterval(() => {
    if (ws?.readyState !== WebSocket.OPEN || !(base.size + refs.size) || Date.now() - heard < STALE_MS) return;
    console.warn(`[binance ${market}] stream silent for ${Math.round((Date.now() - heard) / 1000)} s, reconnecting`);
    ws.terminate();
  }, STALE_MS / 6);

  // Batch subscription changes so bursts of client activity stay under Binance's message limit.
  setInterval(() => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (!toSub.size && !toUnsub.size) return;
    if (toSub.size) ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: [...toSub].map(wireStream), id: nextId++ }));
    if (toUnsub.size) ws.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: [...toUnsub].map(wireStream), id: nextId++ }));
    console.log(`[binance ${market}] +${toSub.size} -${toUnsub.size} streams (dynamic now ${refs.size})`);
    toSub.clear();
    toUnsub.clear();
  }, CONTROL_INTERVAL_MS);

  return {
    // A market without base streams connects on its first acquire().
    start() { if (base.size && !ws) connect(); },
    acquire(stream) {
      if (base.has(stream)) return true;
      const n = refs.get(stream) ?? 0;
      if (n === 0) {
        if (refs.size >= MAX_DYNAMIC_STREAMS) return false;
        if (!toUnsub.delete(stream)) toSub.add(stream);
      }
      refs.set(stream, n + 1);
      if (!ws) connect();
      return true;
    },
    release(stream) {
      if (base.has(stream) || !refs.has(stream)) return;
      const n = refs.get(stream) - 1;
      if (n > 0) { refs.set(stream, n); return; }
      refs.delete(stream);
      if (!toSub.delete(stream)) toUnsub.add(stream);
    },
  };
}
