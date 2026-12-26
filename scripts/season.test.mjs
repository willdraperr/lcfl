import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { weekOneLock, defaultLock, isTitleGame, buildTeamSeasons } from './lib.mjs';
const SG = createRequire(import.meta.url)('../season-logic.js');

const T = (semis, champ) => semis.map(team => ({ team, w: 0, l: 0, cfp_w: 0, semi: true, champ: team === champ }));
const E = (player, teams, champion, at = player) => ({ player, name: player, teams: teams.split(''), champion, at });
const by = (r, p) => r.rows.find(x => x.player === p);

test('smallest surviving bubble wins and a missed semifinalist pops', () => {
  const r = SG.fatal([E('a', 'ABCDEF', 'A'), E('b', 'ABCDE', 'E'), E('c', 'ABCE', 'A'), E('d', 'ABEFGHI', 'A')], T(['A', 'B', 'C', 'D'], 'A'));
  assert.equal(r.phase, 'final');
  assert.deepEqual(r.winners, ['b']);
  assert.deepEqual(r.rows.map(x => x.player), ['b', 'a', 'c', 'd']);
  assert.deepEqual(by(r, 'd').missed, ['C', 'D']);
  assert.ok(!r.rows.some(x => x.loser), 'nobody loses when a bubble popped');
});
test('the champion pick breaks a tie, and only among the smallest survivors', () => {
  const e = [E('a', 'ABCDE', 'B'), E('b', 'ABCDF', 'A'), E('c', 'ABCDEF', 'A')];
  assert.equal(SG.fatal(e, T(['A', 'B', 'C', 'D'])).phase, 'tied');
  const r = SG.fatal(e, T(['A', 'B', 'C', 'D'], 'A'));
  assert.deepEqual(r.winners, ['b']);
  assert.deepEqual(r.rows.map(x => x.player), ['b', 'a', 'c']);
  assert.ok(by(r, 'c').loser, 'everyone survived, so the biggest bubble loses');
});
test('a tie nobody can break is shared right away, earlier entry first', () => {
  const r = SG.fatal([E('a', 'ABCDE', 'E', 2), E('b', 'ABCDF', 'F', 1)], T(['A', 'B', 'C', 'D']));
  assert.equal(r.phase, 'final');
  assert.deepEqual(r.winners, ['b', 'a']);
  assert.ok(!r.rows.some(x => x.loser), 'same size, no loser');
});
test('still tied after the title game means co-winners', () => {
  assert.deepEqual(SG.fatal([E('a', 'ABCDE', 'A'), E('b', 'ABCDF', 'A')], T(['A', 'B', 'C', 'D'], 'A')).winners, ['a', 'b']);
  assert.deepEqual(SG.fatal([E('a', 'ABCDE', 'B'), E('b', 'ABCDF', 'C')], T(['A', 'B', 'C', 'D'], 'A')).winners, ['a', 'b']);
});
test('everyone popped means no winner, and the champion does not reorder them', () => {
  const r = SG.fatal([E('a', 'ABCEFG', 'A'), E('b', 'ABCEF', 'B')], T(['A', 'B', 'C', 'D'], 'A'));
  assert.ok(r.everyonePopped);
  assert.deepEqual(r.winners, []);
  assert.deepEqual(r.rows.map(x => x.player), ['b', 'a']);
});
test('before all four are known nothing is decided, but a missed one has popped', () => {
  const r = SG.fatal([E('a', 'ABCD', 'A'), E('b', 'BCDE', 'B')], T(['A', 'B']));
  assert.equal(r.phase, 'waiting');
  assert.ok(by(r, 'b').popped && !by(r, 'a').popped);
  assert.equal(SG.fatal([], []).phase, 'waiting');
});

