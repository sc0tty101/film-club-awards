const test = require('node:test');
const assert = require('node:assert');
const { borda, instantRunoff } = require('../lib/scoring');

test('borda gives N-1 points for first down to 0 for last', () => {
  const rows = borda([1, 2, 3], [[1, 2, 3], [1, 3, 2], [2, 1, 3]]);
  assert.deepStrictEqual(rows.map((r) => [r.id, r.points]), [[1, 5], [2, 3], [3, 1]]);
  assert.strictEqual(rows[0].firstPlaces, 2);
});

test('points tie is broken by most first-place votes', () => {
  const rows = borda(['A', 'B', 'C'], [['A', 'C', 'B'], ['B', 'A', 'C'], ['B', 'C', 'A'], ['C', 'A', 'B']]);
  // A: 2+1+0+1 = 4, B: 0+2+2+0 = 4, C: 1+0+1+2 = 4 -> firsts A1 B2 C1
  assert.strictEqual(rows[0].id, 'B');
  assert.strictEqual(rows[0].rank, 1);
});

test('a complete tie shares the rank', () => {
  const rows = borda(['A', 'B'], [['A', 'B'], ['B', 'A']]);
  assert.deepStrictEqual(rows.map((r) => r.rank), [1, 1]);
});

test('instant runoff transfers votes', () => {
  // first prefs: A 2, B 2, C 1 -> C out, its ballot goes to B -> B wins 3-2
  const ballots = [['A', 'B', 'C'], ['A', 'C', 'B'], ['B', 'A', 'C'], ['B', 'C', 'A'], ['C', 'B', 'A']];
  const r = instantRunoff(['A', 'B', 'C'], ballots);
  assert.strictEqual(r.winner, 'B');
  assert.strictEqual(r.rounds[0].eliminated, 'C');
});

test('no ballots does not crash', () => {
  assert.strictEqual(borda([1, 2], []).length, 2);
  assert.ok(instantRunoff([1, 2], []).winner !== undefined);
});
