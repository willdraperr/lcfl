import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const T = createRequire(import.meta.url)('../top25-logic.js');

const teams = Array.from({ length: 40 }, (_, i) => 'team' + String(i + 1).padStart(2, '0'));

// play a whole run: each round takes the first teams still available, and keeps the order the six were shuffled into
function playAll(run) {
  run = T.startRanking(run);
  while (run.phase === 'rank') {
    for (const k of T.remaining(run)) { if (T.need(run) === 0) break; run = T.toggleAdded(run, k); }
    run = T.goRank(run);
    run = T.lock(run);
  }
  return run;
}

test('the seven rounds lock 4,4,4,4,3,3,3 teams and cover ranks 1 to 25', () => {
  assert.deepEqual(T.ROUNDS.map(r => r.lock), [4, 4, 4, 4, 3, 3, 3]);
  assert.deepEqual(T.ROUNDS.map(r => [r.from, r.to]), [[1, 4], [5, 8], [9, 12], [13, 16], [17, 19], [20, 22], [23, 25]]);
});

test('a new run starts with the first 30 teams and cannot start ranking until the pool is exactly 30', () => {
  let r = T.newRun(teams, 7);
  assert.equal(r.pool.length, 30);
  assert.equal(T.poolReady(r), true);
  r = T.addToPool(r, 'team31');
  assert.equal(T.poolReady(r), false);
  assert.equal(T.startRanking(r).phase, 'pool');
  r = T.removeFromPool(r, 'team05');
  assert.equal(T.poolReady(r), true);
  assert.equal(T.startRanking(r).phase, 'rank');
  assert.equal(T.addToPool(r, 'team32').pool.length, 31);
  assert.equal(T.addToPool(r, 'team31').pool.filter(k => k === 'team31').length, 1, 'a team is added once');
});

test('the pool can be rearranged', () => {
  let r = T.movePool(T.newRun(teams, 1), 0, 4);
  assert.equal(r.pool[4], 'team01');
  assert.equal(r.pool[0], 'team02');
  assert.equal(r.pool.length, 30);
});

test('a round takes exactly the teams it needs and carry-overs cannot be dropped', () => {
  let r = T.startRanking(T.newRun(teams, 3));
  assert.equal(T.need(r), 6);
  for (let i = 1; i <= 8; i++) r = T.toggleAdded(r, 'team0' + i);
  assert.equal(r.added.length, 6, 'the seventh pick is ignored');
  assert.equal(T.goRank(T.toggleAdded(r, 'team01')).step, 'list', 'five picks cannot be ranked');
  r = T.goRank(r);
  assert.equal(r.step, 'rank');
  assert.deepEqual(r.rp.slice().sort(), ['team01', 'team02', 'team03', 'team04', 'team05', 'team06']);
  r = T.lock(r);
  assert.equal(r.locked[0].length, 4);
  assert.equal(r.hold.length, 2);
  assert.equal(r.round, 1);
  assert.equal(T.need(r), 4);
  const held = r.hold[0];
  assert.equal(T.toggleAdded(r, held).hold.includes(held), true, 'a carry-over stays');
  assert.equal(T.toggleAdded(r, held).added.length, 0);
});

test('the order of the six decides who locks and who carries over', () => {
  let r = T.startRanking(T.newRun(teams, 3));
  for (let i = 1; i <= 6; i++) r = T.toggleAdded(r, 'team0' + i);
  r = T.goRank(r);
  const target = ['team06', 'team05', 'team04', 'team03', 'team02', 'team01'];
  for (let i = 0; i < 6; i++) { const from = r.rp.indexOf(target[i]); r = T.moveRp(r, from, i); }
  assert.deepEqual(r.rp, target);
  r = T.lock(r);
  assert.deepEqual(r.locked[0], ['team06', 'team05', 'team04', 'team03']);
  assert.deepEqual(r.hold, ['team02', 'team01']);
});

test('a full run locks 25 different teams in seven rounds and ends on the final screen', () => {
  const r = playAll(T.newRun(teams, 11));
  assert.equal(r.phase, 'final');
  const list = T.finalList(r);
  assert.equal(list.length, 25);
  assert.equal(new Set(list).size, 25);
  assert.equal(r.locked.length, 7);
  assert.deepEqual(r.locked.map(g => g.length), [4, 4, 4, 4, 3, 3, 3]);
  assert.ok(list.every(k => r.pool.includes(k)));
});

