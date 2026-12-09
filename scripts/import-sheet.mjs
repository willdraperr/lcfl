// Usage: node scripts/import-sheet.mjs sheet.csv > supabase/import_past_weeks.sql
// Turns the past weeks of the pick'em spreadsheet (File, Download, CSV of the season tab) into SQL for the
// Supabase SQL editor. It stops at the bowl and playoff sections, which are set up in the Host tab instead.
// The sheet has no final scores, so each game gets placeholder scores that give the right winner and cover,
// and is marked scores_known = false so the site never shows them.
import fs from 'fs';

const SEASON = 2026;
const FIRST_SATURDAY = '2026-09-05';           // Week 1; later weeks follow a week apart
const PLAYERS = [['S. Srivastava', 13], ['W. Draper', 16], ['V. Kaushik', 19], ['R. Gavenda', 22]];   // [name, team column]
const ALIAS = { 'UMASS': 'Massachusetts', 'NDSU': 'North Dakota State', 'Cal': 'California', 'Pitt': 'Pittsburgh', 'Miami (Ohio)': 'Miami (OH)', 'Hawaii': "Hawai'i",
  'Cincinnatti': 'Cincinnati', 'Flordia': 'Florida', 'Appalacian State': 'Appalachian State' };
const ALIAS_LC = Object.fromEntries(Object.entries(ALIAS).map(([k, v]) => [k.toLowerCase(), v]));

