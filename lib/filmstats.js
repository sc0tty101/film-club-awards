// Stats built on the stored TMDB data (genres, studios, crew, money, keywords)
// together with the weekly votes and the awards. Reads only from what the
// database already holds: no TMDB calls here.

const { borda } = require('./scoring');

const YEAR = 2026;
const langName = (() => {
  let dn = null;
  try {
    dn = new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    /* older runtimes */
  }
  return (code) => (code && dn ? dn.of(code) || code : code);
})();
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
// One count per film for multi-valued fields (a film with two genres counts once in each).
const tally = (rows, pick, min = 1) => {
  const m = new Map();
  for (const r of rows) for (const v of new Set(pick(r) || [])) {
      const list = m.get(v) || [];
      if (!list.includes(r.title)) list.push(r.title);
      m.set(v, list);
    }
  return [...m.entries()]
    .map(([label, films]) => ({ label, value: films.length, films }))
    .filter((x) => x.value >= min)
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
};

function filmInsights({ films, metaByTitle, members, revealed = [], filmsInLabel, awardPicks = [] }) {
  // Every weekly nomination with its TMDB details.
  const noms = films.flatMap((w) =>
    w.films.map((f) => ({ ...f, week: w.week, num: w.num, theme: w.theme, others: w.films.length, m: metaByTitle(f.title) }))
  );
  const withMeta = noms.filter((n) => n.m);
  const watchedMap = new Map();
  for (const n of withMeta.filter((n) => n.winner)) if (!watchedMap.has(n.title)) watchedMap.set(n.title, n);
  const watched = [...watchedMap.values()].map((n) => ({ title: n.title, week: n.week, ...n.m }));
  if (!watched.length) return null;
  const enriched = watched.some((f) => f.genres && f.genres.length);

  // Genres: what we watched, and which genres win the week when they are up.
  const genreMix = tally(watched, (f) => f.genres);
  const contested = withMeta.filter((n) => n.others > 1);
  const genreWins = tally(contested, (n) => n.m.genres, 1).map((g) => {
    const won = contested.filter((n) => n.winner && (n.m.genres || []).includes(g.label)).length;
    return { label: g.label, nominated: g.value, won, rate: won / g.value, films: g.films };
  });
  const genreOdds = genreWins.filter((g) => g.nominated >= 4).sort((a, b) => b.rate - a.rate || b.nominated - a.nominated);

  // Critics vs club: did the week go to the film TMDB rates highest?
  const weeks = films
    .map((w) => ({ w, rows: w.films.map((f) => ({ ...f, m: metaByTitle(f.title) })) }))
    .filter(({ rows }) => rows.length > 1 && rows.every((r) => r.m && r.m.rating && r.m.votes !== 0));
  let agreed = 0;
  const upsets = [];
  for (const { w, rows } of weeks) {
    const winners = rows.filter((r) => r.winner);
    if (!winners.length) continue;
    const best = Math.max(...rows.map((r) => r.m.rating));
    if (winners.some((r) => r.m.rating === best)) agreed++;
    const win = winners[0];
    const bestLoser = rows.filter((r) => !r.winner).sort((a, b) => b.m.rating - a.m.rating)[0];
    if (bestLoser && bestLoser.m.rating > win.m.rating)
      upsets.push({
        week: w.week,
        theme: w.theme,
        winner: win.title,
        winnerRating: win.m.rating,
        loser: bestLoser.title,
        loserRating: bestLoser.m.rating,
        gap: round(bestLoser.m.rating - win.m.rating),
      });
  }
  upsets.sort((a, b) => b.gap - a.gap);
  const critics = weeks.length
    ? {
        weeks: weeks.length,
        agreed,
        avgWinner: round(avg(contested.filter((n) => n.winner && n.m.rating).map((n) => n.m.rating)), 2),
        avgLoser: round(avg(contested.filter((n) => !n.winner && n.m.rating).map((n) => n.m.rating)), 2),
        upsets: upsets.slice(0, 3),
      }
    : null;

  // Money.
  const funded = watched.filter((f) => f.budget > 0);
  const grossed = watched.filter((f) => f.revenue > 0);
  const returns = funded.filter((f) => f.revenue > 0 && f.budget >= 100000).map((f) => ({ ...f, multiple: f.revenue / f.budget }));
  const pick = (f) => f && { title: f.title, budget: f.budget, revenue: f.revenue, multiple: f.multiple ? round(f.multiple) : null, year: f.year };
  const money =
    funded.length || grossed.length
      ? {
          known: funded.length,
          totalBudget: funded.reduce((a, f) => a + f.budget, 0),
          totalRevenue: grossed.reduce((a, f) => a + f.revenue, 0),
          biggestBudget: pick([...funded].sort((a, b) => b.budget - a.budget)[0]),
          smallestBudget: pick([...funded].sort((a, b) => a.budget - b.budget)[0]),
          biggestGross: pick([...grossed].sort((a, b) => b.revenue - a.revenue)[0]),
          bestReturn: pick([...returns].sort((a, b) => b.multiple - a.multiple)[0]),
          flops: returns.filter((f) => f.multiple < 1).length,
          comparable: returns.length,
        }
      : null;

  // Where films come from.
  const studios = tally(watched, (f) => f.companies, 2);
  const countries = tally(watched, (f) => f.countries);
  const languages = tally(watched, (f) => (f.language ? [langName(f.language)] : []));
  const nonEnglish = watched.filter((f) => f.language && f.language !== 'en').length;
  const certs = tally(watched, (f) => (f.certification ? [f.certification] : []));
  const keywords = tally(watched, (f) => f.keywords, 2).slice(0, 14);
  const franchises = tally(withMeta.filter((n) => n.m.collection).map((n) => ({ title: n.title, c: n.m.collection })), (n) => [n.c]);

  // Age when we watched it, by decade from the oldest to now.
  const years = watched.filter((f) => f.year).map((f) => f.year);
  const decades = [];
  if (years.length) {
    const first = Math.floor(Math.min(...years) / 10) * 10;
    for (let d = first; d <= Math.floor(YEAR / 10) * 10; d += 10) {
      const inDecade = watched.filter((f) => f.year >= d && f.year < d + 10);
      decades.push({ label: `${String(d).slice(2)}s`, decade: d, value: inDecade.length, films: inDecade.map((f) => f.title) });
    }
  }
  const age = years.length
    ? {
        average: round(avg(years.map((y) => YEAR - y))),
        newThisYear: watched.filter((f) => f.year >= YEAR - 1).length,
        pre1990: watched.filter((f) => f.year < 1990).length,
      }
    : null;

  // Crew who keep turning up, matched by TMDB person id.
  const crew = {};
  for (const job of ['Director', 'Writer', 'Composer', 'Cinematographer', 'Editor']) {
    const byPerson = new Map();
    for (const f of watched)
      for (const c of (f.crew || []).filter((c) => c.job === job)) {
        if (!byPerson.has(c.id)) byPerson.set(c.id, { label: c.name, films: [] });
        const p = byPerson.get(c.id);
        if (!p.films.includes(f.title)) p.films.push(f.title);
      }
    crew[job] = [...byPerson.values()]
      .map((p) => ({ ...p, value: p.films.length }))
      .filter((p) => p.value > 1)
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
      .slice(0, 8);
  }

  // Each member's taste, from the films they put up each week.
  const clubShare = new Map(tally(withMeta, (n) => n.m.genres).map((g) => [g.label, g.value / withMeta.length]));
  const taste = members
    .map((name) => {
      const mine = withMeta.filter((n) => n.by === name);
      if (!mine.length) return null;
      const g = tally(mine, (n) => n.m.genres);
      const signature = g
        .filter((x) => x.value >= 2)
        .map((x) => ({ genre: x.label, lift: x.value / mine.length / (clubShare.get(x.label) || 1), count: x.value }))
        .sort((a, b) => b.lift - a.lift)[0];
      const rated = mine.filter((n) => n.m.rating);
      const dated = mine.filter((n) => n.m.year);
      const timed = mine.filter((n) => n.m.runtime);
      return {
        name,
        films: mine.length,
        topGenre: g[0] ? g[0].label : null,
        signature: signature && signature.lift > 1.15 ? signature.genre : null,
        avgRating: round(avg(rated.map((n) => n.m.rating)), 2),
        avgYear: dated.length ? Math.round(avg(dated.map((n) => n.m.year))) : null,
        avgRuntime: timed.length ? Math.round(avg(timed.map((n) => n.m.runtime))) : null,
        nonEnglish: mine.filter((n) => n.m.language && n.m.language !== 'en').length,
      };
    })
    .filter(Boolean);

  // ---- Every nominated film, not just the winners ----
  const contestedWinners = contested.filter((n) => n.winner);
  const contestedRest = contested.filter((n) => !n.winner);
  const profile = (list) => {
    const rated = list.filter((n) => n.m.rating);
    const dated = list.filter((n) => n.m.year);
    const timed = list.filter((n) => n.m.runtime);
    const funded = list.filter((n) => n.m.budget > 0).map((n) => n.m.budget).sort((a, b) => a - b);
    const lang = list.filter((n) => n.m.language);
    const g = tally(list, (n) => n.m.genres);
    return {
      films: list.length,
      rating: round(avg(rated.map((n) => n.m.rating)), 2),
      year: dated.length ? Math.round(avg(dated.map((n) => n.m.year))) : null,
      runtime: timed.length ? Math.round(avg(timed.map((n) => n.m.runtime))) : null,
      medianBudget: funded.length ? funded[Math.floor(funded.length / 2)] : null,
      nonEnglish: lang.length ? round(lang.filter((n) => n.m.language !== 'en').length / lang.length, 2) : null,
      popularity: round(avg(list.filter((n) => n.m.votes).map((n) => n.m.votes)), 0),
      topGenre: g[0] ? g[0].label : null,
    };
  };
  const versus = contested.length ? { winners: profile(contestedWinners), rest: profile(contestedRest) } : null;

  // Win rate by studio when up for the week.
  const studioOdds = tally(contested, (n) => n.m.companies, 3)
    .map((x) => {
      const won = contestedWinners.filter((n) => (n.m.companies || []).includes(x.label)).length;
      return { label: x.label, nominated: x.value, won, rate: won / x.value, films: x.films };
    })
    .sort((a, b) => b.rate - a.rate || b.nominated - a.nominated)
    .slice(0, 10);

  // Every nominated film by decade, with the winners picked out.
  const uniqueNoms = [...new Map(withMeta.map((n) => [n.title, n])).values()].map((n) => ({
    title: n.title,
    m: n.m,
    won: withMeta.some((x) => x.title === n.title && x.winner),
    times: noms.filter((x) => x.title === n.title).length,
  }));
  const nomYears = uniqueNoms.filter((n) => n.m.year).map((n) => n.m.year);
  const decadesAll = [];
  if (nomYears.length) {
    const first = Math.floor(Math.min(...nomYears) / 10) * 10;
    for (let d = first; d <= Math.floor(YEAR / 10) * 10; d += 10) {
      const inD = uniqueNoms.filter((n) => n.m.year >= d && n.m.year < d + 10);
      decadesAll.push({ label: `${String(d).slice(2)}s`, decade: d, value: inD.length, won: inD.filter((n) => n.won).length });
    }
  }

  // Faces across every nominated film: top-billed actors and directors, matched by TMDB person id.
  const people = (pickPeople, min) => {
    const by = new Map();
    for (const n of uniqueNoms)
      for (const p of pickPeople(n.m)) {
        const k = p.id || p.name;
        if (!by.has(k)) by.set(k, { label: p.name, photo: p.profile_path || null, films: [], won: 0 });
        const e = by.get(k);
        if (e.films.includes(n.title)) continue;
        e.films.push(n.title);
        if (n.won) e.won++;
      }
    return [...by.values()]
      .map((e) => ({ ...e, value: e.films.length }))
      .filter((e) => e.value >= min)
      .sort((a, b) => b.value - a.value || b.won - a.won || a.label.localeCompare(b.label))
      .slice(0, 12);
  };
  const nomActors = people((m) => (m.cast || []).filter((c) => !/uncredited/i.test(c.character || '')).slice(0, 10), 3);
  const nomDirectors = people((m) => (m.crew || []).filter((c) => c.job === 'Director'), 2);
  const nomStudios = tally(uniqueNoms, (n) => n.m.companies, 3).slice(0, 10).map((x) => ({
    ...x,
    won: uniqueNoms.filter((n) => n.won && (n.m.companies || []).includes(x.label)).length,
  }));
  const nomCountries = tally(uniqueNoms, (n) => n.m.countries, 2).slice(0, 10);
  const nominatedTitles = new Set(noms.map((n) => n.title)).size;

  // Habits: what each member keeps putting up, compared with the rest of the club.
  // Weekly picks are club history; award picks only come in when the admin reveals nominators.
  const picks = [
    ...withMeta.filter((n) => n.by).map((n) => ({ member: n.by, title: n.title, m: n.m })),
    ...awardPicks.map((p) => ({ ...p, m: metaByTitle(p.title) })).filter((p) => p.m),
  ];
  const habits = memberHabits(picks, members);
  const profiles = memberProfiles(withMeta, members);

  // Award winners from the revealed categories, traced back to their films.
  const awardFilms = [];
  for (const cat of revealed) {
    const rankings = cat.ballots.map((b) => b.ranking);
    if (!rankings.length || cat.nominees.length < 2) continue;
    const top = borda(
      cat.nominees.map((n) => n.id),
      rankings
    )[0];
    const label = (cat.nominees.find((n) => n.id === top.id) || {}).label;
    for (const t of filmsInLabel(label, cat.kind)) {
      const m = metaByTitle(t);
      if (m) awardFilms.push({ title: t, award: cat.name, ...m });
    }
  }
  const awardStudios = tally(
    awardFilms.map((f) => ({ ...f, title: `${f.title} (${f.award})` })),
    (f) => f.companies
  ).slice(0, 6);
  const awardGenres = tally(
    awardFilms.map((f) => ({ ...f, title: `${f.title} (${f.award})` })),
    (f) => f.genres
  ).slice(0, 6);

  return {
    enriched,
    films: watched.length,
    genreMix,
    genreOdds,
    critics,
    money,
    studios: studios.slice(0, 8),
    countries: countries.slice(0, 8),
    countryCount: countries.length,
    languages: languages.slice(0, 8),
    languageCount: languages.length,
    nonEnglish,
    certs,
    keywords,
    franchises,
    decades,
    age,
    crew,
    taste,
    awardStudios,
    awardGenres,
    habits,
    profiles,
    habitsIncludeAwards: awardPicks.length > 0,
    nominated: { titles: nominatedTitles, matched: uniqueNoms.length, rows: noms.length, contested: contested.length },
    versus,
    studioOdds,
    decadesAll,
    nomActors,
    nomDirectors,
    nomStudios,
    nomCountries,
  };
}

