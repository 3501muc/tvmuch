// Geometry of the drawing tools: time <-> index, hit tests, handle drags, fib prices, magnet, 45° constraint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexOf, timeOf, distToSegment, snap45, fibPrice, FIB_LEVELS, magnetPrice, magnetPx, fmtSpan, lockAxis, fmtAxisTime,
} from '../public/drawings/geometry.js';
import { TOOLS, coordsOf, applyCoords } from '../public/drawings/tools.js';
import { migratePositions } from '../public/drawings/index.js';

const bars = [{ time: 0 }, { time: 60 }, { time: 120 }, { time: 600 }]; // gap after the third bar
const ms = 60;

// Screen: 1 px per second of time, y = 1000 - price; tick 0.1.
const view = { X: (t) => t, Y: (p) => 1000 - p, I: (t) => indexOf(bars, ms, t), fmt: (v) => v.toFixed(1), ms, W: 800, H: 600 };
const env = {
  round: (v) => Math.round(v * 10) / 10, tick: 0.1,
  indexOf: (t) => indexOf(bars, ms, t), timeOf: (i) => timeOf(bars, ms, i), priceAt: (y) => 1000 - y,
};
const screen = (d) => d.pts.map((pt) => ({ x: view.X(pt.t), y: view.Y(pt.p) }));
const style = { color: '#ffc766', width: 1, dash: 'solid' };

test('time <-> index: between bars, across a gap, extrapolated both ways', () => {
  assert.equal(indexOf(bars, ms, 90), 1.5);
  assert.equal(indexOf(bars, ms, 360), 2.5); // half way through the 120..600 gap
  assert.equal(indexOf(bars, ms, 720), 5);
  assert.equal(indexOf(bars, ms, -120), -2);
  for (const i of [-2, 0, 1, 1.5, 2.5, 3, 7]) assert.equal(indexOf(bars, ms, timeOf(bars, ms, i)), i);
});

test('distance to a segment clamps to its ends', () => {
  assert.equal(distToSegment(5, 3, { x: 0, y: 0 }, { x: 10, y: 0 }), 3);
  assert.equal(distToSegment(13, 4, { x: 0, y: 0 }, { x: 10, y: 0 }), 5);
});

test('trend hits between its ends only; ray and extended line beyond them', () => {
  const d = { tool: 'trend', pts: [{ t: 100, p: 900 }, { t: 200, p: 800 }], style }; // screen (100,100) -> (200,200)
  const P = screen(d);
  assert.ok(TOOLS.trend.hit(view, P, d, 150, 152, 6));
  assert.ok(!TOOLS.trend.hit(view, P, d, 300, 300, 6));
  assert.ok(TOOLS.ray.hit(view, P, d, 300, 300, 6));
  assert.ok(!TOOLS.ray.hit(view, P, d, 50, 50, 6));
  assert.ok(TOOLS.extended.hit(view, P, d, 50, 50, 6));
});

test('horizontal and vertical lines hit across the whole pane', () => {
  const d = { tool: 'hline', pts: [{ t: 100, p: 500 }], style };
  assert.ok(TOOLS.hline.hit(view, screen(d), d, 700, 503, 6));
  assert.ok(!TOOLS.hray.hit(view, screen(d), d, 50, 500, 6)); // left of a horizontal ray's start
  assert.ok(TOOLS.vline.hit(view, screen(d), d, 104, 20, 6));
});

test('fib retracement: 0 at the second point, 1 at the first', () => {
  assert.deepEqual(FIB_LEVELS.map((l) => Number(fibPrice(100, 200, l).toFixed(6))), [200, 176.4, 161.8, 150, 138.2, 121.4, 100, 38.2]);
  const d = { tool: 'fib', pts: [{ t: 100, p: 100 }, { t: 300, p: 200 }], style };
  assert.ok(TOOLS.fib.hit(view, screen(d), d, 200, 1000 - 138.2, 3)); // on the 0.618 line
  assert.ok(!TOOLS.fib.hit(view, screen(d), d, 400, 1000 - 138.2, 3)); // right of the drawing
});