test('reopening a round restores its six in the order they were locked and clears later rounds', () => {
  const done = playAll(T.newRun(teams, 5));
  const sixAtRound3 = done.snaps[2].rp.slice();
  const r = T.reopen(done, 2);
  assert.equal(r.phase, 'rank');
  assert.equal(r.step, 'rank');
  assert.equal(r.round, 2);
  assert.deepEqual(r.rp, sixAtRound3);
  assert.equal(r.locked.length, 2);
  assert.equal(r.snaps.length, 2);
  assert.equal(T.laterRounds(done, 2), 4);
  const again = T.lock(r);
  assert.deepEqual(again.locked[2], sixAtRound3.slice(0, 4));
  assert.equal(T.reopen(done, 9), done, 'a round that was never locked cannot be reopened');
});

test('going back to the pool is only possible before the first lock', () => {
  let r = T.startRanking(T.newRun(teams, 2));
  r = T.toggleAdded(r, 'team01');
  assert.equal(T.backToPool(r).phase, 'pool');
  assert.equal(T.backToPool(r).added.length, 0);
  const done = playAll(T.newRun(teams, 2));
  assert.equal(T.backToPool(T.reopen(done, 1)).phase, 'rank');
});

test('back to the list keeps the picks and drops the order', () => {
  let r = T.startRanking(T.newRun(teams, 4));
  for (let i = 1; i <= 6; i++) r = T.toggleAdded(r, 'team0' + i);
  r = T.backToList(T.goRank(r));
  assert.equal(r.step, 'list');
  assert.equal(r.added.length, 6);
  assert.equal(r.rp.length, 0);
});

test('blind labels give the six teams Team A to Team F once each and stay the same within a round', () => {
  let r = T.startRanking(T.newRun(teams, 9));
  for (let i = 1; i <= 6; i++) r = T.toggleAdded(r, 'team0' + i);
  r = T.goRank(r);
  const a = T.blindLabels(r);
  assert.deepEqual(Object.values(a).sort(), ['Team A', 'Team B', 'Team C', 'Team D', 'Team E', 'Team F']);
  const moved = T.moveRp(r, 0, 5);
  assert.deepEqual(T.blindLabels(moved), a);
});

test('compare gives each team a signed difference against the committee', () => {
  const mine = ['a', 'b', 'c', 'd', 'e'];
  const cmt = { b: 1, a: 2, c: 3, e: 9, z: 4 };
  const c = T.compare(mine, cmt);
  const by = k => c.rows.find(x => x.key === k);
  assert.equal(by('a').diff, 1, 'you have a 1st, the committee has it 2nd: positive means you rank it higher');
  assert.equal(by('b').diff, -1);
  assert.equal(by('c').diff, 0);
  assert.equal(by('d').cmt, null);
  assert.equal(by('d').diff, null);
  assert.equal(by('e').diff, 4);
  assert.equal(c.exact, 1);
  assert.equal(c.common, 4);
  assert.equal(c.avgMiss, (1 + 1 + 0 + 4) / 4);
  assert.deepEqual(c.left, [{ key: 'z', rank: 4 }]);
  assert.equal(c.top12, 4);
});

test('the copy text lists the teams and adds the arrows when comparing', () => {
  const name = k => k.toUpperCase();
  const mine = ['a', 'b', 'c', 'd'];
  assert.equal(T.toText(mine, name), 'My Top 25\n1. A\n2. B\n3. C\n4. D');
  const cmp = T.compare(mine, { a: 3, b: 2, c: 1 });
  assert.equal(T.toText(mine, name, cmp), 'My Top 25\n1. A (▲2)\n2. B (=)\n3. C (▼2)\n4. D (NR)');
});

test('card values format like the screenshot and drop what is missing', () => {
  const c = { rec: [9, 3], confRec: [0, 0], sp: { rating: -4.2, rank: 61 }, off: { rank: 10 }, margin: 14.25, t25: [1, 2], w2: 8.04 };
  assert.equal(T.metricValue('rec', c), '9–3');
  assert.equal(T.metricValue('conf', c), null);
  assert.equal(T.metricValue('sp', c), '#61');
  assert.equal(T.metricValue('rating', c), '−4.2');
  assert.equal(T.metricValue('mar', c), '+14.3');
  assert.equal(T.metricValue('t25', c), '1–2');
  assert.equal(T.metricValue('def', c), null);
  assert.equal(T.metricValue('w2', c), '8.0');
});