const DIMENSIONS = [
  { key: 'actor', min: 2, values: (m) => (m.cast || []).slice(0, 8).map((c) => c.name) },
  { key: 'director', min: 2, values: (m) => (m.crew || []).filter((c) => c.job === 'Director').map((c) => c.name) },
  { key: 'writer', min: 2, values: (m) => (m.crew || []).filter((c) => c.job === 'Writer').map((c) => c.name) },
  { key: 'composer', min: 2, values: (m) => (m.crew || []).filter((c) => c.job === 'Composer').map((c) => c.name) },
  { key: 'studio', min: 3, values: (m) => m.companies || [] },
  { key: 'genre', min: 4, values: (m) => m.genres || [] },
  { key: 'country', min: 3, values: (m) => (m.countries || []).filter((c) => c !== 'United States of America') },
  { key: 'decade', min: 3, values: (m) => (m.year ? [`${Math.floor(m.year / 10) * 10}s`] : []) },
  { key: 'franchise', min: 2, values: (m) => (m.collection ? [m.collection] : []) },
];

function habitLine(d, value, count, total, films) {
  const list = films.slice(0, 3).join(', ') + (films.length > 3 ? '…' : '');
  switch (d) {
    case 'actor':
      return `Can't quit ${value}: ${count} picks (${list})`;
    case 'director':
      return `Keeps going back to ${value}: ${count} picks (${list})`;
    case 'writer':
      return `Follows the writer ${value}: ${count} picks (${list})`;
    case 'composer':
      return `Has an ear for ${value}: ${count} scores (${list})`;
    case 'studio':
      return `${value} loyalist: ${count} of ${total} picks`;
    case 'genre':
      return `Go-to genre is ${value}: ${count} of ${total} picks`;
    case 'country':
      return `Passport stamped ${value} ${count} times`;
    case 'decade':
      return `Lives in the ${value}: ${count} of ${total} picks`;
    case 'franchise':
      return `Franchise loyalty: ${count} picks from the ${value}`;
    default:
      return `${value}: ${count}`;
  }
}

