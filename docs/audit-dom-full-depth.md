# DOM revision: full-depth order book (audit and design)

Date: 2026-12-04. Status: proposal; nothing in this document is implemented yet.
Scope: `app/public/dom.js`, `app/public/heatmap.js`, `app/public/chart.js`, and a new server module.

## 1. Summary

- CoinGlass Legend's "Liquidity Heatmap" and the order book profile next to its price axis are **not built in
  the browser**. CoinGlass's servers keep a full-depth Binance book, group it into fixed $10 buckets (BTC),
  store one column per candle, and stream history and live columns to the browser. The profile on the right
  (the numbers such as "25.5M") is simply the **newest heatmap column**, drawn sideways.
- Our DOM only reaches as far as the Binance REST snapshot. Today that is BTCUSDT perpetual ±0.27% and spot
  ±3.5%. The reason is that the browser starts from nothing on every page load, so it cannot know price levels
  that have not changed since then.
- Binance's diff depth stream reports changes at **every** price level, not only inside the snapshot span. In
  a 90 s measurement it reported changes up to 172% away from the price, and 27% of perpetual level updates
  were outside the snapshot span. A process that stays connected therefore learns the far book quickly: in
  those 90 s it learned 7,008 far levels holding 13,712 BTC. For scale, the whole book in CoinGlass's newest
  column holds about 32,400 BTC.
- **Proposal:** move the book to our server. One always-on depth recorder per configured symbol keeps every
  level, groups it into buckets, pushes live snapshots to clients and stores heatmap columns in Postgres. The
  browser only draws, and no longer opens its own depth connection to Binance for recorded symbols.

## 2. How CoinGlass Legend does it

### 2.0 Method

- **Page:** `https://legend.coinglass.com/chart/ebgVOhXZ`, the read-only template "Orderbook Heatmap" (BTCUSDT,
  Binance perpetual). Opened in a normal browser, not logged in.
- **Evidence collected:**
  - Endpoints, taken from Resource Timing.
  - Static reading of the page's own JavaScript chunks:
    - `3833-*.js` holds the application code;
    - `7585-*.js` holds the indicator catalog;
    - `6642.*.js` is the decoder Web Worker, with obfuscated string tables.
  - The page's **own** heatmap stream. It was captured by wrapping `Worker.prototype.postMessage` inside the
    page, then switching the interval to 15m.
- **Not done:**
  - No requests of our own were sent to CoinGlass.
  - WebSocket frames were not captured; the live channel below comes from the static code only.
- **REA:** the REA headless browser capture got an HTTP 404 bot block from the site. It was not worked around.

### 2.1 Data path

```
Binance (and OKX, Gate, Bitget, Hyperliquid; spot venues for "Aggregated")
   │  full-depth books kept server-side (see 2.4)
   ▼
CoinGlass: bucket the book at a fixed price step → one column per candle interval
   ├── HTTP  GET capi.coinglass.com/liquidity-heatmap/api/liquidity/heatmap/stream
   │         ?symbol=Binance_BTCUSDT#HD#heatmapV5&interval=m15&limit=300&batchSize=10&endTime=<unix s>
   │         application/x-ndjson, read with fetch().body.getReader(), decoded in a Web Worker
   ├── HTTP  GET …/liquidity/heatmap/aggregate/stream?coin=BTC&market=futures
   │         &exchanges=Binance,OKX,Gate,Bitget,Hyperliquid&interval=…   ("Aggregated" input)
   └── WS    wss://legend-ws.coinglass.com/v2/ws  channel "heatmapV5", symbol "Binance_BTCUSDT#HD#heatmapV5"
             (live column; from the indicator catalog, frames not captured)
   ▼
Browser: cells layer (heatmap) + depth layer (profile = newest column) + hover layer, one canvas chart
```

### 2.2 Stream format (decoder in `6642.*.js`)

