// Film details and posters from TMDB (same API as the filmclubwithfriends app).
// Needs TMDB_API_KEY. Every lookup is cached in the film_meta table, so TMDB
// is only asked once per title; a miss is cached too and retried after a week.

const TMDB_BASE_URL = process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3';
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const RETRY_MISS_MS = 7 * 24 * 3600 * 1000;
// Bump when matching improves: rows matched by an older version are looked up
// again (unless an admin pinned them).
const MATCHER_VERSION = 4; // 3: cast carries gender and character. 4: full cast list with person ids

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
  const d = await tmdb(`/movie/${tmdbId}`, { append_to_response: 'credits' });
  if (!d) return null;
  const director = ((d.credits && d.credits.crew) || []).find((c) => c.job === 'Director');
  return {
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

function createMetaStore(pool) {
  const enabled = !!TMDB_API_KEY;
  const queue = [];
  const queued = new Set();
  let running = false;

  async function save(key, title, meta, overridden = false) {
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
  async function all({ castLimit = null } = {}) {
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
        cast: castLimit ? (r.cast_json || []).slice(0, castLimit) : r.cast_json || [],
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
`;

module.exports = { createMetaStore, SCHEMA, normalise };