// For each member, the patterns they lean on much more than everyone else.
function memberHabits(picks, members) {
  const clubTotal = picks.length;
  if (!clubTotal) return [];
  const clubCount = new Map();
  for (const p of picks)
    for (const d of DIMENSIONS)
      for (const v of new Set(d.values(p.m))) clubCount.set(d.key + '|' + v, (clubCount.get(d.key + '|' + v) || 0) + 1);
  return members
    .map((name) => {
      const mine = picks.filter((p) => p.member === name);
      if (mine.length < 3) return null;
      const found = [];
      for (const d of DIMENSIONS) {
        const by = new Map();
        for (const p of mine)
          for (const v of new Set(d.values(p.m))) {
            const list = by.get(v) || [];
            if (!list.includes(p.title)) list.push(p.title);
            by.set(v, list);
          }
        for (const [v, filmsFor] of by) {
          const count = filmsFor.length;
          if (count < d.min) continue;
          const club = clubCount.get(d.key + '|' + v) || count;
          const share = count / club; // how much of the club's total this member accounts for
          const lift = count / mine.length / (club / clubTotal);
          if (lift < 1.4 && share < 0.6) continue;
          found.push({ dimension: d.key, value: v, count, share: round(share, 2), lift: round(lift, 2), score: count * Math.log2(1 + lift) * (0.5 + share), films: filmsFor });
        }
      }
      // The strongest pattern in each dimension, best three overall.
      const best = new Map();
      for (const f of found.sort((a, b) => b.score - a.score)) if (!best.has(f.dimension)) best.set(f.dimension, f);
      const top = [...best.values()].slice(0, 3).map((f) => ({ ...f, line: habitLine(f.dimension, f.value, f.count, mine.length, f.films) }));
      return top.length ? { name, picks: mine.length, habits: top } : null;
    })
    .filter(Boolean);
}