| Line `type` | Fields | Meaning |
|---|---|---|
| `meta` | `code:"0"`, `size:"10"`, `max:1100.831`, `total:300`, `order:"desc"`, `batchSize:10` | `size` = bucket width in quote currency; `max` = largest bucket quantity (colour scale); `total` = rows that follow |
| `batch` | `data: [[t, bids, asks], …]` (≤ `batchSize` rows) | `t` = column time in seconds (candle open); `bids` / `asks` = `[[price, qty], …]`, price = bucket floor, qty in coin; empty buckets omitted |
| `data` | `data: [t, bids, asks]` | one row |
| `end` | `count` | must equal `meta.total`, otherwise the decoder throws "stream count mismatch" |
| `error` | | business error |

The worker turns rows into columnar typed arrays and transfers them back to the main thread:
`times` (Float64), `starts` (Uint32 row offsets), `price` (Float64) and `qty` (Float32).

**Measured** on the 15m request: 300 rows, about 15 MB of JSON, one row every 900 s. The newest row
contained:

| Side | Buckets | Price range | Total | Largest bucket |
|---|---|---|---|---|
| Bids | 900 | 25,910 – 51,230 (−50%) | 22,032 BTC | 45,000 with 1,151.6 BTC |
| Asks | 1,034 | 51,240 – 76,800 (+50%) | 10,414 BTC | 51,900 with 316.1 BTC |

Buckets are $10 wide (step histogram: 10 ×644, 20 ×170, 30 ×90 …), so empty buckets are simply left out.

### 2.3 Indicator settings (catalog id `heatmap`, kind `orderbook`)

**Inputs:**
- Aggregated (multi-exchange).
- Unit: COIN or USD.
- Merge level: 1–10 buckets per row.
- Dual palette, theme.
- Threshold "length" 20, and a minimum threshold (colour clipping).
- Smooth / blur / core.

**Style:**
- Display order book (profile on or off).
- Profile width: 5–70% of the pane, default 10%.
- Sell and buy colours.
- Show: both, heatmap only, or profile only.
- Profile in a separate pane.
- Values: labels on the profile rows.
- Cell values.

**Where the profile comes from:** the profile (`…:depth` layer) reads `V.latest(view)`. That is the newest
column after the merge and unit settings are applied. So "25.5M" is the USD sum of the merged $10 buckets
at the time of the newest column. It is not a live tick-by-tick book in the browser.

### 2.4 Where the full range comes from

- **Not from REST.** Binance REST depth is capped at 1,000 levels (perpetual) and 5,000 levels (spot), which
  spans about ±$150 on BTC perpetual. CoinGlass's columns reach ±50%, so they cannot come from REST snapshots.
- **From the diff stream.** We subscribed to Binance's diff stream for 90 s per market and counted the updates
  that fall outside the REST snapshot span (script:
  `app/scripts/audit/depth-coverage.mjs`, run 2026-12-04 ~18:30 UTC+7):

| Market | Snapshot span | Events | Level updates | Outside span | Far levels learned (non-zero) | Far quantity | Max distance |
|---|---|---|---|---|---|---|---|
| BTCUSDT perpetual | 51,003.6 – 51,284.0 (±0.27%) | 880 | 256,533 | 70,123 (27.3%) | 14,589 (7,008) | 13,712.5 BTC | 172% |
| BTCUSDT spot | 49,721.06 – 53,347.10 (±3.54%) | 898 | 73,367 | 1,849 (2.5%) | 632 (154) | 1,881.2 BTC | 100.2% |

**Conclusion (inferred, not proven):** a recorder that stays connected converges on the full book. Levels
that have not changed since the recorder started remain unknown. CoinGlass presumably runs its recorders
continuously, so its book is effectively complete.

## 3. Audit of the current implementation

