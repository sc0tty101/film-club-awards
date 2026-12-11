const path = require('path');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const { Pool } = require('pg');
const { MEMBERS, CATEGORIES, MANUAL_AWARDS, MAX_NOMINATIONS } = require('./lib/config');
const { borda, instantRunoff } = require('./lib/scoring');
const stats = require('./lib/stats');
const { filmInsights } = require('./lib/filmstats');
const films = require('./data/films-2026.json');
const cast = require('./data/cast-2026.json');
const sheetExtra = require('./data/sheet-extra-2026.json').rows;
const weeksOff = require('./data/weeks-off-2026.json').weeks;
const { weeklyRecap } = require('./lib/weeks');
const { createMetaStore, SCHEMA: META_SCHEMA } = require('./lib/tmdb');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PIN = process.env.ADMIN_PIN || '';
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add a Postgres database to the Railway project and reference it.');
  process.exit(1);
}
if (!ADMIN_PIN) console.warn('ADMIN_PIN is not set: admin actions are disabled until it is.');
if (!process.env.TMDB_API_KEY) console.warn('TMDB_API_KEY is not set: posters and film details are off.');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === '1' ? { rejectUnauthorized: false } : false,
});
// An idle client losing its connection (a database restart, say) must not take
// the whole server down; the pool replaces it on the next query.
pool.on('error', (e) => console.warn('Idle database connection lost:', e.message));

// Data version: bumped after every successful write (and every TMDB save), so
// derived data such as Stats and the suggestion lists is worked out once per
// change instead of on every request. A value computed while the version
// moved is not kept.
let dataVersion = 0;
const bumpData = () => dataVersion++;
function cached(fn) {
  const store = new Map();
  return async (key = '') => {
    const hit = store.get(key);
    if (hit && hit.version === dataVersion) return hit.value;
    const v = dataVersion;
    const value = await fn(key);
    if (v === dataVersion) store.set(key, { version: v, value });
    return value;
  };
}

const meta = createMetaStore(pool, { onChange: bumpData });