test('opponent tiers and the toughest-first order', () => {
  assert.equal(T.tier(3).stars, 5);
  assert.equal(T.tier(8).label, 'SP+ 6–10');
  assert.equal(T.tier(25).label, 'SP+ 11–25');
  assert.equal(T.tier(26).label, 'SP+ 26–50');
  assert.equal(T.tier(100).label, 'SP+ 76–100');
  assert.equal(T.tier(101).label, 'SP+ 101+');
  assert.equal(T.tier(null).label, 'FCS');
  const g = [{ oppRank: null }, { oppRank: 40 }, { oppRank: 3 }].sort(T.byToughest).map(x => x.oppRank);
  assert.deepEqual(g, [3, 40, null]);
});

test('moving past either end of the list leaves the order alone', () => {
  let r = T.startRanking(T.newRun(teams, 6));
  for (let i = 1; i <= 6; i++) r = T.toggleAdded(r, 'team0' + i);
  r = T.goRank(r);
  assert.deepEqual(T.moveRp(r, 0, -1).rp, r.rp);
  assert.deepEqual(T.moveRp(r, 5, 6).rp, r.rp);
  assert.deepEqual(T.movePool(T.newRun(teams, 1), 2, 99).pool.slice(-1), ['team03']);
});

test('the color scale puts the best team at 1 and the worst at 0, in either direction', () => {
  const cards = [1, 2, 3, 4, 5].map(i => ({ sp: { rank: i, rating: 30 - i }, rec: [10 - i, i], margin: i === 5 ? null : i }));
  const sc = T.scaleFor(cards);
  assert.deepEqual(cards.map(c => sc.sp(c)), [1, 0.75, 0.5, 0.25, 0]);
  assert.deepEqual(cards.map(c => sc.rating(c)), [1, 0.75, 0.5, 0.25, 0]);
  assert.deepEqual(cards.map(c => sc.rec(c)), [1, 0.75, 0.5, 0.25, 0]);
  assert.equal(sc.mar(cards[4]), null);
  assert.equal(sc.mar(cards[3]), 1);
  assert.equal(sc.mar(cards[0]), 0);
});

test('ties share the middle of their spread and a stat nobody has gives no color', () => {
  const cards = [{ off: { rank: 5 } }, { off: { rank: 5 } }, { off: { rank: 5 } }, { off: { rank: 9 } }, {}];
  const sc = T.scaleFor(cards);
  assert.equal(sc.off(cards[0]), 2 / 3);
  assert.equal(sc.off(cards[3]), 0);
  assert.equal(sc.off(cards[4]), null);
  assert.equal(sc.def({ def: { rank: 1 } }), null);
  assert.equal(T.scaleFor([{ off: { rank: 3 } }]).off({ off: { rank: 3 } }), 0.5);
});

test('every metric says which direction is better, and a record with no games has no color', () => {
  for (const m of T.METRICS) assert.ok(m.dir === 'low' || m.dir === 'high', m.id);
  const sc = T.scaleFor([{ t25: [0, 0] }, { t25: [3, 1] }, { t25: [0, 4] }]);
  assert.equal(sc.t25({ t25: [0, 0] }), null);
  assert.equal(sc.t25({ t25: [3, 1] }), 1);
  assert.equal(sc.t25({ t25: [0, 4] }), 0);
});

test('scale colors run red, orange, yellow, green', () => {
  assert.equal(T.scaleColor(0), 'var(--red)');
  assert.equal(T.scaleColor(1), 'var(--green)');
  assert.equal(T.scaleColor(null), null);
  assert.match(T.scaleColor(0.5), /^color-mix\(in oklab, var\(--yellow\) 50%, var\(--orange\)\)$/);
  assert.match(T.scaleColor(0.9), /var\(--green\)/);
});

test('head to head lists only games between the teams in the list, in list order', () => {
  const keyOf = n => n.toLowerCase();
  const a = { games: [{ opp: 'B', w: true, pf: 31, pa: 28, loc: 'H' }, { opp: 'C', w: false, pf: 10, pa: 20, loc: 'A' }, { opp: 'Z', w: true, pf: 50, pa: 0, loc: 'H' }, { opp: 'A', w: true, pf: 1, pa: 0, loc: 'H' }] };
  const r = T.h2h(a, ['c', 'a', 'b'], keyOf, 'a');
  assert.deepEqual(r.map(x => x.opp), ['c', 'b']);
  assert.deepEqual(r.map(x => x.w), [false, true]);
  assert.deepEqual(T.h2h({ games: [] }, ['a', 'b'], keyOf, 'a'), []);
  assert.deepEqual(T.h2h(null, ['a'], keyOf, 'a'), []);
});