| ID | Finding | Where | Impact |
|---|---|---|---|
| A1 | The book is limited to the REST snapshot span by design. Levels outside it are dropped from rows and from the heatmap. | `dom.js` `bookFromSnapshot` (`lo`/`hi`), `domRows`; `heatmap.js` `heatLevels` | Perpetual DOM ≈ ±0.27%; walls 2–50% away are invisible |
| A2 | When the price leaves the span, the whole book is resynced (`outOfRange` → `resync()`): book discarded, new snapshot. | `dom.js` `createDepthFeed` | Blank "DOM: SINKRON…" during every resync. Spot snapshot costs 250 request weight. Trending markets resync repeatedly |
| A3 | State lives only in the browser: every tab and device opens its own Binance socket and snapshot. Heatmap history dies on reload. | `dom.js`, `heatmap.js` (`MAX_POINTS` 3,000,000) | Duplicate load and mobile data use; no history; nothing shared between devices |
| A4 | DOM sizes are shown in coin only. Labels appear only when a row is ≥ 10 px tall (`TEXT_ROW_PX`). | `dom.js` `draw` | Zoomed out — exactly the case in the reference screenshot — the big walls have no numbers. No USD view |
| A5 | Rows are grouped by screen pixels (1-2-5 ticks so a row is ≥ 3 px), not by a fixed price bucket. | `dom.js` `rowTicks`, `domRows` | Row values change with zoom and cannot be compared across zoom levels or with CoinGlass's $10 × merge rows |
| A6 | Heatmap colour = √(size / largest visible size). | `heatmap.js` `rects` | One giant wall (e.g. 1,151 BTC at 45,000) flattens everything else. CoinGlass clips with thresholds instead |
| A7 | The DOM column paints over the newest heatmap columns (same x range at the right edge). | `chart.js` layer order, `dom.js` `x0` | The live part of the heatmap is hidden while the DOM is on |
| A8 | There is no coverage indicator. | — | The user cannot tell whether the book is complete, still being learned, or stale |

**Keep as is (verified correct):**
- Binance sync rules: spot `U`/`u` chain, perpetual `pu` chain.
- A sequence gap triggers a new snapshot.
- No inferred or synthetic orders; Level 2 only.
- One feed shared by DOM and heatmap.

## 4. Design

### 4.1 Shared book logic (`app/public/book.js`)

- Move `bookFromSnapshot`, `applyDepth`, and the bucketing helpers into one module with no browser APIs, so
  the server and the browser fallback run the **same** code. `dom.js` re-exports them; existing tests move
  with them.
- A level becomes `{ q, t, stale }`. `stale` is explained in 4.2.
- `lo` / `hi` (the snapshot span) remain only as metadata: "verified by the last snapshot".

### 4.2 Server depth recorder (`app/src/depth.js`)

**Configuration**
- Symbols come from `DEPTH_SYMBOLS`. Default `BTCUSDT,BTCUSDT.P`; `NONE` turns the recorder off. Same
  convention as `FOOTPRINT_SYMBOLS` in `index.js`.
- One combined WebSocket per market carries `<sym>@depth@100ms`:
  - spot: `data-stream.binance.vision`;
  - perpetual: `fstream.binance.com/public`.

**Book: every level is kept**
- Start: take a snapshot (perpetual 1,000 levels / spot 5,000), apply the buffered events, then go live.
- Levels outside the snapshot fill in as the stream reports them. Nothing is dropped because it lies outside
  `lo`/`hi`.

**Gap or reconnect**
1. Take a new snapshot.
2. Inside its span, replace the levels with the snapshot.
3. Outside its span, keep the levels but set `stale = true` on every level last updated before the gap.
4. A stale level becomes fresh again on its next update.
5. A stale level older than `DEPTH_STALE_TTL_HOURS` (default 6) is dropped. Otherwise a level cancelled during the
   gap would stay as a ghost forever. The price of this rule: a real wall left untouched for 6 h after a gap
   disappears from the book. This is acceptable because gaps are rare on a stable server connection.

**Restart**
- Every 5 min and on shutdown, persist the book to the table `depth_state(symbol, saved_at, data bytea)`.
- On start, load it with every level marked stale, then resync as after a gap.
- With no saved state, the status is `LEARNING` until the far book fills in.

**Coverage status**, sent with every push and shown in the UI:

```
{ continuousSince, learningSince, levels, staleLevels, snapshotSpan: [lo, hi] }
```

**Health check**
- Every 10 min, fetch a REST snapshot and compare it with the book inside the snapshot span.
- Any mismatch is logged and forces a resync.
- Cost: perpetual weight 20, spot weight 250, so the load is negligible.

