// Drawing tools v1 (TradingView set). A drawing is { id, tool, pts: [{t, p}], style: {color, width, dash},
// text?, locked? }: anchors are a bar time in ms (may lie past the loaded bars) and a price.
// Each tool works in screen px of the price pane on P = its anchors as {x, y}, with the view
// v = { ctx, W, H, X(t), Y(p), I(t) bar index, fmt(price), ms, font }:
//   n                         anchors to place, one click or tap each
//   draw(v, P, d)             paint
//   hit(v, P, d, x, y, tol)   true when (x, y) is on the drawing
//   handles(v, P, d)?         drag handles [{k, x, y}]; default one per anchor, k = anchor index; k 'body' moves all
//   drag(d, k, at, env)?      move handle k to the anchor at = {t, p, i}; default d.pts[k] = at
//   create(pts, env)?         anchors from the placed points; default as placed
//   coords(d)?                settings fields [{label, k, p, t}]: anchor k's price and/or time; default all of both
//   normalize(d, env)?        keep anchors valid after typed coordinates
//   axis?                     'price' | 'time': which axis labels the anchors get; default both
// env = { round(price), tick, indexOf(t), timeOf(i), priceAt(y) }.
import { distToSegment, extend, FIB_LEVELS, fibPrice, fmtSpan } from './geometry.js';

export const COLORS = ['#ffc766', '#e8a93a', '#5fbf77', '#e0605a', '#4aa3ff', '#c38cff', '#e6e6e6'];
export const DASHES = ['solid', 'dash', 'dot'];
const DASH = { solid: [], dash: [6, 4], dot: [1.5, 3] };
const BG = '#060606';
const POS = { tp: '#5fbf77', sl: '#e0605a', entry: '#e8a93a', tpFill: 'rgba(95, 191, 119, 0.18)', slFill: 'rgba(224, 96, 90, 0.18)' };
const POSITION_BARS = 20; // width of a new long/short
const RISK_PX = 40;       // new stop 40 px from entry, target twice as far (RR 2)

export function rgba(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function pen(v, d, dash = d.style.dash) {
  v.ctx.strokeStyle = d.style.color;
  v.ctx.lineWidth = d.style.width;
  v.ctx.setLineDash(DASH[dash] ?? []);
}

function segment(ctx, a, b) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

function arrowHead(ctx, a, b, size) {
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - size * Math.cos(angle - 0.45), b.y - size * Math.sin(angle - 0.45));
  ctx.lineTo(b.x - size * Math.cos(angle + 0.45), b.y - size * Math.sin(angle + 0.45));
  ctx.closePath();
  ctx.fillStyle = ctx.strokeStyle;
  ctx.fill();
}

// Text in a filled box; align says which side of the box sits at x.
function tag(v, text, x, y, bg, align = 'center') {
  const ctx = v.ctx;
  const w = ctx.measureText(text).width + 8;
  const left = align === 'right' ? x - w : align === 'left' ? x : x - w / 2;
  ctx.fillStyle = bg;
  ctx.fillRect(Math.round(left), Math.round(y - 8), w, 16);
  ctx.fillStyle = BG;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, left + w / 2, y);
}

const inside = (x, y, a, b, tol = 0) => x >= Math.min(a.x, b.x) - tol && x <= Math.max(a.x, b.x) + tol
  && y >= Math.min(a.y, b.y) - tol && y <= Math.max(a.y, b.y) + tol;
const signed = (v, value) => `${value >= 0 ? '+' : ''}${v.fmt(value)}`;
const pct = (from, to) => `${to >= from ? '+' : ''}${(((to - from) / from) * 100).toFixed(2)}%`;

// ---------------------------------------------------------------- lines

function lineTool(label, ends, head = false) {
  return {
    label, n: 2, line: true,
    draw(v, P, d) {
      pen(v, d);
      const [s, e] = ends(P[0], P[1]);
      segment(v.ctx, s, e);
      if (head) arrowHead(v.ctx, P[0], P[1], 8 + 2 * d.style.width);
    },
    hit(v, P, d, x, y, tol) {
      const [s, e] = ends(P[0], P[1]);
      return distToSegment(x, y, s, e) <= tol;
    },
  };
}

const trend = lineTool('TREND LINE', (a, b) => [a, b]);
const ray = lineTool('RAY', (a, b) => [a, extend(a, b)]);
const extended = lineTool('EXTENDED LINE', (a, b) => [extend(b, a), extend(a, b)]);
const arrow = lineTool('ARROW', (a, b) => [a, b], true);

