// Drawing tools on the price pane: one series primitive paints the current symbol's drawings; pointer handling
// places them (one click or tap per anchor), selects, and drags a handle or the whole drawing (chart panning
// is off during a drag); snapshots give undo/redo per symbol. Saved per symbol in this browser, anchored by
// time so a drawing stays put on every timeframe. When logged in (remote() gives the API), each symbol also syncs
// with the server after a change, on opening the symbol, on returning to the page and every 30 seconds.
import { store, fmtPrice, priceFormat } from '../lib.js';
import { TOOLS, COLORS } from './tools.js';
import { indexOf, timeOf, magnetPrice, snap45 } from './geometry.js';
import { canon, diff, isEmpty, merge } from './sync.js';

const HISTORY = 100; // undo steps per symbol
const SYNC_DELAY = 1000;  // after the last local change
const SYNC_POLL = 30_000; // pick up other devices' changes
const HANDLE = 4;    // drawn radius of a handle, px
const CURSOR = { tp: 'ns-resize', sl: 'ns-resize', width: 'ew-resize', body: 'move' };

const defaultStyle = (tool) => ({ color: tool === 'fib' ? COLORS[1] : COLORS[0], width: 1, dash: 'solid' });

// The long/short tool kept { symbol: [{ id, side, t1, t2, entry, tp, sl }] } under 'positions'.
export function migratePositions(old) {
  return Object.fromEntries(Object.entries(old ?? {}).map(([symbol, list]) => [symbol, list.map((p) => ({
    id: p.id, tool: p.side, style: defaultStyle(p.side),
    pts: [{ t: p.t1, p: p.entry }, { t: p.t2, p: p.tp }, { t: p.t2, p: p.sl }],
  }))]));
}

