// DOM (Level 2): local order book from Binance depth snapshot + diff stream, and price rows for the chart column.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookFromSnapshot, bookFromBuckets, applyDepth, domRows, rowTicks, rowSize, topRows, outOfRange } from '../public/dom.js';

const snap = { lastUpdateId: 100, bids: [['99.00', '2'], ['98.50', '1']], asks: [['101.00', '3']] };
const ev = (U, u, b = [], a = [], extra = {}) => ({ e: 'depthUpdate', E: 5000 + u, U, u, b, a, ...extra });

test('snapshot fills both sides; quantities are numbers', () => {
  const book = bookFromSnapshot(snap, 'spot', 1000);
  assert.equal(book.id, 100);
  assert.deepEqual([...book.bids].map(([p, l]) => [p, l.q]), [[99, 2], [98.5, 1]]);
  assert.deepEqual([...book.asks].map(([p, l]) => [p, l.q]), [[101, 3]]);
  assert.equal(book.bids.get(99).t, 1000);
});

test('spot: drops events the snapshot already has, applies the next, a hole is a gap', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  assert.equal(applyDepth(book, ev(90, 100, [['99.00', '9']])), 'old');
  assert.equal(book.bids.get(99).q, 2);
  assert.equal(applyDepth(book, ev(95, 104, [['99.00', '5'], ['98.50', '0']], [['102.00', '1']])), 'ok');
  assert.equal(book.id, 104);
  assert.equal(book.bids.get(99).q, 5);
  assert.equal(book.bids.get(99).t, 5104);
  assert.equal(book.bids.has(98.5), false); // quantity 0 removes the level
  assert.equal(book.asks.get(102).q, 1);
  assert.equal(applyDepth(book, ev(105, 110)), 'ok');
  assert.equal(applyDepth(book, ev(112, 115)), 'gap'); // 111 missing
});

test('spot: a snapshot older than the first buffered event is a gap', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  assert.equal(applyDepth(book, ev(150, 160)), 'gap');
});

test('perp: first event must straddle the snapshot, then pu chains to the previous u', () => {
  const book = bookFromSnapshot(snap, 'perp', 0);
  assert.equal(applyDepth(book, ev(80, 99, [], [], { pu: 79 })), 'old');
  assert.equal(applyDepth(book, ev(101, 105, [], [], { pu: 100 })), 'gap'); // starts after the snapshot
  const fresh = bookFromSnapshot(snap, 'perp', 0);
  assert.equal(applyDepth(fresh, ev(95, 105, [['99.00', '7']], [], { pu: 94 })), 'ok');
  assert.equal(fresh.bids.get(99).q, 7);
  assert.equal(applyDepth(fresh, ev(106, 108, [], [], { pu: 105 })), 'ok');
  assert.equal(applyDepth(fresh, ev(110, 112, [], [], { pu: 109 })), 'gap'); // pu != 108
});

test('rows: one row per level at k = 1', () => {
  const book = bookFromSnapshot(snap, 'spot', 7);
  const rows = domRows(book, 0.5, 1);
  assert.deepEqual(rows.sort((x, y) => x.lo - y.lo), [
    { side: 'bid', lo: 98.5, hi: 98.5, size: 1, stale: 0, time: 7 },
    { side: 'bid', lo: 99, hi: 99, size: 2, stale: 0, time: 7 },
    { side: 'ask', lo: 101, hi: 101, size: 3, stale: 0, time: 7 },
  ]);
});

test('rows: grouped levels sum their sizes; bids round down, asks up, so sides never share a row', () => {
  const book = bookFromSnapshot({
    lastUpdateId: 1,
    bids: [['100.04', '1'], ['100.01', '2'], ['99.99', '4'], ['99.95', '0.5']],
    asks: [['100.05', '8'], ['100.09', '16'], ['100.10', '32']],
  }, 'spot', 0);
  book.bids.get(100.01).t = 50;
  const rows = domRows(book, 0.01, 5).sort((x, y) => x.lo - y.lo);
  assert.deepEqual(rows, [
    { side: 'bid', lo: 99.95, hi: 99.99, size: 4.5, stale: 0, time: 0 },
    { side: 'bid', lo: 100, hi: 100.04, size: 3, stale: 0, time: 50 },
    { side: 'ask', lo: 100.06, hi: 100.1, size: 48, stale: 0, time: 0 }, // 100.09 + 100.10
    { side: 'ask', lo: 100.01, hi: 100.05, size: 8, stale: 0, time: 0 },
  ].sort((x, y) => x.lo - y.lo));
});

