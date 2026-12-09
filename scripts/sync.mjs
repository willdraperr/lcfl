// Usage: node scripts/sync.mjs odds | scores | rankings [--dry]
// odds:   pulls spreads from The Odds API (costs 1 credit per run) and keeps lines current until kickoff.
// scores: pulls live scores from ESPN's public scoreboard (free) while games are on.
// rankings: pulls the College Football Playoff ranking, or the AP poll until it is out (free).
import { makeCanon, pickLine, parseEspnEvent, matchGame, scoreUpdate, parseRankings } from './lib.mjs';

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
async function scoreboard(from, to) {
  const { json } = await getJson(`${ESPN}/scoreboard?dates=${ymd(from)}-${ymd(to)}&limit=400`);
  return json.events || [];
}
const patch = (id, fields) => dry ? console.log('PATCH', id, fields) : sb('PATCH', `/games?id=eq.${id}`, { ...fields, updated_at: new Date().toISOString() });

async function odds() {
  if (!ODDS_API_KEY) throw new Error('ODDS_API_KEY must be set');
  const { json: events, headers } = await getJson(`https://api.the-odds-api.com/v4/sports/americanfootball_ncaaf/odds?regions=us&markets=spreads&oddsFormat=american&dateFormat=iso&apiKey=${ODDS_API_KEY}`);
  console.log(`Odds API: ${events.length} events, credits used ${headers.get('x-requests-used')}, remaining ${headers.get('x-requests-remaining')}`);
  const canon = await loadCanon();
  const now = Date.now();
  const existing = await sb('GET', `/games?select=id,external_id,kickoff,line_locks_at,away,home,name,fav_side,line&external_id=not.is.null`);
  const byExt = new Map(existing.map(g => [g.external_id, g]));
  const inserts = []; let updated = 0, unchanged = 0, skipped = 0;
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
      await patch(cur.id, { fav_side: ln.fav_side, line: ln.line, kickoff: ev.commence_time }); updated++;
    } else unchanged++;
  }
  if (inserts.length) { if (dry) console.log('INSERT', inserts); else await sb('POST', '/games', inserts); }
  console.log(`Lines: ${inserts.length} new, ${updated} changed, ${unchanged} unchanged, ${skipped} started or locked`);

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
}

async function scores() {
  const now = Date.now();
  const rows = await sb('GET', `/games?select=id,away,home,kickoff,status,name&week_id=not.is.null&status=neq.final&kickoff=gte.${new Date(now - 5 * 86400e3).toISOString()}&kickoff=lte.${new Date(now + 15 * 60e3).toISOString()}`);
  if (!rows.length) { console.log('No games on right now'); return; }
  const canon = await loadCanon();
  const t = rows.map(g => new Date(g.kickoff).getTime());
  let live = 0, final = 0;
  for (const ev of await scoreboard(Math.min(...t) - 86400e3, Math.max(...t) + 86400e3)) {
    const e = parseEspnEvent(ev, canon); if (!e) continue;
    const g = matchGame(rows, e); if (!g) continue;
    const u = scoreUpdate(g, e); if (!u) continue;
    if (!g.name && e.bowl) u.name = e.bowl;
    await patch(g.id, u); u.status === 'final' ? final++ : live++;
  }
  console.log(`Scores: ${live} live, ${final} final, ${rows.length} checked`);
}

async function rankings() {
  const { json } = await getJson(`${ESPN}/rankings`);
  const canon = await loadCanon();
  const rows = parseRankings(json, canon);
  if (!rows.length) { console.log('No poll with ranked teams in the feed, leaving the rankings as they are'); return; }
  console.log(`Rankings: ${rows.length} teams from the ${rows[0].poll === 'cfp' ? 'College Football Playoff ranking' : 'AP poll'}`);
  if (dry) { console.log(rows.slice(0, 5)); return; }
  await sb('DELETE', '/rankings?rank=gte.0');
  await sb('POST', '/rankings', rows);
}

if (mode === 'odds') { await odds(); await rankings().catch(e => console.log('Rankings skipped:', e.message)); }
else if (mode === 'scores') await scores();
else if (mode === 'rankings') await rankings();
else throw new Error('Usage: node scripts/sync.mjs odds|scores [--dry]');
