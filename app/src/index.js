// Single process: Binance ingest -> Postgres, HTTP API + static UI, WebSocket fan-out to browsers.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './db.js';
import { createStream, klineStream, tickerStream, tradeStream, marketOf, MAX_KLINES } from './binance.js';
import { createFootprint, imbalanceSettings } from './footprint.js';
import { createDepth } from './depth.js';
import { createImbalanceAlerts } from './imbalance-alerts.js';
import { createAbsorptionAlerts } from './absorption-alerts.js';
import { createDrawingSync } from './drawings.js';
import { loadUniverse, getSymbol, searchSymbols, quoteAssets } from './symbols.js';
import { createCandles } from './candles.js';
import { createGateway } from './gateway.js';
import { createScreener } from './screener.js';
import { createAlerts } from './alerts.js';
import { createPush } from './push.js';
import { HttpError, sendJson, clientIp, createRateLimiter, createOwnerCheck } from './http-util.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const BASE_SYMBOLS = (process.env.SYMBOLS || 'BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,DOGEUSDT,ADAUSDT,LINKUSDT')
  .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const TFS = Object.keys(TF_MS);
const UNIVERSE_REFRESH_MS = 24 * 3600e3;
const IMBALANCE_MAX_BARS = 1000; // per /api/imbalance request

const isSymbol = (symbol) => typeof symbol === 'string' && Boolean(getSymbol(symbol));
const isValidPair = (symbol, tf) => isSymbol(symbol) && TFS.includes(tf);

// ---------------------------------------------------------------- startup data

await db.migrate();
const counts = await loadUniverse();
console.log(`[symbols] ${counts.spot} spot pairs, ${counts.perp} perpetuals`);
const unknown = BASE_SYMBOLS.filter((s) => !isSymbol(s));
if (unknown.length) throw new Error(`SYMBOLS contains unknown or non-trading pairs: ${unknown.join(', ')}`);
setInterval(() => loadUniverse().catch((err) => console.error('[symbols] refresh failed:', err.message)), UNIVERSE_REFRESH_MS);

// ---------------------------------------------------------------- wiring

const quotes = new Map(); // symbol -> latest 24h ticker
const candles = createCandles({ symbols: BASE_SYMBOLS, tfMs: TF_MS });
const screener = createScreener({ getSymbol });
let gateway;
let alerts;
let imbalanceAlerts;

const stream = createStream(
  BASE_SYMBOLS.flatMap((s) => [...TFS.map((tf) => klineStream(s, tf)), tickerStream(s)]),
  {
    onOpen: (market) => { candles.syncAll(Date.now(), BASE_SYMBOLS.filter((s) => marketOf(s) === market)); },
    onKline: (symbol, tf, bar) => {
      candles.onKline(symbol, tf, bar);
      gateway.bar(symbol, tf, bar);
    },
    onTicker: (q) => {
      quotes.set(q.symbol, q);
      gateway.quote(q);
      alerts.onQuote(q);
      imbalanceAlerts?.onQuote(q);
    },
  },
);

const owner = createOwnerCheck(process.env.ADMIN_TOKEN);
const push = await createPush({ owner, subject: process.env.VAPID_SUBJECT || 'mailto:admin@example.com' });
alerts = createAlerts({
  stream,
  getSymbol,
  priceOf: (symbol) => quotes.get(symbol)?.price ?? screener.priceOf(symbol),
  owner,
  push,
  telegram: { token: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID },
});
await alerts.load();
const drawingSync = createDrawingSync({ owner, isSymbol });

// Footprint is recorded for FOOTPRINT_SYMBOLS (empty: the base symbols and their perpetuals; NONE: off).
const FOOTPRINT_SYMBOLS = (process.env.FOOTPRINT_SYMBOLS || BASE_SYMBOLS.flatMap((s) => [s, `${s}.P`]).join(','))
  .split(',').map((s) => s.trim().toUpperCase()).filter((s) => s && isSymbol(s));
