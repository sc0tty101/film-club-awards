// Numbers for the Stats tab. Everything here is a pure function of data the
// server already holds; server.js decides what is allowed to be shown.

const { borda, instantRunoff } = require('./scoring');

const countBy = (items, key) => {
  const m = new Map();
  for (const it of items) {
    const k = key(it);
    if (k === null || k === undefined || k === '') continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || String(a.label).localeCompare(String(b.label)));
};

// The 2026 club year, from the Nominations tab snapshot.
// Per-member counts follow the sheet's own member table: every 2026 row with
// the member in the Who column, including the rows in sheetRows that name a
// member but no film (see data/sheet-extra-2026.json).
function clubYear(films, members, sheetRows = []) {
  const voted = films.filter((w) => w.films.length > 1);
  const all = films.flatMap((w) => w.films.map((f) => ({ ...f, week: w.week, theme: w.theme })));
  const watched = [...new Set(all.filter((f) => f.winner).map((f) => f.title))];
  const perMember = members.map((name) => {
    const mine = [...films.flatMap((w) => w.films), ...sheetRows].filter((f) => f.by === name);
    const wins = mine.filter((f) => f.winner).length;
    return {
      name,
      nominations: mine.length,
      wins,
      winRate: mine.length ? wins / mine.length : 0,
      lastPlaces: mine.filter((f) => f.loser).length,
      votesReceived: mine.reduce((a, f) => a + (f.votes || 0), 0),
      // Sheet rows with no film are listed by their week, so the list matches the count.
      wonFilms: mine.filter((f) => f.winner).map((f) => f.title || `${f.week}: ${f.theme}`),
      lostFilms: mine.filter((f) => f.loser).map((f) => f.title || `${f.week}: ${f.theme}`),
    };
  });

  // Weekly vote margins (winner vs runner-up), from weeks that recorded votes.
  const margins = [];
  for (const w of voted) {
    const withVotes = w.films.filter((f) => typeof f.votes === 'number').sort((a, b) => b.votes - a.votes);
    if (withVotes.length < 2) continue;
    margins.push({
      week: w.week,
      theme: w.theme,
      winner: withVotes[0].title,
      runnerUp: withVotes[1].title,
      margin: withVotes[0].votes - withVotes[1].votes,
      top: withVotes[0].votes,
    });
  }
  const contested = margins.filter((m) => m.margin > 0);
  const closest = contested.sort((a, b) => a.margin - b.margin)[0] || null;
  const landslide = [...margins].sort((a, b) => b.margin - a.margin)[0] || null;
  const ties = margins.filter((m) => m.margin === 0).map((m) => m.week);
  const bestVoted = all.filter((f) => typeof f.votes === 'number').sort((a, b) => b.votes - a.votes)[0] || null;

  // Films that kept coming back.
  const nomCounts = countBy(all.filter((f) => f.by), (f) => f.title);
  const repeat = nomCounts
    .filter((c) => c.value > 1)
    .map((c) => ({ ...c, won: all.some((f) => f.title === c.label && f.winner) }));

  return {
    filmsWatched: watched.length,
    votedWeeks: voted.length,
    nominations: all.filter((f) => f.by).length,
    uniqueNominated: new Set(all.map((f) => f.title)).size,
    members: perMember,
    closest,
    landslide,
    ties,
    bestVoted: bestVoted && { title: bestVoted.title, votes: bestVoted.votes, week: bestVoted.week, by: bestVoted.by },
    repeat,
  };
}

