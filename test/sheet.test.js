const test = require('node:test');
const assert = require('node:assert');
const films = require('../data/films-2026.json');
const extra = require('../data/sheet-extra-2026.json').rows;
const { clubYear } = require('../lib/stats');

// The 2026 member table on the Film Club sheet (Nominations tab, 11 Dec 2026):
// winning films, nominations and total lowest-vote finishes (sole + joint).
const SHEET = {
  Andy: { wins: 6, nominations: 40, lastPlaces: 14 },
  Bels: { wins: 12, nominations: 40, lastPlaces: 6 },
  Camby: { wins: 5, nominations: 39, lastPlaces: 6 },
  Scott: { wins: 20, nominations: 42, lastPlaces: 9 },
  Trung: { wins: 3, nominations: 36, lastPlaces: 16 },
};

test('Stats per-member numbers match the sheet', () => {
  const year = clubYear(films, Object.keys(SHEET), extra);
  for (const m of year.members) {
    const want = SHEET[m.name];
    assert.deepStrictEqual({ wins: m.wins, nominations: m.nominations, lastPlaces: m.lastPlaces }, want, m.name);
  }
});

test('the 2026 film list is Weeks 87 to 136 with 49 films watched', () => {
  const year = clubYear(films, Object.keys(SHEET), extra);
  assert.strictEqual(films[0].week, 'Week 87');
  assert.strictEqual(films[films.length - 1].week, 'Week 136');
  assert.strictEqual(year.filmsWatched, 49);
});

test('win and last-place lists have one entry per counted row', () => {
  const year = clubYear(films, Object.keys(SHEET), extra);
  for (const m of year.members) {
    assert.strictEqual(m.wonFilms.length, m.wins, m.name);
    assert.strictEqual(m.lostFilms.length, m.lastPlaces, m.name);
    assert.ok([...m.wonFilms, ...m.lostFilms].every((t) => typeof t === 'string' && t), m.name);
  }
});
