// Golden cases for the Imbalance Levels rules (see public/imbalance.js and ../../imbalance_levels.pine).
import test from 'node:test';
import assert from 'node:assert/strict';
import { detect, levels, IMBALANCE_DEFAULTS } from '../public/imbalance.js';

const P = IMBALANCE_DEFAULTS; // ratio 500, range 3, volume 0, ignoreZero off

// [price, buy, sell]: buy[1..3] are 5.5x the sell one level below.
const BUY_STACK = [[100, 1, 2], [101, 11, 2], [102, 11, 2], [103, 11, 4], [104, 5, 1]];

test('buy zone spans start..last+1 and sums the upper buys', () => {
  assert.deepEqual(detect(BUY_STACK, P), [{ side: 'buy', top: 103, bottom: 100, ratio: 550, volume: 33 }]);
});

test('ratio comparison is strict', () => {
  const rows = BUY_STACK.map((r) => [...r]);
  rows[1][1] = 10; // exactly 500% of 2
  assert.deepEqual(detect(rows, P), []); // only two flags left
  assert.deepEqual(detect(rows, { ...P, range: 2 }), [{ side: 'buy', top: 103, bottom: 101, ratio: 550, volume: 22 }]);
});

// Quantities are decimals (the DLL uses decimal): no float rounding at the threshold or in the ratio.
test('exact threshold in crypto quantities is not an imbalance', () => {
  // 0.00035 is exactly 500% of 0.00007; in float 0.00007 * 500 / 100 = 0.00034999...
  const rows = [[100, 0, 0.00007], [101, 0.00035, 0.00007], [102, 0.00035, 0.00007], [103, 0.00035, 0]];
  assert.deepEqual(detect(rows, P), []);
});

test('zone ratio is exact for crypto quantities', () => {
  // 0.00007 / 0.00001 * 100 = 699.99999... in float
  const rows = [[100, 0, 0.00001], [101, 0.00007, 0.00001], [102, 0.00007, 0.00001], [103, 0.00007, 0]];
  assert.equal(detect(rows, P)[0].ratio, 700);
});

test('minimum zone volume is inclusive', () => {
  assert.equal(detect(BUY_STACK, { ...P, volume: 33 }).length, 1);
  assert.equal(detect(BUY_STACK, { ...P, volume: 34 }).length, 0);
});

test('a zero opposite side counts unless ignoreZero, with the setting as ratio', () => {
  const rows = [[100, 1, 0], [101, 1, 0], [102, 1, 0], [103, 1, 0]];
  assert.deepEqual(detect(rows, P), [{ side: 'buy', top: 103, bottom: 100, ratio: 500, volume: 3 }]);
  assert.deepEqual(detect(rows, { ...P, ignoreZero: true }), []);
});

test('sell zone spans start-1..last and sums the lower sells', () => {
  const rows = [[100, 1, 0], [101, 0.5, 6], [102, 0.5, 6], [103, 0.5, 6], [104, 1, 1]];
  assert.deepEqual(detect(rows, P), [{ side: 'sell', top: 103, bottom: 100, ratio: 1200, volume: 18 }]);
});

test('fewer than two levels give nothing', () => {
  assert.deepEqual(detect([[100, 5, 0]], P), []);
  assert.deepEqual(detect([], P), []);
});

test('close filter and touch rule', () => {
  const bars = [
    { time: 1, high: 105, low: 99, close: 104 },
    { time: 2, high: 106, low: 104, close: 105 }, // reaches the resistance (high >= 105), not the support
    { time: 3, high: 105, low: 102.5, close: 103 }, // reaches the support (low <= 103)
    { time: 4, high: 103, low: 101, close: 102 },
  ];
  const zones = {
    1: [
      { side: 'buy', top: 103, bottom: 100, ratio: 600, volume: 1 }, // mid 101.5 < close 104: support
      { side: 'sell', top: 106, bottom: 105, ratio: 700, volume: 2 }, // mid 105.5 > close 104: resistance
      { side: 'buy', top: 106, bottom: 104, ratio: 800, volume: 3 }, // mid 105 above close: dropped
    ],
    4: [{ side: 'sell', top: 110, bottom: 108, ratio: 900, volume: 4 }], // newest bar: still open
  };
  // Bar 1's own low (99) does not end its own zones.
  assert.deepEqual(levels(bars, (t) => zones[t]), [
    { side: 'buy', top: 103, bottom: 100, ratio: 600, volume: 1, i: 0, end: 2 },
    { side: 'sell', top: 106, bottom: 105, ratio: 700, volume: 2, i: 0, end: 1 },
    { side: 'sell', top: 110, bottom: 108, ratio: 900, volume: 4, i: 3, end: null },
  ]);
});
