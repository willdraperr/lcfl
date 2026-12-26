// Pure helpers for the lines and scores job. No network calls here so they can be tested.

export const norm = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Odds API names include the mascot ("Alabama Crimson Tide"). ESPN's team list gives the school name
// ("Alabama"), which is what the site shows. Match the longest school name the odds name starts with.
export function makeCanon(teams) {
  const keys = [];
  for (const t of teams) {
    for (const k of [t.location, t.short]) if (k) keys.push({ n: norm(k), school: t.location });
  }
  keys.sort((a, b) => b.n.length - a.n.length);
  return name => {
    const n = norm(name);
    for (const k of keys) if (n === k.n || n.startsWith(k.n + ' ')) return k.school;
    const w = String(name).trim().split(/\s+/);
    return w.length > 1 ? w.slice(0, -1).join(' ') : String(name);
  };
}

const PREFERRED = ['draftkings', 'fanduel', 'betmgm', 'williamhill_us', 'espnbet', 'bovada'];

// Returns { fav_side, line } from the home team's spread, or null when no book has one.
export function pickLine(ev) {
  const books = (ev.bookmakers || []).slice().sort((a, b) => {
    const ia = PREFERRED.indexOf(a.key), ib = PREFERRED.indexOf(b.key);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const b of books) {
    const m = (b.markets || []).find(x => x.key === 'spreads');
    const home = m && (m.outcomes || []).find(o => o.name === ev.home_team);
    if (home && typeof home.point === 'number') {
      const p = home.point;
      return { fav_side: p <= 0 ? 'home' : 'away', line: Math.abs(p) };
    }
  }
  return null;
}

const ORD = ['1st', '2nd', '3rd', '4th'];
export function periodLabel(status) {
  const type = (status && status.type) || {};
  if (type.name === 'STATUS_HALFTIME') return 'Half';
  const p = status && status.period;
  if (!p) return null;
  if (p <= 4) return ORD[p - 1];
  return p === 5 ? 'OT' : (p - 4) + 'OT';
}

// One ESPN scoreboard event into the fields the site needs.
export function parseEspnEvent(ev, canon) {
  const c = ev.competitions && ev.competitions[0];
  if (!c || !c.competitors) return null;
  const status = c.status || ev.status || {};
  const type = status.type || {};
  const teams = c.competitors.map(t => ({
    id: String(t.team && t.team.id),
    name: canon((t.team && (t.team.location || t.team.displayName)) || ''),
    score: t.score == null || t.score === '' ? null : Number(t.score),
  }));
  const sit = c.situation || {};
  let dd = null, spot = null;
  if (sit.downDistanceText) {
    const m = /^(.*?)\s+at\s+(.+)$/.exec(sit.downDistanceText);
    if (m) { dd = m[1]; spot = m[2]; } else dd = sit.downDistanceText;
  }
  if (!dd && sit.shortDownDistanceText) dd = sit.shortDownDistanceText;
  if (!spot && sit.possessionText) spot = sit.possessionText;
  const poss = sit.possession != null ? teams.find(t => t.id === String(sit.possession)) : null;
  const notes = (c.notes && c.notes[0] && c.notes[0].headline) || (ev.notes && ev.notes[0] && ev.notes[0].headline) || '';
  let bowl = String(notes).split(' - ')[0].replace(/\s+(presented|sponsored)\s+by\b.*$/i, '').trim();
  if (!/bowl|playoff|championship|classic/i.test(bowl)) bowl = '';
  return {
    kickoff: new Date(ev.date).getTime(),
    teams,
    state: type.state || 'pre',        // pre, in, post
    completed: !!type.completed,
    period: type.state === 'in' ? periodLabel(status) : null,
    possession: poss ? poss.name : null,
    down_distance: type.state === 'in' ? dd : null,
    field_spot: type.state === 'in' ? spot : null,
    bowl,
  };
}

// Find our game for an ESPN event. Neutral-site games can list home and away the other way round,
// so compare the pair of teams without order.
export function matchGame(games, e) {
  const a = norm(e.teams[0].name), b = norm(e.teams[1].name);
  return games.find(g => {
    const h = norm(g.home), w = norm(g.away);
    return ((h === a && w === b) || (h === b && w === a)) && Math.abs(new Date(g.kickoff).getTime() - e.kickoff) < 36 * 3600e3;
  });
}

// Fields to write for a live or finished game, oriented to our home and away.
export function scoreUpdate(game, e) {
  if (e.state === 'pre') return null;
  const byName = n => e.teams.find(t => norm(t.name) === norm(n));
  const home = byName(game.home), away = byName(game.away);
  if (!home || !away) return null;
  const final = e.state === 'post' && e.completed;
  const side = e.possession == null ? null : norm(e.possession) === norm(game.home) ? 'home' : norm(e.possession) === norm(game.away) ? 'away' : null;
  return {
    status: final ? 'final' : 'live',
    home_score: home.score, away_score: away.score,
    period: final ? null : e.period, possession: final ? null : side,
    down_distance: final ? null : e.down_distance, field_spot: final ? null : e.field_spot,
  };
}

// ESPN's rankings feed lists each poll with its ranked teams. Use the College Football Playoff
// ranking when it has been released, otherwise the AP poll. Returns [{ team, rank, poll }].
export function parseRankings(json, canon) {
  const polls = (json && json.rankings) || [];
  const named = (re) => polls.find(p => re.test(`${p.type || ''} ${p.name || ''} ${p.shortName || ''}`) && (p.ranks || []).length);
  const cfp = named(/playoff|\bcfp\b/i);
  const ap = named(/\bap\b/i);
  const pick = cfp || ap;
  if (!pick) return [];
  const poll = pick === cfp ? 'cfp' : 'ap';
  const out = [];
  for (const r of pick.ranks) {
    const rank = Number(r.current != null ? r.current : r.rank);
    const t = r.team || {};
    const name = t.location || t.displayName || t.name;
    if (name && rank >= 1 && rank <= 25) out.push({ team: canon(name), rank, poll });
  }
  return out;
}

// Team cards for the Top 25 builder, from the SP+ ratings (collegefootballdata.com).
// teams: /teams/fbs  ratings: /ratings/sp  games: /games (regular season).
// Returns one card per rated FBS team, best SP+ first. Opponents outside the FBS list count as FCS.
export function buildCards({ teams, ratings, games }) {
  const fbs = new Map(teams.map(t => [t.school, t.conference || null]));
  const rated = ratings.filter(r => fbs.has(r.team) && r.rating != null);
  const rankMap = (get, high) => {
    const list = rated.filter(r => get(r) != null).sort((a, b) => high ? get(b) - get(a) : get(a) - get(b));
    return new Map(list.map((r, i) => [r.team, i + 1]));
  };
  const own = {
    sp: rankMap(r => r.rating, true),
    off: rankMap(r => r.offense && r.offense.rating, true),
    def: rankMap(r => r.defense && r.defense.rating, false),   // a lower defensive rating is better
  };
  const byName = new Map(rated.map(r => [r.team, r]));
  const rk = (r, key, api) => (api != null ? api : own[key].get(r.team)) ?? null;
  const spRank = new Map(rated.map(r => [r.team, rk(r, 'sp', r.ranking)]));

  const played = new Map();
  const seen = new Set();
  for (const g of games) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    if (g.completed === false || g.homePoints == null || g.awayPoints == null) continue;
    const sides = [
      [g.homeTeam, g.awayTeam, g.homePoints, g.awayPoints, g.neutralSite ? 'N' : 'H'],
      [g.awayTeam, g.homeTeam, g.awayPoints, g.homePoints, g.neutralSite ? 'N' : 'A'],
    ];
    for (const [me, opp, pf, pa, loc] of sides) {
      if (!byName.has(me)) continue;
      if (!played.has(me)) played.set(me, []);
      played.get(me).push({ opp, oppRank: spRank.get(opp) ?? null, oppRating: byName.has(opp) ? byName.get(opp).rating : null, loc, w: pf > pa, pf, pa, conf: !!g.conferenceGame });
    }
  }

  // Schedule strength: the average SP+ rating of the FBS opponents played, toughest first.
  const sosVal = new Map();
  for (const r of rated) {
    const o = (played.get(r.team) || []).filter(x => x.oppRating != null);
    if (o.length) sosVal.set(r.team, o.reduce((s, x) => s + x.oppRating, 0) / o.length);
  }
  const sosRank = new Map([...sosVal.entries()].sort((a, b) => b[1] - a[1]).map(([t], i) => [t, i + 1]));

  // Strength of record: the chance that a typical top-25 team (the average SP+ rating of the
  // 25 best teams) would win at least as many of these games as this team did. Each game's win
  // chance comes from the rating gap, 2.5 points for home field and a 13.5 point spread of results.
  // An opponent outside the FBS list counts as a -25 rating. A lower chance is a better record.
  const refRating = rated.slice().sort((a, b) => b.rating - a.rating).slice(0, 25).reduce((s, r, _, a) => s + r.rating / a.length, 0);
  const cdf = z => {
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const d = 0.3989423 * Math.exp(-z * z / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  };
  const sorVal = new Map();
  for (const r of rated) {
    const gs = played.get(r.team) || [];
    if (!gs.length) continue;
    let dist = [1];                                    // dist[k] = chance of exactly k wins
    for (const x of gs) {
      const gap = refRating + (x.loc === 'H' ? 2.5 : x.loc === 'A' ? -2.5 : 0) - (x.oppRating == null ? -25 : x.oppRating);
      const p = cdf(gap / 13.5);
      const next = new Array(dist.length + 1).fill(0);
      dist.forEach((q, k) => { next[k] += q * (1 - p); next[k + 1] += q * p; });
      dist = next;
    }
    const wins = gs.filter(x => x.w).length;
    sorVal.set(r.team, dist.slice(wins).reduce((a, b) => a + b, 0));
  }
  const sorRank = new Map([...sorVal.entries()].sort((a, b) => a[1] - b[1]).map(([t], i) => [t, i + 1]));

  const one = n => (n == null ? null : Math.round(n * 10) / 10);
  const wl = list => [list.filter(x => x.w).length, list.filter(x => !x.w).length];
  const cards = rated.map(r => {
    const gs = played.get(r.team) || [];
    return {
      team: r.team,
      conf: fbs.get(r.team),
      rec: wl(gs),
      confRec: wl(gs.filter(x => x.conf)),
      sp: { rating: one(r.rating), rank: spRank.get(r.team) },
      off: { rating: one(r.offense && r.offense.rating), rank: rk(r, 'off', r.offense && r.offense.ranking) },
      def: { rating: one(r.defense && r.defense.rating), rank: rk(r, 'def', r.defense && r.defense.ranking) },
      sos: { rating: one(sosVal.get(r.team)), rank: sosRank.get(r.team) ?? null },
      sor: { rating: sorVal.has(r.team) ? one(sorVal.get(r.team) * 100) : null, rank: sorRank.get(r.team) ?? null },
      w2: one(r.secondOrderWins),
      margin: gs.length ? one(gs.reduce((s, x) => s + x.pf - x.pa, 0) / gs.length) : null,
      t25: wl(gs.filter(x => x.oppRank != null && x.oppRank <= 25)),
      t50: wl(gs.filter(x => x.oppRank != null && x.oppRank <= 50)),
      games: gs.map(x => ({ opp: x.opp, oppRank: x.oppRank, loc: x.loc, w: x.w, pf: x.pf, pa: x.pa })),
    };
  });
  return cards.sort((a, b) => a.sp.rank - b.sp.rank);
}

// Every AP and playoff committee ranking of a season, with the games that led to each one.
// weeks: /rankings  games: /games, regular season and postseason (collegefootballdata.com).
// A poll labelled week N comes out before the week N games, so its movement comes from the games
// since the previous poll. The first AP poll is the preseason one, and the postseason one is the final.
// Returns [{ season, poll, sort, label, data: { ranks: [{ team, rank }], results: { team: [game] } } }].
export function buildPolls({ weeks, games }) {
  const post = x => (/post/i.test(x.seasonType || '') ? 100 : 0);
  const at = x => post(x) + Number(x.week);
  const done = [], seen = new Set();
  for (const g of games) {
    if (seen.has(g.id) || g.completed === false || g.homePoints == null || g.awayPoints == null) continue;
    seen.add(g.id); done.push(g);
  }
  done.sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')));
  const out = [];
  for (const [poll, re] of [['ap', /^ap\b/i], ['cfp', /playoff/i]]) {
    const list = weeks.map(w => ({ w, p: (w.polls || []).find(p => re.test(p.poll || '') && (p.ranks || []).length) }))
      .filter(x => x.p).sort((a, b) => at(a.w) - at(b.w));
    let prev = null;
    for (const { w, p } of list) {
      const sort = at(w);
      const ranks = p.ranks.filter(r => r.rank >= 1 && r.rank <= 25).map(r => ({ team: r.school, rank: r.rank })).sort((a, b) => a.rank - b.rank);
      const before = new Map(prev ? prev.ranks.map(r => [r.team, r.rank]) : []);
      const from = prev ? prev.sort : poll === 'ap' ? sort : sort - 1;
      const to = post(w) ? Infinity : sort;                  // the final poll covers every bowl and playoff game
      const results = {};
      for (const t of new Set([...ranks.map(r => r.team), ...before.keys()])) {
        const gs = done.filter(g => (g.homeTeam === t || g.awayTeam === t) && at(g) >= from && at(g) < to).map(g => {
          const home = g.homeTeam === t, opp = home ? g.awayTeam : g.homeTeam;
          const pf = home ? g.homePoints : g.awayPoints, pa = home ? g.awayPoints : g.homePoints;
          return { opp, oppRank: before.get(opp) ?? null, loc: g.neutralSite ? 'N' : home ? 'H' : 'A', w: pf > pa, pf, pa };
        });
        if (gs.length) results[t] = gs;
      }
      const label = post(w) ? 'Final' : poll === 'ap' && !prev && sort <= 1 ? 'Preseason' : 'Week ' + w.week;
      out.push({ season: w.season, poll, sort, label, data: { ranks, results } });
      prev = { sort, ranks };
    }
  }
  return out;
}

// ---------- season-long mini games (Fatal Four and the win-total draft) ----------

// Labor Day is the first Monday of September.
const laborDay = y => { const d = new Date(Date.UTC(y, 8, 1)); d.setUTCDate(1 + (8 - d.getUTCDay()) % 7); return d.getTime(); };
// Thursday noon Eastern before Labor Day: a stand-in lock until the schedule is out.
export const defaultLock = y => new Date(laborDay(y) - 4 * 86400e3 + 16 * 3600e3).toISOString();
const isFbs = g => g.homeClassification === 'fbs' || g.awayClassification === 'fbs';

// First kickoff of Week 1: the first game with an FBS team from the Wednesday before Labor Day on, so Week 0 is
// left out. Null until the schedule has one.
export function weekOneLock(season, games) {
  const from = laborDay(season) - 5 * 86400e3 + 4 * 3600e3, to = laborDay(season) + 2 * 86400e3;
  const t = games.filter(isFbs).map(g => Date.parse(g.startDate)).filter(x => x >= from && x < to);
  return t.length ? new Date(Math.min(...t)).toISOString() : null;
}

// A conference title game: named so in the notes or, with no note, a conference game on the first weekend of
// December or later. Those are not regular-season wins here.
export function isTitleGame(g) {
  if (g.notes) return /championship/i.test(g.notes);
  const d = new Date(g.startDate), y = d.getUTCFullYear(), dec1 = new Date(Date.UTC(y, 11, 1)).getUTCDay();
  const friday = Date.UTC(y, 11, 1 + (5 - dec1 + 7) % 7, 5);
  return !!g.conferenceGame && d.getUTCMonth() === 11 && d.getTime() >= friday;
}

// One row per FBS team that has played: regular-season record, playoff wins, semifinalist, champion.
export function buildTeamSeasons({ season, regular, postseason }) {
  const rows = new Map();
  const row = (g, side) => {
    if (g[side + 'Classification'] !== 'fbs' || !g[side + 'Team']) return null;
    const t = g[side + 'Team'];
    if (!rows.has(t)) rows.set(t, { season, team: t, w: 0, l: 0, cfp_w: 0, semi: false, champ: false });
    return rows.get(t);
  };
  const done = g => g.completed && g.homePoints != null && g.awayPoints != null && g.homePoints !== g.awayPoints;
  for (const g of regular) {
    if (!done(g) || isTitleGame(g)) continue;
    const h = row(g, 'home'), a = row(g, 'away'), hw = g.homePoints > g.awayPoints;
    if (h) h[hw ? 'w' : 'l']++;
    if (a) a[hw ? 'l' : 'w']++;
  }
  for (const g of postseason) {
    const round = g.playoff && g.playoff.round;
    if (!round) continue;
    const h = row(g, 'home'), a = row(g, 'away');
    if (round === 'semifinal') { if (h) h.semi = true; if (a) a.semi = true; }
    if (!done(g)) continue;
    const win = g.homePoints > g.awayPoints ? h : a;
    if (!win) continue;
    win.cfp_w++;
    if (round === 'quarterfinal') win.semi = true;
    if (round === 'championship') win.champ = true;
  }
  return [...rows.values()].sort((x, y) => x.team.localeCompare(y.team));
}