test('magnet snaps to the nearest O/H/L/C within the pixel range only', () => {
  const bar = { open: 100, high: 110, low: 95, close: 105 };
  const yOf = (p) => 1000 - p;
  assert.equal(magnetPrice(bar, 1000 - 108, yOf, 12), 110);
  assert.equal(magnetPrice(bar, 1000 - 96, yOf, 12), 95);
  assert.equal(magnetPrice(bar, 1000 - 140, yOf, 12), null);
});

test('magnet: weak within 50 px, strong at any distance, Ctrl flips it', () => {
  const bar = { open: 100, high: 110, low: 95, close: 105 };
  const yOf = (p) => 1000 - p;
  assert.equal(magnetPrice(bar, 1000 - 155, yOf, magnetPx('weak', false)), 110); // 45 px above the high
  assert.equal(magnetPrice(bar, 1000 - 165, yOf, magnetPx('weak', false)), null); // 55 px
  assert.equal(magnetPrice(bar, 1000 - 400, yOf, magnetPx('strong', false)), 110);
  assert.equal(magnetPrice(bar, 1000 - 101, yOf, magnetPx('strong', false)), 100); // nearest of the four
  assert.equal(magnetPx(null, false), null);
  assert.equal(magnetPx(null, true), Infinity); // Ctrl with the magnet off: strong
  assert.equal(magnetPx('weak', true), null); // Ctrl with the magnet on: off
  assert.equal(magnetPx('strong', true), null);
});

test('shift keeps a line end on 45° steps', () => {
  assert.deepEqual(snap45({ x: 0, y: 0 }, { x: 10, y: 1 }), { x: 10, y: 0 });
  assert.deepEqual(snap45({ x: 0, y: 0 }, { x: 1, y: -10 }), { x: 0, y: -10 });
  const q = snap45({ x: 0, y: 0 }, { x: 10, y: 8 });
  assert.ok(Math.abs(q.x - 9) < 1e-9 && Math.abs(q.y - 9) < 1e-9);
});

test('shift with bars: the end sits on a bar centre and the angle stays exact', () => {
  const bar = (x) => Math.round(x / 4) * 4; // bar centres every 4 px
  assert.deepEqual(snap45({ x: 0, y: 0 }, { x: 10, y: 8 }, bar), { x: 8, y: 8 }); // projection 9,9 -> bar 8
  assert.deepEqual(snap45({ x: 0, y: 0 }, { x: 10, y: -1 }, bar), { x: 12, y: 0 });
  assert.deepEqual(snap45({ x: 1, y: 0 }, { x: 2, y: -10 }, bar), { x: 1, y: -10 }); // vertical: the other end's bar
  assert.deepEqual(snap45({ x: 0, y: 0 }, { x: -10, y: 9 }, bar), { x: -8, y: 8 });
});

test('shift while moving a drawing keeps it on the main axis of the move', () => {
  assert.deepEqual(lockAxis(40, -12), { dx: 40, dy: 0 });
  assert.deepEqual(lockAxis(12, -40), { dx: 0, dy: -40 });
});

test('axis time label reads like the chart crosshair', () => {
  assert.equal(fmtAxisTime(new Date(2026, 11, 3, 4, 5).getTime()), "03 Dec '26 04:05");
});

test('settings coordinates: which fields each tool shows', () => {
  const hl = { tool: 'hline', pts: [{ t: 0, p: 10 }], style };
  assert.deepEqual(coordsOf(hl).map((f) => [f.k, f.p, f.t]), [[0, true, false]]);
  const vl = { tool: 'vline', pts: [{ t: 0, p: 10 }], style };
  assert.deepEqual(coordsOf(vl).map((f) => [f.k, f.p, f.t]), [[0, false, true]]);
  const tr = { tool: 'trend', pts: [{ t: 0, p: 10 }, { t: 60, p: 20 }], style };
  assert.deepEqual(coordsOf(tr).map((f) => [f.label, f.p, f.t]), [['#1', true, true], ['#2', true, true]]);
});

