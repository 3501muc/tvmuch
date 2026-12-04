// Server depth recorder: the full book kept across resyncs (stale levels), and the price buckets it pushes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookFromSnapshot, applyDepth } from '../public/dom.js';
import { mergeSnapshot, purgeStale, bucketsOf, encodeBook, decodeBook, encodeColumn, historyColumns } from '../src/depth.js';

const snap = { lastUpdateId: 100, bids: [['99.0', '2'], ['98.5', '1']], asks: [['100.0', '3'], ['100.5', '4']] };
const levels = (m) => [...m].map(([p, l]) => [p, l.q, l.stale ?? null]).sort((a, b) => a[0] - b[0]);

test('merge: first snapshot is the plain book', () => {
  const book = mergeSnapshot(null, snap, 'spot', 1000);
  assert.deepEqual(book, bookFromSnapshot(snap, 'spot', 1000));
});

test('merge: snapshot wins inside its span; far levels stay, marked stale since the resync', () => {
  const old = bookFromSnapshot(snap, 'spot', 0);
  // learned from the stream beyond the snapshot span
  applyDepth(old, { E: 5, U: 101, u: 101, b: [['90.0', '50'], ['98.5', '7']], a: [['110.0', '9']] });
  const fresh = { lastUpdateId: 200, bids: [['99.0', '1']], asks: [['100.5', '6']] }; // span 99..100.5
  const book = mergeSnapshot(old, fresh, 'spot', 9000);
  assert.deepEqual([book.lo, book.hi, book.id], [99, 100.5, 200]);
  assert.deepEqual(levels(book.bids), [[90, 50, 9000], [98.5, 7, 9000], [99, 1, null]]);
  assert.deepEqual(levels(book.asks), [[100.5, 6, null], [110, 9, 9000]]); // ask 100.0 is inside the span: gone
});

test('merge: crossed far levels are dropped; a level already stale keeps its first stale time', () => {
  const old = mergeSnapshot(bookFromSnapshot(snap, 'spot', 0), { lastUpdateId: 150, bids: [['99.0', '1']], asks: [['100.0', '1']] }, 'spot', 500);
  assert.equal(old.bids.get(98.5).stale, 500);
  // price jumped up: the new snapshot spans 101..103, so old bids above it and old asks below it cannot exist
  old.bids.set(104, { q: 2, t: 0 });
  const up = mergeSnapshot(old, { lastUpdateId: 300, bids: [['101.0', '1']], asks: [['103.0', '1']] }, 'spot', 800);
  assert.deepEqual(levels(up.bids), [[98.5, 1, 500], [99, 1, 800], [101, 1, null]]);
  assert.deepEqual(levels(up.asks), [[103, 1, null]]);
});

test('stale level becomes fresh again on its next update', () => {
  const old = bookFromSnapshot(snap, 'spot', 0);
  applyDepth(old, { E: 5, U: 101, u: 101, b: [['90.0', '50']], a: [] });
  const book = mergeSnapshot(old, { lastUpdateId: 200, bids: [['99.0', '1']], asks: [['100.0', '1']] }, 'spot', 9000);
  assert.equal(book.bids.get(90).stale, 9000);
  applyDepth(book, { E: 9100, U: 201, u: 201, b: [['90.0', '40']], a: [] });
  assert.deepEqual(book.bids.get(90), { q: 40, t: 9100 });
});

test('purge: stale levels past the TTL or crossed by the fresh book go; fresh levels stay', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  book.bids.set(90, { q: 1, t: 0, stale: 1000 });      // old ghost
  book.bids.set(91, { q: 1, t: 0, stale: 5000 });      // young
  book.asks.set(98, { q: 1, t: 0, stale: 5000 });      // below the best fresh bid 99: traded through
  book.asks.set(120, { q: 1, t: 0, stale: 5000 });
  purgeStale(book, 7000, 3000);
  assert.deepEqual(levels(book.bids), [[91, 1, 5000], [98.5, 1, null], [99, 2, null]]);
  assert.deepEqual(levels(book.asks), [[100, 3, null], [100.5, 4, null], [120, 1, 5000]]);
});

test('buckets: bids floor and asks ceil to whole steps, summed; nearest the price first; stale part; counts', () => {
  const book = bookFromSnapshot({
    lastUpdateId: 1,
    bids: [['99.9', '1'], ['99.0', '2'], ['98.9', '0.123456']],
    asks: [['100.0', '3'], ['100.1', '4'], ['101.0', '5'], ['101.1', '1']],
  }, 'perp', 0);
  book.asks.get(101.1).stale = 1;
  book.asks.get(101).stale = 1;
  assert.deepEqual(bucketsOf(book, 1, 0.1), {
    bids: [[99, 3], [98, 0.12346]],             // 99.9 + 99.0 in [99, 100); 98.9 rounded to 5 digits
    asks: [[100, 3], [101, 9, 5], [102, 1, 1]], // 100.1 + 101.0 in (100, 101], of which 5 stale
    levels: 7,
    stale: 2,
  });
});

test('saved book: round trip; loaded levels are stale since the save unless they already were', () => {
  const book = bookFromSnapshot(snap, 'perp', 0);
  book.bids.get(98.5).stale = 400;
  const saved = decodeBook(encodeBook(book, 10, 123), 5000);
  assert.deepEqual([saved.step, saved.learningSince], [10, 123]);
  assert.deepEqual(levels(saved.book.bids), [[98.5, 1, 400], [99, 2, 5000]]);
  assert.deepEqual(levels(saved.book.asks), [[100, 3, 5000], [100.5, 4, 5000]]);
  // the first snapshot after the restart replaces its span and keeps the rest stale
  const next = mergeSnapshot(saved.book, { lastUpdateId: 9, bids: [['99.0', '7']], asks: [['100.0', '1']] }, 'perp', 6000);
  assert.deepEqual(levels(next.bids), [[98.5, 1, 400], [99, 7, null]]);
  assert.deepEqual(levels(next.asks), [[100, 1, null], [100.5, 4, 5000]]);
});

test('history: one column per candle, the book at its close drawn over the candle, filtered like the live map', () => {
  // step 1 = 2 ticks of 0.5; stored at the minute boundaries 120 s and 180 s
  const rows = [
    { t: 120_000, data: encodeColumn({ step: 1, bids: [[99, 5], [98, 1]], asks: [[101, 2, 2]] }) },
    { t: 180_000, data: encodeColumn({ step: 1, bids: [[99, 0.5]], asks: [[101, 8]] }) },
  ];
  assert.deepEqual(historyColumns(rows, 60_000, 0.5, { filter: 'KOIN', minCoin: 2, minUsd: 0 }), [
    { t: 60_000, d: 60_000, ticks: [198, 201], sizes: [5, 2], min: 2 }, // ask bucket 101 sits at 100.5 = tick 201
    { t: 120_000, d: 60_000, ticks: [201], sizes: [8], min: 2 },
  ]);
});