export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const clean = s => String(s ?? '').trim();
const team = s => { const t = clean(s); return ALIAS_LC[t.toLowerCase()] || t; };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const num = s => { const n = parseFloat(clean(s)); return Number.isFinite(n) ? n : null; };
const sq = s => "'" + String(s).replace(/'/g, "''") + "'";

// Placeholder margin that produces the recorded winner and cover for a line of `line` points.
export function placeholderMargin(favWon, cover, line) {
  if (cover === 'push') return Number.isInteger(line) ? line : null;  // the winner wins by exactly the line
  if (cover === 'ml') return favWon ? null : (line === 3 ? 4 : 3);     // underdog wins outright, not by the line
  if (!favWon) return null;                                            // an underdog win is recorded as ML or P
  if (cover === 'fav') return Math.floor(line) + 1;
  const m = Math.ceil(line) - 1;                                       // favorite won but only just: underdog covers
  return m >= 1 ? m : null;
}

export function parseSheet(rows) {
  const weeks = []; let cur = null; const warnings = [];
  for (let r = 0; r < rows.length; r++) {
    const c = rows[r], label = clean(c[1]);
    if (label && label !== 'Matchups') {
      if (/bowl|playoff|cfp|army|navy/i.test(label)) break;
      cur = { label, games: [], stats: {} }; weeks.push(cur);
    }
    if (!cur || !clean(c[3]) || !clean(c[7])) continue;
    const away = team(c[3]), home = team(c[7]);
    const aLine = clean(c[4]), hLine = clean(c[8]);
    const g = { row: r + 1, away, home, picks: {} };
    const stat = clean(c[25]);
    if (stat && !cur.stats[stat]) cur.stats[stat] = { pk: [num(c[26]), num(c[27])], sp: [num(c[30]), num(c[31])] };
    const winner = team(c[10]), res = clean(c[11]);
    if (!winner) { warnings.push(`row ${g.row} ${away} at ${home}: no result yet, skipped`); continue; }
    if (aLine.startsWith('-')) { g.fav = 'away'; g.line = Math.abs(parseFloat(aLine)); }
    else if (hLine.startsWith('-')) { g.fav = 'home'; g.line = Math.abs(parseFloat(hLine)); }
    else { warnings.push(`row ${g.row} ${away} at ${home}: no favorite in the sheet, skipped`); continue; }
    g.win = same(winner, away) ? 'away' : same(winner, home) ? 'home' : null;
    if (!g.win) { warnings.push(`row ${g.row}: result team "${winner}" is not ${away} or ${home}, skipped`); continue; }
    // The result cell holds the line that covered: - the favorite, + the underdog, ML when the underdog won outright,
    // P for a push (the margin equals the line). The sheet names the straight-up winner next to the P.
    g.cover = res.startsWith('-') ? 'fav' : res.startsWith('+') ? 'dog' : /^ml$/i.test(res) ? 'ml' : /^p$/i.test(res) ? 'push' : null;
    if (!g.cover) { warnings.push(`row ${g.row} ${away} at ${home}: result "${res}" not understood, skipped`); continue; }
    const margin = placeholderMargin(g.win === g.fav, g.cover, g.line);
    if (margin == null) { warnings.push(`row ${g.row} ${away} at ${home}: winner ${winner} with result "${res}" is not possible for a ${g.line} line, skipped`); continue; }
    const loser = 10, win = loser + margin;
    g.away_score = g.win === 'away' ? win : loser; g.home_score = g.win === 'home' ? win : loser;
    for (const [name, col] of PLAYERS) {
      const t = team(c[col]), ln = clean(c[col + 1]);
      if (!t) continue;
      const w = same(t, away) ? 'away' : same(t, home) ? 'home' : null;
      if (!w) { warnings.push(`row ${g.row}: ${name} picked "${t}", not ${away} or ${home}`); continue; }
      const spread = /^ml$/i.test(ln) ? 'ml' : ln.startsWith('-') ? 'fav' : ln.startsWith('+') ? 'dog' : null;
      g.picks[name] = { winner: w, spread };
    }
    cur.games.push(g);
  }
  return { weeks: weeks.filter(w => w.games.length), warnings };
}

// Filler picks for a week where a player's picks are missing from the sheet. They are made up so that the player's
// record for the week is exactly `pk` Pickem and `sp` Spread correct. A spread can only be right when the winner is
// right, a push is never a spread win, and an underdog winner only takes ML, so each game gets one of three roles:
// both right, winner right and spread wrong, or both wrong. Which games get which role is a seeded shuffle, so it is
// the same every run.
function rng(seed) {
  let a = [...seed].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function fillPicks(week, name, pk, sp) {
  const gs = week.games;
  if (gs.some(g => g.picks[name])) throw new Error(`${name} already has picks in ${week.label}`);
  if (sp > pk || pk > gs.length) throw new Error('Filler needs spread <= pickem <= number of games');
  const r = rng(name + '|' + week.label);
  const order = gs.map((g, i) => [r(), i]).sort((a, b) => a[0] - b[0]).map(x => gs[x[1]]);
  const both = order.filter(g => g.cover !== 'push').slice(0, sp);
  if (both.length < sp) throw new Error('Not enough games without a push to give that many spread wins');
  const rest = order.filter(g => !both.includes(g));
  // winner right, spread wrong: a push is ideal, then a game where the wrong spread is a real pick (not an ML-only game)
  const rank = g => g.cover === 'push' ? 0 : g.cover === 'ml' ? 2 : 1;
  const half = rest.filter(() => true).sort((a, b) => rank(a) - rank(b)).slice(0, pk - sp);
  const wrong = rest.filter(g => !half.includes(g));
  const other = side => side === 'home' ? 'away' : 'home';
  for (const g of both) {
    const w = g.win;
    g.picks[name] = { winner: w, spread: g.cover === 'ml' ? 'ml' : g.cover };   // cover is 'fav' or 'dog' here
  }
  for (const g of half) {
    const w = g.win, favWon = w === g.fav;
    g.picks[name] = { winner: w, spread: favWon ? (g.cover === 'fav' ? 'dog' : 'fav') : null };
  }
  for (const g of wrong) {
    const w = other(g.win), favPicked = w === g.fav;
    g.picks[name] = { winner: w, spread: favPicked ? (g.cover === 'fav' ? 'dog' : 'fav') : 'ml' };
  }
  return { both: both.length, half: half.length, wrong: wrong.length };
}

// Records the way the site counts them, which is also the sheet's way: no pick is a miss, a push is a miss for
// every spread pick, ML wins only when the underdog wins outright, +x wins only when the underdog covers and loses.
export function tally(week) {
  const out = {};
  for (const [name] of PLAYERS) {
    let pk = 0, sp = 0, spn = 0;
    for (const g of week.games) {
      const p = g.picks[name];
      if (p && p.winner === g.win) pk++;
      spn++;
      if (p && p.spread && p.spread === (g.cover === 'ml' ? 'ml' : g.cover)) sp++;
    }
    out[name] = { pk, pkn: week.games.length, sp, spn };
  }
  return out;
}

export function toSql({ weeks }) {
  const L = [];
  L.push('-- Past weeks imported from the spreadsheet. Run once in the Supabase SQL editor.');
  L.push('begin;');
  L.push(`do $$ begin if exists (select 1 from public.weeks where season = ${SEASON} and label = ${sq(weeks[0].label)}) then raise exception 'These weeks are already imported'; end if; end $$;`);
  L.push(`update public.weeks set sort = sort + 100 where season = ${SEASON};`);
  weeks.forEach((w, wi) => {
    const wid = crypto.randomUUID();
    const sat = new Date(`${FIRST_SATURDAY}T00:00:00Z`); sat.setUTCDate(sat.getUTCDate() + 7 * wi);
    const day = sat.toISOString().slice(0, 10);
    L.push(`insert into public.weeks (id, season, label, sort, published) values (${sq(wid)}, ${SEASON}, ${sq(w.label)}, ${wi + 1}, true);`);
    w.games.forEach((g, gi) => {
      const gid = crypto.randomUUID();
      const ko = `(timestamp ${sq(day + ' 12:00')} + interval '${gi * 30} minutes') at time zone 'America/New_York'`;
      L.push(`insert into public.games (id, week_id, away, home, kickoff, fav_side, line, status, away_score, home_score, scores_known) values (${sq(gid)}, ${sq(wid)}, ${sq(g.away)}, ${sq(g.home)}, ${ko}, ${sq(g.fav)}, ${g.line}, 'final', ${g.away_score}, ${g.home_score}, false);`);
      for (const [name, p] of Object.entries(g.picks)) {
        L.push(`insert into public.picks (player_id, game_id, winner, spread) values ((select id from public.players where name = ${sq(name)}), ${sq(gid)}, ${sq(p.winner)}, ${p.spread ? sq(p.spread) : 'null'});`);
      }
    });
  });
  L.push('commit;');
  return L.join('\n') + '\n';
}

// SQL that adds only the filler picks to weeks that are already imported. It refuses to run if the player already
// has picks in that week, and matches games by week label and team names.
export function toPatchSql(weeks, fills, replace = false) {
  const L = ['-- Filler picks for weeks that are already imported. Run once in the Supabase SQL editor.', 'begin;'];
  for (const [label, name] of fills) {
    const wk = weeks.find(w => w.label === label);
    if (replace) L.push(`delete from public.picks where player_id = (select id from public.players where name = ${sq(name)}) and game_id in (select g.id from public.games g join public.weeks w on w.id = g.week_id where w.season = ${SEASON} and w.label = ${sq(label)});`);
    else L.push(`do $$ begin if exists (select 1 from public.picks k join public.games g on g.id = k.game_id join public.weeks w on w.id = g.week_id join public.players p on p.id = k.player_id where w.season = ${SEASON} and w.label = ${sq(label)} and p.name = ${sq(name)}) then raise exception '${name} already has picks in ${label}'; end if; end $$;`);
    for (const g of wk.games) {
      const p = g.picks[name];
      L.push(`insert into public.picks (player_id, game_id, winner, spread) select (select id from public.players where name = ${sq(name)}), g.id, ${sq(p.winner)}, ${p.spread ? sq(p.spread) : 'null'} from public.games g join public.weeks w on w.id = g.week_id where w.season = ${SEASON} and w.label = ${sq(label)} and g.away = ${sq(g.away)} and g.home = ${sq(g.home)};`);
    }
    L.push(`do $$ begin if (select count(*) from public.picks k join public.games g on g.id = k.game_id join public.weeks w on w.id = g.week_id join public.players p on p.id = k.player_id where w.season = ${SEASON} and w.label = ${sq(label)} and p.name = ${sq(name)}) <> ${wk.games.length} then raise exception 'Expected ${wk.games.length} picks for ${name} in ${label}'; end if; end $$;`);
  }
  L.push('commit;');
  return L.join('\n') + '\n';
}

if (process.argv[1] && process.argv[1].endsWith('import-sheet.mjs') && process.argv[2]) {
  const parsed = parseSheet(parseCsv(fs.readFileSync(process.argv[2], 'utf8')));
  let bad = 0;
  const log = m => process.stderr.write(m + '\n');
  // --fill "V. Kaushik|Week 2|8|4" adds made-up picks for a player with no picks that week (Pickem|Spread wins)
  const filled = new Set(), fills = [];
  process.argv.forEach((a, i) => {
    if (a !== '--fill') return;
    const [name, label, pk, sp] = String(process.argv[i + 1]).split('|');
    const wk = parsed.weeks.find(w => w.label === label);
    if (!wk || !PLAYERS.some(x => x[0] === name)) throw new Error(`--fill: unknown player or week in "${process.argv[i + 1]}"`);
    fillPicks(wk, name, +pk, +sp); filled.add(label + '|' + name); fills.push([label, name]);
    log(`FILLER ${label} ${name}: made-up picks, ${pk} Pickem and ${sp} Spread correct`);
  });
  for (const w of parsed.weeks) {
    const mine = tally(w);
    for (const [name] of PLAYERS) {
      const key = name.split(' ').pop(), s = w.stats[key];
      if (!s) continue;
      const m = mine[name];
      if (filled.has(w.label + '|' + name)) { log(`  (sheet shows ${s.pk[0]} Pickem and ${s.sp[0]} Spread for that week)`); continue; }
      if (s.pk[0] !== m.pk || s.sp[0] !== m.sp) { bad++; log(`MISMATCH ${w.label} ${name}: sheet pickem ${s.pk[0]}/${s.pk[1]} spread ${s.sp[0]}/${s.sp[1]}, imported pickem ${m.pk}/${m.pkn} spread ${m.sp}/${m.spn}`); }
    }
  }
  log(`${parsed.weeks.length} weeks, ${parsed.weeks.reduce((n, w) => n + w.games.length, 0)} games, ${bad} week totals that differ from the sheet`);
  parsed.warnings.forEach(x => log('WARNING ' + x));
  process.stdout.write(process.argv.includes('--patch') ? toPatchSql(parsed.weeks, fills, process.argv.includes('--replace')) : toSql(parsed));
}
