// Order-flow overlays (public/orderflow.js):
// - Big Trades: big_trade_absorption.pine with the real taker side (audit C1/C2);
// - Absorption: absorption_detector.pine with the bar's real taker delta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bigTrades, absorption } from '../public/orderflow.js';

const H = 3600e3;
const TEAL = 'rgba(79, 179, 191';
const RED = 'rgba(224, 96, 90';
const sideOf = (m) => (m.fill ?? m.color).startsWith(TEAL) ? 'buy' : (m.fill ?? m.color).startsWith(RED) ? 'sell' : '?';

// ---------------------------------------------------------------- Big Trades

const bars = (n) => Array.from({ length: n }, (_, i) => ({ time: i * H }));
// Prints of bar i, one minute apart, each [taker buy, taker sell, close]. The body is drawn red on purpose:
// the side must come from the taker volumes, not from the candle.
const prints = (perBar) => perBar.flatMap((list, i) => list.map(([buy, sell, close = 100], k) => ({
  time: i * H + k * 60e3, open: close + 1, close, volume: buy + sell, takerBuy: buy,
})));
const big = (per, s) => bigTrades(bars(per.length), prints(per), '1h', { sdMult: 1, lookback: 2, minVol: 0, ...s })
  .map((m) => ({ i: m.i, side: sideOf(m), price: m.price, text: m.text }));

test('big trades: each print splits into its taker buy part and taker sell part', () => {
  // Bar 0 parts [2, 2]: threshold 2. Bar 1 parts: buy 3, sell 1, buy 0, sell 4, buy 2, sell 2.
  const per = [[[2, 2]], [[3, 1, 101], [0, 4, 99], [2, 2, 100]]];
  assert.deepEqual(big(per, { lookback: 1 }), [
    { i: 1, side: 'buy', price: 101, text: '5' }, // 3 + 2, at the largest buy part
    { i: 1, side: 'sell', price: 99, text: '6' }, // 4 + 2
  ]);
});

test('big trades: threshold = mean + k sd of the parts of the previous `lookback` bars only', () => {
  // Bar 3 sees bars 1-2: parts [1, 3, 1, 3], mean 2, sd 1, threshold 3. With bar 0 (100) or bar 3 itself in the
  // window the threshold would be higher. Bar 2 sees bars 0-1 and nothing qualifies there.
  const per = [[[100, 0]], [[1, 3]], [[1, 3]], [[3, 0]]];
  assert.deepEqual(big(per), [{ i: 3, side: 'buy', price: 100, text: '3' }]);
  per[3] = [[2.999, 0]];
  assert.deepEqual(big(per), []);
});

test('big trades: no marks during the first `lookback` bars', () => {
  assert.deepEqual(big([[[1, 1]], [[50, 0]], [[1, 0]]]), []);
});

test('big trades: prints without taker volume are left out of the statistics and the marks', () => {
  const ps = prints([[[2, 2]], [], [[2, 0]]]);
  ps.splice(1, 0, { time: H, open: 101, close: 100, volume: 100 }); // bar 1: no takerBuy
  assert.deepEqual(bigTrades(bars(3), ps, '1h', { sdMult: 1, lookback: 1, minVol: 0 }), []); // bar 2: window empty
});

test('big trades: summed volume at the largest qualifying part; minVol filters the sum', () => {
  const per = [[[1, 1]], [[2, 0, 102], [5, 0, 105], [3, 0, 103]]];
  const [m] = bigTrades(bars(2), prints(per), '1h', { sdMult: 1, lookback: 1, minVol: 10 });
  assert.deepEqual({ i: m.i, side: sideOf(m), price: m.price, text: m.text }, { i: 1, side: 'buy', price: 105, text: '10' });
  assert.equal(m.d, 60); // the only bubble is the largest
  assert.match(m.fill, /, 0\.9\)$/);
  assert.deepEqual(bigTrades(bars(2), prints(per), '1h', { sdMult: 1, lookback: 1, minVol: 10.01 }), []);
});

// ---------------------------------------------------------------- Absorption

// Bar 0 range 20, bars 1-3 range 10 with the close inside: true range = high - low. ATR(2), Wilder:
// seed (20 + 10) / 2 = 15 at bar 1, then 12.5, 11.25 at bar 3. Volume 10 each, taker buy 5 (delta 0).
const base = () => [
  { low: 100, high: 120, close: 110 },
  { low: 105, high: 115, close: 110 },
  { low: 105, high: 115, close: 110 },
  { low: 105, high: 115, close: 110 },
].map((b, i) => ({ time: i * H, open: b.close, volume: 10, takerBuy: 5, ...b }));
const S = { volLen: 2, volMult: 1.5, heavyMult: 2.5, rangeMax: 1, deltaMin: 0.2, atrLen: 2 };
const NOW = 10 * H; // every test bar has closed
// Candidate bar 4: volume 2x the previous two bars, range 11 <= ATR 11.25, close in the upper half.
const absorb = (bar, s = {}, now = NOW) => absorption([...base(), { time: 4 * H, open: 105, low: 100, high: 111, close: 110,
  volume: 20, takerBuy: 6, ...bar }], '1h', { ...S, ...s }, now)
  .map((m) => ({ i: m.i, side: sideOf(m), up: m.up, price: m.price, text: m.text }));

test('absorption bullish: sellers aggressive (delta <= -20%) but the close holds the upper half', () => {
  // delta (6 - 14) / 20 = -0.4. Range 11 passes only with the Wilder ATR (11.25); an SMA ATR would be 10.
  assert.deepEqual(absorb({}), [{ i: 4, side: 'buy', up: true, price: 100, text: '' }]);
});

test('absorption bearish: buyers aggressive but the close stays in the lower half', () => {
  assert.deepEqual(absorb({ takerBuy: 14, close: 101 }), [{ i: 4, side: 'sell', up: false, price: 111, text: '' }]);
});

test('absorption heavy: volume >= heavyMult x average', () => {
  assert.deepEqual(absorb({ volume: 30, takerBuy: 9 }), [{ i: 4, side: 'buy', up: true, price: 100, text: 'HA' }]);
});

test('absorption needs every condition', () => {
  assert.deepEqual(absorb({ high: 111.5 }), [], 'range 11.5 > ATR 11.25');
  assert.deepEqual(absorb({ close: 105 }), [], 'close below the middle (105.5)');
  assert.deepEqual(absorb({ takerBuy: 9 }), [], 'delta -10%');
  assert.deepEqual(absorb({ volume: 14, takerBuy: 4 }), [], 'volume 1.4x');
  assert.deepEqual(absorb({ takerBuy: undefined }), [], 'no taker data');
});

test('absorption: the average and the ATR come from the previous bars only', () => {
  // Bar 4 in its own average: (10 + 15) / 2 = 12.5, 15 / 12.5 = 1.2 < 1.5. Against bars 2-3: 1.5.
  assert.equal(absorb({ volume: 15, takerBuy: 4.5 }).length, 1);
  assert.deepEqual(absorb({}, { volLen: 5 }), [], 'not enough bars for the average');
});

test('absorption: the forming bar gets no marker', () => {
  assert.deepEqual(absorb({}, {}, 5 * H - 1), []);
  assert.equal(absorb({}, {}, 5 * H).length, 1);
});
