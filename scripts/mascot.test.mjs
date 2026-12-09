import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const MM = require('../mascot-logic.js');
const DATA = require('../mascot-data.js');

test('every division has a school list with no repeated school and a mascot for each', () => {
  for (const [id, min] of [['fbs', 130], ['fcs', 120], ['d2', 280]]) {
    const rows = DATA[id];
    assert.ok(rows.length >= min, id + ' has ' + rows.length);
    assert.equal(new Set(rows.map(r => r[0])).size, rows.length, id + ' repeats a school');
    rows.forEach(r => { assert.equal(r.length, 2); assert.ok(r[0].trim() && r[1].trim(), id + ' ' + r.join('|')); });
    assert.ok(new Set(rows.map(r => MM.stem(r[1]))).size >= MM.ROUND, id + ' has too few mascots for a round');
  }
});

test('mascots that are the same animal are treated as the same', () => {
  assert.ok(MM.same('Golden Eagles', 'Eagles'));
  assert.ok(MM.same('Wolf Pack', 'Wolfpack'));
  assert.ok(MM.same("Runnin' Bulldogs", 'Bulldogs'));
  assert.ok(MM.same('Red Wolves', 'Wolves'));
  assert.ok(MM.same('Cardinal', 'Cardinals'));
  assert.ok(MM.same('Black Bears', 'Bears'));
  assert.ok(!MM.same('Wolverines', 'Spartans'));
  assert.ok(!MM.same('Fighting Illini', 'Fighting Irish'));
});

test('a round has 20 questions with 6 different schools and exactly one right answer', () => {
  for (const id of ['fbs', 'fcs', 'd2']) {
    for (const seed of [1, 2, 3, 99, 12345]) {
      const qs = MM.questions(DATA[id], seed);
      const names = new Set(DATA[id].map(r => r[0])), mascotOf = Object.fromEntries(DATA[id]);
      assert.equal(qs.length, MM.ROUND);
      assert.equal(new Set(qs.map(q => MM.stem(q.mascot))).size, MM.ROUND, 'a mascot repeats in ' + id);
      assert.equal(new Set(qs.map(q => q.answer)).size, MM.ROUND);
      qs.forEach(q => {
        assert.equal(q.options.length, MM.OPTIONS);
        assert.equal(new Set(q.options).size, MM.OPTIONS);
        assert.ok(q.options.every(o => names.has(o)));
        assert.equal(mascotOf[q.answer], q.mascot);
        assert.equal(q.options.filter(o => MM.same(mascotOf[o], q.mascot)).length, 1, q.mascot + ' has more than one fit');
        assert.ok(q.options.includes(q.answer));
      });
    }
  }
});

test('the same seed gives the same round and a different seed gives a different one', () => {
  const a = MM.questions(DATA.fbs, 7), b = MM.questions(DATA.fbs, 7), c = MM.questions(DATA.fbs, 8);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.map(q => q.answer), c.map(q => q.answer));
});

test('the right answer lands in every position over a round of rounds', () => {
  const seen = new Set();
  for (let s = 1; s <= 30; s++) MM.questions(DATA.d2, s).forEach(q => seen.add(q.options.indexOf(q.answer)));
  assert.equal(seen.size, MM.OPTIONS);
});

test('playing a round: answers lock, next waits for an answer, score and misses add up', () => {
  let r = MM.newRound(DATA.fbs, 'fbs', 5);
  assert.equal(MM.total(r), 20);
  assert.equal(MM.next(r), r, 'next before answering does nothing');
  assert.equal(MM.pick(r, 'Not a school'), r, 'a school that is not an option is refused');
  const q0 = r.qs[0];
  r = MM.pick(r, q0.answer);
  assert.ok(MM.answered(r) && MM.correct(r, 0));
  assert.equal(MM.pick(r, q0.options.find(o => o !== q0.answer)), r, 'an answer cannot be changed');
  r = MM.next(r);
  assert.equal(r.i, 1);
  for (let i = 1; i < 20; i++) {
    const q = r.qs[i];
    r = MM.pick(r, i < 14 ? q.answer : q.options.find(o => o !== q.answer));
    r = MM.next(r);
  }
  assert.ok(MM.isDone(r));
  assert.equal(MM.score(r), 14);
  const miss = MM.missed(r);
  assert.equal(miss.length, 6);
  assert.ok(miss.every(x => x.answer !== x.picked));
  assert.equal(MM.pick(r, 'x'), r);
});

test('the copy text has the score and one line for each miss', () => {
  let r = MM.newRound(DATA.fcs, 'fcs', 11);
  for (let i = 0; i < 20; i++) { const q = r.qs[i]; r = MM.next(MM.pick(r, i === 3 ? q.options.find(o => o !== q.answer) : q.answer)); }
  const t = MM.toText(r, 'FCS').split('\n');
  assert.equal(t[0], 'Mascot Match, FCS: 19/20');
  assert.equal(t[1], 'Missed:');
  assert.match(t[2], /^.+ = .+ \(you picked .+\)$/);
  assert.equal(t.length, 3);
  let p = MM.newRound(DATA.fcs, 'fcs', 11);
  for (let i = 0; i < 20; i++) p = MM.next(MM.pick(p, p.qs[i].answer));
  assert.equal(MM.toText(p, 'FCS'), 'Mascot Match, FCS: 20/20');
});
