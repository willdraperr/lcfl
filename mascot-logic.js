/* Mascot match and Coach match: the rules, with no page code, so they can be tested on their own.
   A round is 20 questions. Each shows one mascot and six schools from the same division.
   The five wrong schools never share the mascot, so there is always one right answer.
   Coach match is the same game with a coach in place of the mascot; it passes `exact` so coaches only match by full name. */
(function (root) {
  'use strict';
  const ROUND = 20, OPTIONS = 6;
  const DIVISIONS = [{ id: 'fbs', label: 'FBS' }, { id: 'fcs', label: 'FCS' }, { id: 'd2', label: 'D2' }];

  // The last word of a mascot with the plural taken off, so Golden Eagles and Eagles both give "eagle".
  const ALIAS = { wolfpack: 'pack' };
  function stem(m) {
    const words = String(m).toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().split(/\s+/);
    let t = words[words.length - 1] || '';
    t = t.replace(/ves$/, 'f').replace(/ies$/, 'y');
    if (t.length > 3 && t.endsWith('s')) t = t.slice(0, -1);
    return ALIAS[t] || t;
  }
  const exact = m => String(m);
  const same = (a, b) => stem(a) === stem(b);

  function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function shuffled(list, rnd) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  // pool: [[school, mascot], ...] for one division
  function questions(pool, seed, n, k, key) {
    n = n || ROUND; k = k || OPTIONS; key = key || stem;
    const rnd = mulberry(seed >>> 0);
    const byStem = new Map();
    pool.forEach(([school, mascot]) => { const s = key(mascot); if (!byStem.has(s)) byStem.set(s, []); byStem.get(s).push([school, mascot]); });
    const stems = shuffled([...byStem.keys()], rnd).slice(0, n);
    return stems.map(s => {
      const group = byStem.get(s), [answer, mascot] = group[Math.floor(rnd() * group.length)];
      const wrong = shuffled(pool, rnd).filter(([sc, m]) => key(m) !== s).slice(0, k - 1).map(x => x[0]);
      return { mascot, answer, options: shuffled([answer].concat(wrong), rnd) };
    });
  }

  function newRound(pool, div, seed, key) {
    return { div, seed: seed >>> 0, qs: questions(pool, seed, ROUND, OPTIONS, key), i: 0, picks: [] };
  }
  const total = r => r.qs.length;
  const isDone = r => r.i >= r.qs.length;
  const answered = r => !isDone(r) && r.picks[r.i] != null;
  const copy = r => ({ ...r, picks: r.picks.slice() });
  function pick(r, school) {
    if (isDone(r) || answered(r) || !r.qs[r.i].options.includes(school)) return r;
    const n = copy(r); n.picks[r.i] = school; return n;
  }
  function next(r) { if (!answered(r)) return r; const n = copy(r); n.i = r.i + 1; return n; }
  const correct = (r, i) => r.picks[i] != null && r.picks[i] === r.qs[i].answer;
  const score = r => r.qs.reduce((s, q, i) => s + (correct(r, i) ? 1 : 0), 0);
  const missed = r => r.qs.map((q, i) => ({ mascot: q.mascot, answer: q.answer, picked: r.picks[i] })).filter((x, i) => r.picks[i] != null && !correct(r, i));
  function toText(r, label, title) {
    const m = missed(r);
    return (title || 'Mascot Match') + ', ' + label + ': ' + score(r) + '/' + total(r) + (m.length ? '\nMissed:\n' + m.map(x => x.mascot + ' = ' + x.answer + ' (you picked ' + x.picked + ')').join('\n') : '');
  }

  const api = { ROUND, OPTIONS, DIVISIONS, stem, exact, same, questions, newRound, total, isDone, answered, pick, next, correct, score, missed, toText };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.MM = api;
})(typeof window !== 'undefined' ? window : globalThis);