const footprint = createFootprint({
  symbols: FOOTPRINT_SYMBOLS,
  getSymbol,
  backfillDays: Number(process.env.FOOTPRINT_BACKFILL_DAYS ?? 14),
  retentionDays: Number(process.env.FOOTPRINT_RETENTION_DAYS ?? 14),
});
await footprint.start();
const tradeStreams = createStream(footprint.symbols().map(tradeStream), { onOpen: () => {}, onTrade: footprint.onTrade });
// Full order book for the DOM, recorded for DEPTH_SYMBOLS (empty: BTCUSDT and BTCUSDT.P; NONE: off).
const DEPTH_SYMBOLS = (process.env.DEPTH_SYMBOLS || 'BTCUSDT,BTCUSDT.P')
  .split(',').map((s) => s.trim().toUpperCase()).filter((s) => s && isSymbol(s));
const depth = createDepth({
  symbols: DEPTH_SYMBOLS,
  getSymbol,
  staleTtl: Number(process.env.DEPTH_STALE_TTL_HOURS ?? 6) * 3600e3,
  retentionDays: Number(process.env.DEPTH_RETENTION_DAYS ?? 14),
});
imbalanceAlerts = createImbalanceAlerts({ stream, candles, footprint, owner, notify: alerts.notify, tfs: TFS });
await imbalanceAlerts.load();
const absorptionAlerts = createAbsorptionAlerts({
  candles, footprint, owner, notify: alerts.notify, isSymbol, getSymbol, tfs: TFS,
});
await absorptionAlerts.load();

// ---------------------------------------------------------------- http

