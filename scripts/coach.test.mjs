import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const MM = require('../mascot-logic.js');
const C = require('../coach-data.js');
const FBS = new Set(require('../mascot-data.js').fbs.map(r => r[0]));

test('every school is an FBS school listed once, with its own coach', () => {
  assert.ok(C.fbs.length >= 130);
  assert.equal(C.fbs.length, C.p4.length + C.rest.length);
  assert.equal(new Set(C.fbs.map(r => r[0])).size, C.fbs.length);
  assert.equal(new Set(C.fbs.map(r => r[1])).size, C.fbs.length, 'a coach is listed at two schools');
  C.fbs.forEach(r => { assert.equal(r.length, 2); assert.ok(FBS.has(r[0]), r[0]); assert.ok(r[1].trim().includes(' '), r[1]); });
});

test('a coach round has 20 different coaches, six schools each and one right answer', () => {
  for (const id of ['fbs', 'p4', 'rest']) {
    const coach = new Map(C[id]);
    for (let seed = 1; seed <= 20; seed++) {
      const { qs } = MM.newRound(C[id], id, seed, MM.exact);
      assert.equal(qs.length, MM.ROUND);
      assert.equal(new Set(qs.map(q => q.mascot)).size, MM.ROUND);
      qs.forEach(q => {
        assert.equal(new Set(q.options).size, MM.OPTIONS);
        assert.ok(q.options.every(o => coach.has(o)));
        assert.deepEqual(q.options.filter(o => coach.get(o) === q.mascot), [q.answer]);
      });
    }
  }
});

test('coaches who share a last name are different coaches', () => {
  const all = new Set();
  for (let seed = 1; seed <= 200; seed++) MM.questions(C.fbs, seed, 20, 6, MM.exact).forEach(q => all.add(q.mascot));
  assert.ok(all.has('Clay Helton') && all.has('Tyson Helton'));
});