// ---------------------------------------------------------------- database

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      blurb TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'text',
      placeholder TEXT NOT NULL DEFAULT '',
      is_new BOOLEAN NOT NULL DEFAULT FALSE,
      position INT NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'nominating',
      reveal_stage INT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS nominations (
      id SERIAL PRIMARY KEY,
      category_id INT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS nominees (
      id SERIAL PRIMARY KEY,
      category_id INT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ballots (
      category_id INT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      ranking JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (category_id, member)
    );
    CREATE TABLE IF NOT EXISTS manual_awards (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      blurb TEXT NOT NULL DEFAULT '',
      winner TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      is_new BOOLEAN NOT NULL DEFAULT FALSE,
      position INT NOT NULL DEFAULT 0,
      revealed BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE TABLE IF NOT EXISTS extra_films (
      id SERIAL PRIMARY KEY,
      title TEXT UNIQUE NOT NULL
    );
  `);
  await pool.query(META_SCHEMA);
  await pool.query('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL)');
  await pool.query("ALTER TABLE categories ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'vote'");
  await pool.query('CREATE INDEX IF NOT EXISTS nominations_category ON nominations (category_id, member)');
  await pool.query('CREATE INDEX IF NOT EXISTS nominees_category ON nominees (category_id)');
  // Categories follow lib/config.js (wording, suggestion source, order);
  // their phase and reveal state are never touched here.
  for (const [i, c] of CATEGORIES.entries()) {
    await pool.query(
      `INSERT INTO categories (slug, name, blurb, kind, placeholder, is_new, position, mode)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, blurb = EXCLUDED.blurb, kind = EXCLUDED.kind,
         placeholder = EXCLUDED.placeholder, is_new = EXCLUDED.is_new, position = EXCLUDED.position, mode = EXCLUDED.mode`,
      [c.slug, c.name, c.blurb, c.kind, c.placeholder || '', !!c.isNew, i, c.mode || 'vote']
    );
  }
  for (const [i, a] of MANUAL_AWARDS.entries()) {
    await pool.query(
      `INSERT INTO manual_awards (slug, name, blurb, winner, detail, is_new, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (slug) DO NOTHING`,
      [a.slug, a.name, a.blurb, a.winner, a.detail, !!a.isNew, i]
    );
  }
}

// ---------------------------------------------------------------- helpers

const normalise = (s) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’'`"“”]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the /, '')
    .trim();

const cleanLabel = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);

function pinOk(req) {
  const given = String(req.get('x-admin-pin') || '');
  if (!ADMIN_PIN || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_PIN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// A short numeric PIN can be guessed by brute force, so an address that gets it
// wrong too often is turned away for a while (the right PIN included).
const PIN_TRIES = 20;
const PIN_WINDOW_MS = 15 * 60 * 1000;
const pinFails = new Map();
function requireAdmin(req, res, next) {
  const now = Date.now();
  const f = pinFails.get(req.ip);
  if (f && now - f.since > PIN_WINDOW_MS) pinFails.delete(req.ip);
  const fails = pinFails.get(req.ip);
  if (fails && fails.count >= PIN_TRIES)
    return res.status(429).json({ error: 'Too many wrong PINs. Try again in 15 minutes.' });
  if (!pinOk(req)) {
    if (fails) fails.count++;
    else pinFails.set(req.ip, { count: 1, since: now });
    return res.status(403).json({ error: 'Wrong admin PIN' });
  }
  next();
}

function requireMember(req, res, next) {
  const member = req.body && req.body.member;
  if (!MEMBERS.includes(member)) return res.status(400).json({ error: 'Pick your name first' });
  req.member = member;
  next();
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Runs fn(client) in one transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Nominating and voting stay shut until the admin opens them (Stats is always open).
const requireVotingOpen = wrap(async (req, res, next) => {
  if (!(await getSetting('votingOpen', false))) return res.status(403).json({ error: "Voting isn't open yet. Scott will unlock it soon." });
  next();
});

async function getCategory(id) {
  const { rows } = await pool.query('SELECT * FROM categories WHERE id = $1', [id]);
  return rows[0];
}

const WEEK_SUFFIX = / \(Week \d+\)$/;

// How many top-billed TMDB cast members per Film of the Week join the
// hand-made list in data/cast-2026.json for the performance awards.
const TMDB_CAST_PER_FILM = Number(process.env.TMDB_CAST_PER_FILM || 12);

// Suggestion lists only change with the extra films and TMDB data, but
// /api/state is polled every few seconds by every phone: cache them.
const suggestionsCached = cached(async () => {
  const { rows } = await pool.query('SELECT title FROM extra_films ORDER BY title');
  return suggestions(rows.map((r) => r.title));
});

async function suggestions(extra) {
  const winners = new Set();
  const any = new Set();
  const losers = new Set();
  const weeks = [];
  for (const w of films) {
    for (const f of w.films) {
      any.add(f.title);
      if (f.winner) winners.add(f.title);
    }
    if (w.films.length > 1) weeks.push(`${w.theme} (${w.week})`);
  }
  for (const w of films) for (const f of w.films) if (!winners.has(f.title)) losers.add(f.title);
  for (const t of extra) {
    winners.add(t);
    any.add(t);
  }
  const he = new Map();
  const she = new Map();
  const support = new Map();
  // Leads per film (data/cast-2026.json) stay out of Scene Stealer.
  const leads = new Set(cast.flatMap((c) => (c.leads || []).map((n) => meta.normalise(`${n} – ${c.film}`))));
  const add = (map, name, film, supporting) => {
    const label = `${name} – ${film}`;
    const key = meta.normalise(label);
    if (map && !he.has(key) && !she.has(key)) map.set(key, label);
    if (supporting && !leads.has(key)) support.set(key, label);
  };
  for (const c of cast) {
    for (const n of c.he) add(he, n, c.film, true);
    for (const n of c.she) add(she, n, c.film, true);
  }
  // Top-billed cast from TMDB (gender 1 = female, 2 = male; others skipped).
  const watched = [...winners];
  // Only the top-billed names are needed, so only those leave the database.
  const { rows } = await pool.query(
    `SELECT key, jsonb_path_query_array(cast_json, ('$[0 to ' || ($2::int - 1) || ']')::jsonpath) AS cast_json
     FROM film_meta WHERE found AND key = ANY($1)`,
    [watched.map(meta.normalise), Math.max(TMDB_CAST_PER_FILM, 1)]
  );
  const castByKey = new Map(rows.map((r) => [r.key, r.cast_json || []]));
  for (const film of watched) {
    const people = castByKey.get(meta.normalise(film)) || [];
    people.slice(0, TMDB_CAST_PER_FILM).forEach((p, i) => {
      // Top billing counts as a lead for Scene Stealer.
      const map = p.gender === 2 ? he : p.gender === 1 ? she : null;
      add(map, p.name, film, i > 0);
    });
  }
  const sort = (s) => {
    // One entry per title, ignoring case and punctuation differences.
    const seen = new Map();
    for (const t of s) if (!seen.has(meta.normalise(t))) seen.set(meta.normalise(t), t);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  };
  return {
    winner: sort(winners),
    any: sort(any),
    loser: sort(losers),
    week: weeks,
    // pair: the Eddy Curry picker uses the weeks list (week, then its losing films)
    pair: [],
    scene: sort(winners),
    'cast-he': sort(he.values()),
    'cast-she': sort(she.values()),
    'cast-all': sort([...he.values(), ...she.values()]),
    'cast-support': sort(support.values()),
    text: [],
    quote: [],
  };
}

// Which film titles a nomination is about, for posters:
// "Actor – Film" -> Film, "Loser over Winner" -> both, "Theme (Week 90)" -> none.
function filmsInLabel(label, kind) {
  if (kind === 'week' || kind === 'quote') return [];
  const s = String(label).trim();
  if (kind === 'scene') return [sceneFilm(s)];
  if (WEEK_SUFFIX.test(s)) return [];
  const body = s.replace(/^Week \d+:\s*/, '');
  const over = body.split(/\s+over\s+/i);
  if (over.length === 2) return over;
  const dash = body.split(/\s[–—-]\s/);
  if (dash.length > 1) return [dash[dash.length - 1]];
  return [body];
}

// "Film: scene" -> Film. Titles can contain colons ("Alien: Romulus"), so a
// known film at the start wins; otherwise everything before the first ": ".
const KNOWN_FILMS = [...new Set(films.flatMap((w) => w.films.map((f) => f.title)))].sort((a, b) => b.length - a.length);
function sceneFilm(label) {
  const known = KNOWN_FILMS.find((t) => label.toLowerCase().startsWith(t.toLowerCase() + ':'));
  return known || label.split(/:\s/)[0];
}

// Every title the site shows: the sheet's films, extra films and anything nominated.
async function allTitles() {
  const titles = films.flatMap((w) => w.films.map((f) => f.title));
  const { rows: extra } = await pool.query('SELECT title FROM extra_films');
  const { rows: noms } = await pool.query(
    'SELECT n.label, c.kind FROM nominations n JOIN categories c ON c.id = n.category_id'
  );
  const { rows: nominees } = await pool.query(
    'SELECT n.label, c.kind FROM nominees n JOIN categories c ON c.id = n.category_id'
  );
  return [
    ...titles,
    ...extra.map((e) => e.title),
    ...noms.flatMap((n) => filmsInLabel(n.label, n.kind)),
    ...nominees.flatMap((n) => filmsInLabel(n.label, n.kind)),
  ];
}

// On start, fetch only titles that are not in the database yet (or are from an older matcher).
async function warmMeta() {
  await meta.ensure(await allTitles());
}

// Results for one category. A category is either hidden or fully revealed
// (podium, full table and the instant-runoff comparison all at once).
// Nominees and ballots for many categories in two queries (not two per category).
async function voteData(catIds) {
  const nominees = new Map(catIds.map((id) => [id, []]));
  const ballots = new Map(catIds.map((id) => [id, []]));
  if (!catIds.length) return { nominees, ballots };
  const [n, b] = await Promise.all([
    pool.query('SELECT id, category_id, label FROM nominees WHERE category_id = ANY($1) ORDER BY id', [catIds]),
    pool.query('SELECT category_id, member, ranking FROM ballots WHERE category_id = ANY($1) ORDER BY category_id, member', [catIds]),
  ]);
  for (const r of n.rows) nominees.get(r.category_id).push({ id: r.id, label: r.label });
  for (const r of b.rows) ballots.get(r.category_id).push({ member: r.member, ranking: r.ranking });
  return { nominees, ballots };
}

function categoryResults(cat, { nominees, ballots }, { full = false } = {}) {
  const ids = nominees.map((n) => n.id);
  const labels = new Map(nominees.map((n) => [n.id, n.label]));
  const rankings = ballots.map((b) => b.ranking);
  const table = borda(ids, rankings).map((r) => ({ ...r, label: labels.get(r.id) }));
  const irv = instantRunoff(ids, rankings);
  const podiumSize = Math.min(3, table.length);
  const complete = (full || cat.reveal_stage > 0) && podiumSize > 0;
  const podium = complete ? table.slice(0, podiumSize) : [];
  return {
    ballots: rankings.length,
    podiumSize,
    complete,
    podium,
    table: complete ? table : null,
    irv: complete
      ? {
          winner: labels.get(irv.winner),
          agrees: irv.winner === table[0].id,
          rounds: irv.rounds.map((r) => ({
            tally: r.tally.map((t) => ({ label: labels.get(t.id), votes: t.votes })),
            eliminated: r.eliminated ? labels.get(r.eliminated) : null,
          })),
        }
      : null,
  };
}

const WEEKS = films.map((w) => ({
  week: w.week,
  theme: w.theme,
  winners: w.films.filter((f) => f.winner).map((f) => f.title),
  losers: w.films.filter((f) => !f.winner).map((f) => f.title),
}));

// ---------------------------------------------------------------- app

const app = express();
app.set('trust proxy', 1); // Railway's proxy, so req.ip is the phone's address
app.use(compression());
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));
// Ids in the URL are numbers; anything else is simply not found (rather than a database error).
app.param('id', (req, res, next, id) => (/^\d{1,9}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' })));
// Any successful write moves the data version on, so cached reads refresh.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    res.on('finish', () => {
      if (res.statusCode < 400) bumpData();
    });
  next();
});

app.get('/healthz', (req, res) => res.send('ok'));
// Shareable link straight to the Stats.
app.get(['/stats', '/stats/', '/weeks', '/weeks/'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Weeks recap: only the sheet snapshot, so it is worked out once at start-up.
// Posters come from /api/meta (the database), never a live TMDB call.
const WEEKLY_RECAP = weeklyRecap(films, sheetExtra, weeksOff);
app.get('/api/weeks', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ weeks: WEEKLY_RECAP });
});

app.get(
  '/api/state',
  wrap(async (req, res) => {
    const member = MEMBERS.includes(req.query.member) ? req.query.member : null;
    const { rows: cats } = await pool.query('SELECT * FROM categories ORDER BY position, id');
    const { rows: noms } = await pool.query('SELECT category_id, member, label, id FROM nominations ORDER BY id');
    const { rows: nominees } = await pool.query('SELECT id, category_id, label FROM nominees ORDER BY id');
    const { rows: ballots } = await pool.query('SELECT category_id, member, ranking FROM ballots');

    const categories = cats.map((c) => {
      const myNoms = noms.filter((n) => n.category_id === c.id);
      const nomList = [];
      const seen = new Set();
      for (const n of myNoms) {
        const key = normalise(n.label);
        if (seen.has(key)) continue;
        seen.add(key);
        nomList.push(n.label);
      }
      const catNominees = nominees.filter((n) => n.category_id === c.id);
      const catBallots = ballots.filter((b) => b.category_id === c.id);
      const mine = member ? catBallots.find((b) => b.member === member) : null;
      const showcase = c.mode === 'showcase';
      // Showcase entries stay private until the admin reveals them; then
      // everyone sees each entry with the names of who shared it.
      let entries = null;
      if (showcase && c.reveal_stage > 0) {
        const grouped = new Map();
        for (const n of myNoms) {
          const key = normalise(n.label);
          if (!grouped.has(key)) grouped.set(key, { label: n.label, members: [] });
          const g = grouped.get(key);
          if (!g.members.includes(n.member)) g.members.push(n.member);
        }
        entries = [...grouped.values()];
      }
      return {
        id: c.id,
        slug: c.slug,
        name: c.name,
        blurb: c.blurb,
        kind: c.kind,
        placeholder: c.placeholder,
        isNew: c.is_new,
        mode: c.mode,
        phase: c.phase,
        revealStage: c.reveal_stage,
        // Phase 1: the shortlist so far, without who nominated what.
        shortlist: showcase ? [] : nomList,
        entryCount: myNoms.length,
        entries,
        myNominations: member
          ? myNoms.filter((n) => n.member === member).map((n) => ({ id: n.id, label: n.label }))
          : [],
        nominatedBy: [...new Set(myNoms.map((n) => n.member))],
        // Phase 2
        nominees: catNominees.map((n) => ({ id: n.id, label: n.label })),
        votedBy: catBallots.map((b) => b.member),
        myBallot: mine ? mine.ranking : null,
      };
    });
    const { rows: awards } = await pool.query('SELECT * FROM manual_awards ORDER BY position');
    res.json({
      votingOpen: !!(await getSetting('votingOpen', false)),
      members: MEMBERS,
      maxNominations: MAX_NOMINATIONS,
      categories,
      suggestions: await suggestionsCached(),
      weeks: WEEKS,
      awards: awards.map((a) =>
        a.revealed
          ? { slug: a.slug, name: a.name, blurb: a.blurb, isNew: a.is_new, revealed: true, winner: a.winner, detail: a.detail }
          : { slug: a.slug, name: a.name, blurb: a.blurb, isNew: a.is_new, revealed: false }
      ),
    });
  })
);

app.get(
  '/api/meta',
  wrap(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ enabled: meta.enabled, films: await meta.all({ castLimit: 25 }) });
  })
);

