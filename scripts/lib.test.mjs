import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCanon, pickLine, parseEspnEvent, matchGame, scoreUpdate, periodLabel, buildCards } from './lib.mjs';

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

// ---- team cards from SP+ ----
const sp = (team, rating, off, def, st, extra = {}) => ({ team, rating, offense: { rating: off }, defense: { rating: def }, specialTeams: { rating: st }, ...extra });
const cardTeams = ['Ohio State', 'Texas', 'Boise State', 'Rice'].map(school => ({ school, conference: 'X' }));
const cardRatings = [sp('Ohio State', 30, 40, 8, 1), sp('Texas', 25, 35, 12, 3), sp('Boise State', 10, 30, 20, 2, { ranking: 3 }), sp('Rice', -5, 22, 30, -1), sp('Wyoming Tech', 99, 1, 1, 1)];
const cg = (id, home, hp, away, ap, o = {}) => ({ id, homeTeam: home, homePoints: hp, awayTeam: away, awayPoints: ap, completed: true, neutralSite: false, conferenceGame: false, ...o });
const cardGames = [
  cg(1, 'Ohio State', 35, 'Texas', 31, { conferenceGame: true }),
  cg(2, 'Rice', 10, 'Ohio State', 45),
  cg(3, 'Ohio State', 62, 'Akron FCS', 0),
  cg(4, 'Texas', 20, 'Boise State', 24, { neutralSite: true }),
  cg(4, 'Texas', 20, 'Boise State', 24, { neutralSite: true }),
  cg(5, 'Rice', null, 'Texas', null, { completed: false }),
];
const cards = buildCards({ teams: cardTeams, ratings: cardRatings, games: cardGames });
const by = n => cards.find(c => c.team === n);

test('cards cover only rated FBS teams, best SP+ first', () => {
  assert.deepEqual(cards.map(c => c.team), ['Ohio State', 'Texas', 'Boise State', 'Rice']);
  assert.equal(cards.some(c => c.team === 'Wyoming Tech'), false);
  assert.equal(by('Boise State').sp.rank, 3);
});
test('records, conference records and margins come from completed games, each game counted once', () => {
  assert.deepEqual(by('Ohio State').rec, [3, 0]);
  assert.deepEqual(by('Ohio State').confRec, [1, 0]);
  assert.deepEqual(by('Texas').rec, [0, 2]);
  assert.deepEqual(by('Rice').rec, [0, 1]);
  assert.equal(by('Ohio State').margin, 33.7);
});
test('a lower defensive rating ranks better and offense ranks by the higher rating', () => {
  assert.equal(by('Ohio State').def.rank, 1);
  assert.equal(by('Rice').def.rank, 4);
  assert.equal(by('Ohio State').off.rank, 1);
  assert.equal(by('Rice').off.rank, 4);
});
test('opponents outside the FBS list are FCS and results keep home, away and neutral', () => {
  const g = by('Ohio State').games;
  assert.equal(g.find(x => x.opp === 'Akron FCS').oppRank, null);
  assert.equal(g.find(x => x.opp === 'Rice').loc, 'A');
  assert.equal(by('Texas').games.find(x => x.opp === 'Boise State').loc, 'N');
  assert.equal(g.find(x => x.opp === 'Texas').w, true);
});
test('record against the SP+ top 25 and top 50 uses the opponent rank', () => {
  assert.deepEqual(by('Ohio State').t25, [2, 0]);
  assert.deepEqual(by('Texas').t25, [0, 2]);
});
test('schedule strength ranks the toughest schedule first and ignores FCS opponents', () => {
  assert.equal(by('Rice').sos.rank, 1);
  assert.equal(by('Ohio State').sos.rating, 10);
  assert.ok(by('Boise State').sos.rank > 0);
});

