// Pure geometry for the drawing tools (no DOM): bar time <-> bar index, distances, line extension, the Shift
// 45° constraint, Fibonacci prices, magnet snapping, durations. Shared by the browser and the unit tests.

// Bar index of time t: fractional between bars (a line drawn on 1m keeps its slope on 1h) and extrapolated
// with the timeframe beyond both ends of the loaded bars (drawings reach into the future).
export function indexOf(bars, ms, t) {
  const last = bars.length - 1;
  if (t >= bars[last].time) return last + (t - bars[last].time) / ms;
  if (t <= bars[0].time) return (t - bars[0].time) / ms;
  let lo = 0;
  let hi = last;
  while (lo < hi) { // last bar opening at or before t
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].time <= t) lo = mid; else hi = mid - 1;
  }
  return lo + (t - bars[lo].time) / (bars[lo + 1].time - bars[lo].time);
}

// Inverse of indexOf.
export function timeOf(bars, ms, i) {
  const last = bars.length - 1;
  if (i >= last) return Math.round(bars[last].time + (i - last) * ms);
  if (i <= 0) return Math.round(bars[0].time + i * ms);
  const lo = Math.floor(i);
  return Math.round(bars[lo].time + (i - lo) * (bars[lo + 1].time - bars[lo].time));
}

// Distance from (x, y) to the segment a-b, px.
export function distToSegment(x, y, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const k = len2 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2)) : 0;
  return Math.hypot(x - (a.x + k * dx), y - (a.y + k * dy));
}

// A point far beyond b on the ray a -> b (ray and extended lines end off-screen).
export function extend(a, b, far = 1e5) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (!len) return { x: b.x, y: b.y };
  return { x: a.x + ((b.x - a.x) / len) * far, y: a.y + ((b.y - a.y) / len) * far };
}

// Shift while placing or dragging a line end: keep `to` on the nearest multiple of 45° from `from`. With bar(x)
// (the nearest bar centre) the end sits on a bar and y follows, so 45° stays exact; vertical keeps from's bar.
export function snap45(from, to, bar) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const exact = (v) => (Math.abs(v) < 1e-9 ? 0 : v); // horizontal / vertical stay exact
  const ux = exact(Math.cos(angle));
  const uy = exact(Math.sin(angle));
  const len = dx * ux + dy * uy;
  const q = { x: from.x + ux * len, y: from.y + uy * len };
  if (!bar || !ux) return q;
  const x = bar(q.x);
  return { x, y: from.y + (x - from.x) * Math.sign(uy) * Math.sign(ux) }; // slope 0 or ±1
}

// Shift while moving a whole drawing: only along the main axis of the move.
export const lockAxis = (dx, dy) => (Math.abs(dx) >= Math.abs(dy) ? { dx, dy: 0 } : { dx: 0, dy });

// Fib retracement as in TradingView: level 0 at the second point, 1 at the first, 1.618 beyond the first.
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618];
export const fibPrice = (p1, p2, level) => p2 + (p1 - p2) * level;

// Magnet reach in px as TradingView: weak 50, strong any distance; Ctrl flips it (off -> strong, on -> off).
// null = no magnet.
export function magnetPx(mode, ctrl) {
  if (ctrl) return mode ? null : Infinity;
  return mode === 'strong' ? Infinity : mode === 'weak' ? 50 : null;
}

// Magnet: the bar's open/high/low/close nearest to screen y when within px pixels, else null.
export function magnetPrice(bar, y, yOf, px) {
  let best = null;
  let dist = px;
  for (const v of [bar.open, bar.high, bar.low, bar.close]) {
    const d = Math.abs(yOf(v) - y);
    if (d <= dist) { best = v; dist = d; }
  }
  return best;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
// Local time for the time-axis label of an anchor: "03 Dec '26 04:05".
export function fmtAxisTime(ms) {
  const d = new Date(ms);
  return `${two(d.getDate())} ${MONTHS[d.getMonth()]} '${two(d.getFullYear() % 100)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// 90 minutes -> "1h 30m", 2 days 4 hours -> "2d 4h".
export function fmtSpan(ms) {
  const m = Math.round(Math.abs(ms) / 60e3);
  const parts = [[Math.floor(m / 1440), 'd'], [Math.floor((m % 1440) / 60), 'h'], [m % 60, 'm']];
  return parts.filter(([n]) => n).map(([n, unit]) => `${n}${unit}`).join(' ') || '0m';
}