app.get(
  '/api/results',
  wrap(async (req, res) => {
    const { rows: cats } = await pool.query(
      "SELECT * FROM categories WHERE reveal_stage > 0 AND mode = 'vote' ORDER BY position, id"
    );
    const data = await voteData(cats.map((c) => c.id));
    const pick = (map, id) => map.get(id);
    res.json({
      categories: cats.map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        blurb: c.blurb,
        ...categoryResults(c, { nominees: pick(data.nominees, c.id), ballots: pick(data.ballots, c.id) }),
      })),
    });
  })
);

// ------------------------------------------------ phase 1: nominations

app.post(
  '/api/categories/:id/nominations',
  requireMember,
  requireVotingOpen,
  wrap(async (req, res) => {
    const cat = await getCategory(req.params.id);
    if (!cat) return res.status(404).json({ error: 'No such category' });
    if (cat.phase !== 'nominating') return res.status(409).json({ error: 'Nominations are closed for this category' });
    const label = cleanLabel(req.body.label);
    if (!label) return res.status(400).json({ error: 'Type a nomination' });
    // One member's nominations in one category are checked and added under a
    // lock, so a double tap cannot slip past the limit or add a duplicate.
    const error = await tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [cat.id, req.member]);
      // Checked again inside the transaction: locking the category waits for this.
      const { rows: phase } = await client.query('SELECT phase FROM categories WHERE id = $1 FOR SHARE', [cat.id]);
      if (!phase[0] || phase[0].phase !== 'nominating') return 'Nominations are closed for this category';
      const { rows: mine } = await client.query(
        'SELECT label FROM nominations WHERE category_id = $1 AND member = $2',
        [cat.id, req.member]
      );
      if (mine.some((n) => normalise(n.label) === normalise(label))) return 'You already nominated that';
      if (mine.length >= MAX_NOMINATIONS) return `You can nominate up to ${MAX_NOMINATIONS} per category`;
      await client.query('INSERT INTO nominations (category_id, member, label) VALUES ($1,$2,$3)', [cat.id, req.member, label]);
      return null;
    });
    if (error) return res.status(409).json({ error });
    meta.ensure(filmsInLabel(label, cat.kind)).catch((e) => console.warn(e.message));
    res.json({ ok: true });
  })
);

