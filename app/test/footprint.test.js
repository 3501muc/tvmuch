// Recording holes: is the stored part of today complete (src/footprint.js init), and where are the holes
// (the chart's marker)?
import test from 'node:test';
import assert from 'node:assert/strict';
import { dayComplete, minuteGaps } from '../src/footprint.js';

const M = 60e3;

test('a jump in trade ids between stored minutes is a hole over both minutes and the ones between', () => {
  const rows = [
    { ts: 0, first: 1, last: 10 },
    { ts: M, first: 11, last: 20 }, // runs on
    { ts: 5 * M, first: 40, last: 50 }, // 21..39 missing
    { ts: 6 * M, first: 51, last: 60 },
  ];
  assert.deepEqual(minuteGaps(rows), [[M, 6 * M]]);
});

test('minutes without trades are not a hole', () => {
  assert.deepEqual(minuteGaps([{ ts: 0, first: 1, last: 10 }, { ts: 9 * M, first: 11, last: 12 }]), []);
  assert.deepEqual(minuteGaps([]), []);
});

test('a day is complete when its minutes start at the first trade and the ids run on', () => {
  assert.equal(dayComplete(100, [{ first: 100, last: 140 }, { first: 141, last: 141 }, { first: 142, last: 200 }]), true);
});

test('nothing stored yet is not complete (a new symbol or a long stop)', () => {
  assert.equal(dayComplete(100, []), false);
});

test('a late start or a hole between minutes is not complete', () => {
  assert.equal(dayComplete(100, [{ first: 150, last: 200 }]), false);
  assert.equal(dayComplete(100, [{ first: 100, last: 140 }, { first: 160, last: 200 }]), false);
});
