/* Fatal Four and the win-total draft: the rules, with no page code, so they can be tested on their own.
   `teams` is one entry per team: {team, w, l, cfp_w, semi, champ}. */
(function (root) {
  'use strict';
  const MIN = 4, WIN = 1, CFP = 2;

  /* Fatal Four standings. entries: [{player, name, teams, champion, at}].
     phase: 'waiting' until all four semifinalists are known, 'tied' while the smallest survivors wait for the
     title game, then 'final'. A bubble that misses a known semifinalist has already popped. */
  function fatal(entries, teams) {
    const semis = teams.filter(t => t.semi).map(t => t.team), champ = (teams.find(t => t.champ) || {}).team || null;
    const known = semis.length >= 4;
    const rows = entries.map(e => {
      const missed = semis.filter(t => !e.teams.includes(t));
      return { ...e, size: e.teams.length, missed, popped: missed.length > 0, champ: !!champ && e.champion === champ, place: null, winner: false, loser: false };
    });
    const time = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
    // The champion only breaks ties between survivors. It never moves a popped bubble.
    const alive = rows.filter(r => !r.popped).sort((a, b) => a.size - b.size || (known ? b.champ - a.champ : 0) || time(a, b));
    const popped = rows.filter(r => r.popped).sort((a, b) => a.missed.length - b.missed.length || a.size - b.size || time(a, b));
    const out = { phase: 'waiting', semis, champ, rows: alive.concat(popped), winners: [], everyonePopped: false };
    if (!known || !rows.length) return out;
    out.phase = 'final';
    if (!alive.length) { out.everyonePopped = true; return out; }
    let top = alive.filter(r => r.size === alive[0].size);
    if (top.length > 1) {
      if (champ) { const right = top.filter(r => r.champ); if (right.length) top = right; }
      else if (top.some(r => semis.includes(r.champion))) { out.phase = 'tied'; out.tied = top.map(r => r.player); }
    }
    if (out.phase === 'final') { top.forEach(r => { r.winner = true; }); out.winners = top.map(r => r.player); }
    // Everyone survived: the biggest bubble loses, unless they are all the same size.
    if (!popped.length && rows.length > 1) {
      const max = alive[alive.length - 1].size;
      if (max > alive[0].size) alive.filter(r => r.size === max).forEach(r => { r.loser = true; });
    }
    return out;
  }

  /* Snake draft: down the order, then back up. */
  function onClock(order, n, rounds) {
    const k = order.length;
    if (!k || n >= k * rounds) return null;
    const r = Math.floor(n / k), j = n % k;
    return order[r % 2 ? k - 1 - j : j];
  }
  // How many picks until this player is up: 0 means now, null means they are done.
  function until(order, n, rounds, player) {
    for (let i = n; i < order.length * rounds; i++) if (onClock(order, i, rounds) === player) return i - n;
    return null;
  }
  function draft(order, picks, teams) {
    const by = new Map(teams.map(t => [t.team, t])), champ = teams.some(t => t.champ);
    const rows = order.map(player => {
      const list = picks.map((p, n) => ({ ...p, n })).filter(p => p.player === player).map(p => {
        const t = by.get(p.team) || { w: 0, l: 0, cfp_w: 0 };
        return { team: p.team, n: p.n, w: t.w, l: t.l, cfp_w: t.cfp_w, pts: t.w * WIN + t.cfp_w * CFP };
      });
      return { player, teams: list, w: list.reduce((s, t) => s + t.w, 0), cfp_w: list.reduce((s, t) => s + t.cfp_w, 0), pts: list.reduce((s, t) => s + t.pts, 0), place: 1, winner: false };
    });
    const sorted = rows.slice().sort((a, b) => b.pts - a.pts || order.indexOf(a.player) - order.indexOf(b.player));
    sorted.forEach((r, i) => { r.place = i && sorted[i - 1].pts === r.pts ? sorted[i - 1].place : i + 1; r.winner = champ && r.place === 1; });
    return { rows: sorted, started: teams.some(t => t.w + t.l > 0), final: champ };
  }

  const api = { MIN, WIN, CFP, fatal, onClock, until, draft };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.SG = api;
})(typeof window !== 'undefined' ? window : globalThis);
