// Film details and posters from TMDB (same API as the filmclubwithfriends app).
// Needs TMDB_API_KEY. Every lookup is cached in the film_meta table, so TMDB
// is only asked once per title; a miss is cached too and retried after a week.

const TMDB_BASE_URL = process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3';
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const RETRY_MISS_MS = 7 * 24 * 3600 * 1000;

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

// "The Taking of Pelham One Two Three (1974)" -> query + year hint.
function parseTitle(title) {
  const m = String(title).match(/^(.*?)\s*\((\d{4})\)\s*$/);
  return m ? { query: m[1], year: Number(m[2]) } : { query: String(title), year: null };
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
  const d = await tmdb(`/movie/${tmdbId}`, { append_to_response: 'credits' });
  if (!d) return null;
  const director = ((d.credits && d.credits.crew) || []).find((c) => c.job === 'Director');
  return {
    tmdb_id: d.id,
    title: d.title,
    year: d.release_date ? Number(d.release_date.slice(0, 4)) : null,
    poster_path: d.poster_path || null,
    backdrop_path: d.backdrop_path || null,
    overview: d.overview || '',
    director: director ? director.name : null,
    runtime: d.runtime || null,
    rating: d.vote_average || null,
    cast: ((d.credits && d.credits.cast) || [])
      .slice(0, 25)
      .map((c) => ({ name: c.name, profile_path: c.profile_path || null })),
  };
}

// Best search hit: prefer an exact title match (and the year hint if given),
// then TMDB's own popularity order.
async function search(title) {
  const { query, year } = parseTitle(title);
  const data = await tmdb('/search/movie', { query, year: year || undefined, include_adult: 'false' });
  const results = (data && data.results) || [];
  if (!results.length) return null;
  const want = normalise(query);
  const exact = results.filter((r) => normalise(r.title) === want || normalise(r.original_title) === want);
  const pool = exact.length ? exact : results;
  return pool[0].id;
}

function createMetaStore(pool) {
  const enabled = !!TMDB_API_KEY;
  const queue = [];
  const queued = new Set();
  let running = false;

  async function save(key, title, meta, overridden = false) {
    await pool.query(
      `INSERT INTO film_meta (key, title, found, tmdb_id, year, poster_path, backdrop_path, overview, director, runtime, rating, cast_json, overridden, fetched_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
       ON CONFLICT (key) DO UPDATE SET title = EXCLUDED.title, found = EXCLUDED.found, tmdb_id = EXCLUDED.tmdb_id,
         year = EXCLUDED.year, poster_path = EXCLUDED.poster_path, backdrop_path = EXCLUDED.backdrop_path,
         overview = EXCLUDED.overview, director = EXCLUDED.director, runtime = EXCLUDED.runtime,
         rating = EXCLUDED.rating, cast_json = EXCLUDED.cast_json, overridden = EXCLUDED.overridden, fetched_at = now()`,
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
      ]
    );
  }

  async function lookup(title) {
    const id = await search(title);
    const meta = id ? await details(id) : null;
    await save(normalise(title), title, meta);
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const title = queue.shift();
        queued.delete(normalise(title));
        try {
          await lookup(title);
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
    const { rows } = await pool.query('SELECT key, found, fetched_at FROM film_meta WHERE key = ANY($1)', [
      keys.map(normalise),
    ]);
    const have = new Map(rows.map((r) => [r.key, r]));
    for (const t of keys) {
      const k = normalise(t);
      const row = have.get(k);
      if (row && (row.found || Date.now() - new Date(row.fetched_at).getTime() < RETRY_MISS_MS)) continue;
      if (queued.has(k)) continue;
      queued.add(k);
      queue.push(t);
    }
    drain();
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

  async function all() {
    const { rows } = await pool.query('SELECT * FROM film_meta WHERE found');
    const out = {};
    for (const r of rows)
      out[r.key] = {
        title: r.title,
        tmdbId: r.tmdb_id,
        year: r.year,
        poster: r.poster_path,
        backdrop: r.backdrop_path,
        overview: r.overview,
        director: r.director,
        runtime: r.runtime,
        rating: r.rating,
        cast: r.cast_json || [],
      };
    return out;
  }

  return { enabled, ensure, override, all, normalise };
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
`;

module.exports = { createMetaStore, SCHEMA, normalise };