### 4.3 Buckets

- **Step:** a fixed step per symbol, chosen once. It is a 1-2-5 number of about 2 × 10⁻⁴ × price and a
  multiple of the tick: BTC ≈ 52k gives a step of 10, the same as CoinGlass. Use `chooseStep` from
  `app/src/footprint.js` with the factor as a parameter.
- **Assignment:** bid bucket = `floor(price / step)`, ask bucket = `ceil(price / step)`. The best bid and best
  ask never share a bucket; this is the rule `domRows` uses today. CoinGlass floors both sides.
- **Representation:** two sorted arrays per side, `Int32` bucket indices and `Float32` quantities, holding
  only the non-empty buckets.

### 4.4 Live push

- **Subscription:** the existing app WebSocket (`gateway.js`) gets a new kind, `{ symbol, kind: 'depth' }`,
  following the same pattern as the footprint subscription.
- **Rate:** the server sends the full bucketed book at most once per second, together with the coverage
  status. CoinGlass sends full snapshots for its order-flow channel too; full snapshots avoid
  client-side delta state.
- **Size:** BTC perpetual full book ≈ 2,000 buckets ≈ 30 KB JSON before `permessage-deflate` (already
  enabled for the footprint). Expect about 10 KB/s per client after compression. Measure before deciding
  between JSON and binary.
- **Initial paint:** `GET /api/depth/book?symbol=` returns the same payload, so the first frame does not wait
  for the next push.

### 4.5 Heatmap storage and history

- **Table:** `depth_column(symbol text, t bigint, step real, data bytea)`, one row per minute.
  - `data` = gzip of delta-encoded `Int32` bucket indices plus `Float32` quantities, both sides.
  - Each column is the book at the minute close, the same snapshot-per-interval approach as CoinGlass.
    Walls that appear and vanish within a minute are visible live (1 s pushes) but not in the stored history.
    This is a known trade-off; a per-minute maximum is a possible later extension.
- **Size:** about 2,000 buckets × 8 B = 16 KB raw, roughly 6–8 KB gzipped. That is about 11 MB per symbol
  per day. Retention `DEPTH_RETENTION_DAYS`, default 14.
- **History API:** `GET /api/depth/heatmap?symbol&tf&before&limit` returns
  `{ step, columns: [{ t, bids: [[bucket, qty]…], asks }] }`, paged like `/api/footprint`. A timeframe above
  1m uses the column at each candle close (CoinGlass behaviour).

### 4.6 Client

**`dom.js`**
- Recorded symbols use the server subscription.
- Other symbols keep today's browser-direct feed, labelled `SNAPSHOT ONLY`.

**Rows**
- A row = bucket × merge, with a new setting `MERGE` (1–10).
- When a merged row is shorter than 1 px, rows are summed per pixel for drawing only. Labels and tooltips
  keep the merged-bucket values.

**New settings**
- `UNIT`: KOIN or USD (USD = qty × bucket mid-price).
- `LABEL TOP N` (default 5): the N largest visible rows are always labelled, like CoinGlass's "25.5M". The
  other rows are labelled when ≥ 10 px.

**Coverage badge**

| Badge | When |
|---|---|
| `BOOK PENUH · SEJAK 12:03` | Recorder continuous since 12:03 |
| `BELAJAR 4 MNT` | Learning after a cold start |
| `312 LEVEL STALE` | Stale levels present; they are drawn dimmed |

**`heatmap.js`**
- Load history from `/api/depth/heatmap` for the visible range, then append live columns from the push.
  `MAX_POINTS` stays as the client memory cap.
- Colour: clip at a percentile of the visible buckets (default p98) instead of the maximum, so one wall does
  not flatten the rest. Keep the square-root curve.

**Layout:** while the DOM is on, the heatmap stops at the DOM column's left edge, or the chart sets a right
offset that matches the column width. Fixes A7.

### 4.7 Honesty rules

- No synthetic or interpolated orders. Unknown is not zero: draw only the levels the book knows, and always
  show the coverage status.