app.delete(
  '/api/nominations/:id',
  requireMember,
  requireVotingOpen,
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      `DELETE FROM nominations n USING categories c
       WHERE n.id = $1 AND n.member = $2 AND c.id = n.category_id AND c.phase = 'nominating'
       RETURNING n.id`,
      [req.params.id, req.member]
    );
    if (!rows.length) return res.status(409).json({ error: 'Could not remove that nomination' });
    res.json({ ok: true });
  })
);

// ------------------------------------------------ phase 2: voting

app.put(
  '/api/categories/:id/ballot',
  requireMember,
  requireVotingOpen,
  wrap(async (req, res) => {
    const cat = await getCategory(req.params.id);
    if (!cat) return res.status(404).json({ error: 'No such category' });
    if (cat.phase !== 'voting') return res.status(409).json({ error: 'Voting is not open for this category' });
    const { rows: nominees } = await pool.query('SELECT id FROM nominees WHERE category_id = $1', [cat.id]);
    const valid = new Set(nominees.map((n) => n.id));
    const ranking = Array.isArray(req.body.ranking) ? req.body.ranking.map(Number) : [];
    if (ranking.length !== valid.size || new Set(ranking).size !== ranking.length || !ranking.every((id) => valid.has(id)))
      return res.status(400).json({ error: 'Rank every nominee exactly once' });
    // The phase is checked again under a lock, so a ballot that arrives just
    // after voting closes (or a result is revealed) is refused.
    const { rowCount } = await tx(async (client) => {
      const { rows } = await client.query('SELECT phase FROM categories WHERE id = $1 FOR SHARE', [cat.id]);
      if (!rows[0] || rows[0].phase !== 'voting') return { rowCount: 0 };
      return client.query(
        `INSERT INTO ballots (category_id, member, ranking) VALUES ($1,$2,$3)
         ON CONFLICT (category_id, member) DO UPDATE SET ranking = EXCLUDED.ranking, updated_at = now()`,
        [cat.id, req.member, JSON.stringify(ranking)]
      );
    });
    if (!rowCount) return res.status(409).json({ error: 'Voting is not open for this category' });
    res.json({ ok: true });
  })
);