module.exports = { filmInsights };

// ---- Deep taste profiles from each member's weekly nominations ----
const median = (xs) => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};
const top1 = (rows, pick) => {
  const t = tally(rows, pick);
  return t[0] || null;
};
const decadeOf = (y) => (y ? `${Math.floor(y / 10) * 10}s` : null);
const fmtIdx = (x) => `${(x / 100).toFixed(1)}×`;

function describeGroup(list) {
  const years = list.filter((n) => n.m.year).map((n) => n.m.year);
  const dec = top1(list, (n) => [decadeOf(n.m.year)].filter(Boolean));
  const country = top1(list, (n) => (n.m.countries || []).filter((c) => c !== 'United States of America'));
  const dir = tally(list, (n) => (n.m.crew || []).filter((c) => c.job === 'Director').map((c) => c.name)).filter((d) => d.value > 1)[0];
  const kw = tally(list, (n) => n.m.keywords || []).filter((k) => k.value > 1)[0];
  const other = tally(list, (n) => n.m.genres || []);
  return {
    avgYear: years.length ? Math.round(avg(years)) : null,
    decade: dec && dec.value > 1 ? dec.label : null,
    country: country && country.value > 1 ? country.label : null,
    director: dir ? dir.label : null,
    keyword: kw ? kw.label : null,
    rating: round(avg(list.filter((n) => n.m.rating).map((n) => n.m.rating)), 1),
    runtime: Math.round(avg(list.filter((n) => n.m.runtime).map((n) => n.m.runtime)) || 0) || null,
    paired: other,
  };
}