const hline = {
  label: 'HORIZONTAL LINE', n: 1, axis: 'price',
  coords: () => [{ label: 'HARGA', k: 0, p: true, t: false }],
  draw(v, P, d) {
    pen(v, d);
    segment(v.ctx, { x: 0, y: P[0].y }, { x: v.W, y: P[0].y });
    tag(v, v.fmt(d.pts[0].p), v.W - 2, P[0].y, d.style.color, 'right');
  },
  hit: (v, P, d, x, y, tol) => Math.abs(y - P[0].y) <= tol,
  handles: (v, P) => [{ k: 0, x: v.W / 2, y: P[0].y }],
};

const hray = {
  label: 'HORIZONTAL RAY', n: 1,
  draw(v, P, d) {
    pen(v, d);
    segment(v.ctx, P[0], { x: v.W, y: P[0].y });
    tag(v, v.fmt(d.pts[0].p), v.W - 2, P[0].y, d.style.color, 'right');
  },
  hit: (v, P, d, x, y, tol) => x >= P[0].x - tol && Math.abs(y - P[0].y) <= tol,
};

const vline = {
  label: 'VERTICAL LINE', n: 1, axis: 'time',
  coords: () => [{ label: 'WAKTU', k: 0, p: false, t: true }],
  draw(v, P, d) {
    pen(v, d);
    segment(v.ctx, { x: P[0].x, y: 0 }, { x: P[0].x, y: v.H });
  },
  hit: (v, P, d, x, y, tol) => Math.abs(x - P[0].x) <= tol,
  handles: (v, P) => [{ k: 0, x: P[0].x, y: v.H / 2 }],
};

// Anchors: a, b (the main line) and c = {t: a.t, p: a.p + offset}, so a whole-drawing move keeps the offset.
const channel = {
  label: 'PARALLEL CHANNEL', n: 3,
  create([a, b, c], env) {
    const along = b.i === a.i ? a.p : a.p + ((b.p - a.p) * (c.i - a.i)) / (b.i - a.i); // main line price at c
    return [{ t: a.t, p: a.p }, { t: b.t, p: b.p }, { t: a.t, p: env.round(a.p + c.p - along) }];
  },
  lines(v, P, d) {
    const off = d.pts[2].p - d.pts[0].p;
    return [P[0], P[1], { x: P[0].x, y: P[2].y }, { x: P[1].x, y: v.Y(d.pts[1].p + off) }];
  },
  draw(v, P, d) {
    const [a, b, a2, b2] = channel.lines(v, P, d);
    const ctx = v.ctx;
    ctx.fillStyle = rgba(d.style.color, 0.12);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(b2.x, b2.y);
    ctx.lineTo(a2.x, a2.y);
    ctx.closePath();
    ctx.fill();
    pen(v, d);
    segment(ctx, a, b);
    segment(ctx, a2, b2);
    pen(v, d, 'dash');
    ctx.globalAlpha = 0.6;
    segment(ctx, { x: a.x, y: (a.y + a2.y) / 2 }, { x: b.x, y: (b.y + b2.y) / 2 });
  },
  hit(v, P, d, x, y, tol) {
    const [a, b, a2, b2] = channel.lines(v, P, d);
    if (distToSegment(x, y, a, b) <= tol || distToSegment(x, y, a2, b2) <= tol) return true;
    if (a.x === b.x || x < Math.min(a.x, b.x) || x > Math.max(a.x, b.x)) return false;
    const k = (x - a.x) / (b.x - a.x);
    const y1 = a.y + k * (b.y - a.y);
    const y2 = a2.y + k * (b2.y - a2.y);
    return y >= Math.min(y1, y2) && y <= Math.max(y1, y2);
  },
  handles(v, P, d) {
    const [a, b, a2, b2] = channel.lines(v, P, d);
    return [{ k: 0, ...a }, { k: 1, ...b }, { k: 2, x: (a2.x + b2.x) / 2, y: (a2.y + b2.y) / 2 }];
  },
  drag(d, k, at, env) {
    const [a, b, c] = d.pts;
    if (k === 0) d.pts = [{ t: at.t, p: at.p }, b, { t: at.t, p: env.round(at.p + c.p - a.p) }];
    else if (k === 1) d.pts = [a, { t: at.t, p: at.p }, c];
    else d.pts = [a, b, { t: a.t, p: env.round(a.p + at.p - (a.p + b.p) / 2) }]; // mid handle sets the offset
  },
  // #3 is the parallel line's price at #1's time.
  coords: () => [{ label: '#1', k: 0, p: true, t: true }, { label: '#2', k: 1, p: true, t: true }, { label: '#3', k: 2, p: true, t: false }],
  normalize(d) { d.pts[2].t = d.pts[0].t; },
};

