// Usage: node scripts/sync.mjs odds | scores | rankings | cards | polls | season [--dry]
// odds:   pulls spreads from The Odds API (costs 1 credit per run) and keeps lines current until kickoff.
// scores: pulls live scores from ESPN's public scoreboard (free) while games are on.
// rankings: pulls the College Football Playoff ranking, or the AP poll until it is out (free).
// cards: pulls SP+ ratings and results from collegefootballdata.com (free key) for the Top 25 builder's team cards.
// polls: pulls every AP and playoff ranking of the season, and the games between them, for the Rankings chart.
// season: wins, playoff results and the Week 1 lock for Fatal Four and the win-total draft.
import { makeCanon, pickLine, parseEspnEvent, matchGame, scoreUpdate, parseRankings, buildCards, buildPolls, buildTeamSeasons, weekOneLock, defaultLock } from './lib.mjs';

const mode = process.argv[2], dry = process.argv.includes('--dry');
const { SUPABASE_SERVICE_KEY, ODDS_API_KEY } = process.env;
if (!process.env.SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set');
if (/^sb_publishable_/.test(SUPABASE_SERVICE_KEY)) throw new Error('SUPABASE_SERVICE_KEY holds the publishable key. Use the Secret key (starts sb_secret_) from Project Settings, API Keys.');
// Accept the project URL, or the dashboard link by mistake, and keep only https://<ref>.supabase.co
const SUPABASE_URL = (() => {
  const u = new URL(process.env.SUPABASE_URL.trim());
  const ref = /\/project\/([a-z0-9]+)/.exec(u.pathname);
  return u.hostname.endsWith('supabase.com') && ref ? `https://${ref[1]}.supabase.co` : u.origin;
})();
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football';

async function sb(method, path, body) {
  const r = await fetch(SUPABASE_URL + '/rest/v1' + path, {
    method,
    headers: { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${(await r.text()).slice(0, 300)}`);
  if (method !== 'GET') return null;
  const text = await r.text();
  try { return JSON.parse(text); } catch { throw new Error(`Supabase did not return JSON from ${SUPABASE_URL}. Check the SUPABASE_URL secret.`); }
}
async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url.replace(/apiKey=[^&]+/, 'apiKey=***')}`);
  return { json: await r.json(), headers: r.headers };
}
async function loadCanon() {
  try {
    const { json } = await getJson(`${ESPN}/teams?limit=1000`);
    const list = (((json.sports || [])[0] || {}).leagues || [])[0].teams.map(x => x.team);
    return makeCanon(list.map(t => ({ location: t.location, short: t.shortDisplayName })));
  } catch (e) {
    console.log('ESPN team list unavailable, using odds names with the last word dropped:', e.message);
    return makeCanon([]);
  }
}
const ymd = t => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
// ESPN refuses a date range on this feed (400), so read it one day at a time. A day that fails is
// skipped and mentioned; the whole read fails only when no day could be read.
async function scoreboard(from, to) {
  const days = [];
  for (let t = Math.floor(from / 86400e3) * 86400e3; t <= to; t += 86400e3) days.push(ymd(t));
  const seen = new Map();
  let ok = 0, failed = 0, lastErr;
  for (let i = 0; i < days.length; i += 6) {
    const results = await Promise.allSettled(days.slice(i, i + 6).map(d => getJson(`${ESPN}/scoreboard?dates=${d}&groups=80&limit=400`)));
    for (const r of results) {
      if (r.status !== 'fulfilled') { failed++; lastErr = r.reason; continue; }
      ok++;
      for (const ev of r.value.json.events || []) seen.set(ev.uid || ev.id || JSON.stringify(ev).slice(0, 200), ev);
    }
  }
  if (!ok) throw lastErr || new Error('No scoreboard days to read');
  if (failed) console.log(`ESPN scoreboard: ${failed} of ${days.length} days could not be read (${lastErr.message})`);
  return [...seen.values()];
}
const patch = (id, fields) => dry ? console.log('PATCH', id, fields) : sb('PATCH', `/games?id=eq.${id}`, { ...fields, updated_at: new Date().toISOString() });

let credits = {};

async function odds() {
  if (!ODDS_API_KEY) throw new Error('ODDS_API_KEY must be set');
  const { json: events, headers } = await getJson(`https://api.the-odds-api.com/v4/sports/americanfootball_ncaaf/odds?regions=us&markets=spreads&oddsFormat=american&dateFormat=iso&apiKey=${ODDS_API_KEY}`);
  const num = h => { const n = parseInt(headers.get(h), 10); return Number.isFinite(n) ? n : null; };
  credits = { credits_used: num('x-requests-used'), credits_remaining: num('x-requests-remaining') };
  console.log(`Odds API: ${events.length} events, credits used ${credits.credits_used}, remaining ${credits.credits_remaining}`);
  const canon = await loadCanon();
  const now = Date.now();
  const existing = await sb('GET', `/games?select=id,external_id,kickoff,line_locks_at,away,home,name,fav_side,line&external_id=not.is.null`);
  const byExt = new Map(existing.map(g => [g.external_id, g]));
  const inserts = []; let updated = 0, unchanged = 0, skipped = 0; const moves = [];
  for (const ev of events) {
    const kick = new Date(ev.commence_time).getTime();
    if (kick <= now) { skipped++; continue; }                     // started
    const away = canon(ev.away_team), home = canon(ev.home_team), ln = pickLine(ev);
    const cur = byExt.get(ev.id);
    if (!cur) {
      inserts.push({ external_id: ev.id, away, home, kickoff: ev.commence_time, fav_side: ln ? ln.fav_side : null, line: ln ? ln.line : null });
    } else if (now >= Math.min(kick, Date.parse(cur.line_locks_at || cur.kickoff))) {
      skipped++;                                                  // line locked at noon: it stays as it is
    } else if (ln && (cur.fav_side !== ln.fav_side || Number(cur.line) !== ln.line || new Date(cur.kickoff).getTime() !== kick)) {
      const fmt = (side, v) => `${side === 'home' ? cur.home : cur.away} -${Number(v).toFixed(1)}`;
      const what = [];
      if (cur.fav_side !== ln.fav_side || Number(cur.line) !== ln.line) what.push(`${cur.fav_side ? fmt(cur.fav_side, cur.line) : 'no line'} to ${fmt(ln.fav_side, ln.line)}`);
      if (new Date(cur.kickoff).getTime() !== kick) what.push(`${cur.away} at ${cur.home} kickoff moved`);
      moves.push(what.join(', '));
      console.log('Changed:', moves[moves.length - 1]);
      await patch(cur.id, { fav_side: ln.fav_side, line: ln.line, kickoff: ev.commence_time }); updated++;
    } else unchanged++;
  }
  if (inserts.length) { if (dry) console.log('INSERT', inserts); else await sb('POST', '/games', inserts); }
  const summary = `Lines: ${inserts.length} new, ${updated} changed${moves.length ? ` (${moves.slice(0, 4).join('; ')}${moves.length > 4 ? '; ...' : ''})` : ''}, ${unchanged} unchanged, ${skipped} started or locked`;
  console.log(summary);

  // Bowl names come from ESPN. Failure here never blocks the lines.
  try {
    const games = await sb('GET', `/games?select=id,away,home,kickoff,name&name=is.null&kickoff=gte.${new Date(now).toISOString()}`);
    let named = 0;
    for (const ev of await scoreboard(now, now + 21 * 86400e3)) {
      const e = parseEspnEvent(ev, canon); if (!e || !e.bowl) continue;
      const g = matchGame(games, e); if (!g) continue;
      await patch(g.id, { name: e.bowl }); named++;
    }
    console.log(`Bowl names set: ${named}`);
  } catch (e) { console.log('Bowl names skipped:', e.message); }
  return summary;
}

async function scores() {
  const now = Date.now();
  const rows = await sb('GET', `/games?select=id,away,home,kickoff,status,name&week_id=not.is.null&status=neq.final&kickoff=gte.${new Date(now - 5 * 86400e3).toISOString()}&kickoff=lte.${new Date(now + 15 * 60e3).toISOString()}`);
  if (!rows.length) { console.log('No games on right now'); return 'No games on right now'; }
  const canon = await loadCanon();
  const t = rows.map(g => new Date(g.kickoff).getTime());
  let live = 0, final = 0, notStarted = 0;
  const hit = new Set();
  const events = await scoreboard(Math.min(...t) - 86400e3, Math.max(...t) + 86400e3);
  for (const ev of events) {
    const e = parseEspnEvent(ev, canon); if (!e) continue;
    const g = matchGame(rows, e); if (!g) continue;
    hit.add(g.id);
    const u = scoreUpdate(g, e); if (!u) { notStarted++; continue; }
    if (!g.name && e.bowl) u.name = e.bowl;
    await patch(g.id, u); u.status === 'final' ? final++ : live++;
  }
  // Say which of our games ESPN did not return, so a name mismatch shows up in the log and the status panel.
  const missing = rows.filter(g => !hit.has(g.id)).map(g => `${g.away} at ${g.home}`);
  const summary = `Scores: ${live} live, ${final} final, ${notStarted} not started on ESPN, ${rows.length} checked, ${events.length} ESPN games read`
    + (missing.length ? `. No ESPN match for ${missing.slice(0, 4).join('; ')}${missing.length > 4 ? '; ...' : ''}` : '');
  console.log(summary);
  return summary;
}

async function rankings() {
  const { json } = await getJson(`${ESPN}/rankings`);
  const canon = await loadCanon();
  const rows = parseRankings(json, canon);
  if (!rows.length) { const m = 'No poll with ranked teams in the feed, leaving the rankings as they are'; console.log(m); return m; }
  const summary = `Rankings: ${rows.length} teams from the ${rows[0].poll === 'cfp' ? 'College Football Playoff ranking' : 'AP poll'}`;
  console.log(summary);
  if (dry) { console.log(rows.slice(0, 5)); return summary; }
  await sb('DELETE', '/rankings?rank=gte.0');
  await sb('POST', '/rankings', rows);
  return summary;
}

function cfbd() {
  const key = process.env.CFBD_API_KEY;
  if (!key) throw new Error('CFBD_API_KEY must be set');
  const now = new Date();
  const season = Number(process.env.SEASON) || (now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1);
  const get = async path => {
    const r = await fetch('https://api.collegefootballdata.com' + path, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`CFBD ${r.status} ${path}${r.status === 401 ? ' (check the CFBD_API_KEY secret)' : ''}`);
    return r.json();
  };
  return { season, get };
}

async function polls() {
  const { season, get } = cfbd();
  const [weeks, regular, post] = await Promise.all([
    get(`/rankings?year=${season}&seasonType=both`), get(`/games?year=${season}&seasonType=regular`), get(`/games?year=${season}&seasonType=postseason`),
  ]);
  const rows = buildPolls({ weeks, games: [...regular, ...post] });
  if (!rows.length) { const m = `No ${season} polls yet`; console.log(m); return m; }
  const n = k => rows.filter(x => x.poll === k).length;
  const summary = `Poll history: ${n('ap')} AP polls and ${n('cfp')} playoff rankings, ${season} season`;
  console.log(summary);
  if (dry) { console.log(JSON.stringify(rows[rows.length - 1]).slice(0, 600)); return summary; }
  const stamp = new Date().toISOString();
  const r = await fetch(SUPABASE_URL + '/rest/v1/poll_history?on_conflict=season,poll,sort', {
    method: 'POST',
    headers: { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rows.map(x => ({ ...x, updated_at: stamp }))),
  });
  if (!r.ok) throw new Error(`POST /poll_history ${r.status} ${(await r.text()).slice(0, 300)}`);
  return summary;
}

async function cards() {
  const { season, get } = cfbd();
  const [teams, ratings, games] = await Promise.all([get(`/teams/fbs?year=${season}`), get(`/ratings/sp?year=${season}`), get(`/games?year=${season}&seasonType=regular`)]);
  const list = buildCards({ teams, ratings, games });
  if (list.length < 100) { const m = `Only ${list.length} teams with SP+ ratings for ${season}, leaving the cards as they are`; console.log(m); return m; }
  const summary = `Team cards: ${list.length} teams, ${season} season, ${games.length} games read`;
  console.log(summary);
  if (dry) { console.log(JSON.stringify(list[0]).slice(0, 400)); return summary; }
  const stamp = new Date().toISOString();
  const r = await fetch(SUPABASE_URL + '/rest/v1/team_cards?on_conflict=team', {
    method: 'POST',
    headers: { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(list.map(c => ({ team: c.team, sp_rank: c.sp.rank, data: c, updated_at: stamp }))),
  });
  if (!r.ok) throw new Error(`POST /team_cards ${r.status} ${(await r.text()).slice(0, 300)}`);
  await sb('DELETE', `/team_cards?updated_at=lt.${stamp}`);
  return summary;
}

async function season() {
  const { season: cur, get } = cfbd();
  const known = await sb('GET', '/mg_seasons?select=season,lock_at&order=season');
  // Once a season is over (February on), open the next one.
  if (new Date().getUTCMonth() >= 1 && known.length && !known.some(s => s.season === cur + 1) && known.some(s => s.season <= cur) && new Date().getUTCMonth() < 7) {
    const next = { season: cur + 1, lock_at: defaultLock(cur + 1) };
    if (dry) console.log('INSERT', next); else await sb('POST', '/mg_seasons', next);
    known.push(next);
  }
  const notes = [];
  for (const y of new Set([cur, ...known.map(s => s.season).filter(s => s > cur)])) {
    const [regular, postseason] = await Promise.all([get(`/games?year=${y}&seasonType=regular`), get(`/games?year=${y}&seasonType=postseason`)]);
    const row = known.find(s => s.season === y), lock = weekOneLock(y, regular);
    if (row && lock && Date.now() < Date.parse(row.lock_at) && Date.parse(lock) !== Date.parse(row.lock_at)) {
      if (!dry) await sb('PATCH', `/mg_seasons?season=eq.${y}`, { lock_at: lock, updated_at: new Date().toISOString() });
      notes.push(`${y} lock moved to ${lock}`);
    }
    const teams = buildTeamSeasons({ season: y, regular, postseason });
    if (!teams.length) { notes.push(`${y}: no results yet`); continue; }
    const best = teams.slice().sort((a, b) => b.w - a.w).slice(0, 3).map(t => `${t.team} ${t.w}-${t.l}`);
    const semis = teams.filter(t => t.semi).map(t => t.team), champ = teams.find(t => t.champ);
    notes.push(`${y}: ${teams.length} teams, best ${best.join(', ')}, ${teams.reduce((n, t) => n + t.cfp_w, 0)} playoff wins, ${semis.length} semifinalists${champ ? `, champion ${champ.team}` : ''}`);
    if (dry) continue;
    const stamp = new Date().toISOString();
    const r = await fetch(SUPABASE_URL + '/rest/v1/team_seasons?on_conflict=season,team', {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(teams.map(t => ({ ...t, updated_at: stamp }))),
    });
    if (!r.ok) throw new Error(`POST /team_seasons ${r.status} ${(await r.text()).slice(0, 300)}`);
  }
  const summary = 'Season games: ' + notes.join('; ');
  console.log(summary);
  return summary;
}

// Each run leaves one row in sync_status so the Host tab can show when a job last ran and whether it worked.
async function record(job, ok, detail) {
  if (dry) return;
  const row = { job, ran_at: new Date().toISOString(), ok, detail: String(detail ?? '').slice(0, 500) };
  if (job === 'odds') { row.credits_used = credits.credits_used ?? null; row.credits_remaining = credits.credits_remaining ?? null; }
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/sync_status?on_conflict=job', {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    });
    if (!r.ok) console.log('Status not recorded:', r.status, (await r.text()).slice(0, 200));
  } catch (e) { console.log('Status not recorded:', e.message); }
}
async function run(job, fn) {
  try { const d = await fn(); await record(job, true, d); }
  catch (e) { await record(job, false, e.message); throw e; }
}

if (mode === 'odds') {
  await run('odds', odds);
  await run('rankings', rankings).catch(e => console.log('Rankings skipped:', e.message));
} else if (mode === 'scores') await run('scores', scores);
else if (mode === 'rankings') await run('rankings', rankings);
else if (mode === 'cards') await run('cards', cards);
else if (mode === 'polls') await run('polls', polls);
else if (mode === 'season') await run('season', season);
else throw new Error('Usage: node scripts/sync.mjs odds|scores|rankings|cards|polls|season [--dry]');
