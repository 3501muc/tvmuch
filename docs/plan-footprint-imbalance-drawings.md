# Plan: Footprint chart mode, Imbalance Levels, drawing tools

Status: phases 1–3 implemented (2026-12-02). D3 resolved as server sync (`/api/drawings`, table `drawings`,
three-way merge in `public/drawings/sync.js`) when logged in. Phase 3 lives in `public/drawings/` as five files
(`geometry.js`, `tools.js`, `index.js` = layer + controller + history + sync, `ui.js`, `sync.js`) instead of the split
in §4.2. Date: 2026-12-02 (rev. 2: footprint data strategy from provider analysis).
Scope: `mvp/` (Node 22 server in `app/src`, Lightweight Charts 5.2.1 frontend in `app/public`, PostgreSQL).
Inputs: `../ANALISIS_COINGLASS_FOOTPRINT.md` and `../ANALISIS_FOOTPRINT_PROVIDERS.md` (how CoinGlass, CoinAnk and
Flowsurface obtain footprint data), `../imbalance_levels.pine` and the REA analysis of `Imbalance Levels.dll`
(indicator spec), existing `public/positions.js` (long/short tool).

Three deliverables, in dependency order:

| Phase | Deliverable | Depends on |
|---|---|---|
| 1 | Footprint data pipeline + footprint chart mode | — |
| 2 | Imbalance Levels indicator (faithful port of the ATAS DLL) | Phase 1 data |
| 3 | TradingView-style drawing tools | Nothing (can run in parallel with 1–2) |

---

## 0. Current state (what exists)

- **Market data:** `src/binance.js` keeps one WebSocket per market (spot `data-stream.binance.vision`, USDⓈ-M perp
  `fstream.binance.com/market`) with reference-counted SUBSCRIBE, plus REST klines/tickers/exchangeInfo.
  Perpetuals use the `.P` suffix (`BTCUSDT.P`).
- **Storage:** `candles` table for base symbols; other symbols proxy Binance REST.
- **Gateway:** `src/gateway.js` fans out `bar` and `quote` messages over `/ws` (`{op:"sub", symbol, tf}`).
- **Overlays:** `public/orderflow.js` (pure functions returning shapes) painted by the `Drawings` series primitive
  in `public/chart.js`. Lower-timeframe "prints" are 1m klines; there is **no per-price buy/sell data** today.
- **Interactive drawing:** only `public/positions.js` (long/short), its own primitive + pointer handling,
  localStorage per symbol, anchored by time.
- **Settings:** indicator inputs declared in `INPUTS` (orderflow.js) and edited in the SET popover (app.js).

---

## 1. Goals and non-goals

**Goals**
- G1. A chart type switch `CANDLE | FOOTPRINT`. Footprint shows per-price taker sell × buy volume per bar, delta
  coloring, POC, and diagonal imbalance highlights, with selectable row size.
- G2. `IMBALANCE LEVELS` indicator that reproduces the DLL rules exactly (per tick), drawn in both chart types.
- G3. A drawing toolset modelled on TradingView: lines, shapes, Fibonacci, text, measure, positions; select, drag,
  style, delete, undo/redo, magnet, persistence.

**Non-goals (this iteration)**
- CoinGlass data (web endpoint violates its Terms; official API costs $879/month), order-book heatmap/DOM,
  multi-exchange aggregation, volume/range bars, bar replay, Pine execution, footprint "signals"
  (absorption/trapped/exhaustion) beyond the existing overlays.

---

## 2. Phase 1 — Footprint

### 2.1 Data source decision

How the providers do it (details in `../ANALISIS_FOOTPRINT_PROVIDERS.md`): every one starts from the exchange's
per-trade feed (price, quantity, taker side). CoinGlass aggregates on its server and serves history + a gzip
WebSocket snapshot; CoinAnk's "Flow" page streams trades into the browser with `ccxt.pro` and aggregates there, with
history from its own API; Flowsurface (open source) downloads Binance's **public daily aggTrades archives** from
`data.binance.vision` for history and uses REST `aggTrades` for the current day.

Chosen strategy (free, official Binance data, per tick):

| Time range | Source | Why |
|---|---|---|
| Before the recorder started, and repairs | **`data.binance.vision` daily `aggTrades` zip** (Flowsurface approach) | Official, complete (0 id gaps), per tick; published next day |
| Since the recorder started (incl. today and yesterday until the archive lands) | **Server records `aggTrade` WebSocket** | Continuous, live |
| Holes of the current UTC day (reconnects, restarts) | REST `aggTrades` with `fromId` | Exact, but costly (weight 20 per perp request): a whole BTC perp day takes ~35 min at 1 request/s |
| To the client | REST with `step` + WebSocket snapshot of the forming bar (CoinGlass/CoinAnk approach) | Small payloads, row size chosen by the client |

