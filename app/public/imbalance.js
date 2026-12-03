// Imbalance Levels: port of the ATAS indicator "Imbalance Levels" (Imbalance Levels.dll v1.0.0.0), same rules as
// ../../imbalance_levels.pine. Shared by the server (detect, needs per-tick footprint) and the browser
// (levels: close filter and touch rule over the chart bars).

// ticks: exchange ticks per price level; 0 = AUTO, the footprint chart's row (the DLL uses 1 tick).
export const IMBALANCE_DEFAULTS = { ratio: 500, range: 3, volume: 0, ignoreZero: false, ticks: 0 };

// One bar's candidate zones. rows: [[price, buy, sell], ...] ascending, traded levels only (empty ticks skipped).
// Diagonal pairs (i, i+1): buy imbalance when buy[i+1] > ratio% x sell[i], sell imbalance when
// sell[i] > ratio% x buy[i+1]. At least `range` consecutive flags make a zone. The close filter is applied
// later (levels), because the bar's close is not part of the footprint.
// Returns [{side: 'buy'|'sell', top, bottom, ratio (percent, max in zone), volume}].
// The pair test and ratio use integer quantities in units of 1e-8 (Binance's finest), exact like the DLL's decimal
// while the level quantity and ratio% x the opposite one stay under ~9e5 coins (products below 2^53); beyond that it
// is as accurate as float.
const Q = 1e8;
export function detect(rows, { ratio, range, volume, ignoreZero }) {
  const n = rows.length;
  const out = [];
  for (const side of ['buy', 'sell']) {
    const bull = side === 'buy';
    const flag = new Array(n).fill(false);
    const r = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) {
      const other = bull ? rows[i][2] : rows[i + 1][1];
      const aggr = bull ? rows[i + 1][1] : rows[i][2];
      const o = Math.round(other * Q);
      const a = Math.round(aggr * Q);
      const thr = o * ratio; // x100 on both sides
      if (!(ignoreZero && thr === 0) && a * 100 > thr) {
        flag[i] = true;
        r[i] = o > 0 ? Math.floor((a * 100) / o) : ratio;
      }
    }
    let count = 0;
    let start = 0;
    for (let j = 0; j <= n; j++) {
      if (j < n && flag[j]) {
        if (count === 0) start = j;
        count++;
        continue;
      }
      if (count >= range) {
        const last = j - 1;
        const lo = bull ? rows[start][0] : rows[Math.max(start - 1, 0)][0];
        const hi = bull ? rows[Math.min(last + 1, n - 1)][0] : rows[last][0];
        let vol = 0;
        let maxR = 0;
        for (let k = start; k <= last; k++) {
          vol += bull ? rows[Math.min(k + 1, n - 1)][1] : rows[k][2];
          maxR = Math.max(maxR, r[k]);
        }
        if (vol >= volume) {
          out.push({ side, top: Math.max(lo, hi), bottom: Math.min(lo, hi), ratio: Math.trunc(maxR), volume: vol });
        }
      }
      count = 0;
    }
  }
  return out;
}

// Label texts as in the DLL: 650 -> "6.5x"; 120000 -> "120k".
export const fmtRatio = (r) => `${Number((r / 100).toFixed(1))}x`;
export function fmtVolume(v) {
  if (v >= 1e6) return `${Number((v / 1e6).toFixed(1))}m`;
  if (v >= 1e3) return `${Number((v / 1e3).toFixed(1))}k`;
  return v >= 10 ? v.toFixed(0) : String(Number(v.toFixed(2))); // crypto: small sizes keep two decimals
}

// Zones over the chart bars (oldest first, {time, high, low, close}); zonesAt(time) gives a bar's candidates.
// A buy zone counts when its middle is below the bar's close (support), a sell zone when above (resistance).
// A zone ends at the first later bar that reaches it: low <= top (support), high >= bottom (resistance).
// Returns [{i: bar index, end: bar index | null (still open), side, top, bottom, ratio, volume}].
export function levels(bars, zonesAt) {
  const out = [];
  const open = [];
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    for (let k = open.length - 1; k >= 0; k--) {
      const z = open[k];
      if (z.side === 'buy' ? bar.low <= z.top : bar.high >= z.bottom) {
        z.end = i;
        open.splice(k, 1);
      }
    }
    for (const c of zonesAt(bar.time) ?? []) {
      const mid = (c.top + c.bottom) / 2;
      if (c.side === 'buy' ? mid < bar.close : mid > bar.close) {
        const z = { ...c, i, end: null };
        out.push(z);
        open.push(z);
      }
    }
  }
  return out;
}
