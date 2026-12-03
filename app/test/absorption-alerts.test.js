// Absorption alerts: the zones a heavy absorption bar can meet, and which one it meets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imbalanceZones, hvnZones, zoneHit, absorptionAlertSettings } from '../src/absorption-alerts.js';
import { INPUTS } from '../public/orderflow.js';

const H = 3600e3;
const bar = (i, low, high, close, extra = {}) => ({ time: i * H, open: close, high, low, close, volume: 10, ...extra });

test('imbalance zone is open from the close of the bar that made it until the close of the bar that touched it', () => {
  const zbars = [bar(0, 100, 110, 108), bar(1, 104, 109, 107), bar(2, 101, 106, 105)];
  // buy zone 101-103 under bar 0's close; bar 1 stays above it, bar 2 reaches it
  const zones = imbalanceZones(zbars, '1h', (t) => (t === 0 ? [{ side: 'buy', top: 103, bottom: 101, ratio: 600, volume: 5 }] : []));
  assert.deepEqual(zones, [{ kind: 'IMBALANCE', side: 'buy', top: 103, bottom: 101, from: 1 * H, until: 3 * H }]);
});

test('imbalance zone not touched yet stays open', () => {
  const zbars = [bar(0, 100, 110, 108), bar(1, 104, 109, 107)];
  const zones = imbalanceZones(zbars, '1h', (t) => (t === 0 ? [{ side: 'sell', top: 120, bottom: 118, ratio: 600, volume: 5 }] : []));
  assert.equal(zones[0].until, Infinity);
  assert.equal(zones[0].from, H);
});

test('HVN zone is open from the end of its period until the close of the bar that touched it', () => {
  const s = { ...Object.fromEntries(INPUTS.hvn.map((i) => [i.key, i.def])), profTf: '1D', rows: 10, smooth: 0, minRows: 1, grace: 0 };
  const D = 24 * H;
  // day 0: 24 hourly bars, most volume at 100-101; day 1 stays above, then its last bar comes back down
  const zbars = [];
  for (let k = 0; k < 24; k++) zbars.push({ time: k * H, open: 100, high: k === 0 ? 110 : 101, low: 100, close: 100.5, volume: k === 0 ? 1 : 100 });
  for (let k = 24; k < 48; k++) zbars.push({ time: k * H, open: 120, high: 121, low: k === 47 ? 100.5 : 120, close: 120.5, volume: 1 });
  const zones = hvnZones(zbars, '1h', s, []);
  assert.equal(zones.length, 1);
  const [z] = zones;
  assert.equal(z.kind, 'HVN');
  assert.equal(z.side, null);
  assert.equal(z.from, D); // day 0 complete at the first bar of day 1
  assert.equal(z.until, 48 * H); // touched by bar 47, open until it closed
  assert.ok(z.bottom <= 100 && z.top >= 101);
});

const zone = (over) => ({ kind: 'IMBALANCE', side: 'sell', top: 112, bottom: 109, from: 0, until: Infinity, ...over });
const ha = bar(5, 100, 111, 102); // bearish candidate: close in the lower half

test('buyers absorbed (bearish HA) at a sell zone above the close', () => {
  const z = zone();
  assert.equal(zoneHit(ha, false, [z]), z);
});

test('sellers absorbed (bullish HA) at a buy zone below the close', () => {
  const up = bar(5, 100, 111, 109);
  const z = zone({ side: 'buy', top: 101, bottom: 98 });
  assert.equal(zoneHit(up, true, [z]), z);
});

test('a zone on the wrong side is not a hit', () => {
  assert.equal(zoneHit(ha, false, [zone({ side: 'buy' })]), undefined); // buy zone for a bearish HA
  assert.equal(zoneHit(ha, true, [zone()]), undefined); // sell zone for a bullish HA
  assert.equal(zoneHit(ha, false, [zone({ top: 102, bottom: 98 })]), undefined); // middle 100 under the close 102
});

test('HVN counts on both sides, by its position against the close', () => {
  const above = zone({ kind: 'HVN', side: null });
  const below = zone({ kind: 'HVN', side: null, top: 101, bottom: 98 });
  assert.equal(zoneHit(ha, false, [below, above]), above);
  assert.equal(zoneHit(bar(5, 100, 111, 109), true, [above, below]), below);
});

test('the bar range must reach the zone', () => {
  assert.equal(zoneHit(ha, false, [zone({ top: 115, bottom: 111.5 })]), undefined);
  assert.ok(zoneHit(ha, false, [zone({ top: 115, bottom: 111 })])); // touching the high counts
});

test('the zone must be open when the bar opened', () => {
  assert.equal(zoneHit(ha, false, [zone({ from: 5 * H + 1 })]), undefined); // made after
  assert.equal(zoneHit(ha, false, [zone({ until: 5 * H })]), undefined); // touched by an earlier zone bar
  assert.ok(zoneHit(ha, false, [zone({ from: 5 * H, until: 5 * H + 1 })]));
});

test('settings: modes, zone timeframe, inputs clamped to their bounds', () => {
  const s = absorptionAlertSettings({
    heavy: true, zone: 'yes', zoneTf: '1h',
    absorption: { volLen: 1.2, heavyMult: 3, deltaMin: 5, atrLen: 'x' },
    hvn: { profTf: '2D', rows: 1000 },
    imbalance: { ratio: 300 },
  });
  assert.equal(s.heavy, true);
  assert.equal(s.zone, false);
  assert.equal(s.zoneTf, '1h');
  assert.equal(s.absorption.volLen, 2); // rounded, then raised to the minimum
  assert.equal(s.absorption.heavyMult, 3);
  assert.equal(s.absorption.deltaMin, 1);
  assert.equal(s.absorption.atrLen, 14);
  assert.equal(s.hvn.profTf, 'AUTO');
  assert.equal(s.hvn.rows, 200);
  assert.equal(s.imbalance.ratio, 300);
});