// The watched films, using TMDB details where we have them.
function watchedFilms(films, metaByTitle) {
  const titles = [...new Set(films.flatMap((w) => w.films.filter((f) => f.winner).map((f) => f.title)))];
  const rows = titles.map((t) => ({ title: t, m: metaByTitle(t) })).filter((r) => r.m);
  if (!rows.length) return null;
  const decades = countBy(rows.filter((r) => r.m.year), (r) => `${Math.floor(r.m.year / 10) * 10}s`).sort((a, b) =>
    a.label.localeCompare(b.label)
  );
  const timed = rows.filter((r) => r.m.runtime);
  const rated = rows.filter((r) => r.m.rating);
  const pick = (r) => r && { title: r.title, poster: r.m.poster, year: r.m.year, runtime: r.m.runtime, rating: r.m.rating, director: r.m.director };
  const byRuntime = [...timed].sort((a, b) => b.m.runtime - a.m.runtime);
  const byRating = [...rated].sort((a, b) => b.m.rating - a.m.rating);
  // Every credited director (co-directors too), matched by TMDB person id, once per film.
  const dirMap = new Map();
  for (const r of rows) {
    const crewDirs = (r.m.crew || []).filter((c) => c.job === 'Director');
    const list = crewDirs.length ? crewDirs : r.m.director ? [{ id: r.m.director, name: r.m.director }] : [];
    for (const d of list) {
      if (!dirMap.has(d.id)) dirMap.set(d.id, { label: d.name, films: [] });
      const e = dirMap.get(d.id);
      if (!e.films.includes(r.title)) e.films.push(r.title);
    }
  }
  const directorsAll = [...dirMap.values()].map((d) => ({ ...d, value: d.films.length }));
  const directors = directorsAll.filter((d) => d.value > 1).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  // Everyone credited in each Film of the Week, counted once per film.
  const actors = actorCounts(rows).slice(0, 12);
  const years = rows.filter((r) => r.m.year).map((r) => r.m.year);
  return {
    matched: rows.length,
    of: titles.length,
    decades,
    oldest: pick([...rows].filter((r) => r.m.year).sort((a, b) => a.m.year - b.m.year)[0]),
    newest: pick([...rows].filter((r) => r.m.year).sort((a, b) => b.m.year - a.m.year)[0]),
    medianYear: years.length ? years.sort((a, b) => a - b)[Math.floor(years.length / 2)] : null,
    totalMinutes: timed.reduce((a, r) => a + r.m.runtime, 0),
    longest: pick(byRuntime[0]),
    shortest: pick(byRuntime[byRuntime.length - 1]),
    highestRated: pick(byRating[0]),
    lowestRated: pick(byRating[byRating.length - 1]),
    directors,
    directorCount: directorsAll.length,
    actors,
    actorsCounted: rows.length,
    castIncomplete: rows.filter((r) => r.m.castComplete === false).length,
  };
}

const isUncredited = (c) => /uncredited/i.test(c.character || '');
const personKey = (c) => (c.id ? `id:${c.id}` : `name:${String(c.name).toLowerCase()}`);

// Actors who appear in more than one film: the full credited cast of each film,
// matched by TMDB person id, one appearance per film however many roles they play.
function actorCounts(rows) {
  const byPerson = new Map();
  for (const r of rows) {
    const seen = new Set();
    for (const c of r.m.cast || []) {
      if (isUncredited(c)) continue;
      const k = personKey(c);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!byPerson.has(k)) byPerson.set(k, { name: c.name, photo: c.profile_path, films: [], billing: [] });
      const p = byPerson.get(k);
      p.films.push(r.title);
      p.billing.push((r.m.cast || []).indexOf(c) + 1);
    }
  }
  return [...byPerson.values()]
    .filter((a) => a.films.length > 1)
    .sort((a, b) => b.films.length - a.films.length || a.name.localeCompare(b.name));
}