function memberProfiles(rows, members) {
  const picks = rows.filter((n) => n.by);
  if (!picks.length) return null;
  const clubGenres = new Map(tally(picks, (n) => n.m.genres).map((g) => [g.label, g.value / picks.length]));
  const clubYear = avg(picks.filter((n) => n.m.year).map((n) => n.m.year));
  const clubRating = avg(picks.filter((n) => n.m.rating).map((n) => n.m.rating));
  const clubVotes = median(picks.filter((n) => n.m.votes).map((n) => n.m.votes));
  const contestedPick = (n) => n.others > 1;

  function vector(list) {
    const v = new Map();
    const add = (k, w) => v.set(k, (v.get(k) || 0) + w);
    for (const n of list) {
      for (const g of n.m.genres || []) add('g:' + g, 1);
      if (n.m.year) add('d:' + decadeOf(n.m.year), 1);
      for (const c of n.m.countries || []) add('c:' + c, 0.6);
      if (n.m.language) add('l:' + n.m.language, 0.6);
      for (const d of (n.m.crew || []).filter((c) => c.job === 'Director')) add('p:' + d.name, 0.8);
    }
    for (const [k, x] of v) v.set(k, x / list.length);
    return v;
  }
  // Compare how each member differs from the club, so shared club-wide habits don't make everyone look alike.
  const clubVec = vector(picks);
  const cosine = (a, b) => {
    const keys = new Set([...a.keys(), ...b.keys(), ...clubVec.keys()]);
    let dot = 0, na = 0, nb = 0;
    for (const k of keys) {
      const x = (a.get(k) || 0) - (clubVec.get(k) || 0);
      const y = (b.get(k) || 0) - (clubVec.get(k) || 0);
      dot += x * y;
      na += x * x;
      nb += y * y;
    }
    return na && nb ? (dot / Math.sqrt(na * nb) + 1) / 2 : 0.5;
  };

  const people = members
    .map((name) => {
      const mine = picks.filter((n) => n.by === name);
      if (mine.length < 3) return null;
      const uniqueTitles = [...new Set(mine.map((n) => n.title))];
      const genres = tally(mine, (n) => n.m.genres).map((g) => {
        const share = g.value / mine.length;
        const club = clubGenres.get(g.label) || share;
        const inGenre = mine.filter((n) => (n.m.genres || []).includes(g.label));
        const contestedIn = inGenre.filter(contestedPick);
        return {
          label: g.label,
          value: g.value,
          share: round(share, 3),
          club: round(club, 3),
          index: Math.round((share / club) * 100),
          won: contestedIn.filter((n) => n.winner).length,
          contested: contestedIn.length,
          films: g.films,
        };
      });
      const leans = genres.filter((g) => g.index >= 125 && g.value >= 2).sort((a, b) => b.index - a.index);
      const avoids = [...clubGenres.entries()]
        .filter(([g, share]) => share >= 0.12)
        .map(([g, share]) => {
          const mineShare = (genres.find((x) => x.label === g) || { share: 0 }).share;
          return { label: g, index: Math.round((mineShare / share) * 100), share: mineShare, club: round(share, 3) };
        })
        .filter((g) => g.index <= 70)
        .sort((a, b) => a.index - b.index);
      // What sits behind each leaning, so two people who both love a genre can be told apart.
      const flavours = leans.slice(0, 3).map((g) => {
        const list = mine.filter((n) => (n.m.genres || []).includes(g.label));
        const d = describeGroup(list);
        const partner = d.paired.filter((x) => x.label !== g.label)[0];
        return { genre: g.label, index: g.index, count: g.value, ...d, pairedWith: partner ? partner.label : null, paired: undefined, films: g.films };
      });
      const contested = mine.filter(contestedPick);
      const wins = contested.filter((n) => n.winner);
      const years = mine.filter((n) => n.m.year).map((n) => n.m.year);
      const votes = mine.filter((n) => n.m.votes).map((n) => n.m.votes);
      const rated = mine.filter((n) => n.m.rating);
      const timed = mine.filter((n) => n.m.runtime);
      const budgets = mine.filter((n) => n.m.budget > 0).map((n) => n.m.budget);
      const byRating = [...rated].sort((a, b) => b.m.rating - a.m.rating);
      const byVotes = mine.filter((n) => n.m.votes).sort((a, b) => a.m.votes - b.m.votes);
      const directors = tally(mine, (n) => (n.m.crew || []).filter((c) => c.job === 'Director').map((c) => c.name)).filter((x) => x.value > 1);
      const countries = tally(mine, (n) => n.m.countries || []);
      const decades = tally(mine, (n) => [decadeOf(n.m.year)].filter(Boolean));
      const studios = tally(mine, (n) => n.m.companies || []).filter((x) => x.value > 1);
      const nonEnglish = mine.filter((n) => n.m.language && n.m.language !== 'en');
      const p = {
        name,
        picks: mine.length,
        films: uniqueTitles.length,
        wins: wins.length,
        contested: contested.length,
        hitRate: contested.length ? round(wins.length / contested.length, 3) : null,
        wonFilms: wins.map((n) => n.title),
        avgYear: years.length ? Math.round(avg(years)) : null,
        avgRating: round(avg(rated.map((n) => n.m.rating)), 2),
        avgRuntime: timed.length ? Math.round(avg(timed.map((n) => n.m.runtime))) : null,
        medianBudget: median(budgets),
        medianVotes: median(votes),
        nonEnglish: round(nonEnglish.length / mine.length, 3),
        nonEnglishFilms: nonEnglish.map((n) => n.title),
        oldest: years.length ? mine.filter((n) => n.m.year).sort((a, b) => a.m.year - b.m.year)[0] : null,
        lists: {
          oldest: mine.filter((n) => n.m.year).sort((a, b) => a.m.year - b.m.year).slice(0, 5).map((n) => n.title),
          newest: mine.filter((n) => n.m.year).sort((a, b) => b.m.year - a.m.year).slice(0, 5).map((n) => n.title),
          longest: [...timed].sort((a, b) => b.m.runtime - a.m.runtime).slice(0, 5).map((n) => n.title),
          obscure: byVotes.slice(0, 5).map((n) => n.title),
          best: byRating.slice(0, 5).map((n) => n.title),
        },
        best: byRating[0] || null,
        worst: byRating[byRating.length - 1] || null,
        obscure: byVotes[0] || null,
        genres: genres.sort((a, b) => b.value - a.value),
        leans,
        avoids,
        flavours,
        hitByGenre: genres.filter((g) => g.contested >= 3).map((g) => ({ label: g.label, value: g.won / g.contested, won: g.won, contested: g.contested, films: g.films })).sort((a, b) => b.value - a.value),
        directors: directors.slice(0, 6),
        countries: countries.slice(0, 6),
        decades: decades.sort((a, b) => a.label.localeCompare(b.label)),
        studios: studios.slice(0, 6),
        vector: vector(mine),
        titles: new Set(uniqueTitles),
        genreShare: new Map(genres.map((g) => [g.label, g.share])),
      };
      // Plain-language reads, each with its numbers.
      const lines = [];
      if (flavours[0]) {
        const f = flavours[0];
        const bits = [f.decade && `mostly ${f.decade}`, f.country && `often from ${f.country}`, f.pairedWith && `usually mixed with ${f.pairedWith}`, f.director && `${f.director} twice or more`]
          .filter(Boolean)
          .join(', ');
        lines.push(`Over-indexes on ${f.genre}: ${f.count} of ${mine.length} picks, ${fmtIdx(f.index)} the club rate${bits ? ` (${bits})` : ''}.`);
      }
      if (flavours[1]) lines.push(`Also leans ${flavours[1].genre} (${fmtIdx(flavours[1].index)}), averaging ${flavours[1].avgYear || '?'} and ${flavours[1].rating || '?'} on TMDB.`);
      if (avoids[0]) lines.push(`Steers clear of ${avoids[0].label}: ${Math.round(avoids[0].share * 100)}% of picks against ${Math.round(avoids[0].club * 100)}% for the club.`);
      if (p.avgYear && clubYear) {
        const diff = Math.round(p.avgYear - clubYear);
        if (Math.abs(diff) >= 2) lines.push(`Picks are ${Math.abs(diff)} years ${diff < 0 ? 'older' : 'newer'} than the club average (${p.avgYear} vs ${Math.round(clubYear)}).`);
      }
      if (p.medianVotes && clubVotes) {
        const r = p.medianVotes / clubVotes;
        if (r < 0.75) lines.push(`Digs for deep cuts: a typical pick has ${Math.round(p.medianVotes).toLocaleString()} TMDB votes, against ${Math.round(clubVotes).toLocaleString()} for the club.`);
        else if (r > 1.3) lines.push(`Goes for the well known: a typical pick has ${Math.round(p.medianVotes).toLocaleString()} TMDB votes, against ${Math.round(clubVotes).toLocaleString()} for the club.`);
      }
      if (p.hitRate != null) {
        const bestG = p.hitByGenre[0];
        lines.push(
          `Wins ${Math.round(p.hitRate * 100)}% of contested weeks (${wins.length} of ${contested.length})` +
            (bestG && bestG.value > p.hitRate ? `, best with ${bestG.label} (${bestG.won} of ${bestG.contested}).` : '.')
        );
      }
      if (p.avgRating && clubRating && Math.abs(p.avgRating - clubRating) >= 0.15)
        lines.push(`TMDB rates their picks ${p.avgRating.toFixed(1)} on average, ${p.avgRating > clubRating ? 'above' : 'below'} the club's ${clubRating.toFixed(1)}.`);
      p.insights = lines;
      return p;
    })
    .filter(Boolean);

  // Pairs: how alike two members' picks are, what they share, where they split.
  const pairs = [];
  for (let i = 0; i < people.length; i++)
    for (let j = i + 1; j < people.length; j++) {
      const a = people[i], b = people[j];
      const shared = [...a.titles].filter((t) => b.titles.has(t));
      const genresAll = new Set([...a.genreShare.keys(), ...b.genreShare.keys()]);
      const diffs = [...genresAll]
        .map((g) => ({ genre: g, a: a.genreShare.get(g) || 0, b: b.genreShare.get(g) || 0 }))
        .map((d) => ({ ...d, gap: d.a - d.b }));
      const together = [...diffs].filter((d) => d.a > 0 && d.b > 0).sort((x, y) => Math.min(y.a, y.b) - Math.min(x.a, x.b))[0];
      const split = [...diffs].sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))[0];
      pairs.push({
        a: a.name,
        b: b.name,
        similarity: Math.round(cosine(a.vector, b.vector) * 100),
        shared,
        together: together ? together.genre : null,
        split: split ? { genre: split.genre, more: split.gap > 0 ? a.name : b.name, a: round(split.a, 2), b: round(split.b, 2) } : null,
      });
    }
  pairs.sort((x, y) => y.similarity - x.similarity);

  // Standouts across the club.
  const pickBy = (key, dir = 1) => {
    const c = people.filter((p) => p[key] != null);
    return c.length ? [...c].sort((x, y) => dir * (x[key] - y[key]))[0] : null;
  };
  const film = (n) => n && { title: n.title, year: n.m.year, rating: n.m.rating, votes: n.m.votes };
  const standouts = [
    ['Oldest taste', pickBy('avgYear', 1), (p) => `average year ${p.avgYear}`, (p) => p.lists.oldest],
    ['Newest taste', pickBy('avgYear', -1), (p) => `average year ${p.avgYear}`, (p) => p.lists.newest],
    ['Longest picks', pickBy('avgRuntime', -1), (p) => `${p.avgRuntime} min on average`, (p) => p.lists.longest],
    ['Deepest cuts', pickBy('medianVotes', 1), (p) => `typical pick has ${Math.round(p.medianVotes).toLocaleString()} TMDB votes`, (p) => p.lists.obscure],
    ['Critics\' darling', pickBy('avgRating', -1), (p) => `TMDB average ${p.avgRating.toFixed(2)}`, (p) => p.lists.best],
    ['Best hit rate', pickBy('hitRate', -1), (p) => `${Math.round(p.hitRate * 100)}% of contested weeks won`, (p) => p.wonFilms],
    ['Most international', pickBy('nonEnglish', -1), (p) => `${Math.round(p.nonEnglish * 100)}% not in English`, (p) => p.nonEnglishFilms],
  ]
    .filter(([, p]) => p)
    .map(([title, p, why, films]) => ({ title, name: p.name, why: why(p), films: films ? films(p) || [] : [] }));

  return {
    club: { avgYear: clubYear ? Math.round(clubYear) : null, avgRating: round(clubRating, 2), medianVotes: clubVotes },
    people: people.map(({ vector, titles, genreShare, oldest, best, worst, obscure, ...rest }) => ({
      ...rest,
      oldest: film(oldest),
      best: film(best),
      worst: film(worst),
      obscure: film(obscure),
    })),
    pairs,
    standouts,
  };
}