// ------------------------------------------------ admin

app.post('/api/admin/check', requireAdmin, (req, res) => res.json({ ok: true }));

// Lock nominations: merge duplicate nominations into the shortlist and open voting.
app.post(
  '/api/admin/categories/:id/lock',
  requireAdmin,
  wrap(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: cats } = await client.query('SELECT * FROM categories WHERE id = $1 FOR UPDATE', [req.params.id]);
      const cat = cats[0];
      if (!cat) throw Object.assign(new Error('No such category'), { status: 404 });
      if (cat.mode === 'showcase') throw Object.assign(new Error('Showcase categories are not voted on'), { status: 409 });
      if (cat.phase !== 'nominating') throw Object.assign(new Error('Already locked'), { status: 409 });
      const { rows: noms } = await client.query(
        'SELECT label FROM nominations WHERE category_id = $1 ORDER BY id',
        [cat.id]
      );
      const seen = new Set();
      const labels = [];
      for (const n of noms) {
        const key = normalise(n.label);
        if (!seen.has(key)) {
          seen.add(key);
          labels.push(n.label);
        }
      }
      if (labels.length < 2) throw Object.assign(new Error('Need at least 2 nominations to lock'), { status: 409 });
      await client.query('DELETE FROM nominees WHERE category_id = $1', [cat.id]);
      for (const label of labels)
        await client.query('INSERT INTO nominees (category_id, label) VALUES ($1,$2)', [cat.id, label]);
      await client.query("UPDATE categories SET phase = 'voting' WHERE id = $1", [cat.id]);
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    } finally {
      client.release();
    }
  })
);