// Proof for the admin: every Film of the Week, what TMDB matched and the cast pulled for it.
function castAudit(films, metaByTitle) {
  const weeksOf = new Map();
  for (const w of films)
    for (const f of w.films.filter((f) => f.winner)) {
      if (!weeksOf.has(f.title)) weeksOf.set(f.title, []);
      weeksOf.get(f.title).push(w.week);
    }
  const rows = [...weeksOf.entries()].map(([title, weeks]) => {
    const m = metaByTitle(title);
    const cast = (m && m.cast) || [];
    const credited = cast.filter((c) => !isUncredited(c));
    const flags = [];
    if (!m) flags.push('No TMDB match');
    else {
      if (!cast.length) flags.push('Empty cast');
      if (m.castComplete === false) flags.push('Cast not refreshed yet (may be cut at 25)');
      const loose = (x) => String(x || '').toLowerCase().replace(/\(\d{4}\)/g, '').replace(/[^a-z0-9]/g, '');
      const a = loose(title), b = loose(m.tmdbTitle);
      if (b && !a.includes(b) && !b.includes(a)) flags.push(`Check the match: TMDB calls it “${m.tmdbTitle}”`);
    }
    return {
      title,
      weeks,
      tmdbId: m ? m.tmdbId : null,
      tmdbTitle: m ? m.tmdbTitle : null,
      year: m ? m.year : null,
      pinned: !!(m && m.pinned),
      fetched: cast.length,
      counted: credited.length,
      uncredited: cast.length - credited.length,
      flags,
      directors: m ? ((m.crew || []).filter((c) => c.job === 'Director').map((c) => c.name).join(', ') || m.director || '') : '',
      cast: cast.map((c) => ({ name: c.name, character: c.character, uncredited: isUncredited(c) })),
    };
  });
  const matched = rows.filter((r) => r.tmdbId).map((r) => ({ title: r.title, m: metaByTitle(r.title) }));
  const people = new Set();
  for (const r of matched) for (const c of r.m.cast || []) if (!isUncredited(c)) people.add(personKey(c));
  const repeats = actorCounts(matched);
  return {
    totals: {
      films: rows.length,
      matched: matched.length,
      withCast: rows.filter((r) => r.fetched > 0).length,
      castRows: rows.reduce((a, r) => a + r.fetched, 0),
      counted: rows.reduce((a, r) => a + r.counted, 0),
      distinctActors: people.size,
      repeatActors: repeats.length,
      flagged: rows.filter((r) => r.flags.length).length,
    },
    top: repeats.slice(0, 30).map((a) => ({ name: a.name, films: a.films, billing: a.billing })),
    films: rows.sort((a, b) => b.flags.length - a.flags.length || parseInt(String(a.weeks[0]).replace(/\D/g, '')) - parseInt(String(b.weeks[0]).replace(/\D/g, ''))),
  };
}

// Awards nominations: counts per member are safe to show; what was nominated is
// already public (anonymously) on the shortlists.
function awardNominations(noms, categories, members, filmsInLabel) {
  const catById = new Map(categories.map((c) => [c.id, c]));
  const perMember = members.map((name) => ({ name, value: noms.filter((n) => n.member === name).length }));
  const voted = noms.filter((n) => (catById.get(n.category_id) || {}).mode === 'vote');
  const films = countBy(
    voted.flatMap((n) => {
      const c = catById.get(n.category_id);
      return c && !String(c.kind).startsWith('cast') ? filmsInLabel(n.label, c.kind) : [];
    }),
    (t) => t
  );
  const perf = voted.filter((n) => String((catById.get(n.category_id) || {}).kind).startsWith('cast'));
  const actors = countBy(perf, (n) => n.label.split(/\s[–—-]\s/)[0].trim());
  const categoriesPerFilm = new Map();
  for (const n of voted) {
    const c = catById.get(n.category_id);
    if (!c) continue;
    for (const t of filmsInLabel(n.label, c.kind)) {
      if (!categoriesPerFilm.has(t)) categoriesPerFilm.set(t, new Set());
      categoriesPerFilm.get(t).add(c.name);
    }
  }
  const spread = [...categoriesPerFilm.entries()]
    .map(([label, set]) => ({ label, value: set.size, categories: [...set] }))
    .filter((x) => x.value > 1)
    .sort((a, b) => b.value - a.value)
    .slice(0, 8);
  return {
    total: noms.length,
    perMember: perMember.sort((a, b) => b.value - a.value),
    films: films.slice(0, 10),
    actors: actors.filter((a) => a.value > 1).slice(0, 10),
    spread,
  };
}

