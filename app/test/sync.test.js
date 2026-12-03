// Drawing sync between devices: three-way merge (public/drawings/sync.js) and the server's shape check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canon, diff, isEmpty, merge } from '../public/drawings/sync.js';
import { checkDrawing } from '../src/drawings.js';

const d = (id, p = 1, extra = {}) => ({ id, tool: 'hline', pts: [{ t: 0, p }], style: { color: '#fff', width: 1, dash: 'solid' }, ...extra });

// One sync round of a device: send what changed since its base, get the server's list back.
function syncRound(server, base, local) {
  return merge(server, diff(base, local));
}

test('canon ignores key order (jsonb reorders keys)', () => {
  assert.equal(canon({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), canon({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }));
  assert.notEqual(canon({ a: [1, 2] }), canon({ a: [2, 1] }));
});

test('diff: added, changed, removed; unchanged and reordered keys are not changes', () => {
  const base = [d('a'), d('b'), d('c')];
  const reordered = { pts: [{ p: 1, t: 0 }], tool: 'hline', id: 'a', style: { dash: 'solid', width: 1, color: '#fff' } };
  const changes = diff(base, [reordered, d('b', 2), d('n')]);
  assert.deepEqual(changes.upsert.map((x) => x.id), ['b', 'n']);
  assert.deepEqual(changes.remove, ['c']);
  assert.ok(isEmpty(diff(base, [reordered, d('b'), d('c')])));
});

test('merge: edits from two devices both survive, deletes propagate, new local drawings go last', () => {
  const base = [d('a'), d('b'), d('c')];
  // Device 1 moved a and deleted c, then synced first.
  const server = syncRound(base, base, [d('a', 5), d('b')]);
  assert.deepEqual(server, [d('a', 5), d('b')]);
  // Device 2 (still on base) edited b and added x.
  const device2 = syncRound(server, base, [d('a'), d('b', 7), d('c'), d('x')]);
  assert.deepEqual(device2, [d('a', 5), d('b', 7), d('x')]); // a from device 1, b + x from device 2, c stays deleted
});

test('merge: same drawing edited on both devices, the later sync wins; a local edit revives nothing deleted elsewhere unless edited', () => {
  const base = [d('a'), d('b')];
  const server = [d('a', 3)]; // other device moved a, deleted b
  assert.deepEqual(syncRound(server, base, [d('a', 9), d('b')]), [d('a', 9)]); // b untouched here: stays deleted
  assert.deepEqual(syncRound(server, base, [d('a'), d('b', 4)]), [d('a', 3), d('b', 4)]); // b edited here: kept
});

test('merge: first sync of a device with drawings made before login uploads them', () => {
  assert.deepEqual(syncRound([d('s')], [], [d('l')]), [d('s'), d('l')]);
});

test('checkDrawing accepts drawings the tools make', () => {
  assert.ok(checkDrawing({ id: 'k3x9_a-1', tool: 'long', pts: [{ t: 1, p: 2 }, { t: 3, p: 4 }, { t: 3, p: 1 }], style: {}, text: 'x', locked: true }));
});

test('checkDrawing rejects bad shapes with 400', () => {
  const bad = [
    null, [], 'x',
    { tool: 'hline', pts: [{ t: 0, p: 1 }] },
    d('a b'), d('x'.repeat(41)),
    { ...d('a'), tool: 5 }, { ...d('a'), tool: 'x'.repeat(31) },
    { ...d('a'), pts: [] }, { ...d('a'), pts: Array(11).fill({ t: 0, p: 1 }) },
    { ...d('a'), pts: [{ t: 0, p: '1' }] }, { ...d('a'), pts: [{ t: 0, p: null }] },
    d('a', 1, { text: 'x'.repeat(5000) }),
  ];
  for (const v of bad) assert.throws(() => checkDrawing(v), (err) => err.status === 400, JSON.stringify(v)?.slice(0, 60));
});