// ---------------------------------------------------------------- fibonacci, shapes, text

const fib = {
  label: 'FIB RETRACEMENT', n: 2,
  levels(v, P, d) {
    const left = Math.min(P[0].x, P[1].x);
    const right = Math.max(P[0].x, P[1].x);
    return FIB_LEVELS.map((level) => {
      const price = fibPrice(d.pts[0].p, d.pts[1].p, level);
      return { level, price, y: v.Y(price), left, right };
    });
  },
  draw(v, P, d) {
    const ctx = v.ctx;
    const levels = fib.levels(v, P, d);
    levels.slice(1).forEach((l, n) => {
      ctx.fillStyle = rgba(d.style.color, n % 2 ? 0.05 : 0.1);
      ctx.fillRect(l.left, levels[n].y, l.right - l.left, l.y - levels[n].y);
    });
    pen(v, d);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    for (const l of levels) {
      segment(ctx, { x: l.left, y: l.y }, { x: l.right, y: l.y });
      ctx.fillStyle = d.style.color;
      ctx.fillText(`${l.level} (${v.fmt(l.price)})`, l.left + 4, l.y - 2);
    }
    pen(v, d, 'dash');
    ctx.globalAlpha = 0.5;
    segment(ctx, P[0], P[1]);
  },
  hit(v, P, d, x, y, tol) {
    return distToSegment(x, y, P[0], P[1]) <= tol
      || fib.levels(v, P, d).some((l) => x >= l.left - tol && x <= l.right + tol && Math.abs(y - l.y) <= tol);
  },
};

const rect = {
  label: 'RECTANGLE', n: 2,
  draw(v, P, d) {
    const [a, b] = P;
    v.ctx.fillStyle = rgba(d.style.color, 0.15);
    v.ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    pen(v, d);
    v.ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  },
  hit: (v, P, d, x, y, tol) => inside(x, y, P[0], P[1], tol),
};

const textPx = (d) => 11 + 2 * d.style.width; // the width setting sizes text
const text = {
  label: 'TEXT', n: 1, text: true,
  draw(v, P, d) {
    const ctx = v.ctx;
    ctx.font = `${textPx(d)}px ${v.font}`;
    ctx.fillStyle = d.style.color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(d.text, P[0].x, P[0].y);
  },
  // Monospace font: about 0.62 em per character.
  hit: (v, P, d, x, y, tol) => x >= P[0].x - tol && x <= P[0].x + d.text.length * textPx(d) * 0.62 + tol
    && y >= P[0].y - textPx(d) - 4 - tol && y <= P[0].y + tol,
};

// ---------------------------------------------------------------- measure

function measure(label, withDate) {
  return {
    label, n: 2,
    draw(v, P, d) {
      const [a, b] = P;
      const ctx = v.ctx;
      ctx.fillStyle = rgba(d.style.color, 0.12);
      ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      pen(v, d);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      segment(ctx, { x: mx, y: a.y }, { x: mx, y: b.y });
      arrowHead(ctx, { x: mx, y: a.y }, { x: mx, y: b.y }, 7);
      if (withDate) {
        segment(ctx, { x: a.x, y: my }, { x: b.x, y: my });
        arrowHead(ctx, { x: a.x, y: my }, { x: b.x, y: my }, 7);
      }
      const [p1, p2] = [d.pts[0].p, d.pts[1].p];
      const out = b.y < a.y ? -1 : 1; // labels beyond the second point
      tag(v, `${signed(v, p2 - p1)} (${pct(p1, p2)})`, mx, b.y + out * 14, d.style.color);
      if (withDate) {
        const bars = Math.round(v.I(d.pts[1].t) - v.I(d.pts[0].t));
        tag(v, `${bars} BAR · ${fmtSpan(bars * v.ms)}`, mx, b.y + out * 32, d.style.color);
      }
    },
    hit: (v, P, d, x, y, tol) => inside(x, y, P[0], P[1], tol),
  };
}

// ---------------------------------------------------------------- positions

