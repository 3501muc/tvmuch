// Measures how far from the price Binance's diff depth stream reports changes, versus the REST snapshot span.
// Usage: node scripts/audit/depth-coverage.mjs   (90 s, BTCUSDT perpetual and spot, public market data only)
const run = (name, ws, rest, ms) => new Promise(async (done) => {
  const snap = await (await fetch(rest)).json();
  const bids = snap.bids.map((x) => +x[0]), asks = snap.asks.map((x) => +x[0]);
  const lo = Math.min(...bids), hi = Math.max(...asks), mid = (Math.max(...bids) + Math.min(...asks)) / 2;
  const sock = new WebSocket(ws);
  let events = 0, levels = 0, outside = 0, maxDist = 0;
  const learned = new Map(); // price -> qty for levels beyond the snapshot span
  sock.onmessage = (m) => {
    const e = JSON.parse(m.data); events++;
    for (const [p, q] of [...e.b, ...e.a]) {
      levels++;
      const price = +p;
      if (price < lo || price > hi) { outside++; learned.set(price, +q); maxDist = Math.max(maxDist, Math.abs(price / mid - 1)); }
    }
  };
  setTimeout(() => {
    sock.close();
    const live = [...learned.values()].filter((q) => q > 0);
    const byBand = {}; for (const p of learned.keys()) { const b = Math.min(50, Math.ceil(Math.abs(p / mid - 1) * 100)); byBand[`<=${b}%`] = (byBand[`<=${b}%`] ?? 0) + 1; }
    console.log(JSON.stringify({ name, seconds: ms / 1000, snapshotSpan: `${lo}..${hi} (±${((hi - lo) / 2 / mid * 100).toFixed(2)}%)`, events, levelUpdates: levels, outsideUpdates: outside, outsideShare: +(outside / levels).toFixed(3), distinctLearnedOutside: learned.size, nonZeroLearned: live.length, learnedQty: +live.reduce((a, b) => a + b, 0).toFixed(1), maxDistPct: +(maxDist * 100).toFixed(1), byBand }));
    done();
  }, ms);
});
await Promise.all([
  run('perp', 'wss://fstream.binance.com/public/ws/btcusdt@depth@100ms', 'https://fapi.binance.com/fapi/v1/depth?limit=1000&symbol=BTCUSDT', 90_000),
  run('spot', 'wss://data-stream.binance.vision/ws/btcusdt@depth@100ms', 'https://data-api.binance.vision/api/v3/depth?limit=5000&symbol=BTCUSDT', 90_000),
]);
