// Film details and posters from TMDB (same API as the filmclubwithfriends app).
// Needs TMDB_API_KEY. Every lookup is cached in the film_meta table, so TMDB
// is only asked once per title; a miss is cached too and retried after a week.

const TMDB_BASE_URL = process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3';
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const RETRY_MISS_MS = 7 * 24 * 3600 * 1000;
// Bump when matching improves: rows matched by an older version are looked up
// again (unless an admin pinned them).
const MATCHER_VERSION = 5; // 3: cast carries gender and character. 4: full cast with person ids. 5: genres, studios, crew, money, keywords

// Crew we keep, grouped under one name each.
const CREW_JOBS = new Map([
  ['Director', 'Director'],
  ['Screenplay', 'Writer'],
  ['Writer', 'Writer'],
  ['Story', 'Writer'],
  ['Novel', 'Writer'],
  ['Original Music Composer', 'Composer'],
  ['Music', 'Composer'],
  ['Director of Photography', 'Cinematographer'],
  ['Editor', 'Editor'],
  ['Producer', 'Producer'],
]);

const normalise = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’'`"“”]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the /, '')
    .trim();

const rawHints = require('../data/title-hints.json');
const HINTS = new Map(
  Object.entries(rawHints)
    .filter(([k]) => !k.startsWith('_'))
    .map(([k, v]) => [normalise(k), v])
);

// "The Taking of Pelham One Two Three (1974)" -> query + year hint.
// Known sheet typos and remakes go through data/title-hints.json first.
function parseTitle(title) {
  const hinted = HINTS.get(normalise(title)) || String(title);
  const m = hinted.match(/^(.*?)\s*\((\d{4})\)\s*$/);
  const query = (m ? m[1] : hinted).replace(/[’‘]/g, "'").trim();
  return { query, year: m ? Number(m[2]) : null };
}