// Anchors: entry {t1, entry}, target {t2, tp}, stop {t2, sl}.
function position(side) {
  const up = side === 'long' ? 1 : -1; // target side of the entry
  return {
    label: `${side.toUpperCase()} POSITION`, n: 1, styled: false,
    create([at], env) {
      const risk = Math.max(Math.abs(at.p - env.priceAt(at.y + RISK_PX)), env.tick);
      const t2 = env.timeOf(at.i + POSITION_BARS);
      return [{ t: at.t, p: at.p }, { t: t2, p: env.round(at.p + up * 2 * risk) }, { t: t2, p: env.round(at.p - up * risk) }];
    },
    draw(v, P, d) {
      const ctx = v.ctx;
      const [e, tp, sl] = d.pts;
      const left = Math.min(P[0].x, P[1].x);
      const width = Math.abs(P[1].x - P[0].x);
      const mid = left + width / 2;
      ctx.fillStyle = POS.tpFill;
      ctx.fillRect(left, Math.min(P[0].y, P[1].y), width, Math.abs(P[1].y - P[0].y));
      ctx.fillStyle = POS.slFill;
      ctx.fillRect(left, Math.min(P[0].y, P[2].y), width, Math.abs(P[2].y - P[0].y));
      ctx.strokeStyle = POS.entry;
      ctx.lineWidth = 1;
      segment(ctx, { x: left, y: Math.round(P[0].y) + 0.5 }, { x: left + width, y: Math.round(P[0].y) + 0.5 });
      const rr = Math.abs(tp.p - e.p) / Math.abs(e.p - sl.p);
      const out = (y) => (y < P[0].y ? y - 10 : y + 10); // label just outside the zone edge
      tag(v, `TARGET ${v.fmt(tp.p)} ${pct(e.p, tp.p)}`, mid, out(P[1].y), POS.tp);
      tag(v, `STOP ${v.fmt(sl.p)} ${pct(e.p, sl.p)}`, mid, out(P[2].y), POS.sl);
      tag(v, `${side.toUpperCase()} ${v.fmt(e.p)} · RR ${rr.toFixed(2)}`, mid, P[0].y, POS.entry);
    },
    hit: (v, P, d, x, y) => inside(x, y, { x: P[0].x, y: P[1].y }, { x: P[1].x, y: P[2].y }),
    handles: (v, P) => [
      { k: 'tp', x: P[0].x, y: P[1].y }, { k: 'sl', x: P[0].x, y: P[2].y },
      { k: 'body', x: P[0].x, y: P[0].y }, { k: 'width', x: P[1].x, y: P[0].y },
    ],
    drag(d, k, at, env) {
      const [e, tp, sl] = d.pts;
      if (k === 'tp') tp.p = up > 0 ? Math.max(at.p, env.round(e.p + env.tick)) : Math.min(at.p, env.round(e.p - env.tick));
      else if (k === 'sl') sl.p = up > 0 ? Math.min(at.p, env.round(e.p - env.tick)) : Math.max(at.p, env.round(e.p + env.tick));
      else if (k === 'width') tp.t = sl.t = env.timeOf(Math.max(Math.floor(env.indexOf(e.t)) + 1, at.i));
    },
    coords: () => [
      { label: 'ENTRY', k: 0, p: true, t: true }, { label: 'TARGET', k: 1, p: true, t: true }, { label: 'STOP', k: 2, p: true, t: false },
    ],
    normalize(d, env) {
      const [, tp, sl] = d.pts;
      this.drag(d, 'tp', { p: tp.p }, env);
      this.drag(d, 'sl', { p: sl.p }, env);
      this.drag(d, 'width', { i: Math.round(env.indexOf(tp.t)) }, env);
    },
  };
}

export const TOOLS = {
  trend, ray, extended, arrow, hline, hray, vline, channel, fib, rect, text,
  pricerange: measure('PRICE RANGE', false),
  datepricerange: measure('DATE & PRICE RANGE', true),
  long: position('long'),
  short: position('short'),
};

// Settings dialog: the coordinate fields of d, and applying the typed values (one {p?, t?} per field; blank or
// non-numbers keep the anchor's value).
export const coordsOf = (d) => TOOLS[d.tool].coords?.(d) ?? d.pts.map((_, k) => ({ label: `#${k + 1}`, k, p: true, t: true }));
export function applyCoords(d, values, env) {
  coordsOf(d).forEach((f, n) => {
    const v = values[n] ?? {};
    if (f.p && Number.isFinite(v.p)) d.pts[f.k].p = env.round(v.p);
    if (f.t && Number.isFinite(v.t)) d.pts[f.k].t = v.t;
  });
  TOOLS[d.tool].normalize?.(d, env);
}
