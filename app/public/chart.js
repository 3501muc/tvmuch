// Chart view: Lightweight Charts in the amber terminal palette, history paging, live bars, indicators.
import { getJson, priceFormat, fmtPrice, pairName } from './lib.js';
import { INDICATORS, inputValues } from './indicators.js';
import { TF_MS, printTf } from './orderflow.js';
import { createDrawings } from './drawings/index.js';
import { FootprintLayer } from './footprint.js';
import { DomLayer, createDepthFeed, bookFromBuckets } from './dom.js';
import { HeatLayer } from './heatmap.js';

const LWC = window.LightweightCharts;
const PAGE = 500;
const C = {
  bg: '#060606', text: '#8a6a1f', grid: '#17130b', line: '#2a2112', cross: '#8a6a1f',
  up: '#5fbf77', down: '#e0605a', upVol: 'rgba(95, 191, 119, 0.3)', downVol: 'rgba(224, 96, 90, 0.3)',
  alert: '#ffc766', cellText: '#d8c79a', poc: '#ffc766', gap: 'rgba(255, 199, 102, 0.08)',
};
const HIDDEN = 'rgba(0, 0, 0, 0)';

// Lightweight Charts renders UTC; shift timestamps so the axis shows the viewer's local time.
const local = (ms) => ms / 1000 - new Date(ms).getTimezoneOffset() * 60;
const toCandle = (b) => ({ time: local(b.time), open: b.open, high: b.high, low: b.low, close: b.close });
const toVolume = (b) => ({ time: local(b.time), value: b.volume, color: b.close >= b.open ? C.upVol : C.downVol });
const point = (def, ms, value) => (def.histogram
  ? { time: local(ms), value, color: value >= 0 ? C.upVol : C.downVol }
  : { time: local(ms), value });

// Series primitive that paints the order-flow drawings (Pine boxes, lines, labels) given in
// bar-index + price coordinates. i2 = null extends to the right edge.
class Drawings {
  shapes = [];
  constructor(font) { this.font = font; }
  attached({ chart, series, requestUpdate }) { Object.assign(this, { chart, series, requestUpdate }); }
  detached() { this.requestUpdate = null; }
  set(shapes) { this.shapes = shapes; this.requestUpdate?.(); }
  paneViews() {
    return [{
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => this.draw(context, mediaSize.width)),
      }),
    }];
  }
  draw(ctx, width) {
    const ts = this.chart.timeScale();
    const x = (i) => (i == null ? width : ts.logicalToCoordinate(i));
    const y = (price) => this.series.priceToCoordinate(price);
    ctx.font = `11px ${this.font}`;
    ctx.textBaseline = 'middle';
    for (const s of this.shapes) {
      const x1 = x(s.i ?? s.i1);
      const x2 = s.kind === 'box' || s.kind === 'line' ? x(s.i2) : x1;
      if (x1 == null || x2 == null || x2 < -60 || x1 > width + 60) continue;
      if (s.kind === 'box') {
        const top = y(s.top);
        const bot = y(s.bot);
        if (top == null || bot == null) continue;
        ctx.fillStyle = s.fill;
        ctx.fillRect(x1, top, x2 - x1, bot - top);
        if (s.border) {
          ctx.strokeStyle = s.border;
          ctx.lineWidth = 1;
          ctx.strokeRect(x1 + 0.5, top + 0.5, x2 - x1, bot - top);
        }
        continue;
      }
      const py = y(s.price);
      if (py == null) continue;
      if (s.kind === 'line') {
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.beginPath();
        ctx.moveTo(x1, Math.round(py) + (s.width % 2 ? 0.5 : 0));
        ctx.lineTo(x2, Math.round(py) + (s.width % 2 ? 0.5 : 0));
        ctx.stroke();
      } else if (s.kind === 'text') { // Pine label.style_label_right: text ends at the point
        ctx.fillStyle = s.color;
        ctx.textAlign = 'right';
        ctx.fillText(s.text, x1 - 4, py);
      } else if (s.kind === 'bubble') {
        ctx.fillStyle = s.fill;
        ctx.beginPath();
        ctx.arc(x1, py, s.d / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.fillText(s.text, x1, py);
      } else if (s.kind === 'marker') { // Pine plotshape: triangle pointing up under the bar or down over it
        const dir = s.up ? 1 : -1;
        const tip = py + dir * 4;
        const end = tip + dir * s.size;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.moveTo(x1, tip);
        ctx.lineTo(x1 - s.size * 0.6, end);
        ctx.lineTo(x1 + s.size * 0.6, end);
        ctx.fill();
        if (s.text) {
          ctx.textAlign = 'center';
          ctx.fillText(s.text, x1, end + dir * 8);
        }
      }
    }
  }
}

