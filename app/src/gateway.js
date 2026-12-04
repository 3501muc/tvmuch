// Browser WebSocket. Clients declare what they watch; the gateway keeps one Binance stream
// reference per watched key and fans updates out only to interested clients.
//
// Client -> server: {op:"sub"|"unsub", symbol, tf}   chart bars
//                   {op:"sub"|"unsub", symbol, tf, kind:"footprint"}  open footprint bar of a recorded symbol
//                   {op:"sub"|"unsub", symbol, kind:"depth"}  bucketed order book of a recorded symbol (src/depth.js)
//                   {op:"quotes", symbols:[...]}      replaces the client's quote list
// Server -> client: {type:"bar", symbol, tf, bar}, {type:"footprint", symbol, tf, bar}, {type:"quote", data},
//                   {type:"quotes", data:[...]}, {type:"depth", data} (on subscribe, then once a second)
import { WebSocketServer } from 'ws';
import { klineStream, tickerStream } from './binance.js';

const MAX_CHARTS_PER_CLIENT = 8;
const MAX_QUOTES_PER_CLIENT = 100;
const SNAPSHOT_MAX_AGE_MS = 10_000;
const MAX_BUFFERED_BYTES = 1_000_000; // skip updates for clients that cannot keep up

export function createGateway(server, { stream, isValidPair, isSymbol, quotes, isFootprint, isDepth, depthBook }) {
  // Footprint bars are large and repetitive JSON; per-message deflate shrinks them ~10x.
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024, perMessageDeflate: { threshold: 1024 } });
  const chartSubs = new Map(); // "SYMBOL|tf" -> Set<WebSocket>
  const fpSubs = new Map();    // "SYMBOL|tf" -> Set<WebSocket> (recorded symbols only; no Binance stream to hold)
  const quoteSubs = new Map(); // SYMBOL -> Set<WebSocket>
  const depthSubs = new Map(); // SYMBOL -> Set<WebSocket> (recorded symbols only; the recorder holds its own stream)
  const held = new Set();      // Binance streams this gateway holds a reference on

  const send = (ws, msg) => {
    if (ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) ws.send(msg);
  };
  const fanout = (clients, payload) => {
    if (!clients?.size) return;
    const msg = JSON.stringify(payload);
    for (const ws of clients) send(ws, msg);
  };

  function join(map, key, ws, streamName) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
      if (stream.acquire(streamName)) held.add(streamName);
    }
    set.add(ws);
  }

  function leave(map, key, ws, streamName) {
    const set = map.get(key);
    if (!set?.delete(ws) || set.size) return;
    map.delete(key);
    if (held.delete(streamName)) stream.release(streamName);
  }

  wss.on('connection', (ws) => {
    const charts = new Set(); // "SYMBOL|tf"
    const watched = new Set(); // SYMBOL
    const footprints = new Set(); // "SYMBOL|tf"
    const depths = new Set(); // SYMBOL

    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }

      if ((m?.op === 'sub' || m?.op === 'unsub') && m.kind === 'footprint') {
        if (!isFootprint(m.symbol, m.tf)) return;
        const key = `${m.symbol}|${m.tf}`;
        if (m.op === 'sub' && !footprints.has(key) && footprints.size < MAX_CHARTS_PER_CLIENT) {
          footprints.add(key);
          if (!fpSubs.has(key)) fpSubs.set(key, new Set());
          fpSubs.get(key).add(ws);
        } else if (m.op === 'unsub' && footprints.delete(key)) {
          fpSubs.get(key)?.delete(ws);
          if (!fpSubs.get(key)?.size) fpSubs.delete(key);
        }
        return;
      }

      if ((m?.op === 'sub' || m?.op === 'unsub') && m.kind === 'depth') {
        if (!isDepth(m.symbol)) return;
        if (m.op === 'sub' && !depths.has(m.symbol) && depths.size < MAX_CHARTS_PER_CLIENT) {
          depths.add(m.symbol);
          if (!depthSubs.has(m.symbol)) depthSubs.set(m.symbol, new Set());
          depthSubs.get(m.symbol).add(ws);
          const book = depthBook(m.symbol); // null until the first sync
          if (book) send(ws, JSON.stringify({ type: 'depth', data: book }));
        } else if (m.op === 'unsub' && depths.delete(m.symbol)) {
          depthSubs.get(m.symbol)?.delete(ws);
          if (!depthSubs.get(m.symbol)?.size) depthSubs.delete(m.symbol);
        }
        return;
      }

      if (m?.op === 'sub' || m?.op === 'unsub') {
        if (!isValidPair(m.symbol, m.tf)) return;
        const key = `${m.symbol}|${m.tf}`;
        const name = klineStream(m.symbol, m.tf);
        if (m.op === 'sub' && !charts.has(key) && charts.size < MAX_CHARTS_PER_CLIENT) {
          charts.add(key);
          join(chartSubs, key, ws, name);
        } else if (m.op === 'unsub' && charts.delete(key)) {
          leave(chartSubs, key, ws, name);
        }
        return;
      }

      if (m?.op === 'quotes' && Array.isArray(m.symbols)) {
        const next = new Set(m.symbols.slice(0, MAX_QUOTES_PER_CLIENT).filter((s) => isSymbol(s)));
        for (const sym of watched) {
          if (next.has(sym)) continue;
          watched.delete(sym);
          leave(quoteSubs, sym, ws, tickerStream(sym));
        }
        const snapshot = [];
        for (const sym of next) {
          if (watched.has(sym)) continue;
          watched.add(sym);
          join(quoteSubs, sym, ws, tickerStream(sym));
          const q = quotes.get(sym);
          if (q && Date.now() - q.time < SNAPSHOT_MAX_AGE_MS) snapshot.push(q);
        }
        if (snapshot.length) send(ws, JSON.stringify({ type: 'quotes', data: snapshot }));
      }
    });

    ws.on('close', () => {
      for (const key of charts) {
        const [symbol, tf] = key.split('|');
        leave(chartSubs, key, ws, klineStream(symbol, tf));
      }
      for (const sym of watched) leave(quoteSubs, sym, ws, tickerStream(sym));
      for (const key of footprints) {
        fpSubs.get(key)?.delete(ws);
        if (!fpSubs.get(key)?.size) fpSubs.delete(key);
      }
      for (const sym of depths) {
        depthSubs.get(sym)?.delete(ws);
        if (!depthSubs.get(sym)?.size) depthSubs.delete(sym);
      }
    });
  });

  return {
    bar: (symbol, tf, bar) => fanout(chartSubs.get(`${symbol}|${tf}`), { type: 'bar', symbol, tf, bar }),
    footprintKeys: () => [...fpSubs.keys()],
    footprint: (symbol, tf, bar) => fanout(fpSubs.get(`${symbol}|${tf}`), { type: 'footprint', symbol, tf, bar }),
    quote: (q) => fanout(quoteSubs.get(q.symbol), { type: 'quote', data: q }),
    depthSymbols: () => [...depthSubs.keys()],
    depth: (symbol, data) => fanout(depthSubs.get(symbol), { type: 'depth', data }),
  };
}
