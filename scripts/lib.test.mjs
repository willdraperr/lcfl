import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCanon, pickLine, parseEspnEvent, matchGame, scoreUpdate, periodLabel } from './lib.mjs';

const canon = makeCanon([
  { location: 'Alabama', short: 'Alabama' }, { location: 'Miami', short: 'Miami' }, { location: 'Miami (OH)', short: 'Miami (OH)' },
  { location: 'Washington', short: 'Washington' }, { location: 'Washington State', short: 'Washington State' },
  { location: 'Southern Mississippi', short: 'Southern Miss' }, { location: 'Texas A&M', short: 'Texas A&M' },
  { location: 'UConn', short: 'UConn' }, { location: "Hawai'i", short: "Hawai'i" }, { location: 'San José State', short: 'San José State' },
  { location: 'Georgia Southern', short: 'Georgia Southern' }, { location: 'Toledo', short: 'Toledo' },
]);

test('team names drop the mascot and keep the longest school match', () => {
  assert.equal(canon('Alabama Crimson Tide'), 'Alabama');
  assert.equal(canon('Miami Hurricanes'), 'Miami');
  assert.equal(canon('Miami (OH) RedHawks'), 'Miami (OH)');
  assert.equal(canon('Washington State Cougars'), 'Washington State');
  assert.equal(canon('Washington Huskies'), 'Washington');
  assert.equal(canon('Southern Miss Golden Eagles'), 'Southern Mississippi');
  assert.equal(canon('Texas A&M Aggies'), 'Texas A&M');
  assert.equal(canon('San Jose State Spartans'), 'San José State');
  assert.equal(canon('Unknown Place Owls'), 'Unknown Place');
});

const ev = {
  home_team: 'Alabama Crimson Tide', away_team: 'Cincinnati Bearcats',
  bookmakers: [
    { key: 'fanduel', markets: [{ key: 'spreads', outcomes: [{ name: 'Alabama Crimson Tide', point: -15.5 }, { name: 'Cincinnati Bearcats', point: 15.5 }] }] },
    { key: 'draftkings', markets: [{ key: 'spreads', outcomes: [{ name: 'Alabama Crimson Tide', point: -16 }, { name: 'Cincinnati Bearcats', point: 16 }] }] },
  ],
};
test('line comes from the preferred book, favorite is the side giving points', () => {
  assert.deepEqual(pickLine(ev), { fav_side: 'home', line: 16 });
  const dog = { ...ev, bookmakers: [{ key: 'other', markets: [{ key: 'spreads', outcomes: [{ name: 'Alabama Crimson Tide', point: 3.5 }] }] }] };
  assert.deepEqual(pickLine(dog), { fav_side: 'away', line: 3.5 });
  assert.equal(pickLine({ ...ev, bookmakers: [] }), null);
  assert.deepEqual(pickLine({ ...ev, bookmakers: [{ key: 'x', markets: [{ key: 'spreads', outcomes: [{ name: 'Alabama Crimson Tide', point: 0 }] }] }] }), { fav_side: 'home', line: 0 });
});

test('period labels', () => {
  assert.equal(periodLabel({ period: 2, type: {} }), '2nd');
  assert.equal(periodLabel({ period: 5, type: {} }), 'OT');
  assert.equal(periodLabel({ period: 6, type: {} }), '2OT');
  assert.equal(periodLabel({ period: 2, type: { name: 'STATUS_HALFTIME' } }), 'Half');
});

const espn = (state, completed, extra = {}) => ({
  date: '2026-12-22T22:00Z',
  competitions: [{
    notes: [{ headline: 'Cure Bowl presented by Sponsor' }],
    status: { period: 3, type: { state, completed } },
    situation: { possession: '2', downDistanceText: '1st & Goal at TOL 8' },
    competitors: [
      { homeAway: 'home', team: { id: '1', location: 'Georgia Southern' }, score: '14' },
      { homeAway: 'away', team: { id: '2', location: 'Toledo' }, score: '17' },
    ], ...extra }],
});
const game = { id: 'g1', away: 'Toledo', home: 'Georgia Southern', kickoff: '2026-12-22T22:00:00Z' };