test('team cards no longer carry special teams', () => {
  assert.equal(by('Ohio State').st, undefined);
});
test('strength of record: the chance a top-25 team would do as well, lower is better', () => {
  const ts = ['A', 'B', 'X'].map(school => ({ school, conference: 'X' }));
  const rs = [sp('A', 20, 0, 0, 0), sp('B', 10, 0, 0, 0), sp('X', 0, 0, 0, 0)];
  const gs = [cg(1, 'A', 30, 'X', 10, { neutralSite: true }), cg(2, 'B', 10, 'X', 30, { neutralSite: true })];
  const c = buildCards({ teams: ts, ratings: rs, games: gs });
  const get = t => c.find(x => x.team === t).sor;
  // the reference team rates 10 (the average of the three), so it beats X about 77% of the time
  assert.ok(Math.abs(get('A').rating - 77.1) < 0.3, String(get('A').rating));
  assert.equal(get('B').rating, 100);
  assert.ok(get('A').rank < get('B').rank);
});
test('strength of record ranks run 1..n and an FCS win counts for almost nothing', () => {
  const ranks = cards.map(x => x.sor.rank).sort((a, b) => a - b);
  assert.deepEqual(ranks, ranks.map((_, i) => i + 1));
  assert.ok(cards.every(x => x.sor.rating > 0 && x.sor.rating <= 100));
});

// ---- poll history ----
import { buildPolls } from './lib.mjs';
const pw = (week, ap, cfp, seasonType = 'regular') => ({ season: 2026, seasonType, week, polls: [
  { poll: 'Coaches Poll', ranks: [{ rank: 1, school: 'Nobody' }] },
  { poll: 'AP Top 25', ranks: ap.map((school, i) => ({ rank: i + 1, school })) },
  ...(cfp ? [{ poll: 'Playoff Committee Rankings', ranks: cfp.map((school, i) => ({ rank: i + 1, school })) }] : []),
] });
const pg = (id, week, home, hp, away, ap, o = {}) => ({ id, week, seasonType: 'regular', startDate: '2026-09-' + String(id).padStart(2, '0'), homeTeam: home, homePoints: hp, awayTeam: away, awayPoints: ap, completed: true, neutralSite: false, ...o });
const polls = buildPolls({
  weeks: [pw(3, ['Texas', 'Iowa'], ['Iowa', 'Texas']), pw(1, ['Ohio State', 'Texas']), pw(2, ['Texas', 'Ohio State']), pw(1, ['Iowa', 'Texas'], null, 'postseason')],
  games: [
    pg(1, 1, 'Ohio State', 20, 'Texas', 24), pg(2, 2, 'Ohio State', 7, 'Iowa', 10), pg(3, 3, 'Texas', 0, 'Iowa', 3, { neutralSite: true }),
    pg(4, 1, 'Iowa', 30, 'Texas', 3, { seasonType: 'postseason' }), pg(5, 2, 'Texas', null, 'Rice', null, { completed: false }),
  ],
});
const poll = (k, label) => polls.find(x => x.poll === k && x.label === label);
test('poll history keeps only the AP poll and the committee ranking, in season order', () => {
  assert.deepEqual(polls.filter(x => x.poll === 'ap').map(x => x.label), ['Preseason', 'Week 2', 'Week 3', 'Final']);
  assert.deepEqual(polls.filter(x => x.poll === 'cfp').map(x => x.label), ['Week 3']);
});
test('each poll carries the games played since the one before it', () => {
  assert.deepEqual(poll('ap', 'Preseason').data.results, {});
  assert.deepEqual(poll('ap', 'Week 2').data.results.Texas, [{ opp: 'Ohio State', oppRank: 1, loc: 'A', w: true, pf: 24, pa: 20 }]);
  assert.equal(poll('ap', 'Week 3').data.results.Texas, undefined);           // off week
});
test('a team that dropped out keeps the result that cost it', () => {
  assert.equal(poll('ap', 'Week 3').data.ranks.some(r => r.team === 'Ohio State'), false);
  assert.deepEqual(poll('ap', 'Week 3').data.results['Ohio State'].map(g => [g.opp, g.w]), [['Iowa', false]]);
});
test('the first committee ranking uses the week before it, and the final poll covers the rest of the season', () => {
  assert.deepEqual(poll('cfp', 'Week 3').data.results.Iowa.map(g => g.opp), ['Ohio State']);
  assert.deepEqual(poll('ap', 'Final').data.results.Iowa.map(g => [g.opp, g.loc]), [['Texas', 'N'], ['Texas', 'H']]);
});
