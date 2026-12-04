// Liquidity heatmap: the size filter applied to each book sample, and the screen columns built from the samples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookFromSnapshot, bookFromBuckets, applyDepth } from '../public/dom.js';
import { heatLevels, heatColumns, clipMax } from '../public/heatmap.js';

const snap = { lastUpdateId: 1, bids: [['99.0', '5'], ['98.5', '1'], ['98.0', '12']], asks: [['100.0', '2'], ['100.5', '20']] };
const pairs = (r) => [...r.ticks].map((t, i) => [t, r.sizes[i]]);

test('KOIN: levels of at least minCoin, as tick indices; levels beyond the snapshot span are left out', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  applyDepth(book, { E: 1, U: 2, u: 2, b: [['90.0', '50']], a: [] }); // outside the span: unknown book there
  const r = heatLevels(book, 0.5, { filter: 'KOIN', minCoin: 5, minUsd: 0 });
  assert.deepEqual(pairs(r), [[198, 5], [196, 12], [201, 20]]);
  assert.equal(r.min, 5);
});

test('USD: levels whose price x size reaches minUsd', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  const r = heatLevels(book, 0.5, { filter: 'USD', minCoin: 0, minUsd: 1000 });
  assert.deepEqual(pairs(r), [[196, 12], [201, 20]]); // 98 x 12 = 1176, 100.5 x 20 = 2010
  assert.equal(r.min, null);
});

test('AUTO: the largest 10% of the levels', () => {
  const bids = Array.from({ length: 10 }, (_, i) => [String(90 + i), String(i + 1)]);   // sizes 1..10
  const asks = Array.from({ length: 10 }, (_, i) => [String(100 + i), String(i + 11)]); // sizes 11..20
  const r = heatLevels(bookFromSnapshot({ lastUpdateId: 1, bids, asks }, 'spot', 0), 1, { filter: 'AUTO', minCoin: 0, minUsd: 0 });
  assert.deepEqual(pairs(r), [[108, 19], [109, 20]]);
  assert.equal(r.min, 19);
});

test('columns: samples under 1 px apart share a column, a row keeps its largest size; a hole stays empty', () => {
  const s = (t, ticks, sizes) => ({ t, ticks: Int32Array.from(ticks), sizes: Float32Array.from(sizes) });
  const samples = [s(0, [10, 11], [1, 2]), s(500, [10], [4]), s(2000, [10], [1]), s(20_000, [12], [3])];
  const cols = heatColumns(samples, (t) => t / 1000, 2, 21_000, 100); // 1 px per second, rows of 2 ticks
  assert.deepEqual(cols.map((c) => [c.x0, c.x1, [...c.rows]]), [
    [0, 2, [[5, 4]]],   // ticks 10 + 11 = 3 at 0 s, then 4 at 0.5 s: the row keeps 4
    [2, 5, [[5, 1]]],   // the next sample is 18 s later: this one lasts 3 s, then nothing
    [20, 21, [[6, 3]]], // the newest lasts until now
  ]);
});

test('columns: samples off screen are skipped', () => {
  const s = (t) => ({ t, ticks: Int32Array.from([1]), sizes: Float32Array.from([1]) });
  const cols = heatColumns([s(0), s(1000), s(2000)], (t) => t / 1000 - 1.5, 1, 3000, 1); // screen 0..1 px
  assert.deepEqual(cols.map((c) => [c.x0, c.x1]), [[-0.5, 0.5], [0.5, 1.5]]);
});

test('server buckets: one level per bucket, rows of whole buckets', () => {
  // step 1 = 2 ticks of 0.5: bid bucket 99 holds 99..99.5 (ticks 198-199), ask bucket 101 holds 100.5..101
  const book = bookFromBuckets({ step: 1, bids: [[99, 5]], asks: [[101, 2]] }, 0.5);
  const r = heatLevels(book, 0.5, { filter: 'KOIN', minCoin: 1, minUsd: 0 });
  assert.deepEqual(pairs(r), [[198, 5], [201, 2]]);
  const cols = heatColumns([{ t: 0, ...r }], (t) => t / 1000, 2, 1000, 100);
  assert.deepEqual([...cols[0].rows], [[99, 5], [100, 2]]); // the ask row is one tick below its bucket (100..100.5)
});

test('columns: a stored column lasts its candle (d), never past the next sample; live samples keep the hole limit', () => {
  const s = (t, d) => ({ t, d, ticks: Int32Array.from([1]), sizes: Float32Array.from([1]) });
  const samples = [s(0, 60_000), s(60_000, 60_000), s(150_000)]; // two stored 1m columns, then a live sample
  const cols = heatColumns(samples, (t) => t / 1000, 1, 160_000, 1000);
  assert.deepEqual(cols.map((c) => [c.x0, c.x1]), [[0, 60], [60, 120], [150, 153]]); // 120..150: nothing known
});

test('colour scale: clipped at the 98th percentile, so one wall does not flatten the rest', () => {
  assert.equal(clipMax([...Array(99).fill(1), 1000]), 1);
  assert.equal(clipMax([3]), 3);
  assert.equal(clipMax([]), 0);
});
