/* Rules and scoring for the Top 25 builder. A plain script: index.html loads it in the browser and
   scripts/top25.test.mjs loads it in Node. Nothing here touches the page. */
(function (root) {
  'use strict';

  const POOL = 30;   // teams the run starts from
  const SIX = 6;     // teams ranked together in each round
  // The committee's seven rounds: four rounds that lock four teams, then three that lock three.
  const ROUNDS = [4, 4, 4, 4, 3, 3, 3].map((lock, i, all) => {
    const from = all.slice(0, i).reduce((s, n) => s + n, 1);
    return { lock, from, to: from + lock - 1 };
  });

  /* ---------- opponent tiers (the stars and labels on a card's results) ---------- */
  function tier(rank) {
    if (rank == null) return { id: 'fcs', label: 'FCS', stars: 0.5 };
    if (rank <= 5) return { id: 't5', label: 'SP+ 1–5', stars: 5 };
    if (rank <= 10) return { id: 't10', label: 'SP+ 6–10', stars: 4.5 };
    if (rank <= 25) return { id: 't25', label: 'SP+ 11–25', stars: 4 };
    if (rank <= 50) return { id: 't50', label: 'SP+ 26–50', stars: 3 };
    if (rank <= 75) return { id: 't75', label: 'SP+ 51–75', stars: 2 };
    if (rank <= 100) return { id: 't100', label: 'SP+ 76–100', stars: 1.5 };
    return { id: 'tlow', label: 'SP+ 101+', stars: 1 };
  }
  // toughest opponent first, FCS last
  const byToughest = (a, b) => (a.oppRank == null ? 1e9 : a.oppRank) - (b.oppRank == null ? 1e9 : b.oppRank);

  /* ---------- what a card can show ---------- */
  const MINUS = '−', DASH = '–';
  const pair = p => (p ? p[0] + DASH + p[1] : null);
  const num = (v, digits, signed) => {
    if (v == null) return null;
    const t = Math.abs(v).toFixed(digits);
    return (v < 0 ? MINUS : signed ? '+' : '') + t;
  };
  const rank = r => (r && r.rank != null ? '#' + r.rank : null);
  // numeric versions of the same stats, for the color scale
  const pct = p => (p && p[0] + p[1] > 0 ? p[0] / (p[0] + p[1]) : null);
  const rk = r => (r && r.rank != null ? r.rank : null);
  const METRICS = [
    { id: 'rec', short: 'Rec', label: 'Record', get: c => pair(c.rec), val: c => pct(c.rec), dir: 'high' },
    { id: 'conf', short: 'Conf', label: 'Conference record', get: c => (c.confRec && c.confRec[0] + c.confRec[1] ? pair(c.confRec) : null), val: c => pct(c.confRec), dir: 'high' },
    { id: 'sp', short: 'SP+', label: 'SP+ rank', get: c => rank(c.sp), val: c => rk(c.sp), dir: 'low' },
    { id: 'rating', short: 'Rating', label: 'SP+ rating', get: c => num(c.sp && c.sp.rating, 1, true), val: c => (c.sp && c.sp.rating != null ? c.sp.rating : null), dir: 'high' },
    { id: 'off', short: 'Off', label: 'Offense rank', get: c => rank(c.off), val: c => rk(c.off), dir: 'low' },
    { id: 'def', short: 'Def', label: 'Defense rank', get: c => rank(c.def), val: c => rk(c.def), dir: 'low' },
    { id: 'st', short: 'ST', label: 'Special teams rank', get: c => rank(c.st), val: c => rk(c.st), dir: 'low' },
    { id: 'sos', short: 'SOS', label: 'Schedule strength rank', get: c => rank(c.sos), val: c => rk(c.sos), dir: 'low' },
    { id: 'mar', short: 'Margin', label: 'Average margin', get: c => num(c.margin, 1, true), val: c => (c.margin == null ? null : c.margin), dir: 'high' },
    { id: 't25', short: 'vs 25', label: 'Record vs SP+ top 25', get: c => pair(c.t25), val: c => pct(c.t25), dir: 'high' },
    { id: 't50', short: 'vs 50', label: 'Record vs SP+ top 50', get: c => pair(c.t50), val: c => pct(c.t50), dir: 'high' },
    { id: 'w2', short: 'xWins', label: 'SP+ expected wins', get: c => num(c.w2, 1, false), val: c => (c.w2 == null ? null : c.w2), dir: 'high' },
  ];
  const DEFAULT_METRICS = ['rec', 'sp'];

  /* ---------- head to head: games a team played against any team in a list ----------
     keyOf turns a school name from the game list into the site's team key. */
  function h2h(card, keys, keyOf, self) {
    const out = [];
    ((card && card.games) || []).forEach(g => {
      const k = keyOf(g.opp);
      if (k !== self && keys.includes(k)) out.push({ opp: k, w: !!g.w, pf: g.pf, pa: g.pa, loc: g.loc });
    });
    return out.sort((x, y) => keys.indexOf(x.opp) - keys.indexOf(y.opp));
  }

  /* ---------- color scale: where a team stands against every team in the field ----------
     scaleFor(cards) returns { metricId: card => 0..1 or null }. 1 is the best team in the field
     for that stat and 0 is the worst. Ties share the middle of their spread. */
  function scaleFor(cards) {
    const out = {};
    METRICS.forEach(m => {
      const vals = cards.map(c => m.val(c)).filter(v => v != null).map(v => (m.dir === 'low' ? -v : v)).sort((a, b) => a - b);
      const n = vals.length;
      out[m.id] = c => {
        const raw = m.val(c);
        if (raw == null || n === 0) return null;
        if (n === 1) return 0.5;
        const v = m.dir === 'low' ? -raw : raw;
        let lo = 0, hi = n;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (vals[mid] < v) lo = mid + 1; else hi = mid; }
        const below = lo;
        let up = lo; while (up < n && vals[up] === v) up++;
        const equal = up - lo;
        return Math.max(0, Math.min(1, (below + (equal - 1) / 2) / (n - 1)));
      };
    });
    return out;
  }
  // red, orange, yellow, green: one CSS color for a value between 0 and 1
  const STOPS = ['--red', '--orange', '--yellow', '--green'];
  function scaleColor(p) {
    if (p == null || isNaN(p)) return null;
    const x = Math.max(0, Math.min(1, p)) * (STOPS.length - 1);
    const i = Math.min(STOPS.length - 2, Math.floor(x)), t = Math.round((x - i) * 100);
    return t === 0 ? 'var(' + STOPS[i] + ')' : t === 100 ? 'var(' + STOPS[i + 1] + ')'
      : 'color-mix(in oklab, var(' + STOPS[i + 1] + ') ' + t + '%, var(' + STOPS[i] + '))';
  }
  const metricValue = (id, card) => { const m = METRICS.find(x => x.id === id); return m ? m.get(card) : null; };

  /* ---------- a run ----------
     phase 'pool'  : arranging the 30 teams to start from
     phase 'rank'  : step 'list' picks teams for the round's six, step 'rank' orders them
     phase 'final' : all 25 teams are locked
     hold   : teams carried over from the last round (first in the six)
     added  : teams picked this round
     rp     : the six, in the order being ranked
     locked : one array of teams per finished round
     snaps  : the state each round started its ranking from, so a group can be reopened */
  function newRun(order, seed) {
    return { phase: 'pool', pool: order.slice(0, POOL), round: 0, step: 'list', hold: [], added: [], rp: [], locked: [], snaps: [], seed: seed >>> 0 };
  }
  const copy = r => ({ ...r, pool: r.pool.slice(), hold: r.hold.slice(), added: r.added.slice(), rp: r.rp.slice(), locked: r.locked.map(g => g.slice()), snaps: r.snaps.slice() });
  const lockedKeys = r => r.locked.reduce((a, g) => a.concat(g), []);
  const remaining = r => { const out = new Set(r.hold.concat(r.added, r.rp, lockedKeys(r))); return r.pool.filter(k => !out.has(k)); };
  const need = r => SIX - r.hold.length - r.added.length;

  function addToPool(r, key) { if (r.phase !== 'pool' || r.pool.includes(key)) return r; const n = copy(r); n.pool.push(key); return n; }
  function removeFromPool(r, key) { if (r.phase !== 'pool') return r; const n = copy(r); n.pool = n.pool.filter(k => k !== key); return n; }
  const move = (list, from, to) => { to = Math.max(0, Math.min(list.length - 1, to)); if (from === to || from < 0 || from >= list.length) return list.slice(); const a = list.slice(); const [x] = a.splice(from, 1); a.splice(to, 0, x); return a; };
  function movePool(r, from, to) { if (r.phase !== 'pool') return r; const n = copy(r); n.pool = move(n.pool, from, to); return n; }
  const poolReady = r => r.pool.length === POOL;
  function startRanking(r) { if (r.phase !== 'pool' || !poolReady(r)) return r; const n = copy(r); n.phase = 'rank'; n.step = 'list'; return n; }
  function backToPool(r) { if (r.phase !== 'rank' || r.locked.length) return r; const n = copy(r); n.phase = 'pool'; n.hold = []; n.added = []; n.rp = []; return n; }

  function toggleAdded(r, key) {
    if (r.phase !== 'rank' || r.step !== 'list' || r.hold.includes(key)) return r;
    const n = copy(r);
    if (n.added.includes(key)) n.added = n.added.filter(k => k !== key);
    else if (need(r) > 0 && remaining(r).includes(key)) n.added.push(key);
    return n;
  }

  // a small seeded shuffle, so the six start in an order that says nothing about the data
  function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function shuffled(list, seed) { const a = list.slice(), f = mulberry(seed >>> 0); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(f() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  function goRank(r) {
    if (r.phase !== 'rank' || r.step !== 'list' || need(r) !== 0) return r;
    const n = copy(r); n.step = 'rank'; n.rp = shuffled(n.hold.concat(n.added), r.seed * 31 + r.round); return n;
  }
  function backToList(r) {
    if (r.phase !== 'rank' || r.step !== 'rank') return r;
    const n = copy(r); n.step = 'list'; n.rp = []; return n;
  }
  function moveRp(r, from, to) { if (r.phase !== 'rank' || r.step !== 'rank') return r; const n = copy(r); n.rp = move(n.rp, from, to); return n; }

  function lock(r) {
    if (r.phase !== 'rank' || r.step !== 'rank' || r.rp.length !== SIX) return r;
    const n = copy(r), cfg = ROUNDS[r.round];
    n.snaps[r.round] = { hold: r.hold.slice(), added: r.added.slice(), rp: r.rp.slice() };
    n.locked.push(r.rp.slice(0, cfg.lock));
    n.hold = r.rp.slice(cfg.lock); n.added = []; n.rp = [];
    n.round = r.round + 1; n.step = 'list';
    if (n.round === ROUNDS.length) { n.phase = 'final'; n.hold = []; }
    return n;
  }
  // Put round i back to its ranking step with the same six in the order they were locked. Later rounds are cleared.
  function reopen(r, i) {
    if (i < 0 || i >= r.locked.length || !r.snaps[i]) return r;
    const s = r.snaps[i], n = copy(r);
    n.phase = 'rank'; n.step = 'rank'; n.round = i;
    n.hold = s.hold.slice(); n.added = s.added.slice(); n.rp = s.rp.slice();
    n.locked = r.locked.slice(0, i).map(g => g.slice()); n.snaps = r.snaps.slice(0, i);
    return n;
  }
  const finalList = r => (r.phase === 'final' ? lockedKeys(r) : []);
  const laterRounds = (r, i) => r.locked.length - 1 - i;

  /* ---------- blind labels: Team A to Team F, in an order that hides the data ---------- */
  function blindLabels(r) {
    const keys = r.rp.length ? r.rp : r.hold.concat(r.added);
    const order = shuffled(keys.slice().sort(), r.seed * 17 + r.round + 1);
    const out = {};
    order.forEach((k, i) => { out[k] = 'Team ' + String.fromCharCode(65 + i); });
    return out;
  }

  /* ---------- compare with the committee ----------
     mine: your 25 teams in order. cmt: { teamKey: committeeRank }.
     diff > 0 means you rank the team higher (a smaller number) than the committee does. */
  function compare(mine, cmt) {
    const rows = mine.map((key, i) => { const c = cmt[key] == null ? null : cmt[key]; return { key, mine: i + 1, cmt: c, diff: c == null ? null : c - (i + 1) }; });
    const both = rows.filter(x => x.cmt != null);
    const left = Object.keys(cmt).filter(k => !mine.includes(k)).map(k => ({ key: k, rank: cmt[k] })).sort((a, b) => a.rank - b.rank);
    return {
      rows, left,
      exact: both.filter(x => x.diff === 0).length,
      common: both.length,
      avgMiss: both.length ? both.reduce((s, x) => s + Math.abs(x.diff), 0) / both.length : null,
      top12: mine.slice(0, 12).filter(k => cmt[k] != null && cmt[k] <= 12).length,
    };
  }
  // text for the group chat: "1. Ohio State" with the arrow when comparing
  function toText(mine, name, cmp) {
    const arrow = x => (x.diff == null ? ' (NR)' : x.diff === 0 ? ' (=)' : ' (' + (x.diff > 0 ? '▲' : '▼') + Math.abs(x.diff) + ')');
    const rows = cmp ? cmp.rows : mine.map((key, i) => ({ key, mine: i + 1 }));
    return 'My Top 25\n' + rows.map(x => x.mine + '. ' + name(x.key) + (cmp ? arrow(x) : '')).join('\n');
  }

  const api = { POOL, SIX, ROUNDS, tier, byToughest, METRICS, DEFAULT_METRICS, metricValue, h2h, scaleFor, scaleColor, newRun, remaining, need, addToPool, removeFromPool, movePool, poolReady, startRanking, backToPool, toggleAdded, goRank, backToList, moveRp, lock, reopen, finalList, laterRounds, lockedKeys, blindLabels, shuffled, compare, toText };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.T25 = api;
})(typeof window !== 'undefined' ? window : globalThis);