test('settings coordinates: typed values are rounded and kept valid', () => {
  const d = { tool: 'trend', pts: [{ t: 0, p: 10 }, { t: 60, p: 20 }], style };
  applyCoords(d, [{ p: 11.234, t: 60 }, { p: 25, t: 120 }], env);
  assert.deepEqual(d.pts, [{ t: 60, p: 11.2 }, { t: 120, p: 25 }]);
  applyCoords(d, [{ p: NaN, t: NaN }, {}], env); // blank fields keep their values
  assert.deepEqual(d.pts, [{ t: 60, p: 11.2 }, { t: 120, p: 25 }]);
  // channel: the parallel line's point stays at the first point's time
  const ch = { tool: 'channel', pts: [{ t: 0, p: 100 }, { t: 120, p: 120 }, { t: 0, p: 120 }], style };
  applyCoords(ch, [{ t: 60 }, {}, { p: 130 }], env);
  assert.deepEqual(ch.pts, [{ t: 60, p: 100 }, { t: 120, p: 120 }, { t: 60, p: 130 }]);
  // long: target above and stop below the entry, both at the end time, end after the start
  const lg = { tool: 'long', pts: [{ t: 60, p: 500 }, { t: 600, p: 580 }, { t: 600, p: 460 }], style };
  applyCoords(lg, [{}, { p: 400, t: 0 }, { p: 650 }], env);
  assert.deepEqual(lg.pts.map((q) => q.p), [500, 500.1, 499.9]);
  assert.equal(lg.pts[1].t, timeOf(bars, ms, 2)); // at least one bar after the entry
  assert.equal(lg.pts[2].t, lg.pts[1].t);
});

test('long position: created at RR 2, target and stop stay on their side of the entry', () => {
  const at = { i: 1, t: 60, p: 500, y: 500 };
  const d = { tool: 'long', pts: TOOLS.long.create([at], env), style };
  assert.deepEqual(d.pts.map((p) => p.p), [500, 580, 460]); // risk = 40 px = 40 price
  assert.equal(d.pts[1].t, timeOf(bars, ms, 21));
  TOOLS.long.drag(d, 'tp', { p: 400 }, env);
  assert.equal(d.pts[1].p, 500.1);
  TOOLS.long.drag(d, 'sl', { p: 650 }, env);
  assert.equal(d.pts[2].p, 499.9);
  TOOLS.long.drag(d, 'width', { i: -5 }, env);
  assert.equal(d.pts[1].t, timeOf(bars, ms, 2)); // at least one bar wide
  const s = { tool: 'short', pts: TOOLS.short.create([at], env), style };
  assert.ok(s.pts[1].p < 500 && s.pts[2].p > 500);
});

test('parallel channel keeps its offset when an end of the main line moves', () => {
  const a = { i: 0, t: 0, p: 100 };
  const b = { i: 2, t: 120, p: 120 };
  const c = { i: 1, t: 60, p: 130 }; // main line is at 110 there: offset +20
  const d = { tool: 'channel', pts: TOOLS.channel.create([a, b, c], env), style };
  assert.deepEqual(d.pts, [{ t: 0, p: 100 }, { t: 120, p: 120 }, { t: 0, p: 120 }]);
  TOOLS.channel.drag(d, 0, { t: 60, p: 90 }, env);
  assert.deepEqual(d.pts[2], { t: 60, p: 110 });
  TOOLS.channel.drag(d, 2, { p: 75 }, env); // mid handle: main line mid price is 105, offset -30
  assert.equal(d.pts[2].p - d.pts[0].p, -30);
});

test('positions saved by the old long/short tool become drawings', () => {
  const out = migratePositions({ BTCUSDT: [{ id: 'x', side: 'short', t1: 1, t2: 2, entry: 10, tp: 8, sl: 11 }] });
  assert.equal(out.BTCUSDT[0].tool, 'short');
  assert.deepEqual(out.BTCUSDT[0].pts, [{ t: 1, p: 10 }, { t: 2, p: 8 }, { t: 2, p: 11 }]);
});

test('durations read as days, hours, minutes', () => {
  assert.equal(fmtSpan(90 * 60e3), '1h 30m');
  assert.equal(fmtSpan(-(2 * 86400e3 + 4 * 3600e3)), '2d 4h');
  assert.equal(fmtSpan(0), '0m');
});