test('snake order', () => {
  const o = ['a', 'b', 'c', 'd'];
  assert.equal(Array.from({ length: 12 }, (_, i) => SG.onClock(o, i, 8)).join(''), 'abcddcbaabcd');
  assert.equal(SG.onClock(o, 32, 8), null);
  assert.equal(SG.until(o, 0, 8, 'd'), 3);
  assert.equal(SG.until(o, 4, 8, 'd'), 0);
  assert.equal(SG.until(o, 29, 8, 'd'), null);
});
test('draft scoring: 1 for a regular-season win, 2 for a playoff win', () => {
  const teams = [{ team: 'X', w: 11, l: 1, cfp_w: 3, semi: true, champ: true }, { team: 'Y', w: 8, l: 4, cfp_w: 0 }, { team: 'Z', w: 9, l: 3, cfp_w: 0 }];
  const picks = [{ player: 'a', team: 'X' }, { player: 'b', team: 'Y' }, { player: 'b', team: 'Z' }];
  const r = SG.draft(['a', 'b'], picks, teams);
  assert.deepEqual(r.rows.map(x => [x.player, x.pts, x.place, x.winner]), [['a', 17, 1, true], ['b', 17, 1, true]]);
  assert.ok(!SG.draft(['a', 'b'], picks, teams.map(t => ({ ...t, champ: false }))).rows[0].winner);
  assert.equal(SG.draft(['a', 'b'], picks, []).rows[0].pts, 0);
});

const game = (homeTeam, awayTeam, hp, ap, x = {}) => ({ homeTeam, awayTeam, homePoints: hp, awayPoints: ap, completed: hp != null, homeClassification: 'fbs', awayClassification: 'fbs', conferenceGame: false, startDate: '2027-10-02T16:00:00.000Z', notes: null, playoff: null, ...x });
test('the lock is the first Week 1 kickoff, not Week 0', () => {
  assert.equal(defaultLock(2027), '2027-09-02T16:00:00.000Z');
  assert.equal(defaultLock(2026), '2026-09-03T16:00:00.000Z');
  const g = d => game('A', 'B', null, null, { startDate: d });
  assert.equal(weekOneLock(2027, [g('2027-08-28T16:00:00.000Z'), g('2027-09-04T16:00:00.000Z'), g('2027-09-02T23:00:00.000Z')]), '2027-09-02T23:00:00.000Z');
  assert.equal(weekOneLock(2027, [g('2027-08-28T16:00:00.000Z')]), null);
  assert.equal(weekOneLock(2027, [{ ...g('2027-09-02T16:00:00.000Z'), homeClassification: 'fcs', awayClassification: 'fcs' }]), null);
});
test('conference title games are told apart from the regular season', () => {
  const c = { conferenceGame: true };
  assert.ok(isTitleGame(game('A', 'B', 1, 0, { ...c, startDate: '2027-12-04T20:00:00.000Z', notes: 'SEC Championship' })));
  assert.ok(isTitleGame(game('A', 'B', 1, 0, { ...c, startDate: '2027-12-04T01:00:00.000Z' })), 'Friday night, no note');
  assert.ok(!isTitleGame(game('A', 'B', 1, 0, { ...c, startDate: '2025-11-29T17:00:00.000Z' })), 'rivalry week');
  assert.ok(!isTitleGame(game('Army', 'Navy', 1, 0, { startDate: '2027-12-11T20:00:00.000Z' })));
});
test('team seasons count the right wins', () => {
  const P = round => ({ playoff: { round }, startDate: '2028-01-01T20:00:00.000Z' });
  const rows = buildTeamSeasons({
    season: 2027,
    regular: [game('A', 'B', 30, 10), game('A', 'Small', 50, 0, { awayClassification: 'fcs' }), game('A', 'B', 20, 10, { notes: 'Big Ten Championship' }), game('C', 'B', null, null)],
    postseason: [game('A', 'B', 7, 3, P('first_round')), game('A', 'C', 7, 3, P('quarterfinal')), game('D', 'E', null, null, P('semifinal')), game('A', 'D', 9, 3, P('championship')), game('B', 'E', 9, 3)],
  });
  const g = t => rows.find(r => r.team === t);
  assert.deepEqual(g('A'), { season: 2027, team: 'A', w: 2, l: 0, cfp_w: 3, semi: true, champ: true });
  assert.deepEqual([g('B').w, g('B').l, g('B').cfp_w], [0, 1, 0]);
  assert.ok(g('D').semi && g('E').semi && !g('C').semi);
  assert.ok(!g('Small'));
});