- Stale levels are drawn dimmed and never count toward "BOOK PENUH".
- Level 2 only. Binance publishes no per-order (MBO) data, so there are no order counts.

## 5. Resource budget

| Item | Estimate |
|---|---|
| Stream load (measured) | Perpetual ≈ 2,850 level updates/s, spot ≈ 815/s; JSON parse and Map updates are trivial for Node |
| Memory | Distinct perpetual levels to be measured in the 24 h soak (expect tens of thousands). About 100 B per Map entry gives a few MB per symbol |
| Binance limits | One WebSocket per market. REST only at start, after gaps, and the 10-min health check |
| Database | About 11 MB per symbol per day of heatmap columns; `depth_state` one row per symbol |
| Clients | About 10 KB/s per client per subscribed symbol (to be measured) instead of a direct Binance stream per tab |

## 6. Tests

**Unit** (`node:test`, no database):
- step choice;
- bucketing of bids and asks;
- gap: stale marking, fresh again on update, TTL purge;
- column encode/decode round trip;
- health-check comparison.

**Replay:** record a 5-minute fixture (snapshot plus events). The final book must equal a later REST snapshot
inside that snapshot's span.

**24 h soak:** track learned levels and quantity over time, stale counts, memory, and push size.

**Browser:** after warm-up, the BTCUSDT.P chart shows DOM rows and heatmap cells at ±5% and beyond; the coverage
badge changes after a forced reconnect.

## 7. Milestones

| # | Content | Result |
|---|---|---|
| M1 | `book.js` extraction + `depth.js` recorder + `/api/depth/book` + live push. DOM switches to it for recorded symbols | Wide DOM range |
| M2 | `depth_column` table + history API + `heatmap.js` history | Heatmap survives reload and is shared across devices |
| M3 | DOM upgrades: merge, USD unit, top-N labels, coverage badge, percentile colour, layout | |
| M4 (optional) | Aggregated multi-exchange books (OKX, Bybit, …) | Needs its own design: contract sizes, tick sizes and sync rules differ per venue |

### M1 status (implemented)

- `app/src/depth.js`: one recorder per `DEPTH_SYMBOLS` symbol (default `BTCUSDT,BTCUSDT.P`), one WebSocket each.
  `mergeSnapshot` (stale marking), `purgeStale` (TTL from `DEPTH_STALE_TTL_HOURS`, default 6, plus stale levels
  the fresh book has traded through), `bucketsOf` (step from `chooseStep(price, tick, 2e-4)`: BTC $10).
- `GET /api/depth/book?symbol=` and gateway kind `depth`: the latest book on subscribe, then once a second.
- DOM and heatmap use the server book for recorded symbols (`bookFromBuckets` in `dom.js`: each bucket sits at
  its lowest price, rows are whole buckets). Other symbols keep the browser feed, labelled
  `DOM: RENTANG SNAPSHOT SAJA`. The coverage label shows learning-since, the stale count and `SINKRON…`.
- Changed from the plan: no `book.js` extraction (the server imports `dom.js`, as `footprint.js` already imports
  from `public/`); no per-bucket update time in the push.
- Persistence: `depth_state(symbol, saved_at, data)`, gzip JSON of every level (`[price, size, stale time]`,
  about 50 KB per BTC symbol), saved every 5 min and on shutdown. Loaded at start when younger than the TTL;
  every loaded level is stale since the save, and the bucket step and learning-since carry over.
- Stale in the push: a bucket with stale levels is `[bucket, size, stale size]`. The DOM draws the stale part
  of a bar dimmed and lists it in the tooltip. The heatmap still draws total size.
- Measured on BTCUSDT.P (BTC ≈ 51k) right after start: 2,000 levels at sync, 8,854 after 2 min, bucket range
  $570–$102k; push 8.9 KB JSON, 3.4 KB deflated. No binary format or delta encoding needed.
- Restart test (killed without the shutdown save, restarted from the 5-min save): 10,866 levels loaded,
  10,909 after the first sync, 8,432 of them stale (outside the new snapshot span); learning-since unchanged.