async function tmdb(path, params = {}) {
  const url = new URL(TMDB_BASE_URL + path);
  url.searchParams.set('api_key', TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TMDB ${res.status} for ${path}`);
  return res.json();
}

async function details(tmdbId) {
  const d = await tmdb(`/movie/${tmdbId}`, { append_to_response: 'credits,keywords,release_dates' });
  if (!d) return null;
  const crewAll = (d.credits && d.credits.crew) || [];
  const director = crewAll.find((c) => c.job === 'Director');
  // Age rating: Australian if TMDB has one, otherwise US, then UK.
  const certs = new Map(
    ((d.release_dates && d.release_dates.results) || []).map((r) => [
      r.iso_3166_1,
      ((r.release_dates || []).find((x) => x.certification) || {}).certification || null,
    ])
  );
  const certification = ['AU', 'US', 'GB'].map((c) => certs.get(c) && { country: c, rating: certs.get(c) }).find(Boolean) || null;
  const named = (list, key = 'name') => (list || []).map((x) => x[key]).filter(Boolean);
  const seenCrew = new Set();
  const crew = crewAll
    .filter((c) => CREW_JOBS.has(c.job))
    .filter((c) => {
      const k = c.id + '|' + CREW_JOBS.get(c.job);
      return seenCrew.has(k) ? false : seenCrew.add(k);
    })
    .map((c, i) => ({ id: c.id, name: c.name, job: CREW_JOBS.get(c.job), ord: i }));
  return {
    release_date: d.release_date || null,
    original_title: d.original_title || null,
    original_language: d.original_language || null,
    vote_count: d.vote_count || null,
    popularity: d.popularity || null,
    budget: d.budget || null,
    revenue: d.revenue || null,
    tagline: d.tagline || null,
    imdb_id: d.imdb_id || null,
    collection: d.belongs_to_collection ? { id: d.belongs_to_collection.id, name: d.belongs_to_collection.name } : null,
    certification,
    facets: [
      ...named(d.genres).map((v) => ['genre', v]),
      ...named(d.production_companies).map((v) => ['company', v]),
      ...(d.production_countries || []).map((c) => ['country', c.name]),
      ...(d.spoken_languages || []).map((l) => ['language', l.english_name || l.name]),
      ...named(d.keywords && d.keywords.keywords).map((v) => ['keyword', v]),
    ],
    crew,
    tmdb_id: d.id,
    tmdb_title: d.title,
    year: d.release_date ? Number(d.release_date.slice(0, 4)) : null,
    poster_path: d.poster_path || null,
    backdrop_path: d.backdrop_path || null,
    overview: d.overview || '',
    director: director ? director.name : null,
    runtime: d.runtime || null,
    rating: d.vote_average || null,
    // The whole credited cast, in billing order. The site trims it where it only needs the leads.
    cast: ((d.credits && d.credits.cast) || []).map((c) => ({
      id: c.id,
      name: c.name,
      profile_path: c.profile_path || null,
      gender: c.gender || 0,
      character: c.character || '',
    })),
  };
}

function pickBest(results, query, year) {
  if (!results.length) return null;
  const want = normalise(query);
  const yearOf = (r) => (r.release_date ? Number(r.release_date.slice(0, 4)) : null);
  const score = (r) =>
    (normalise(r.title) === want || normalise(r.original_title) === want ? 4 : 0) +
    (year && yearOf(r) === year ? 2 : 0) +
    (r.poster_path ? 1 : 0);
  // Stable: TMDB's own relevance order breaks ties.
  return results
    .map((r, i) => ({ r, i, s: score(r) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)[0].r.id;
}

// Try the hinted title with its year, then without the year, then a few
// spelling variants.
async function search(title) {
  const { query, year } = parseTitle(title);
  const variants = [query];
  if (query.includes('&')) variants.push(query.replace(/&/g, 'and'));
  if (/\band\b/i.test(query)) variants.push(query.replace(/\band\b/gi, '&'));
  if (query.includes(':')) variants.push(query.split(':')[0]);
  for (const q of variants) {
    for (const y of year ? [year, null] : [null]) {
      const data = await tmdb('/search/movie', { query: q, primary_release_year: y || undefined, include_adult: 'false' });
      const id = pickBest((data && data.results) || [], q, year);
      if (id) return id;
    }
  }
  return null;
}

function createMetaStore(pool, { onChange = () => {} } = {}) {
  const enabled = !!TMDB_API_KEY;
  const queue = [];
  const queued = new Set();
  let running = false;
  // all() is read on every poll and by Stats; it is cached until a save.
  let version = 0;
  const allCache = new Map();
  const changed = () => {
    version++;
    allCache.clear();
    onChange();
  };

  // One transaction per film, so a reader never sees a film half-saved
  // (details updated but its genres or crew not yet written).
  async function save(key, title, meta, overridden = false) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await saveWith(client, key, title, meta, overridden);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    changed();
  }

  async function saveWith(pool, key, title, meta, overridden) {
    await pool.query(
      `INSERT INTO film_meta (key, title, found, tmdb_id, year, poster_path, backdrop_path, overview, director, runtime, rating, cast_json, overridden, tmdb_title, matcher, fetched_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
       ON CONFLICT (key) DO UPDATE SET title = EXCLUDED.title, found = EXCLUDED.found, tmdb_id = EXCLUDED.tmdb_id,
         year = EXCLUDED.year, poster_path = EXCLUDED.poster_path, backdrop_path = EXCLUDED.backdrop_path,
         overview = EXCLUDED.overview, director = EXCLUDED.director, runtime = EXCLUDED.runtime,
         rating = EXCLUDED.rating, cast_json = EXCLUDED.cast_json, overridden = EXCLUDED.overridden,
         tmdb_title = EXCLUDED.tmdb_title, matcher = EXCLUDED.matcher, fetched_at = now()`,
      [
        key,
        title,
        !!meta,
        meta ? meta.tmdb_id : null,
        meta ? meta.year : null,
        meta ? meta.poster_path : null,
        meta ? meta.backdrop_path : null,
        meta ? meta.overview : null,
        meta ? meta.director : null,
        meta ? meta.runtime : null,
        meta ? meta.rating : null,
        JSON.stringify(meta ? meta.cast : []),
        overridden,
        meta ? meta.tmdb_title : null,
        MATCHER_VERSION,
      ]
    );
    await pool.query(
      `UPDATE film_meta SET release_date = $2, original_title = $3, original_language = $4, vote_count = $5, popularity = $6,
         budget = $7, revenue = $8, tagline = $9, imdb_id = $10, collection_id = $11, collection_name = $12,
         certification = $13, certification_country = $14
       WHERE key = $1`,
      [
        key,
        meta ? meta.release_date : null,
        meta ? meta.original_title : null,
        meta ? meta.original_language : null,
        meta ? meta.vote_count : null,
        meta ? meta.popularity : null,
        meta ? meta.budget : null,
        meta ? meta.revenue : null,
        meta ? meta.tagline : null,
        meta ? meta.imdb_id : null,
        meta && meta.collection ? meta.collection.id : null,
        meta && meta.collection ? meta.collection.name : null,
        meta && meta.certification ? meta.certification.rating : null,
        meta && meta.certification ? meta.certification.country : null,
      ]
    );
    await pool.query('DELETE FROM film_facets WHERE film_key = $1', [key]);
    await pool.query('DELETE FROM film_crew WHERE film_key = $1', [key]);
    if (meta && meta.facets.length) {
      const f = [...new Map(meta.facets.map(([k, v]) => [k + '|' + v, [k, v]])).values()];
      await pool.query(
        `INSERT INTO film_facets (film_key, kind, value, ord) SELECT $1, k, v, o FROM unnest($2::text[], $3::text[], $4::int[]) AS t(k, v, o)`,
        [key, f.map((x) => x[0]), f.map((x) => x[1]), f.map((_, i) => i)]
      );
    }
    if (meta && meta.crew.length)
      await pool.query(
        `INSERT INTO film_crew (film_key, person_id, name, job, ord) SELECT $1, i, n, j, o FROM unnest($2::int[], $3::text[], $4::text[], $5::int[]) AS t(i, n, j, o)`,
        [key, meta.crew.map((c) => c.id), meta.crew.map((c) => c.name), meta.crew.map((c) => c.job), meta.crew.map((c) => c.ord)]
      );
  }

  async function lookup(title, pinnedId) {
    // A title the admin pinned keeps its pinned film; it is only refreshed.
    if (pinnedId) {
      const meta = await details(pinnedId);
      if (meta) return save(normalise(title), title, meta, true);
    }
    const id = await search(title);
    const meta = id ? await details(id) : null;
    await save(normalise(title), title, meta);
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const { title, pinnedId } = queue.shift();
        queued.delete(normalise(title));
        try {
          await lookup(title, pinnedId);
        } catch (e) {
          console.warn('TMDB lookup failed for', title, '-', e.message);
        }
        await new Promise((r) => setTimeout(r, 120)); // stay well under TMDB's rate limit
      }
    } finally {
      running = false;
    }
  }

  // Queue titles that are not cached yet (or were a miss more than a week ago).
  async function ensure(titles) {
    if (!enabled) return;
    const keys = [...new Set(titles.map((t) => String(t || '').trim()).filter(Boolean))];
    if (!keys.length) return;
    const { rows } = await pool.query('SELECT key, found, fetched_at, matcher, overridden, tmdb_id FROM film_meta WHERE key = ANY($1)', [
      keys.map(normalise),
    ]);
    const have = new Map(rows.map((r) => [r.key, r]));
    for (const t of keys) {
      const k = normalise(t);
      const row = have.get(k);
      const current = row && row.matcher >= MATCHER_VERSION;
      if (row && current && (row.found || Date.now() - new Date(row.fetched_at).getTime() < RETRY_MISS_MS)) continue;
      if (queued.has(k)) continue;
      queued.add(k);
      queue.push({ title: t, pinnedId: row && row.overridden && row.tmdb_id ? row.tmdb_id : null });
    }
    drain();
  }

  // Admin re-sync: look every title up again (pinned titles keep their pinned film).
  async function refresh(titles) {
    if (!enabled) throw new Error('TMDB_API_KEY is not set');
    const keys = [...new Set(titles.map((t) => String(t || '').trim()).filter(Boolean))];
    const { rows } = await pool.query('SELECT key, overridden, tmdb_id FROM film_meta WHERE key = ANY($1)', [keys.map(normalise)]);
    const have = new Map(rows.map((r) => [r.key, r]));
    let added = 0;
    for (const t of keys) {
      const k = normalise(t);
      if (queued.has(k)) continue;
      const row = have.get(k);
      queued.add(k);
      queue.push({ title: t, pinnedId: row && row.overridden && row.tmdb_id ? row.tmdb_id : null });
      added++;
    }
    drain();
    return added;
  }

  // Admin fix for a wrong match: pin a title to a TMDB id (or a TMDB URL).
  async function override(title, idOrUrl) {
    if (!enabled) throw new Error('TMDB_API_KEY is not set');
    const m = String(idOrUrl).match(/(\d+)/);
    if (!m) throw new Error('Give a TMDB id or a themoviedb.org/movie/... link');
    const meta = await details(Number(m[1]));
    if (!meta) throw new Error('TMDB has no film with that id');
    await save(normalise(title), title, meta, true);
    return meta;
  }

  // Every title the site knows, with how it matched, for the admin check list.
  async function report(titles) {
    const keys = [...new Map(titles.filter(Boolean).map((t) => [normalise(t), t])).entries()];
    const { rows } = await pool.query('SELECT * FROM film_meta WHERE key = ANY($1)', [keys.map(([k]) => k)]);
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return keys.map(([k, title]) => {
      const r = byKey.get(k);
      const status = !r ? (enabled ? 'pending' : 'off') : r.found ? 'matched' : 'unmatched';
      return {
        title,
        status,
        searched: parseTitle(title),
        tmdbId: r && r.tmdb_id,
        tmdbTitle: r && r.tmdb_title,
        year: r && r.year,
        poster: r && r.poster_path,
        pinned: !!(r && r.overridden),
      };
    });
  }

  // castLimit trims the cast for the browser, which only needs the leads.
  // full adds genres, studios, countries, keywords and crew (for Stats).
  async function all(opts = {}) {
    const k = JSON.stringify(opts);
    const hit = allCache.get(k);
    if (hit && hit.version === version) return hit.value;
    const v = version;
    const value = await loadAll(opts);
    if (v === version) allCache.set(k, { version: v, value });
    return value;
  }

  async function loadAll({ castLimit = null, full = false } = {}) {
    // castLimit is applied in SQL, so the full cast never leaves the database.
    const cols = full
      ? 'm.*'
      : 'key, title, tmdb_id, year, poster_path, backdrop_path, overview, director, runtime, rating, tmdb_title, overridden, matcher';
    const castCol = castLimit
      ? `jsonb_path_query_array(cast_json, ('$[0 to ' || ($1::int - 1) || ']')::jsonpath) AS cast_top`
      : 'cast_json';
    const { rows } = await pool.query(`SELECT ${cols}, ${castCol} FROM film_meta m WHERE found`, castLimit ? [castLimit] : []);
    const facets = new Map();
    const crew = new Map();
    if (full) {
      const { rows: fr } = await pool.query('SELECT film_key, kind, value FROM film_facets ORDER BY film_key, ord');
      for (const f of fr) {
        if (!facets.has(f.film_key)) facets.set(f.film_key, {});
        const o = facets.get(f.film_key);
        (o[f.kind] = o[f.kind] || []).push(f.value);
      }
      const { rows: cr } = await pool.query('SELECT film_key, person_id, name, job FROM film_crew ORDER BY film_key, ord');
      for (const c of cr) {
        if (!crew.has(c.film_key)) crew.set(c.film_key, []);
        crew.get(c.film_key).push({ id: c.person_id, name: c.name, job: c.job });
      }
    }
    const out = {};
    for (const r of rows)
      out[r.key] = {
        ...(full
          ? {
              releaseDate: r.release_date,
              originalTitle: r.original_title,
              language: r.original_language,
              votes: r.vote_count,
              popularity: r.popularity,
              budget: r.budget != null ? Number(r.budget) : null,
              revenue: r.revenue != null ? Number(r.revenue) : null,
              tagline: r.tagline,
              collection: r.collection_name,
              certification: r.certification,
              certificationCountry: r.certification_country,
              genres: (facets.get(r.key) || {}).genre || [],
              companies: (facets.get(r.key) || {}).company || [],
              countries: (facets.get(r.key) || {}).country || [],
              languages: (facets.get(r.key) || {}).language || [],
              keywords: (facets.get(r.key) || {}).keyword || [],
              crew: crew.get(r.key) || [],
            }
          : {}),
        title: r.title,
        tmdbId: r.tmdb_id,
        year: r.year,
        poster: r.poster_path,
        backdrop: r.backdrop_path,
        overview: r.overview,
        director: r.director,
        runtime: r.runtime,
        rating: r.rating,
        cast: castLimit ? r.cast_top || [] : r.cast_json || [],
        tmdbTitle: r.tmdb_title,
        pinned: r.overridden,
        matcher: r.matcher,
        castComplete: r.matcher >= MATCHER_VERSION,
      };
    return out;
  }

  return { enabled, ensure, refresh, override, all, report, normalise, pending: () => queue.length };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS film_meta (
    key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    found BOOLEAN NOT NULL DEFAULT FALSE,
    tmdb_id INT,
    year INT,
    poster_path TEXT,
    backdrop_path TEXT,
    overview TEXT,
    director TEXT,
    runtime INT,
    rating REAL,
    cast_json JSONB NOT NULL DEFAULT '[]',
    overridden BOOLEAN NOT NULL DEFAULT FALSE,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS tmdb_title TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS matcher INT NOT NULL DEFAULT 1;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS release_date DATE;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS original_title TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS original_language TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS vote_count INT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS popularity REAL;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS budget BIGINT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS revenue BIGINT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS tagline TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS imdb_id TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS collection_id INT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS collection_name TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS certification TEXT;
  ALTER TABLE film_meta ADD COLUMN IF NOT EXISTS certification_country TEXT;
  -- Genres, studios, countries, languages and keywords: one row per film and value.
  CREATE TABLE IF NOT EXISTS film_facets (
    film_key TEXT NOT NULL REFERENCES film_meta(key) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    ord INT NOT NULL DEFAULT 0,
    PRIMARY KEY (film_key, kind, value)
  );
  CREATE INDEX IF NOT EXISTS film_facets_kind ON film_facets (kind, value);
  -- Directors, writers, composers, cinematographers, editors, producers.
  CREATE TABLE IF NOT EXISTS film_crew (
    film_key TEXT NOT NULL REFERENCES film_meta(key) ON DELETE CASCADE,
    person_id INT NOT NULL,
    name TEXT NOT NULL,
    job TEXT NOT NULL,
    ord INT NOT NULL DEFAULT 0,
    PRIMARY KEY (film_key, person_id, job)
  );
  CREATE INDEX IF NOT EXISTS film_crew_person ON film_crew (person_id);
`;

module.exports = { createMetaStore, SCHEMA, normalise };