Rejected: CoinGlass/CoinAnk internal APIs (CoinGlass Terms forbid scraping; CoinAnk is behind Cloudflare with signed
requests); CoinGlass official API (Professional plan, $879/month, $5 BTC buckets). Browser-direct streaming (CoinAnk)
is not used because Imbalance Levels needs per-tick data on the server and alerts must run without an open page.

### 2.2 Verified facts (probed 2026-12-02)

- Perp `aggTrade` streams only flow on `wss://fstream.binance.com/market/stream?streams=<sym>@aggTrade`
  (235 msgs/8 s for BTCUSDT); `/public` and the bare host deliver nothing. Spot:
  `wss://data-stream.binance.vision/stream?streams=<sym>@aggTrade`.
- Message fields used: `a` (aggregate id, contiguous per symbol), `p` (price), `q` (base qty), `T` (trade time),
  `m` (buyer is maker ⇒ **taker sell**).
- REST backfill: spot `GET /api/v3/aggTrades`, perp `GET /fapi/v1/aggTrades`, `fromId` or `startTime/endTime`
  (≤ 1 h window), 1000 rows/request. Request weight: spot 4, perp 20 (as used by Flowsurface's Binance adapter);
  perp IP limit 2,400/min ⇒ at most ~120 perp requests (~120k trades) per minute, so REST only repairs short holes.
- Archives: `https://data.binance.vision/data/{spot|futures/um}/daily/aggTrades/{SYM}/{SYM}-aggTrades-{YYYY-MM-DD}.zip`
  (+ `.CHECKSUM`, SHA-256). CSV columns `agg_trade_id, price, quantity, first_trade_id, last_trade_id,
  transact_time, is_buyer_maker`. 2026-11-30 sizes: BTCUSDT perp 26.6 MB, BTCUSDT spot 18.1 MB, SOLUSDT perp 3.7 MB
  (zip). Published the next day (~01:50 UTC spot, ~07:20 UTC perp); the previous day's file 404s until then.
- Archive correctness (SOLUSDT perp, 2026-11-30, 260,083 aggTrades, 0 id gaps): footprint summed per minute equals
  Binance 1m klines **exactly over the day** (volume 15,946,351.05, taker buy 8,132,751.45); 1,329 of 1,440 minutes
  match exactly and the rest shift a little across a minute boundary (an aggTrade carries one timestamp).
- Per-tick footprint size, one quiet minute (sparse: only traded ticks):

  | Symbol | aggTrades/min | Traded ticks | KB/min (5 numbers/level) | MB/day |
  |---|---|---|---|---|
  | BTCUSDT.P (tick 0.1) | 1,039 | 511 | ~10 | ~14 |
  | BTCUSDT spot (tick 0.01) | 567 | 413 | ~8 | ~11 |
  | ETHUSDT.P | 761 | 203 | ~4 | ~6 |
  | SOLUSDT.P | 162 | 10 | ~0.2 | ~0.3 |

  Busy hours run ~4× the trade count (4,300/min measured on 2026-11-30), so budget ~40–60 MB/day for BTC perp.
- Lightweight Charts 5.2.1 exposes `chart.addCustomSeries(ICustomSeriesPaneView)`; used for footprint cells.

### 2.3 Storage model

- Unit: **one 1-minute footprint per symbol at raw tick resolution**. Every chart timeframe is a sum of minutes.
- Encoding (`bytea`, little-endian, sparse): header `{version, baseTick:int64, count}` then `count` entries of
  `tickOffset:int32, buyQty:f64, sellQty:f64, buyTrades:u32, sellTrades:u32`. PostgreSQL TOAST compresses it.
- Table:
  ```sql
  CREATE TABLE footprints (
    symbol text NOT NULL,
    ts     timestamptz NOT NULL,          -- minute start
    data   bytea NOT NULL,
    PRIMARY KEY (symbol, ts)
  );
  ```
- Retention: delete rows older than `FOOTPRINT_RETENTION_DAYS` (default 14) once an hour.

### 2.4 Ingest (`src/trades.js`, new)

- A second set of market connections (reuse `createConnection` from `binance.js`) dedicated to `aggTrade`, so a
  high message rate cannot delay kline/ticker handling.
- **Which symbols:** `FOOTPRINT_SYMBOLS` (default: the base `SYMBOLS` plus their `.P`) continuously; any other
  symbol while a client has it open in footprint mode or with Imbalance Levels on (ref-counted, like the gateway).
- Aggregator: `Map<symbol, Map<minute, Map<tick, [buy, sell, buyN, sellN]>>>`; `tick = round(price / tickSize)`.
- Flush a minute to the DB 2 s after it closes; keep the forming minute in memory and serve it live.
- **Gap repair:** track the last `a` per symbol; on reconnect or a jump, backfill with REST `fromId` until
  contiguous (resumable, retried on errors, within the weight budget above). Buckets before the repair point are
  written as it goes. At start, today is rebuilt from its first trade when its stored minutes are not contiguous
  (new symbol, stop since before midnight UTC, unfilled hole).
- **Archive importer (`src/archive.js`, new):** for a symbol and UTC day, download the zip (verify `.CHECKSUM`),
  stream-unzip and parse the CSV line by line (no full file in memory), aggregate per minute per tick with the same
  aggregator, upsert the minutes. Zip reading: the `yauzl` package (streaming, small) unless a hand-written reader
  for the single-entry archive proves simpler. Uses:
  - **Initial history** for `FOOTPRINT_SYMBOLS`: last `FOOTPRINT_BACKFILL_DAYS` (default 14) on first start.
  - **Nightly reconcile:** once yesterday's archive is published, rebuild yesterday from it and replace the
    recorded minutes (the archive is authoritative; fixes anything missed while the server was down).
  - **First view of an unrecorded symbol:** today via REST within a budget, earlier days via archives, newest first,
    capped (e.g., 3 days on demand), so a 15m chart fills quickly; deeper history only for recorded symbols.
- Cost check: one BTC perp day is ~6 M aggTrades; parsing is CPU-bound but linear (~seconds to tens of seconds per day
  in Node); run imports in a worker or chunked so live ingest is not delayed.

### 2.5 API

- `GET /api/footprint/gaps?symbol=&from=&to=` → `{"recorded":true,"gaps":[[from, to], ...]}`: time ranges (ms) where
  recorded trades are missing (aggTrade id jumps between stored minutes, and holes being repaired). The chart shades
  those bars.
- `GET /api/footprint?symbol=&tf=&before=&limit=&step=` → bars of the chart timeframe summed from minutes and
  re-bucketed to `step` (price per row, a multiple of tick; default chosen by the client):
  ```json
  {"tick":0.1,"step":5,"bars":[{"t":1796050800000,"lo":58975,"buy":[...],"sell":[...],"buyN":[...],"sellN":[...]}]}
  ```
  Rows are dense from `lo` upward (row count = bar range / step, ~40 at the default). Response also reports
  `coverageFrom` (first recorded minute) so the client can show where footprint data starts.
- WebSocket: `{op:"sub", symbol, tf, kind:"footprint", step}` → `{type:"footprint", symbol, tf, bar}` for the
  forming bar, throttled to ≤ 1/s (snapshot, like CoinGlass), with `permessage-deflate` enabled on the `ws` server
  (CoinGlass gzips the same kind of frame to ~1 KB).
- Every 10 s, re-send the last 3 closed bars once if late trades changed them (CoinGlass reconciles the same way);
  after that a closed bar is immutable.
- Same rate limiter as `/api/history` (footprint reads are DB-only except first-view backfill).

### 2.6 Footprint chart mode (frontend)

- Toolbar toggle `CANDLE | FOOTPRINT` (per device, saved like indicators). Candle volume pane stays.
- `public/footprint.js`: custom series pane view. Per visible bar:
  - **Level of detail by bar width:** < 24 px ⇒ draw a normal candle; 24–60 px ⇒ cells as a delta-colored
    heat column; ≥ 60 px and row height ≥ 12 px ⇒ `sell × buy` numbers (compact format 1.2K).
  - Thin candle (body + wick) at the bar's left edge; POC row outlined; imbalance cells bold/colored using a
    separate display ratio (default 300%, same diagonal rule as CoinGlass/DLL).
- **Row size:** `AUTO` (largest "nice" multiple of tick giving ≥ 12 px rows at the current zoom, re-fetched on
  change with a cache per step) or fixed ×1/×5/×10/×50/×100 ticks.
- Bars before `coverageFrom` render as candles with a subtle "no footprint data" marker at the boundary.
- Live: forming bar replaced on each `footprint` push; closed bars are immutable.

### 2.7 Acceptance (Phase 1)

- Recorded and archive-imported footprints match Binance klines: daily sums of buy+sell and buy equal kline
  volume and taker-buy volume exactly; per minute, differences only at minute boundaries (the check already passes
  for the SOLUSDT perp archive of 2026-11-30). Run for one day of BTCUSDT.P and BTCUSDT.
- Nightly reconcile replaces a recorded day with its archive without changing day totals.
- No aggregate id gaps after a forced WebSocket disconnect (gap repair proven).
- 15m footprint of BTCUSDT.P renders 300 bars at 60 fps scroll on the laptop; iPhone stays responsive (LOD).

---

## 3. Phase 2 — Imbalance Levels (DLL port)

### 3.1 Rules (from the IL of `Imbalance Levels.dll` v1.0.0.0)

Per bar, levels = traded ticks from low to high (empty ticks skipped). With pairs `(i, i+1)`:

- **Buy:** `buy[i+1] > ratio% × sell[i]`; ratio stored as `buy[i+1]/sell[i]×100`, or the setting if `sell[i]=0`.
- **Sell:** `sell[i] > ratio% × buy[i+1]`; symmetric ratio.
- `IgnoreZeroValues`: skip a pair whose threshold is 0.
- ≥ `ImbalanceRange` consecutive flags ⇒ zone. Buy zone `[price[start], price[min(last+1, n-1)]]`, volume = Σ buy of
  the upper levels; sell zone `[price[max(start-1, 0)], price[last]]`, volume = Σ sell.
- Keep buy zones whose midpoint is **below** close (support), sell zones **above** close (resistance), and
  total volume ≥ `ImbalanceVolume`.
- Zones of earlier bars end at the first bar with `low ≤ top` (support) / `high ≥ bottom` (resistance).
- Forming bar: zones are provisional and recomputed every update.
- Defaults: ratio 500, range 3, volume 0, ignore zero off, alert off. Colors (0,180,80)/(200,40,40), alpha
  25…120 by ratio 5×…15×, label `6.5x | 120k`.

### 3.2 Implementation

- Compute **on the server** (`src/imbalance.js`, pure): per-tick data is too large to ship to the browser
  (a 15m BTC bar can have ~2,000 traded ticks), and server-side evaluation enables push alerts later.
- `GET /api/indicators/imbalance-levels?symbol=&tf=&before=&limit=&ratio=&range=&volume=&ignoreZero=&ticks=`
  → `[{t, endT|null, top, bottom, side, ratio, volume, provisional}]`; forming-bar zones pushed over `/ws`.
- Frontend: new entry in `INDICATORS` (`draw` + `inputs`, same SET popover); boxes drawn by the existing
  `Drawings` primitive; works in both chart types. Settings add `Ticks per level` (default 1 = DLL).
- Alerts (2b): server checks open zones against live quotes, sends Web Push via `push.js`
  ("Imbalance Support touched at …").

### 3.3 Acceptance (Phase 2)

- Golden tests built from hand-computed footprints covering: strict `>`, zero opposite side with and without
  IgnoreZeroValues, range boundary (2 vs 3), buy/sell zone bounds, close filter, touch rule, provisional bar.
- Property tests on recorded data (as done for HVN/Absorption): every ended zone is touched on its end bar,
  none earlier.
- Optional parity check against `imbalance_levels.pine` on TradingView (needs a Premium account).

---

## 4. Phase 3 — Drawing tools

### 4.1 Tool set (v1)

| Group | Tools | Anchors |
|---|---|---|
| Lines | Trend line, Ray, Extended line, Arrow | 2 |
| | Horizontal line, Horizontal ray | 1 (price / time+price) |
| | Vertical line | 1 (time) |
| | Parallel channel | 3 |
| Fibonacci | Fib retracement (0, .236, .382, .5, .618, .786, 1, 1.618) | 2 |
| Shapes | Rectangle | 2 |
| Text | Text / note | 1 |
| Measure | Price range, Date & price range | 2 |
| Positions | Long, Short (migrated from `positions.js`) | 1 + handles |

Brush, pitchfork, Gann, patterns and Elliott are out of scope for v1.

### 4.2 Architecture

- `public/drawings/` (new):
  - `model.js` — `{id, tool, anchors:[{t, p}], style:{color, width, dash, fill, text}, locked, hidden}`;
    time anchors extrapolate past the last bar (logic from `positions.js` moved to a shared helper).
  - `tools/*.js` — one object per tool: `anchors`, `draw(ctx, geo)`, `hitTest(geo, x, y)`, `handles(geo)`,
    `drag(handle, delta)`, `defaults`.
  - `layer.js` — one series primitive painting all drawings (separate from the order-flow `Drawings` class).
  - `controller.js` — state machine `idle → placing(tool, n) → idle`, `selected`, `dragging(handle|body)`;
    pointer events in capture phase with chart scroll disabled during a drag (proven in `positions.js`).
  - `history.js` — undo/redo command stack (create, move, restyle, delete), `Ctrl+Z` / `Ctrl+Y`.
- **Magnet:** snap the anchor price to the nearest O/H/L/C of the bar under the cursor within 12 px (toggle).
  `Shift` constrains to horizontal/45°.
- **UI:** desktop left rail with tool groups (TradingView layout); mobile `DRAW ▾` button opening the same
  groups. Selected drawing shows a floating bar: color, width, dash, lock, delete. Rail also has magnet,
  lock-all, hide-all, remove-all (with confirmation).
- **Touch:** tap per anchor (no press-and-drag needed to place), drag handles with the existing pointer logic,
  hit targets ≥ 20 px.
- **Persistence:** per symbol, anchored by time so drawings follow every timeframe. Two options (decision D3):
  localStorage per device (current behavior), or server sync via `/api/drawings` (owner token, table
  `drawings(symbol, id, data jsonb, updated_at)`) so laptop and iPhone share them. Existing `positions`
  localStorage data is migrated once.

### 4.3 Acceptance (Phase 3)

- Unit tests for geometry: hit tests, handle drags, fib level prices, magnet snapping, time extrapolation.
- Scripted browser test (REA / browser pane) per tool: place, select, drag each handle, restyle, undo, redo,
  delete; switch timeframe and reload ⇒ unchanged.
- Chart pan/zoom never moves while dragging a handle; placing works with mouse and touch emulation.

---

## 5. Cross-cutting

- **Config:** `FOOTPRINT_SYMBOLS`, `FOOTPRINT_BACKFILL_DAYS`, `FOOTPRINT_RETENTION_DAYS` (README table,
  `.env.example`, compose); archive base URL as env (default `https://data.binance.vision`).
- **DB:** migrations for `footprints` (and `drawings` if D3 = server).
- **VPS sizing:** ingest is light (~100 trades/s total for 16 symbols); disk is the cost: ~14 days × (BTC/ETH
  perp+spot ≈ 100 MB/day busy) ≈ 1.5–2 GB. A 1 vCPU / 2 GB RAM / 20 GB disk VPS is enough.
- **Region:** the VPS must reach `fapi.binance.com` and `fstream.binance.com/market` (README check).
- **Local runs:** `start.ps1` unchanged; footprint data accumulates in `.local/pgdata`.

## 6. Risks

| Risk | Mitigation |
|---|---|
| Archive for the previous day arrives late (~07:20 UTC for perps) | Recorder covers it; nightly reconcile runs when the file appears, retried hourly |
| Archive downloads are large for deep history (BTC perp ~25 MB/day zipped, ~6 M rows) | Cap on-demand depth; import in a worker; keep zips only until imported |
| Binance moves stream paths again (as with `/market`) | Endpoints in env vars; startup self-test logs when no aggTrade arrives within 30 s |
| aggTrade REST weight limits backfill | Budgeted, resumable backfill; prefer continuous recording |
| Text-heavy canvas slow on iPhone | Level of detail by bar width; draw only visible bars |
| DLL parity cannot be proven against ATAS itself | Golden tests from the IL semantics; optional TradingView Pine comparison |
| Scope creep in drawing tools | Fixed v1 list above; everything else is v2 |

## 7. Effort (relative)

| Work | Size |
|---|---|
| 1a. Recording + storage + gap repair + archive importer/reconcile + API | L |
| 1b. Footprint chart mode (custom series, LOD, row size) | L |
| 2. Imbalance Levels (server calc, API, drawing, tests) | M (alerts +S) |
| 3. Drawing tools v1 (framework + 13 tools + UI + undo + persistence) | L |

## 8. Decisions needed

- **D1. Footprint source:** Binance public archives for history + our own `aggTrade` recording for recent data
  (recommended, free), or pay for the CoinGlass API.
- **D2. What to record and for how long:** default base symbols + their perps, backfill 14 days from archives,
  keep 14 days (disk ≈ 1.5–2 GB on the VPS).
- **D3. Drawing persistence:** per device (simple) or synced through the server (laptop + iPhone share).
- **D4. Order:** Phase 1 → 2 sequential; Phase 3 independent and can be built in parallel.