// Reopen nominations: throws away the shortlist and any votes in this category.
app.post(
  '/api/admin/categories/:id/reopen',
  requireAdmin,
  wrap(async (req, res) => {
    await tx(async (client) => {
      await client.query('DELETE FROM ballots WHERE category_id = $1', [req.params.id]);
      await client.query('DELETE FROM nominees WHERE category_id = $1', [req.params.id]);
      await client.query("UPDATE categories SET phase = 'nominating', reveal_stage = 0 WHERE id = $1", [req.params.id]);
    });
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/categories/:id/phase',
  requireAdmin,
  wrap(async (req, res) => {
    const phase = req.body.phase;
    const cat = await getCategory(req.params.id);
    if (!cat) return res.status(404).json({ error: 'No such category' });
    if (cat.mode === 'showcase') {
      // Showcase: just open or close submissions.
      if (!['nominating', 'closed'].includes(phase)) return res.status(400).json({ error: 'Bad phase' });
      await pool.query('UPDATE categories SET phase = $2 WHERE id = $1', [cat.id, phase]);
      return res.json({ ok: true });
    }
    if (!['voting', 'closed'].includes(phase)) return res.status(400).json({ error: 'Bad phase' });
    const { rowCount } = await pool.query(
      // Reopening voting hides any revealed result again, since it can still change.
      "UPDATE categories SET phase = $2, reveal_stage = CASE WHEN $2 = 'voting' THEN 0 ELSE reveal_stage END WHERE id = $1 AND phase IN ('voting','closed')",
      [req.params.id, phase]
    );
    if (!rowCount) return res.status(409).json({ error: 'Lock nominations first' });
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/categories/:id/reveal',
  requireAdmin,
  wrap(async (req, res) => {
    const stage = req.body.revealed ? 1 : 0;
    const cat = await getCategory(req.params.id);
    if (cat && cat.mode === 'showcase') {
      await pool.query('UPDATE categories SET reveal_stage = $2 WHERE id = $1', [cat.id, stage]);
      return res.json({ ok: true });
    }
    // Revealing closes voting, so the result cannot shift after it is shown.
    const { rowCount } = await pool.query(
      `UPDATE categories SET reveal_stage = $2,
         phase = CASE WHEN $2 > 0 THEN 'closed' ELSE phase END
       WHERE id = $1 AND phase IN ('voting','closed')`,
      [req.params.id, stage]
    );
    if (!rowCount) return res.status(409).json({ error: 'Lock nominations first' });
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/nominees/:id/rename',
  requireAdmin,
  wrap(async (req, res) => {
    const label = cleanLabel(req.body.label);
    if (!label) return res.status(400).json({ error: 'Empty name' });
    const { rows } = await pool.query(
      'UPDATE nominees n SET label = $2 FROM categories c WHERE n.id = $1 AND c.id = n.category_id RETURNING c.kind',
      [req.params.id, label]
    );
    if (rows[0]) meta.ensure(filmsInLabel(label, rows[0].kind)).catch((e) => console.warn(e.message));
    res.json({ ok: true });
  })
);

// Removing a nominee also drops it from every ballot, so ballots stay complete.
app.delete(
  '/api/admin/nominees/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    await tx(async (client) => {
      const { rows } = await client.query('DELETE FROM nominees WHERE id = $1 RETURNING category_id', [id]);
      if (!rows.length) return;
      // Lock the category's ballots so a vote saved meanwhile cannot bring the nominee back.
      const { rows: ballots } = await client.query(
        'SELECT member, ranking FROM ballots WHERE category_id = $1 FOR UPDATE',
        [rows[0].category_id]
      );
      for (const b of ballots)
        await client.query('UPDATE ballots SET ranking = $3 WHERE category_id = $1 AND member = $2', [
          rows[0].category_id,
          b.member,
          JSON.stringify(b.ranking.filter((x) => x !== id)),
        ]);
    });
    res.json({ ok: true });
  })
);

app.get(
  '/api/admin/results',
  requireAdmin,
  wrap(async (req, res) => {
    const { rows: cats } = await pool.query(
      "SELECT * FROM categories WHERE phase IN ('voting','closed') AND mode = 'vote' ORDER BY position, id"
    );
    const data = await voteData(cats.map((c) => c.id));
    const out = cats.map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      phase: c.phase,
      revealStage: c.reveal_stage,
      ...categoryResults(c, { nominees: data.nominees.get(c.id), ballots: data.ballots.get(c.id) }, { full: true }),
    }));
    const { rows: awards } = await pool.query('SELECT * FROM manual_awards ORDER BY position');
    res.json({ categories: out, awards });
  })
);