test('coverage: only prices the snapshot spans are complete; a row crossing the edge is dropped', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  assert.deepEqual([book.lo, book.hi], [98.5, 101]);
  // the stream reports changes beyond the snapshot, but unchanged levels out there stay unknown
  applyDepth(book, ev(101, 101, [['97.00', '50'], ['98.00', '4']], [['103.00', '6']]));
  const rows = domRows(book, 0.5, 1).map((r) => r.lo).sort((x, y) => x - y);
  assert.deepEqual(rows, [98.5, 99, 101]);
  const grouped = domRows(book, 0.5, 2).map((r) => [r.side, r.lo, r.hi]); // bid row 98.0-98.5 reaches below 98.5
  assert.deepEqual(grouped.sort(), [['ask', 100.5, 101], ['bid', 99, 99.5]]);
});

test('server buckets: each bucket sits at its lowest price, so rows of whole buckets cover the bucket ranges', () => {
  // step 1 = 2 ticks of 0.5: bid bucket 99 holds 99..99.5, ask bucket 101 holds 100.5..101
  const book = bookFromBuckets({ step: 1, bids: [[99, 5], [98, 1]], asks: [[101, 2], [102, 4, 3]] }, 0.5);
  const rows = (k) => domRows(book, 0.5, k).map((r) => [r.side, r.lo, r.hi, r.size, r.stale]).sort((x, y) => x[1] - y[1]);
  assert.deepEqual(rows(2), [['bid', 98, 98.5, 1, 0], ['bid', 99, 99.5, 5, 0], ['ask', 100.5, 101, 2, 0], ['ask', 101.5, 102, 4, 3]]);
  assert.deepEqual(rows(4), [['bid', 98, 99.5, 6, 0], ['ask', 100.5, 102, 6, 3]]); // two buckets per row; 3 of 6 stale
  assert.equal(outOfRange(book), false); // the server knows the whole book
});

test('out of range: the best bid or ask left the snapshot span', () => {
  const book = bookFromSnapshot(snap, 'spot', 0);
  assert.equal(outOfRange(book), false);
  applyDepth(book, ev(101, 101, [['99.00', '0'], ['98.50', '0'], ['98.00', '1']]));
  assert.equal(outOfRange(book), true); // best bid 98.00 < 98.50
  const up = bookFromSnapshot(snap, 'spot', 0);
  applyDepth(up, ev(101, 101, [], [['101.00', '0'], ['101.50', '1']]));
  assert.equal(outOfRange(up), true);
});

test('row ticks: smallest 1-2-5 step whose row is tall enough', () => {
  assert.equal(rowTicks(10, 3), 1);
  assert.equal(rowTicks(1, 3), 5);
  assert.equal(rowTicks(0.2, 3), 20);
  assert.equal(rowTicks(0.001, 3), 5000);
});

test('row size: MERGE buckets is the smallest row; zoomed out, 1-2-5 groups of it keep rows tall enough', () => {
  assert.equal(rowSize(10, 100, 1), 100);   // 10 px per tick: one bucket of 100 ticks
  assert.equal(rowSize(0.01, 100, 1), 500); // 1 px per bucket: 5 buckets reach 3 px
  assert.equal(rowSize(0.01, 100, 2), 400); // merge 2: 2 px per row, so 2 rows of 2 buckets
  assert.equal(rowSize(1, 1, 3), 3);        // direct feed: 3 ticks
});

test('top rows: indices of the n largest values', () => {
  assert.deepEqual([...topRows([5, 1, 9, 7, 9], 2)].sort(), [2, 4]);
  assert.deepEqual([...topRows([5, 1], 5)].sort(), [0, 1]);
  assert.equal(topRows([1, 2], 0).size, 0);
});
