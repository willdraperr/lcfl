/* Top 25 ballot: the rules, with no page code, so they can be tested on their own.
   A ballot is 25 slots. Each slot holds a team key or null, and a team is in one slot at most. */
(function (root) {
  'use strict';
  const SIZE = 25, MAX_SAVED = 3;
  const empty = () => new Array(SIZE).fill(null);
  const count = s => s.filter(Boolean).length;
  const isFull = s => count(s) === SIZE;
  const nextEmpty = s => s.indexOf(null);
  const valid = s => Array.isArray(s) && s.length === SIZE && s.every(k => k === null || typeof k === 'string')
    && new Set(s.filter(Boolean)).size === count(s);

  function remove(s, i) { const n = s.slice(); n[i] = null; return n; }

  // Move a team between slots. An empty target just takes it; a taken one shifts the teams in between by one.
  function move(s, from, to) {
    if (from === to || !s[from] || to < 0 || to >= SIZE) return s;
    const n = s.slice();
    if (!n[to]) { n[to] = n[from]; n[from] = null; return n; }
    const [k] = n.splice(from, 1);
    n.splice(to, 0, k);
    return n;
  }

  // Put a team in slot i. If the slot is taken, teams shift toward the nearest gap, below first.
  // With no gap left, the new team replaces the one that was there.
  function place(s, k, i) {
    const at = s.indexOf(k);
    if (at >= 0) return move(s, at, i);
    if (i < 0 || i >= SIZE) return s;
    const n = s.slice();
    if (n[i]) {
      let gap = n.indexOf(null, i);
      if (gap < 0) gap = n.lastIndexOf(null, i);
      if (gap >= 0) { n.splice(gap, 1); n.splice(i, 0, k); return n; }
    }
    n[i] = k;
    return n;
  }

  const toText = names => names.map((t, i) => (i + 1) + '. ' + t).join('\n');

  // Score against a poll ({ key: rank }): 1 point for each team that is in the poll, plus 3 for the exact
  // rank, 2 for one spot off and 1 for two spots off. A perfect ballot scores 100.
  function points(mine, theirs) { return theirs == null ? 0 : 1 + Math.max(0, 3 - Math.abs(mine - theirs)); }
  function compare(slots, poll) {
    const rows = slots.map((key, i) => {
      const theirs = poll[key] == null ? null : poll[key];
      return { key, mine: i + 1, theirs, diff: theirs == null ? null : theirs - (i + 1), pts: points(i + 1, theirs) };
    });
    const mine = new Set(slots);
    return {
      rows,
      total: rows.reduce((a, r) => a + r.pts, 0),
      inPoll: rows.filter(r => r.theirs != null).length,
      exact: rows.filter(r => r.diff === 0).length,
      left: Object.keys(poll).filter(k => !mine.has(k)).map(k => ({ key: k, rank: poll[k] })).sort((a, b) => a.rank - b.rank),
    };
  }

  const api = { SIZE, MAX_SAVED, empty, count, isFull, nextEmpty, valid, remove, move, place, toText, points, compare };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.BL = api;
})(typeof window !== 'undefined' ? window : globalThis);