// Voting, over revealed voted categories only.
function votingInsights(revealed, members, filmsInLabel) {
  if (!revealed.length) return null;
  const results = [];
  const agreement = new Map(members.map((m) => [m, { name: m, ballots: 0, topPickWon: 0, closeness: 0 }]));
  for (const cat of revealed) {
    const ids = cat.nominees.map((n) => n.id);
    const label = new Map(cat.nominees.map((n) => [n.id, n.label]));
    const rankings = cat.ballots.map((b) => b.ranking);
    if (!rankings.length || ids.length < 2) continue;
    const table = borda(ids, rankings);
    const irv = instantRunoff(ids, rankings);
    const max = (ids.length - 1) * rankings.length;
    const margin = table[0].points - table[1].points;
    results.push({
      category: cat.name,
      winner: label.get(table[0].id),
      runnerUp: label.get(table[1].id),
      kind: cat.kind,
      points: table[0].points,
      margin,
      marginShare: max ? margin / max : 0,
      unanimous: table[0].firstPlaces === rankings.length,
      irvDiffers: irv.winner !== table[0].id ? label.get(irv.winner) : null,
    });
    // How close each member's ranking is to the final order (1 = identical).
    const finalPos = new Map(table.map((r, i) => [r.id, i]));
    const n = ids.length;
    const maxDist = Math.floor((n * n) / 2) || 1;
    for (const b of cat.ballots) {
      const a = agreement.get(b.member);
      if (!a) continue;
      a.ballots += 1;
      if (b.ranking[0] === table[0].id) a.topPickWon += 1;
      const dist = b.ranking.reduce((s, id, i) => s + Math.abs(i - (finalPos.get(id) ?? i)), 0);
      a.closeness += 1 - dist / maxDist;
    }
  }
  if (!results.length) return null;
  const voters = [...agreement.values()]
    .filter((a) => a.ballots)
    .map((a) => ({ name: a.name, ballots: a.ballots, topPickWon: a.topPickWon, agreement: a.closeness / a.ballots }))
    .sort((a, b) => b.agreement - a.agreement);
  const filmWins = countBy(
    results.flatMap((r) => filmsInLabel(r.winner, r.kind)),
    (t) => t
  ).filter((f) => f.value > 1);
  const sorted = [...results].sort((a, b) => a.marginShare - b.marginShare);
  return {
    categories: results.length,
    closest: sorted[0],
    landslide: sorted[sorted.length - 1],
    unanimous: results.filter((r) => r.unanimous).map((r) => r.category),
    irvDiffers: results.filter((r) => r.irvDiffers).map((r) => ({ category: r.category, borda: r.winner, irv: r.irvDiffers })),
    voters,
    mostInTune: voters[0] || null,
    contrarian: voters.length > 1 ? voters[voters.length - 1] : null,
    filmWins,
  };
}

// Only when the admin turns on "show who nominated what".
function nominatorInsights(revealed, noms, members, normalise) {
  const out = members.map((name) => ({ name, podium: 0, wins: 0, winners: [] }));
  const byName = new Map(out.map((o) => [o.name, o]));
  for (const cat of revealed) {
    const rankings = cat.ballots.map((b) => b.ranking);
    if (!rankings.length) continue;
    const table = borda(cat.nominees.map((n) => n.id), rankings);
    const label = new Map(cat.nominees.map((n) => [n.id, n.label]));
    table.slice(0, 3).forEach((row, place) => {
      const key = normalise(label.get(row.id));
      const who = new Set(noms.filter((n) => n.category_id === cat.id && normalise(n.label) === key).map((n) => n.member));
      for (const m of who) {
        const o = byName.get(m);
        if (!o) continue;
        o.podium += 1;
        if (place === 0) {
          o.wins += 1;
          o.winners.push({ category: cat.name, label: label.get(row.id) });
        }
      }
    });
  }
  return out.sort((a, b) => b.wins - a.wins || b.podium - a.podium);
}

module.exports = { clubYear, watchedFilms, castAudit, awardNominations, votingInsights, nominatorInsights, countBy };