// History may hit Binance (weight 2 per 1000-bar page). The order-flow overlays page up to 40 x 1000
// one-minute bars per chart, so the burst leaves room for the chart's own requests after that.
const historyLimiter = createRateLimiter({ burst: 200, perSecond: 5 });

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const VENDOR = {
  '/vendor/lightweight-charts.js':
    path.join(ROOT, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js'),
};

async function serveStatic(req, res, pathname) {
  const vendor = VENDOR[pathname];
  const file = vendor ?? path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : path.normalize(pathname));
  if (!vendor && !file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'not found');
  let body;
  try { body = await readFile(file); } catch { throw new HttpError(404, 'not found'); }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': vendor ? 'public, max-age=86400' : 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const q = (name) => url.searchParams.get(name);

  if (p === '/api/alerts' || p.startsWith('/api/alerts/')) return alerts.handle(req, res, p);
  if (p === '/api/imbalance-alerts' || p.startsWith('/api/imbalance-alerts/')) return imbalanceAlerts.handle(req, res, p);
  if (p === '/api/absorption-alerts' || p.startsWith('/api/absorption-alerts/')) return absorptionAlerts.handle(req, res, p);
  if (p.startsWith('/api/push/')) return push.handle(req, res, p);
  if (p === '/api/drawings') return drawingSync.handle(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');

  if (p === '/healthz') return sendJson(res, 200, { ok: true });
  if (p === '/api/config') {
    return sendJson(res, 200, {
      symbols: BASE_SYMBOLS.map(getSymbol), tfs: TFS, owner: owner.enabled, footprint: footprint.symbols(),
      depth: depth.symbols(),
    });
  }
  if (p === '/api/depth/heatmap') {
    const symbol = q('symbol');
    const tf = q('tf');
    if (!depth.recorded(symbol) || !TFS.includes(tf)) throw new HttpError(400, 'symbol not recorded or unknown tf');
    if (!historyLimiter(clientIp(req))) throw new HttpError(429, 'too many requests');
    const limit = Math.min(1000, Math.max(1, Number(q('limit')) || 300));
    const settings = {
      filter: ['KOIN', 'USD'].includes(q('filter')) ? q('filter') : 'AUTO',
      minCoin: Math.max(0, Number(q('minCoin')) || 0),
      minUsd: Math.max(0, Number(q('minUsd')) || 0),
    };
    return sendJson(res, 200, await depth.history(symbol, TF_MS[tf], limit, settings));
  }
  if (p === '/api/depth/book') {
    const book = depth.payload(q('symbol'));
    if (!book) throw new HttpError(404, depth.recorded(q('symbol')) ? 'not synced yet' : 'symbol not recorded');
    return sendJson(res, 200, book);
  }
  if (p === '/api/footprint') {
    const symbol = q('symbol');
    const tf = q('tf');
    if (!isValidPair(symbol, tf)) throw new HttpError(400, 'unknown symbol or tf');
    if (!historyLimiter(clientIp(req))) throw new HttpError(429, 'too many requests');
    const before = Number(q('before')) || Date.now() + 1;
    const limit = Math.min(1000, Math.max(1, Number(q('limit')) || 300));
    return sendJson(res, 200, await footprint.query(symbol, tf, before, limit));
  }
  if (p === '/api/footprint/gaps') {
    const symbol = q('symbol');
    if (!isSymbol(symbol)) throw new HttpError(400, 'unknown symbol');
    if (!historyLimiter(clientIp(req))) throw new HttpError(429, 'too many requests');
    const to = Number(q('to')) || Date.now() + 1;
    // minutes are kept FOOTPRINT_RETENTION_DAYS, so even the whole range is a small read (ids only, no data)
    return sendJson(res, 200, await footprint.gaps(symbol, Number(q('from')) || 0, to));
  }
  if (p === '/api/imbalance') {
    const symbol = q('symbol');
    const tf = q('tf');
    if (!isValidPair(symbol, tf)) throw new HttpError(400, 'unknown symbol or tf');
    if (!historyLimiter(clientIp(req))) throw new HttpError(429, 'too many requests');
    const to = Number(q('to')) || Date.now() + 1;
    const from = Math.max(Number(q('from')) || 0, to - IMBALANCE_MAX_BARS * TF_MS[tf]);
    const settings = imbalanceSettings(Object.fromEntries(url.searchParams));
    return sendJson(res, 200, await footprint.imbalance(symbol, tf, from, to, settings));
  }
  if (p === '/api/symbol') {
    const info = getSymbol(q('symbol'));
    if (!info) throw new HttpError(404, 'unknown symbol');
    return sendJson(res, 200, info);
  }
  if (p === '/api/search') return sendJson(res, 200, searchSymbols(q('q') ?? '', screener.volumeOf));
  if (p === '/api/screener') {
    return sendJson(res, 200, { quotes: quoteAssets(), ...screener.query(q('quote') || 'USDT') });
  }
  if (p === '/api/history') {
    const symbol = q('symbol');
    const tf = q('tf');
    if (!isValidPair(symbol, tf)) throw new HttpError(400, 'unknown symbol or tf');
    if (!historyLimiter(clientIp(req))) throw new HttpError(429, 'too many requests');
    const before = Number(q('before')) || Date.now() + 1;
    const limit = Math.min(MAX_KLINES, Math.max(1, Number(q('limit')) || 500));
    return sendJson(res, 200, await candles.history(symbol, tf, before, limit));
  }
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!(err instanceof HttpError)) console.error('[http]', req.method, req.url, err.message);
    if (!res.headersSent) sendJson(res, err.status ?? 502, { error: err.status ? err.message : 'upstream error' });
  });
});

gateway = createGateway(server, {
  stream, isValidPair, isSymbol, quotes, isFootprint: (symbol, tf) => footprint.recorded(symbol) && TFS.includes(tf),
  isDepth: depth.recorded, depthBook: depth.payload,
});

// Open footprint bars go out at most once a second, only when trades changed them.
setInterval(() => {
  for (const key of gateway.footprintKeys()) {
    const [symbol, tf] = key.split('|');
    const bar = footprint.takeChanged(symbol, tf);
    if (bar) gateway.footprint(symbol, tf, bar);
  }
}, 1000);

// The bucketed order book of each watched recorded symbol, once a second.
setInterval(() => {
  for (const symbol of gateway.depthSymbols()) {
    const book = depth.payload(symbol);
    if (book) gateway.depth(symbol, book);
  }
}, 1000);

// ---------------------------------------------------------------- lifecycle

async function shutdown() {
  console.log('[app] shutting down');
  server.close();
  await candles.flush().catch((err) => console.error('[db] final flush failed:', err.message));
  await depth.save().catch((err) => console.error('[depth] final save failed:', err.message));
  await db.closeDb();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, () => console.log(`[http] listening on :${PORT} (base: ${BASE_SYMBOLS.join(', ')})`));
stream.start();
tradeStreams.start();
depth.start();