// remote(): { get(symbol), post(symbol, {upsert, remove}) } resolving to the server's list, or null (local only).
export function createDrawings({ chart, series, container, state, tfMs, font, onChange, remote = () => null }) {
  const ts = chart.timeScale();
  let all = store.get('drawings', null) ?? migratePositions(store.get('positions', {})); // symbol -> drawings
  const prefs = { magnet: store.get('drawMagnet', false), locked: store.get('drawLocked', false), hidden: store.get('drawHidden', false) };
  let placing = null;  // { tool, pts: anchors placed so far }
  let selected = null; // id
  let drag = null;
  let hover = null;    // mouse position while placing, for the preview
  let press = null;    // pointer down while placing; released without moving = a click that places an anchor
  let shift = false;
  let size = { W: 0, H: 0 };
  const stacks = new Map(); // symbol -> { undo: [json], redo: [json] }

  const list = () => all[state.symbol] ?? [];
  const find = (id) => list().find((d) => d.id === id) ?? null;
  const changed = () => { primitive.requestUpdate?.(); onChange(); };
  const tick = () => Number(state.info.tickSize);

  function write(symbol, next) {
    all = { ...all, [symbol]: next };
    if (!next.length) delete all[symbol];
    store.set('drawings', all);
  }
  // A local change: keep it and send it to the server shortly.
  function setList(next) {
    write(state.symbol, next);
    schedule(state.symbol);
  }
  function save() {
    store.set('drawings', all);
    schedule(state.symbol);
  }

  // ---------------------------------------------------------------- server sync

  let synced = store.get('drawingsSynced', {}); // symbol -> the server's list at the last sync
  const timers = new Map();
  const syncing = new Set();
  const again = new Set();
  const copy = (v) => JSON.parse(JSON.stringify(v));

  function schedule(symbol, ms = SYNC_DELAY) {
    if (!symbol || !remote()) return;
    clearTimeout(timers.get(symbol));
    timers.set(symbol, setTimeout(() => { timers.delete(symbol); sync(symbol); }, ms));
  }

  // Send local changes since the last sync (or just read), then take the server's list plus any edit made
  // while the request ran. One request per symbol at a time; never while a drawing is being dragged.
  async function sync(symbol) {
    const api = remote();
    if (!api || !symbol) return;
    if (syncing.has(symbol)) { again.add(symbol); return; }
    syncing.add(symbol);
    try {
      const sent = copy(all[symbol] ?? []);
      const changes = diff(synced[symbol] ?? [], sent);
      const server = isEmpty(changes) ? await api.get(symbol) : await api.post(symbol, changes);
      if (drag) { again.add(symbol); return; }
      const later = diff(sent, all[symbol] ?? []);
      synced = { ...synced, [symbol]: server };
      store.set('drawingsSynced', synced);
      const next = merge(server, later);
      if (canon(next) !== canon(all[symbol] ?? [])) {
        write(symbol, next);
        if (symbol === state.symbol) {
          if (!find(selected)) selected = null;
          changed();
        }
      }
      if (!isEmpty(later)) again.add(symbol);
    } catch (err) {
      console.error('drawings sync:', err.message);
    } finally {
      syncing.delete(symbol);
      if (again.delete(symbol)) schedule(symbol);
    }
  }

  // Symbols with changes not on the server yet (made offline or before logging in), plus the open one.
  function syncAll() {
    const symbols = new Set([...Object.keys(all), ...Object.keys(synced)]);
    for (const symbol of symbols) if (!isEmpty(diff(synced[symbol] ?? [], all[symbol] ?? []))) sync(symbol);
    sync(state.symbol);
  }
  setInterval(() => sync(state.symbol), SYNC_POLL);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(state.symbol); });

  const env = {
    round: (v) => Number((Math.round(v / tick()) * tick()).toFixed(priceFormat(state.info.tickSize).precision)),
    get tick() { return tick(); },
    indexOf: (t) => indexOf(state.bars, tfMs[state.tf], t),
    timeOf: (i) => timeOf(state.bars, tfMs[state.tf], i),
    priceAt: (y) => series.coordinateToPrice(y),
  };
  const view = {
    // logicalToCoordinate gives 0 for a fractional index: interpolate between the two bars.
    X(t) {
      const i = env.indexOf(t);
      const lo = Math.floor(i);
      const x0 = ts.logicalToCoordinate(lo);
      if (x0 == null || i === lo) return x0;
      const x1 = ts.logicalToCoordinate(lo + 1);
      return x1 == null ? null : x0 + (i - lo) * (x1 - x0);
    },
    Y: (p) => series.priceToCoordinate(p),
    I: env.indexOf,
    fmt: (v) => fmtPrice(state.info.tickSize, v),
    get ms() { return tfMs[state.tf]; },
    get W() { return size.W; },
    get H() { return size.H; },
    font,
  };

  function screen(d) {
    const P = d.pts.map((pt) => ({ x: view.X(pt.t), y: view.Y(pt.p) }));
    return P.some((q) => q.x == null || q.y == null) ? null : P;
  }
  const handlesOf = (d, P) => TOOLS[d.tool].handles?.(view, P, d) ?? P.map((q, k) => ({ k, ...q }));

  // Anchor under (x, y): the nearest bar, price on the tick grid or, with the magnet, the bar's O/H/L/C.
  function anchorAt(x, y, magnet = prefs.magnet) {
    const logical = ts.coordinateToLogical(x);
    const price = series.coordinateToPrice(y);
    if (logical == null || price == null) return null;
    const i = Math.round(logical);
    const bar = magnet ? state.bars[i] : null;
    const p = (bar && magnetPrice(bar, y, view.Y)) ?? env.round(price);
    return { i, t: env.timeOf(i), p, x, y };
  }

  // Shift on a line end: 45° steps from the other end.
  function constrained(x, y, other) {
    if (!shift || !other) return anchorAt(x, y);
    const q = snap45({ x: view.X(other.t), y: view.Y(other.p) }, { x, y });
    return anchorAt(q.x, q.y, false);
  }

  // ---------------------------------------------------------------- paint

  function paintHandles(ctx, hs) {
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffc766';
    ctx.fillStyle = '#060606';
    for (const h of hs) {
      ctx.beginPath();
      ctx.arc(h.x, h.y, HANDLE, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  function paint(d, ctx) {
    const P = screen(d);
    if (!P) return null;
    ctx.save();
    ctx.font = `11px ${font}`;
    TOOLS[d.tool].draw({ ...view, ctx, W: size.W, H: size.H }, P, d);
    ctx.restore();
    return P;
  }

  function draw(ctx) {
    if (prefs.hidden || !state.bars.length || !state.info) return;
    for (const d of list()) {
      const P = paint(d, ctx);
      if (P && d.id === selected && !d.locked) paintHandles(ctx, handlesOf(d, P));
    }
    if (!placing?.pts.length) return;
    const tool = TOOLS[placing.tool];
    const at = hover && (tool.line ? constrained(hover.x, hover.y, placing.pts[0]) : anchorAt(hover.x, hover.y));
    const pts = at ? [...placing.pts, at] : placing.pts;
    if (pts.length === tool.n) {
      paint({ tool: placing.tool, pts: tool.create ? tool.create(pts, env) : pts, style: defaultStyle(placing.tool), text: 'TEKS' }, ctx);
    } else if (pts.length === 2) { // channel before its third point: the main line
      paint({ tool: 'trend', pts, style: defaultStyle(placing.tool) }, ctx);
    }
    paintHandles(ctx, placing.pts.map((pt) => ({ x: view.X(pt.t), y: view.Y(pt.p) })));
  }

  const primitive = {
    attached({ requestUpdate }) { primitive.requestUpdate = requestUpdate; },
    paneViews: () => [{
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          size = { W: mediaSize.width, H: mediaSize.height };
          draw(context);
        }),
      }),
    }],
  };
  series.attachPrimitive(primitive);

  // ---------------------------------------------------------------- history

  function stack() {
    if (!stacks.has(state.symbol)) stacks.set(state.symbol, { undo: [], redo: [] });
    return stacks.get(state.symbol);
  }
  function remember(before = JSON.stringify(list())) {
    const s = stack();
    s.undo.push(before);
    if (s.undo.length > HISTORY) s.undo.shift();
    s.redo = [];
  }
  function restore(from, to) {
    const s = stack();
    if (!s[from].length) return false;
    s[to].push(JSON.stringify(list()));
    setList(JSON.parse(s[from].pop()));
    if (!find(selected)) selected = null;
    changed();
    return true;
  }

  // ---------------------------------------------------------------- pointer

  // A handle of the selected drawing, else the body of the top-most drawing under (x, y).
  function hit(x, y, touch) {
    if (prefs.hidden || prefs.locked || !state.bars.length || !state.info) return null;
    const sel = find(selected);
    const P = sel && !sel.locked && screen(sel);
    if (P) {
      const h = handlesOf(sel, P).find((q) => Math.hypot(x - q.x, y - q.y) <= (touch ? 16 : 8));
      if (h) return { d: sel, k: h.k };
    }
    for (const d of [...list()].reverse()) {
      const Q = screen(d);
      if (Q && TOOLS[d.tool].hit({ ...view, W: size.W, H: size.H }, Q, d, x, y, touch ? 12 : 6)) return { d, k: 'body' };
    }
    return null;
  }

  const point = (e) => {
    const r = container.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // Capture phase, before the chart sees the event: grabbing a drawing turns chart panning off for the drag.
  container.addEventListener('pointerdown', (e) => {
    shift = e.shiftKey;
    if (e.button > 0) return;
    if (placing) { press = { id: e.pointerId, ...point(e) }; return; } // the chart still pans on a drag
    const { x, y } = point(e);
    const h = hit(x, y, e.pointerType !== 'mouse');
    if (!h) {
      if (selected) { selected = null; changed(); }
      return;
    }
    selected = h.d.id;
    if (!h.d.locked) {
      drag = { d: h.d, k: h.k, x0: x, y0: y, orig: h.d.pts.map((p) => ({ ...p })), before: JSON.stringify(list()) };
      chart.applyOptions({ handleScroll: false, handleScale: false });
      container.setPointerCapture(e.pointerId);
    }
    e.preventDefault();
    e.stopPropagation();
    changed();
  }, { capture: true });

  container.addEventListener('pointermove', (e) => {
    shift = e.shiftKey;
    const { x, y } = point(e);
    if (!drag) {
      if (placing) {
        hover = e.pointerType === 'mouse' ? { x, y } : null;
        primitive.requestUpdate?.();
      } else if (e.pointerType === 'mouse') {
        const h = hit(x, y, false);
        container.style.cursor = h ? CURSOR[h.k] ?? 'pointer' : '';
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const { d, k, orig } = drag;
    if (k === 'body') {
      const l0 = ts.coordinateToLogical(drag.x0);
      const l1 = ts.coordinateToLogical(x);
      const p0 = series.coordinateToPrice(drag.y0);
      const p1 = series.coordinateToPrice(y);
      if (l0 == null || l1 == null || p0 == null || p1 == null) return;
      const di = Math.round(l1 - l0);
      d.pts = orig.map((o) => ({ t: env.timeOf(env.indexOf(o.t) + di), p: env.round(o.p + p1 - p0) }));
    } else {
      const tool = TOOLS[d.tool];
      const at = tool.line ? constrained(x, y, d.pts[1 - k]) : anchorAt(x, y);
      if (!at) return;
      if (tool.drag) tool.drag(d, k, at, env);
      else d.pts[k] = { t: at.t, p: at.p };
    }
    primitive.requestUpdate?.();
  }, { capture: true });

  const endDrag = (e) => {
    if (!drag) return;
    if (JSON.stringify(list()) !== drag.before) {
      remember(drag.before);
      save();
    }
    drag = null;
    chart.applyOptions({ handleScroll: true, handleScale: true });
    if (container.hasPointerCapture(e.pointerId)) container.releasePointerCapture(e.pointerId);
    changed();
  };
  // Own click detection: the chart drops a second click within 500 ms (its double-click window), which loses
  // the second point of a quickly placed line.
  container.addEventListener('pointerup', (e) => {
    if (press?.id === e.pointerId) {
      const { x, y } = point(e);
      const moved = Math.hypot(x - press.x, y - press.y) > 5; // a pan, not a click
      press = null;
      if (!moved) place(x, y);
      return;
    }
    endDrag(e);
  }, { capture: true });
  container.addEventListener('pointercancel', (e) => { press = null; endDrag(e); }, { capture: true });
  container.addEventListener('pointerleave', () => { if (hover) { hover = null; primitive.requestUpdate?.(); } });

  function place(x, y) {
    const pane = chart.paneSize(0); // price pane at the top left; not the scales or indicator panes
    if (!placing || x > pane.width || y > pane.height || !state.bars.length || !state.info) return;
    const tool = TOOLS[placing.tool];
    const at = tool.line && placing.pts.length === 1 ? constrained(x, y, placing.pts[0]) : anchorAt(x, y);
    if (!at) return;
    placing.pts.push(at);
    if (placing.pts.length < tool.n) { changed(); return; }
    const pts = tool.create ? tool.create(placing.pts, env) : placing.pts.map(({ t, p }) => ({ t, p }));
    const d = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      tool: placing.tool, pts, style: defaultStyle(placing.tool), ...(tool.text ? { text: 'TEKS' } : {}),
    };
    remember();
    setList([...list(), d]);
    placing = null;
    hover = null;
    selected = d.id;
    changed();
  }

  // ---------------------------------------------------------------- api

  function setPref(key, value) {
    prefs[key] = value;
    store.set({ magnet: 'drawMagnet', locked: 'drawLocked', hidden: 'drawHidden' }[key], value);
    if (value && key !== 'magnet') { selected = null; placing = null; }
    changed();
  }

  return {
    tool: () => placing?.tool ?? null,
    selected: () => find(selected),
    count: () => list().length,
    prefs: () => ({ ...prefs }),
    setPref,
    canUndo: () => Boolean(stacks.get(state.symbol)?.undo.length),
    canRedo: () => Boolean(stacks.get(state.symbol)?.redo.length),
    undo: () => restore('undo', 'redo'),
    redo: () => restore('redo', 'undo'),
    syncAll,
    // Start placing a tool (again: stop); null = the cursor.
    setTool(id) {
      placing = id && placing?.tool !== id ? { tool: id, pts: [] } : null;
      selected = null;
      hover = null;
      if (placing && prefs.hidden) setPref('hidden', false);
      if (placing && prefs.locked) setPref('locked', false);
      changed();
    },
    // Change the selected drawing (style, text, lock) as one undo step.
    edit(fn) {
      const d = find(selected);
      if (!d) return;
      const before = JSON.stringify(list());
      fn(d);
      if (JSON.stringify(list()) !== before) {
        remember(before);
        save();
      }
      changed();
    },
    removeSelected() {
      if (!find(selected)) return false;
      remember();
      setList(list().filter((d) => d.id !== selected));
      selected = null;
      changed();
      return true;
    },
    removeAll() {
      if (!list().length) return;
      remember();
      setList([]);
      selected = null;
      changed();
    },
    // Esc: stop placing, else drop the selection. True when there was something to cancel.
    cancel() {
      if (!placing && !selected) return false;
      placing = null;
      selected = null;
      hover = null;
      changed();
      return true;
    },
    // Symbol changed: drop placing and selection, paint that symbol's drawings, fetch the server's.
    reset() {
      placing = null;
      selected = null;
      drag = null;
      hover = null;
      primitive.requestUpdate?.();
      sync(state.symbol);
    },
  };
}
