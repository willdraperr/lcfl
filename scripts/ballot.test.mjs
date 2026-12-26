import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const B = createRequire(import.meta.url)('../ballot-logic.js');
const full = Array.from({ length: 25 }, (_, i) => 't' + (i + 1));

test('a team goes into an empty slot and is never in two slots', () => {
  let s = B.place(B.empty(), 'a', 4);
  assert.equal(s[4], 'a');
  s = B.place(s, 'a', 9);
  assert.equal(s[9], 'a'); assert.equal(B.count(s), 1);
});
test('dropping on a taken slot shifts teams toward the nearest gap', () => {
  let s = B.place(B.place(B.place(B.empty(), 'a', 0), 'b', 1), 'x', 0);
  assert.deepEqual(s.slice(0, 4), ['x', 'a', 'b', null]); assert.equal(s.length, 25);
  s = B.remove(full, 2); s = B.place(s, 'x', 24);           // the only gap is above
  assert.equal(s[24], 'x'); assert.equal(s[23], 't25'); assert.equal(s[2], 't4'); assert.equal(s.length, 25);
});
test('with no gap left the new team replaces the old one', () => {
  const s = B.place(full, 'x', 3);
  assert.equal(s[3], 'x'); assert.equal(s.includes('t4'), false); assert.ok(B.valid(s));
});
test('moving within the ballot shifts the teams in between', () => {
  const s = B.move(full, 8, 3);
  assert.deepEqual(s.slice(2, 10), ['t3', 't9', 't4', 't5', 't6', 't7', 't8', 't10']);
  assert.deepEqual(B.move(full, 3, 3), full);
});
test('validity rejects duplicates and wrong lengths', () => {
  assert.ok(B.valid(B.empty())); assert.ok(B.valid(full));
  assert.equal(B.valid(['a']), false);
  assert.equal(B.valid(['a', 'a'].concat(new Array(23).fill(null))), false);
});
test('the copied text is numbered', () => assert.equal(B.toText(['Georgia', 'Ohio State']), '1. Georgia\n2. Ohio State'));
test('scoring: 4 exact, 3 one off, 2 two off, 1 in the poll, 0 outside it, 100 for a perfect ballot', () => {
  assert.deepEqual([[5, 5], [5, 6], [5, 3], [5, 20], [5, null]].map(x => B.points(...x)), [4, 3, 2, 1, 0]);
  const poll = Object.fromEntries(full.map((k, i) => [k, i + 1]));
  assert.equal(B.compare(full, poll).total, 100);
  const c = B.compare(B.place(full, 'x', 0), poll);
  assert.equal(c.total, 96); assert.equal(c.inPoll, 24); assert.deepEqual(c.left, [{ key: 't1', rank: 1 }]);
});