app.post(
  '/api/admin/awards/:slug',
  requireAdmin,
  wrap(async (req, res) => {
    const { winner, detail, revealed } = req.body;
    await pool.query(
      `UPDATE manual_awards SET
         winner = COALESCE($2, winner), detail = COALESCE($3, detail), revealed = COALESCE($4, revealed)
       WHERE slug = $1`,
      [
        req.params.slug,
        winner === undefined ? null : cleanLabel(winner),
        detail === undefined ? null : cleanLabel(detail),
        revealed === undefined ? null : !!revealed,
      ]
    );
    res.json({ ok: true });
  })
);

// Back to the starting point: clears every nomination, shortlist, vote, lock
// and reveal. Keeps categories, the film list and the non-voting award text
// (those awards are just hidden again).
app.post(
  '/api/admin/reset',
  requireAdmin,
  wrap(async (req, res) => {
    if (req.body.confirm !== 'RESET') return res.status(400).json({ error: 'Type RESET to confirm' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM ballots');
      await client.query('DELETE FROM nominees');
      await client.query('DELETE FROM nominations');
      await client.query("UPDATE categories SET phase = 'nominating', reveal_stage = 0");
      await client.query('UPDATE manual_awards SET revealed = FALSE');
      await client.query("DELETE FROM settings WHERE key = 'revealNominators'");
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/films',
  requireAdmin,
  wrap(async (req, res) => {
    const title = cleanLabel(req.body.title);
    if (!title) return res.status(400).json({ error: 'Empty title' });
    await pool.query('INSERT INTO extra_films (title) VALUES ($1) ON CONFLICT DO NOTHING', [title]);
    meta.ensure([title]).catch((e) => console.warn(e.message));
    res.json({ ok: true });
  })
);

async function getSetting(key, fallback) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? rows[0].value : fallback;
}

// Stats tab. Sheet and TMDB numbers are always shown; anything from votes
// only covers revealed categories; who nominated what only once the admin
// switches it on.
app.get(
  '/api/stats',
  wrap(async (req, res) => {
    res.json(await statsCached());
  })
);

// Worked out once per change to the data (see dataVersion), not per request.
const statsCached = cached(async () => {
  const { rows: cats } = await pool.query('SELECT * FROM categories ORDER BY position, id');
  const { rows: noms } = await pool.query('SELECT category_id, member, label FROM nominations ORDER BY id');
  const metaAll = await meta.all({ full: true });
  const metaByTitle = (t) => metaAll[meta.normalise(t)] || null;
  const revealedCats = cats.filter((c) => c.mode === 'vote' && c.reveal_stage > 0);
  const data = await voteData(revealedCats.map((c) => c.id));
  const revealedVote = revealedCats.map((c) => ({ ...c, nominees: data.nominees.get(c.id), ballots: data.ballots.get(c.id) }));
  const showcase = cats
    .filter((c) => c.mode === 'showcase' && c.reveal_stage > 0)
    .map((c) => {
      const top = stats
        .countBy(
          noms.filter((n) => n.category_id === c.id),
          (n) => normalise(n.label)
        )
        .filter((x) => x.value > 1)[0];
      const label = top && noms.find((n) => n.category_id === c.id && normalise(n.label) === top.label).label;
      return {
        category: c.name,
        kind: c.kind,
        entries: noms.filter((n) => n.category_id === c.id).length,
        favourite: top ? { label, count: top.value } : null,
      };
    });
  const revealNominators = !!(await getSetting('revealNominators', false));
  return {
    club: stats.clubYear(films, MEMBERS, sheetExtra),
    watched: stats.watchedFilms(films, metaByTitle),
    films: filmInsights({
      films,
      metaByTitle,
      members: MEMBERS,
      revealed: revealedVote,
      filmsInLabel,
      // Who nominated what in the awards stays hidden until the admin turns it on.
      awardPicks: revealNominators
        ? noms.flatMap((n) => {
            const c = cats.find((c) => c.id === n.category_id);
            return c ? filmsInLabel(n.label, c.kind).map((title) => ({ member: n.member, title })) : [];
          })
        : [],
    }),
    nominations: stats.awardNominations(noms, cats, MEMBERS, filmsInLabel),
    voting: stats.votingInsights(revealedVote, MEMBERS, filmsInLabel),
    showcase,
    revealedCategories: revealedVote.length,
    votedCategories: cats.filter((c) => c.mode === 'vote').length,
    nominators: revealNominators ? stats.nominatorInsights(revealedVote, noms, MEMBERS, normalise) : null,
    revealNominators,
  };
});

app.post(
  '/api/admin/settings',
  requireAdmin,
  wrap(async (req, res) => {
    if (typeof req.body.revealNominators === 'boolean')
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('revealNominators', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [JSON.stringify(req.body.revealNominators)]
      );
    if (typeof req.body.votingOpen === 'boolean')
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('votingOpen', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [JSON.stringify(req.body.votingOpen)]
      );
    res.json({
      ok: true,
      revealNominators: !!(await getSetting('revealNominators', false)),
      votingOpen: !!(await getSetting('votingOpen', false)),
    });
  })
);

// Showcase entries with who shared them, for the admin (to tidy up before revealing).
app.get(
  '/api/admin/showcase',
  requireAdmin,
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT n.id, n.category_id, n.member, n.label FROM nominations n
       JOIN categories c ON c.id = n.category_id WHERE c.mode = 'showcase' ORDER BY n.id`
    );
    res.json({ entries: rows });
  })
);

app.delete(
  '/api/admin/nominations/:id',
  requireAdmin,
  wrap(async (req, res) => {
    await pool.query('DELETE FROM nominations WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  })
);

// Every film title the site knows about and how it matched on TMDB.
app.get(
  '/api/admin/meta-report',
  requireAdmin,
  wrap(async (req, res) => {
    const { rows: extra } = await pool.query('SELECT title FROM extra_films');
    const { rows: labels } = await pool.query(
      `SELECT n.label, c.kind FROM nominations n JOIN categories c ON c.id = n.category_id
       UNION SELECT n.label, c.kind FROM nominees n JOIN categories c ON c.id = n.category_id`
    );
    const titles = [
      ...films.flatMap((w) => w.films.map((f) => f.title)),
      ...extra.map((e) => e.title),
      ...labels.flatMap((l) => filmsInLabel(l.label, l.kind)),
    ];
    const report = await meta.report(titles);
    // Coverage of the sheet's 2026 films: every weekly nomination, and the Films of the Week.
    const status = new Map(report.map((r) => [meta.normalise(r.title), r.status]));
    const uniq = (list) => [...new Set(list.map((t) => meta.normalise(t)))];
    const sheet = uniq(films.flatMap((w) => w.films.map((f) => f.title)));
    const winners = uniq(films.flatMap((w) => w.films.filter((f) => f.winner).map((f) => f.title)));
    const matchedOf = (keys) => keys.filter((k) => status.get(k) === 'matched').length;
    res.json({
      enabled: meta.enabled,
      pending: meta.pending(),
      coverage: {
        nominated: sheet.length,
        nominatedMatched: matchedOf(sheet),
        winners: winners.length,
        winnersMatched: matchedOf(winners),
      },
      films: report,
    });
  })
);

// Proof that the cast was pulled for every Film of the Week.
app.get(
  '/api/admin/cast-audit',
  requireAdmin,
  wrap(async (req, res) => {
    const metaAll = await meta.all({ full: true });
    const metaByTitle = (t) => metaAll[meta.normalise(t)] || null;
    res.json({ enabled: meta.enabled, pending: meta.pending(), ...stats.castAudit(films, metaByTitle) });
  })
);

// Re-sync every title from TMDB in the background.
app.post(
  '/api/admin/meta/refresh',
  requireAdmin,
  wrap(async (req, res) => {
    res.json({ queued: await meta.refresh(await allTitles()) });
  })
);

// Fix a wrong poster: pin a title to a TMDB id or link.
app.post(
  '/api/admin/meta',
  requireAdmin,
  wrap(async (req, res) => {
    const title = cleanLabel(req.body.title);
    if (!title || !req.body.tmdb) return res.status(400).json({ error: 'Give a film title and a TMDB id or link' });
    try {
      const m = await meta.override(title, String(req.body.tmdb));
      res.json({ ok: true, title: m.title, year: m.year });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  })
);

app.use((err, req, res, next) => {
  // Bad request bodies (broken JSON, too large) are the client's mistake, not a crash.
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'Bad request' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

migrate()
  .then(() => {
    const server = app.listen(PORT, () => console.log(`Film Club Awards listening on ${PORT}`));
    // Railway stops the old container with SIGTERM on each deploy: finish the
    // requests in flight (a vote being saved, say) before exiting.
    process.on('SIGTERM', () => {
      server.close(() => pool.end().finally(() => process.exit(0)));
      setTimeout(() => process.exit(0), 8000).unref();
    });
    warmMeta().catch((e) => console.warn('Poster warm-up failed:', e.message));
  })
  .catch((e) => {
    console.error('Database setup failed', e);
    process.exit(1);
  });
