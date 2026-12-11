const test = require('node:test');
const assert = require('node:assert');
const films = require('../data/films-2026.json');
const extra = require('../data/sheet-extra-2026.json').rows;
const off = require('../data/weeks-off-2026.json').weeks;
const { weeklyRecap } = require('../lib/weeks');

const recap = weeklyRecap(films, extra, off);
const byNum = new Map(recap.map((w) => [w.num, w]));

test('every 2026 week on the sheet, 87 to 136, appears once, newest first', () => {
  assert.strictEqual(recap.length, 50);
  assert.deepStrictEqual(recap.map((w) => w.num), Array.from({ length: 50 }, (_, i) => 136 - i));
});

test('week-off rows are 120, 124, 126, 127 and 129, with no films', () => {
  assert.deepStrictEqual(recap.filter((w) => w.off).map((w) => w.num).sort(), [120, 124, 126, 127, 129]);
  for (const w of recap.filter((w) => w.off)) {
    assert.strictEqual(w.theme, '(Week off)');
    assert.strictEqual(w.films.length, 0);
  }
});

test('every sheet film row is shown with its picker, votes, winner and loser flags', () => {
  for (const w of films) {
    const r = byNum.get(w.num);
    for (const f of w.films) {
      const e = r.films.find((x) => x.title === f.title && x.by === (f.by || null));
      assert.ok(e, `${w.week} ${f.title}`);
      assert.strictEqual(e.votes, f.votes);
      assert.strictEqual(e.winner, f.winner);
    }
    assert.strictEqual(r.films.filter((x) => x.title).length, w.films.length, w.week);
  }
});

test('placings follow the votes, ties share a place, winners are first', () => {
  const w92 = byNum.get(92).films.map((f) => [f.title, f.placeLabel]);
  assert.deepStrictEqual(w92, [
    ['Fly Away Home', '1st'],
    ['Labyrinth', '2nd'],
    ['My Life as a Zucchini', '=3rd'],
    ['The Iron GIant', '=3rd'],
    ['Pokemon: Detective Pikachu', '5th'],
  ]);
  for (const w of recap.filter((w) => !w.noVote))
    for (const f of w.films.filter((f) => f.title)) {
      assert.strictEqual(f.winner, f.place === 1, `${w.week} ${f.title}`);
      const min = Math.min(...w.films.filter((x) => x.title).map((x) => x.votes));
      assert.strictEqual(f.last, f.votes === min, `${w.week} ${f.title}`);
    }
});

test("Week 125 keeps the sheet's Trung row with no film", () => {
  const rows = byNum.get(125).films;
  assert.deepStrictEqual(rows.map((f) => f.title), ['Michael Collins', 'Vagabond', 'Monsoon Wedding', 'Fireworks', null]);
  assert.strictEqual(rows[4].by, 'Trung');
});
