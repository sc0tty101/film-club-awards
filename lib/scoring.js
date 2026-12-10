// Scoring for ranked ballots.
//
// Each ballot is an array of nominee ids, best first. Ballots should rank every
// nominee, but partial ballots are tolerated: unranked nominees share the
// bottom (0 points, never a preference in the runoff).

// Borda count: with N nominees, 1st place gets N-1 points down to 0 for last.
// Highest total wins; ties are broken by most first-place votes, then by most
// second-place votes, and so on. Anything still level is a genuine tie and
// shares the same rank.
function borda(nomineeIds, ballots) {
  const n = nomineeIds.length;
  const rows = new Map(
    nomineeIds.map((id) => [id, { id, points: 0, placeCounts: new Array(n).fill(0) }])
  );
  for (const ballot of ballots) {
    const seen = new Set();
    ballot.forEach((id, i) => {
      const row = rows.get(id);
      if (!row || seen.has(id)) return;
      seen.add(id);
      row.points += n - 1 - i;
      row.placeCounts[i] += 1;
    });
  }
  const compare = (a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    for (let i = 0; i < n; i++) {
      if (b.placeCounts[i] !== a.placeCounts[i]) return b.placeCounts[i] - a.placeCounts[i];
    }
    return 0;
  };
  const sorted = [...rows.values()].sort(compare);
  let rank = 0;
  sorted.forEach((row, i) => {
    if (i === 0 || compare(sorted[i - 1], row) !== 0) rank = i + 1;
    row.rank = rank;
    row.firstPlaces = row.placeCounts[0] || 0;
  });
  return sorted;
}

// Instant-runoff, shown only as a comparison. Each round counts every ballot
// for its highest-ranked nominee still standing; a majority of the ballots
// still counting wins. Otherwise the nominee with the fewest votes is dropped
// (a tie for fewest drops the one with the lower Borda score).
function instantRunoff(nomineeIds, ballots) {
  const bordaRows = borda(nomineeIds, ballots);
  const bordaOrder = new Map(bordaRows.map((r, i) => [r.id, i]));
  let standing = new Set(nomineeIds);
  const rounds = [];
  while (standing.size > 0) {
    const counts = new Map([...standing].map((id) => [id, 0]));
    let active = 0;
    for (const ballot of ballots) {
      const pick = ballot.find((id) => standing.has(id));
      if (pick !== undefined) {
        counts.set(pick, counts.get(pick) + 1);
        active += 1;
      }
    }
    const tally = [...counts.entries()]
      .map(([id, votes]) => ({ id, votes }))
      .sort((a, b) => b.votes - a.votes || bordaOrder.get(a.id) - bordaOrder.get(b.id));
    const round = { tally, eliminated: null };
    rounds.push(round);
    if (standing.size === 1 || (active > 0 && tally[0].votes * 2 > active)) {
      return { winner: tally[0].id, rounds };
    }
    if (active === 0) return { winner: tally[0].id, rounds };
    const loser = tally[tally.length - 1].id;
    round.eliminated = loser;
    standing.delete(loser);
  }
  return { winner: null, rounds };
}

module.exports = { borda, instantRunoff };