- Consistency check instead of the 10-min health check: server buckets vs a fresh REST snapshot, bucketed the
  same way, inside the snapshot span (12 runs over 30 s). Differences sit near the price, change sign and come
  and go between runs (the two reads are not at the same update id); no difference persisted. A correct
  in-product check needs both books at the same update id, and the U/u/pu chain already detects missed
  updates, so it was not built.
- Not done: the 24 h soak test (memory, stale counts and push size over a full Binance 24 h reconnect).

### M2 status (implemented)

- Table `depth_columns(symbol, t, data)`: every minute boundary `t`, the bucketed book of each live recorder
  (gzip JSON, same `[bucket, size(, stale size)]` rows as the push). A recorder that is resyncing writes nothing
  for that minute (a hole). Retention `DEPTH_RETENTION_DAYS` (default 14), cleaned hourly.
- `GET /api/depth/heatmap?symbol&tf&limit&filter&minCoin&minUsd` returns
  `{ columns: [{ t, d, ticks, sizes, min }] }`, oldest first: one column per candle (the stored minute whose
  boundary is the candle close), `t` = candle open, `d` = candle length.
- Changed from the plan: the API applies the heatmap filter (AUTO / KOIN / USD, the same `heatLevels` as the
  live map) on the server and returns only the kept levels as tick indices, not raw buckets, because responses
  are not compressed. JSON instead of delta-encoded binary for storage. No paging: the client loads the newest
  300 candles once per symbol, timeframe and filter.
- `heatmap.js`: stored columns go before the live samples and last their candle (`d`); a timeframe change swaps
  the stored columns and keeps the live samples.
- Measured on BTCUSDT.P in the first minutes after start: 3.8 KB per stored column (BTCUSDT 2.7 KB), about
  5 MB per symbol per day; API response per column about 1.2 KB with AUTO and 3.8 KB with KOIN ≥ 10 BTC;
  query time under 30 ms for 6 columns. Columns grow as the far book is learned; re-measure after a day.
- Not done: paging older history while scrolling left; a per-minute maximum instead of the close snapshot.

### M3 status (implemented)

- A5: DOM setting `GABUNG BUCKET PER BARIS` (MERGE, 1–10, default 1). A row is MERGE buckets (server book) or
  MERGE ticks (direct feed). Only when such rows would be thinner than 3 px are they grouped again, 1-2-5 at a
  time (`rowSize`), so row values stay fixed across zoom levels where the rows are visible.
- A4: DOM setting `SATUAN` KOIN / USD (USD = size × row mid-price) for bar width, labels and the highlight
  threshold; the tooltip always shows both. `ANGKA DI N BARIS TERBESAR` (default 5) labels the N largest
  visible rows at any height (`topRows`); rows ≥ 10 px keep their labels. Labels are drawn largest first and
  skipped when within one text line of a drawn one, because the bid row and the ask row around the spread cover
  almost the same prices.
- A6: heatmap colour = √(size / p98 of the sizes in view), clipped at 1 (`clipMax`).
- A7: while the DOM is on, the time scale gets `rightOffsetPixels` = column width + 8, so the newest candles
  and heatmap columns sit left of the column.
- Changed from the plan: no per-pixel summing of sub-pixel rows (rows are grouped 1-2-5 instead, as before);
  the coverage badge stays as built in M1 (`DOM SERVER SEJAK …`, stale count, `SINKRON…`), with no separate
  `BELAJAR` state, because no rule says when learning is complete.

## 8. Constraints and open questions

**Constraints**
- The product does not use CoinGlass endpoints; their Terms forbid scraping, and CoinGlass's official API is a
  paid plan. This analysis only read the traffic the page itself produced.
- All data comes from Binance public market data.

**Open questions**

| Question | Default proposed |
|---|---|
| `DEPTH_STALE_TTL_HOURS` | 6 |
| `DEPTH_RETENTION_DAYS` | 14 |
| `DEPTH_SYMBOLS` | BTCUSDT, BTCUSDT.P |
| Column = snapshot at minute close, or maximum per bucket over the minute? | Snapshot |
| Push range: full book, or ±R% chosen by the client? | Full book |
