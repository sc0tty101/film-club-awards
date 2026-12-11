// The Weeks recap: every 2026 week from the sheet with the films that were up
// against each other, who picked each, the winner and where each one placed.
// Built only from the sheet snapshot in data/ (no votes or nominations from
// the awards, so nothing about who nominated what there).

const ordinal = (n) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return n + s;
};

// films: data/films-2026.json. sheetRows: data/sheet-extra-2026.json rows
// (member rows with no film). weeksOff: data/weeks-off-2026.json weeks.
function weeklyRecap(films, sheetRows = [], weeksOff = []) {
  const out = films.map((w) => {
    const voted = w.films.filter((f) => typeof f.votes === 'number');
    // Placings by votes, standard competition ranking (17, 15, 15, 12 -> 1, 2, 2, 4).
    const place = (f) => (typeof f.votes === 'number' ? 1 + voted.filter((o) => o.votes > f.votes).length : null);
    const ranked = voted.length > 1;
    const entries = w.films.map((f, i) => {
      const p = ranked ? place(f) : null;
      const tied = ranked && voted.filter((o) => o.votes === f.votes).length > 1;
      return {
        title: f.title,
        by: f.by || null,
        votes: f.votes,
        winner: f.winner,
        // The sheet's Loser column: lowest votes of a voted week.
        last: ranked && f.loser,
        place: p,
        placeLabel: p ? (tied ? '=' : '') + ordinal(p) : null,
        order: i,
      };
    });
    // Member rows on the sheet with no film (Trung in Week 125).
    for (const r of sheetRows.filter((r) => r.week === w.week))
      entries.push({ title: null, by: r.by, votes: null, winner: !!r.winner, last: false, place: null, placeLabel: null, order: entries.length });
    entries.sort((a, b) => (a.place || 99) - (b.place || 99) || a.order - b.order);
    for (const e of entries) delete e.order;
    return {
      week: w.week,
      num: w.num,
      start: w.start,
      end: w.end,
      theme: w.theme,
      off: false,
      // One film and no vote (awards weeks, special weeks).
      noVote: !ranked,
      films: entries,
    };
  });
  for (const w of weeksOff) {
    if (out.some((x) => x.num === w.num)) continue;
    out.push({ week: w.week, num: w.num, start: w.start, end: w.end, theme: '(Week off)', off: true, noVote: true, films: [] });
  }
  return out.sort((a, b) => b.num - a.num);
}

module.exports = { weeklyRecap, ordinal };