test('live event parses score, situation and bowl name', () => {
  const e = parseEspnEvent(espn('in', false), canon);
  assert.equal(e.bowl, 'Cure Bowl');
  assert.equal(e.period, '3rd');
  assert.equal(e.down_distance, '1st & Goal');
  assert.equal(e.field_spot, 'TOL 8');
  assert.deepEqual(scoreUpdate(game, e), { status: 'live', home_score: 14, away_score: 17, period: '3rd', possession: 'away', down_distance: '1st & Goal', field_spot: 'TOL 8' });
});
test('final event clears the live fields', () => {
  const u = scoreUpdate(game, parseEspnEvent(espn('post', true), canon));
  assert.equal(u.status, 'final'); assert.equal(u.period, null); assert.equal(u.possession, null);
  assert.equal(u.home_score, 14); assert.equal(u.away_score, 17);
});
test('pre-game events write nothing', () => assert.equal(scoreUpdate(game, parseEspnEvent(espn('pre', false), canon)), null));
test('home and away swapped between feeds still match and score correctly', () => {
  const swapped = { id: 'g2', away: 'Georgia Southern', home: 'Toledo', kickoff: '2026-12-22T22:00:00Z' };
  const e = parseEspnEvent(espn('in', false), canon);
  assert.equal(matchGame([swapped], e).id, 'g2');
  const u = scoreUpdate(swapped, e);
  assert.equal(u.home_score, 17); assert.equal(u.away_score, 14); assert.equal(u.possession, 'home');
});
test('a different game or date does not match', () => {
  const e = parseEspnEvent(espn('in', false), canon);
  assert.equal(matchGame([{ ...game, kickoff: '2026-12-30T22:00:00Z' }], e), undefined);
  assert.equal(matchGame([{ ...game, home: 'Alabama' }], e), undefined);
});
test('non-bowl headlines are ignored', () => {
  const e = parseEspnEvent(espn('pre', false, { notes: [{ headline: 'Rivalry Week' }] }), canon);
  assert.equal(e.bowl, '');
});

import { parseRankings } from './lib.mjs';
test('rankings use the playoff ranking when it is out', () => {
  const canon = makeCanon([{ location: 'Ohio State', short: 'Ohio State' }, { location: 'Navy', short: 'Navy' }]);
  const feed = { rankings: [
    { name: 'AP Top 25', type: 'ap', ranks: [{ current: 1, team: { location: 'Navy' } }] },
    { name: 'College Football Playoff', type: 'cfp', ranks: [{ current: 1, team: { location: 'Ohio State' } }, { current: 2, team: { location: 'Navy' } }] },
  ] };
  const r = parseRankings(feed, canon);
  assert.deepEqual(r.map(x => [x.team, x.rank, x.poll]), [['Ohio State', 1, 'cfp'], ['Navy', 2, 'cfp']]);
});
test('rankings fall back to the AP poll', () => {
  const canon = makeCanon([{ location: 'Navy', short: 'Navy' }]);
  const feed = { rankings: [
    { name: 'AP Top 25', type: 'ap', ranks: [{ current: 22, team: { location: 'Navy' } }, { current: 30, team: { location: 'Nope' } }] },
    { name: 'College Football Playoff', type: 'cfp', ranks: [] },
    { name: 'Coaches Poll', type: 'usa', ranks: [{ current: 3, team: { location: 'Navy' } }] },
  ] };
  assert.deepEqual(parseRankings(feed, canon), [{ team: 'Navy', rank: 22, poll: 'ap' }]);
});
test('rankings are empty when no poll is ranked', () => {
  assert.deepEqual(parseRankings({ rankings: [] }, makeCanon([])), []);
  assert.deepEqual(parseRankings({}, makeCanon([])), []);
});
test('rankings read ESPN\'s real playoff entry name', () => {
  const canon = makeCanon([{ location: 'Georgia', short: 'Georgia' }]);
  const feed = { rankings: [{ name: 'Playoff Committee Rankings', shortName: 'CFP Rankings', type: 'cfp', ranks: [{ current: 1, previous: 1, team: { id: '61', location: 'Georgia', name: 'Bulldogs' } }] }] };
  assert.deepEqual(parseRankings(feed, canon), [{ team: 'Georgia', rank: 1, poll: 'cfp' }]);
});