export function createChartView({ container, legend, head, subscribe, unsubscribe, onDrawingsChange, drawingRemote, footprintSymbols, depthSymbols }) {
  const state = { symbol: null, info: null, tf: '1h', bars: [], loading: false, noMore: false };
  const recorded = new Set(footprintSymbols);
  const depthRecorded = new Set(depthSymbols);
  let mode = 'candle'; // 'candle' | 'footprint'
  let fp = null; // footprint being shown: { key, map, step, oldest, newest, done, busy, again }
  const enabled = new Set();
  let plots = []; // { ind, index, def, series }
  let alertLines = [];
  let alertList = [];
  let hovering = false;
  let seq = 0;

  const chart = LWC.createChart(container, {
    autoSize: true,
    layout: {
      background: { color: C.bg }, textColor: C.text, fontSize: 11,
      fontFamily: getComputedStyle(document.body).fontFamily,
    },
    grid: {
      vertLines: { color: C.grid, style: LWC.LineStyle.Dotted },
      horzLines: { color: C.grid, style: LWC.LineStyle.Dotted },
    },
    crosshair: {
      mode: LWC.CrosshairMode.Normal,
      vertLine: { color: C.cross, labelBackgroundColor: C.line },
      horzLine: { color: C.cross, labelBackgroundColor: C.line },
    },
    rightPriceScale: { borderColor: C.line },
    timeScale: { borderColor: C.line, timeVisible: true, secondsVisible: false },
  });
  const candles = chart.addSeries(LWC.CandlestickSeries, {
    upColor: C.up, downColor: C.down, wickUpColor: C.up, wickDownColor: C.down, borderVisible: false,
  });
  candles.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.25 } });
  const volume = chart.addSeries(LWC.HistogramSeries, {
    priceFormat: { type: 'volume' }, priceScaleId: '', lastValueVisible: false, priceLineVisible: false,
  });
  volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  const fpLayer = new FootprintLayer({ state, font: getComputedStyle(document.body).fontFamily, colors: C });
  candles.attachPrimitive(fpLayer); // first, so the order-flow drawings paint over the cells
  const drawings = new Drawings(getComputedStyle(document.body).fontFamily);
  candles.attachPrimitive(drawings);
  const domLayer = new DomLayer({ font: getComputedStyle(document.body).fontFamily, colors: C });
  candles.attachPrimitive(domLayer); // under the user's drawings
  const heatLayer = new HeatLayer({ font: getComputedStyle(document.body).fontFamily, colors: C, state, tfMs: TF_MS });
  candles.attachPrimitive(heatLayer); // paints under the candles (zOrder bottom)
  const userDrawings = createDrawings({
    chart, series: candles, container, state, tfMs: TF_MS,
    font: getComputedStyle(document.body).fontFamily, onChange: onDrawingsChange, remote: drawingRemote,
  });

  const fmt = (v) => fmtPrice(state.info.tickSize, v);

  // ---------------------------------------------------------------- indicators

  function buildIndicators() {
    for (const p of plots) chart.removeSeries(p.series); // emptied panes are removed by the chart
    plots = [];
    let nextPane = 1;
    for (const ind of INDICATORS) {
      if (!enabled.has(ind.id) || ind.draw || ind.dom || ind.heat) continue;
      const pane = ind.overlay ? 0 : nextPane++;
      ind.plots.forEach((def, index) => {
        const series = def.histogram
          ? chart.addSeries(LWC.HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, pane)
          : chart.addSeries(LWC.LineSeries, {
            color: def.color,
            lineWidth: 1,
            lineStyle: def.dashed ? LWC.LineStyle.Dashed : LWC.LineStyle.Solid,
            priceLineVisible: false,
            lastValueVisible: !ind.overlay,
            crosshairMarkerVisible: false,
          }, pane);
        if (index === 0) {
          for (const price of ind.levels ?? []) {
            series.createPriceLine({ price, color: C.line, lineWidth: 1, lineStyle: LWC.LineStyle.Dashed, axisLabelVisible: false });
          }
        }
        plots.push({ ind, index, def, series });
      });
    }
    chart.panes()[0].setStretchFactor(3); // price pane 3x the height of each indicator pane
    applyIndicatorFormat();
    updateIndicators(true);
    renderHead();
  }

  function applyIndicatorFormat() {
    if (!state.info) return;
    const symbolFormat = priceFormat(state.info.tickSize);
    for (const p of plots) p.series.applyOptions({ priceFormat: p.ind.format ?? symbolFormat });
  }

  // full: replace all points; otherwise only the newest point changed (live tick).
  function updateIndicators(full) {
    const closes = state.bars.map((b) => b.close);
    const outputs = new Map();
    for (const p of plots) {
      if (!outputs.has(p.ind)) outputs.set(p.ind, p.ind.calc(closes));
      const values = outputs.get(p.ind)[p.index];
      if (full) {
        const data = [];
        values.forEach((v, i) => { if (v != null) data.push(point(p.def, state.bars[i].time, v)); });
        p.series.setData(data);
      } else if (values.at(-1) != null) {
        p.series.update(point(p.def, state.bars.at(-1).time, values.at(-1)));
      }
    }
    if (full) paintDrawings(); else schedulePaint();
  }

  // ---------------------------------------------------------------- order-flow drawings

  // Lower-timeframe bars ("prints") for Large Orders / Absorption, cached per symbol + print timeframe.
  const PRINT_MAX = 40_000; // prints kept (Pine reads up to 200k intrabars)
  let prints = { key: '', bars: [] };
  let paintTimer = null;
  let settings = {}; // indicator id -> saved settings
  const printsKey = () => `${state.symbol}|${printTf(state.tf)}`;
  const drawn = () => INDICATORS.filter((i) => i.draw && enabled.has(i.id));
  const needPrints = () => printTf(state.tf) !== state.tf && drawn().some((i) => i.prints);
  const values = (ind) => inputValues(ind, settings[ind.id]);

  function paintDrawings() {
    const list = drawn();
    if (!list.length || !state.bars.length) { drawings.set([]); return; }
    const own = printTf(state.tf) === state.tf; // 1m chart: the bars are the prints
    const zones = imb.key === imbKey() ? imb.byTime : new Map();
    const input = {
      bars: state.bars, tf: state.tf, info: state.info,
      prints: own ? state.bars : prints.key === printsKey() ? prints.bars : [],
      imbalance: (time) => zones.get(time),
    };
    drawings.set(list.flatMap((ind) => ind.draw(input, values(ind))));
  }

  // Live ticks repaint at most once a second.
  function schedulePaint() {
    if (paintTimer || !drawn().length) return;
    paintTimer = setTimeout(() => { paintTimer = null; paintDrawings(); }, 1000);
  }

  // Newest prints first (a long gap restarts the cache), then older pages until the chart bars the
  // indicators ask for (printBars) are covered. One load at a time; a call during a load runs once more after.
  async function loadPrints() {
    if (!needPrints() || !state.bars.length) return;
    if (prints.key !== printsKey()) prints = { key: printsKey(), bars: [] };
    const cache = prints;
    if (cache.busy) { cache.again = true; return; }
    cache.busy = true;
    const [symbol, tf] = cache.key.split('|');
    const want = Math.max(...drawn().filter((i) => i.prints).map((i) => i.printBars(values(i))));
    const target = Math.max(state.bars[0].time, state.bars.at(-1).time - want * TF_MS[state.tf]);
    try {
      const last = cache.bars.at(-1);
      const missing = last ? Math.ceil((Date.now() - last.time) / TF_MS[tf]) + 1 : 0;
      if (missing > 1000) cache.bars = [];
      else if (missing) {
        const rows = await fetchHistory(symbol, tf, Date.now() + 1, missing);
        if (rows.length) cache.bars = cache.bars.filter((b) => b.time < rows[0].time).concat(rows);
      }
      while (prints === cache && !(cache.bars[0]?.time <= target) && cache.bars.length < PRINT_MAX) {
        const rows = await fetchHistory(symbol, tf, cache.bars[0]?.time ?? Date.now() + 1, 1000);
        cache.bars = rows.concat(cache.bars);
        if (rows.length < 1000) break; // no older data
      }
    } catch (err) {
      console.error('prints:', err);
    } finally {
      cache.busy = false;
    }
    if (prints !== cache) return;
    paintDrawings();
    if (cache.again) { cache.again = false; await loadPrints(); }
  }
  setInterval(loadPrints, 60_000); // new prints for the forming bars

  // ---------------------------------------------------------------- imbalance levels (server footprint)

  const IMB_MAX_BARS = 1000; // server limit per request
  const IMB_POLL_MS = 10_000; // refresh of the forming bar's provisional zones
  let imb = { key: '', from: null, byTime: new Map() }; // bar time -> candidate zones (public/imbalance.js)

  function imbKey() {
    const s = values(INDICATORS.find((i) => i.id === 'imbalance'));
    const query = `ratio=${s.ratio}&range=${s.range}&volume=${s.volume}&ignoreZero=${s.ignoreZero ? 1 : 0}&ticks=${s.ticks}`;
    return `${state.symbol}|${state.tf}|${query}`;
  }

  // All loaded bars once, older pages as they load, then (recent) the last two bars.
  async function loadImbalance(recent = false) {
    if (!enabled.has('imbalance') || !recorded.has(state.symbol) || !state.bars.length) return;
    const key = imbKey();
    if (imb.key !== key) imb = { key, from: null, byTime: new Map() };
    const cache = imb;
    if (cache.busy) return;
    const ms = TF_MS[state.tf];
    const first = state.bars[0].time;
    let from;
    let to;
    if (cache.from == null) [from, to] = [first, Date.now() + 1];
    else if (first < cache.from) [from, to] = [first, cache.from];
    else if (recent) [from, to] = [state.bars.at(-1).time - ms, Date.now() + 1];
    else return;
    from = Math.max(from, to - IMB_MAX_BARS * ms);
    cache.busy = true;
    try {
      const [symbol, tf, query] = key.split('|');
      const r = await getJson(`/api/imbalance?symbol=${symbol}&tf=${tf}&from=${from}&to=${to}&${query}`);
      if (imb !== cache) return;
      for (const t of cache.byTime.keys()) if (t >= from && t < to) cache.byTime.delete(t); // provisional zones can go
      for (const b of r.bars ?? []) cache.byTime.set(b.t, b.zones);
      cache.from = Math.min(cache.from ?? from, from);
      paintDrawings();
    } catch (err) {
      console.error('imbalance:', err);
    } finally {
      cache.busy = false;
    }
  }
  setInterval(() => loadImbalance(true), IMB_POLL_MS);

  // ---------------------------------------------------------------- DOM (live order book, public/dom.js)

  let depth = null; // feed of the shown symbol while DOM or the heatmap is on (one feed for both)

  // Recorded symbols: the server's full book (src/depth.js) in price buckets, pushed once a second (onDepth).
  function serverDepthFeed(symbol) {
    subscribe(symbol, null, 'depth');
    return { symbol, server: true, book: null, step: null, status: null, stop: () => unsubscribe(symbol, null, 'depth') };
  }

  function syncDom() {
    const on = (id) => Boolean(enabled.has(id) && state.symbol);
    const need = on('dom') || on('heatmap');
    if (depth && (!need || depth.symbol !== state.symbol)) { depth.stop(); depth = null; }
    if (need && !depth) {
      depth = depthRecorded.has(state.symbol)
        ? serverDepthFeed(state.symbol)
        : createDepthFeed(state.symbol, () => { if (domLayer.feed) domLayer.update(); });
    }
    const ind = (id) => INDICATORS.find((i) => i.id === id);
    Object.assign(domLayer, { feed: on('dom') ? depth : null, info: state.info, settings: values(ind('dom')) });
    domLayer.update();
    // the newest candles and heatmap columns stay left of the DOM column
    chart.timeScale().applyOptions({ rightOffsetPixels: on('dom') ? domLayer.settings.width + 8 : 0 });
    heatLayer.set(on('heatmap') ? depth : null, state.info, values(ind('heatmap')));
  }

  // ---------------------------------------------------------------- footprint

  const fetchFootprint = (key, before, limit) => {
    const [symbol, tf] = key.split('|');
    return getJson(`/api/footprint?symbol=${symbol}&tf=${tf}&before=${before}&limit=${limit}`);
  };

  // Footprint mode on a recorded symbol: hide the candle series (the layer paints every bar) and follow
  // the forming footprint bar. Other symbols stay plain candles.
  function startFootprint() {
    const on = mode === 'footprint' && recorded.has(state.symbol);
    fp = on ? { key: `${state.symbol}|${state.tf}`, map: new Map(), step: 0, oldest: null, newest: 0, done: false } : null;
    if (fp) subscribe(state.symbol, state.tf, 'footprint');
    candles.applyOptions(on
      ? { upColor: HIDDEN, downColor: HIDDEN, wickUpColor: HIDDEN, wickDownColor: HIDDEN }
      : { upColor: C.up, downColor: C.down, wickUpColor: C.up, wickDownColor: C.down });
    fpLayer.source = fp;
    fpLayer.update();
    renderHead();
    loadFootprint();
  }

  function stopFootprint() {
    if (fp) unsubscribe(state.symbol, state.tf, 'footprint');
    fp = null;
  }

  // Newest page first, then older pages until the loaded chart bars are covered or recording began.
  async function loadFootprint() {
    const cache = fp;
    if (!cache || !state.bars.length) return;
    if (cache.busy) { cache.again = true; return; }
    cache.busy = true;
    try {
      while (fp === cache && !cache.done && (cache.oldest == null || cache.oldest > state.bars[0].time)) {
        const limit = cache.oldest == null ? Math.min(1000, state.bars.length) : 1000;
        const r = await fetchFootprint(cache.key, cache.oldest ?? Date.now() + 1, limit);
        if (fp !== cache) return;
        cache.step = r.step;
        for (const b of r.bars ?? []) if (!cache.map.has(b.t)) cache.map.set(b.t, b); // keep newer pushes
        if (r.bars?.length) {
          cache.oldest = r.bars[0].t;
          cache.newest = Math.max(cache.newest, r.bars.at(-1).t);
        }
        if (!r.recorded || (r.bars?.length ?? 0) < limit) cache.done = true;
        fpLayer.update();
      }
    } catch (err) {
      console.error('footprint:', err);
    } finally {
      cache.busy = false;
    }
    if (cache.again && fp === cache) { cache.again = false; await loadFootprint(); }
  }

  // A bar's last pushed snapshot can miss its final second of trades; fetch it again once it is closed.
  async function refreshFootprintBar(cache, t) {
    try {
      const r = await fetchFootprint(cache.key, t + 1, 1);
      const bar = r.bars?.[0];
      if (fp === cache && bar?.t === t) { cache.map.set(t, bar); fpLayer.update(); }
    } catch (err) {
      console.error('footprint:', err);
    }
  }

  // ---------------------------------------------------------------- recording holes

  // Where the recorded footprint misses trades, for the loaded bars: shown in footprint mode and with Imbalance
  // Levels (both are built from it). Polled, since a repair or the daily archive can fill a hole any time.
  const GAPS_POLL_MS = 60_000;
  async function loadGaps() {
    const symbol = state.symbol;
    const on = recorded.has(symbol) && state.bars.length && (mode === 'footprint' || enabled.has('imbalance'));
    try {
      const r = on ? await getJson(`/api/footprint/gaps?symbol=${symbol}&from=${state.bars[0].time}&to=${Date.now() + 1}`) : null;
      if (symbol !== state.symbol) return;
      fpLayer.gaps = r?.gaps ?? [];
      fpLayer.update();
    } catch (err) {
      console.error('gaps:', err);
    }
  }
  setInterval(loadGaps, GAPS_POLL_MS);

  // ---------------------------------------------------------------- text

  function renderHead() {
    if (!state.info) { head.textContent = ''; return; }
    const on = INDICATORS.filter((i) => enabled.has(i.id))
      .map((i) => (i.footprint && !recorded.has(state.symbol) ? `${i.label} (TANPA FOOTPRINT)` : i.label)).join('  ');
    const chartType = mode !== 'footprint' ? '' : recorded.has(state.symbol) ? '  FOOTPRINT' : '  FOOTPRINT: SIMBOL TIDAK DIREKAM';
    head.textContent = `${pairName(state.info)}  ${state.tf.toUpperCase()}${chartType}${on ? `  │  ${on}` : ''}`;
  }

  function showLegend(b) {
    if (!b || !state.info) { legend.textContent = state.loading ? 'MEMUAT…' : ''; return; }
    const prev = state.bars.at(-2);
    const chg = prev ? ((b.close - prev.close) / prev.close) * 100 : 0;
    const vol = b.volume.toLocaleString('en', { maximumFractionDigits: 2 });
    const nb = ' ';
    legend.textContent = `O${nb}${fmt(b.open)}  H${nb}${fmt(b.high)}  L${nb}${fmt(b.low)}  C${nb}${fmt(b.close)}  V${nb}${vol}`
      + (hovering ? '' : `  ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`);
  }

  chart.subscribeCrosshairMove((p) => {
    const c = p.seriesData.get(candles);
    hovering = Boolean(c);
    showLegend(c ? { ...c, volume: p.seriesData.get(volume)?.value ?? 0 } : state.bars.at(-1));
    domLayer.hover = p.point ?? null;
    if (domLayer.feed) domLayer.update();
  });

  function render() {
    candles.setData(state.bars.map(toCandle));
    volume.setData(state.bars.map(toVolume));
    updateIndicators(true);
    if (!hovering) showLegend(state.bars.at(-1));
  }

  function drawAlerts() {
    for (const line of alertLines) candles.removePriceLine(line);
    alertLines = alertList
      .filter((a) => !a.triggered_at && a.symbol === state.symbol)
      .map((a) => candles.createPriceLine({
        price: a.price, color: C.alert, lineWidth: 1, lineStyle: LWC.LineStyle.Dashed,
        axisLabelVisible: true, title: `ALERT #${a.id}`,
      }));
  }

  // ---------------------------------------------------------------- data

  const fetchHistory = (symbol, tf, before, limit = PAGE) =>
    getJson(`/api/history?symbol=${symbol}&tf=${tf}&before=${before}&limit=${limit}`);

  async function select(info, tf) {
    const my = ++seq;
    if (state.symbol) unsubscribe(state.symbol, state.tf);
    stopFootprint();
    Object.assign(state, { symbol: info.symbol, info, tf, bars: [], loading: true, noMore: false });
    fpLayer.gaps = [];
    userDrawings.reset();
    candles.applyOptions({ priceFormat: priceFormat(info.tickSize) });
    applyIndicatorFormat();
    renderHead();
    render(); // clear the previous symbol while loading
    drawAlerts();
    subscribe(info.symbol, tf); // subscribe first so no update is lost while history loads
    startFootprint();
    syncDom();
    try {
      const bars = await fetchHistory(info.symbol, tf, Date.now() + 1);
      if (my !== seq) return;
      state.bars = bars;
      render();
      chart.timeScale().scrollToRealTime();
      loadPrints();
      loadFootprint();
      loadImbalance();
      loadGaps();
    } finally {
      if (my === seq) state.loading = false;
    }
  }

  // Scrolled near the left edge -> load the previous page (TradingView: request_more_data).
  async function loadMore() {
    const my = seq;
    state.loading = true;
    try {
      const older = await fetchHistory(state.symbol, state.tf, state.bars[0].time);
      if (my !== seq) return;
      if (!older.length) { state.noMore = true; return; }
      state.bars = older.concat(state.bars);
      render();
      loadFootprint();
      loadImbalance();
      loadGaps();
    } catch (err) {
      console.error(err);
    } finally {
      if (my === seq) state.loading = false;
    }
  }
  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (range && range.from < 20 && !state.loading && !state.noMore && state.bars.length) loadMore();
  });

  return {
    state,
    drawings: userDrawings,
    select,
    reload() {
      if (depth?.server) subscribe(depth.symbol, null, 'depth'); // a new socket starts without subscriptions
      return state.info && select(state.info, state.tf);
    },
    // After the first WebSocket connect: everything select() asked for before the socket was open.
    resubscribe() {
      if (!state.symbol) return;
      subscribe(state.symbol, state.tf);
      if (fp) subscribe(state.symbol, state.tf, 'footprint');
      if (depth?.server) subscribe(depth.symbol, null, 'depth');
    },
    mode: () => mode,
    setMode(next) {
      if (next === mode) return;
      stopFootprint();
      mode = next;
      if (state.symbol) startFootprint();
      loadGaps();
    },
    rowSize: () => fpLayer.row,
    footprintStep: () => fp?.step || null,
    setRowSize(row) {
      fpLayer.row = row;
      fpLayer.update();
    },
    onFootprint(symbol, tf, bar) {
      const cache = fp;
      if (cache?.key !== `${symbol}|${tf}`) return;
      cache.map.set(bar.t, bar);
      const closed = cache.newest;
      if (bar.t > closed) {
        cache.newest = bar.t;
        if (closed) setTimeout(() => refreshFootprintBar(cache, closed), 15_000);
      }
      fpLayer.update();
    },
    onDepth(d) {
      if (!depth?.server || d.symbol !== depth.symbol || !state.info) return;
      Object.assign(depth, { book: bookFromBuckets(d, Number(state.info.tickSize)), step: d.step, status: d.status });
      if (domLayer.feed) domLayer.update();
    },
    lastPrice: () => state.bars.at(-1)?.close ?? null,
    enabledIds: () => [...enabled],
    setIndicators(ids) {
      enabled.clear();
      for (const id of ids) if (INDICATORS.some((i) => i.id === id)) enabled.add(id);
      buildIndicators();
      loadPrints();
      loadImbalance();
      loadGaps();
      syncDom();
    },
    setSettings(map) {
      settings = map;
      paintDrawings();
      syncDom();
      loadPrints(); // a longer Absorption lookback needs older prints
      loadImbalance();
    },
    setAlerts(list) {
      alertList = list;
      drawAlerts();
    },
    onBar(symbol, tf, bar) {
      if (symbol !== state.symbol || tf !== state.tf || !state.bars.length) return;
      const last = state.bars.at(-1);
      if (bar.time < last.time) return;
      if (bar.time === last.time) state.bars[state.bars.length - 1] = bar;
      else state.bars.push(bar);
      candles.update(toCandle(bar));
      volume.update(toVolume(bar));
      updateIndicators(false);
      if (!hovering) showLegend(bar);
    },
  };
}
