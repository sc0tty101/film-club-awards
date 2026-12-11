// Club setup for the 2026 awards. Members can be overridden with the MEMBERS
// environment variable (comma-separated).

const MEMBERS = (process.env.MEMBERS || 'Andy,Bels,Camby,Scott,Trung')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// kind decides which suggestions the nomination box offers. Free text is
// always allowed.
//   winner: the 2026 Films of the Week
//   any:    every film nominated in 2026
//   loser:  films nominated in 2026 that did not win their week
//   week:   the 2026 theme weeks
//   pair:   pick a week, then a film that lost it: "Week 112: Loser over Winner"
//   scene:  pick a film, then describe the scene: "Film: scene"
//   cast-support: non-lead cast (leads per film are in data/cast-2026.json)
//   cast-he / cast-she / cast-all: "Actor – Film" from data/cast-2026.json
//   text:   no suggestions (scenes, side quests ...)
//   quote:  no suggestions and no poster lookup
// mode: 'vote' (nominate, lock, rank, reveal results) or 'showcase'
// (members share entries; no voting; admin reveals them all on the night).
const CATEGORIES = [
  { slug: 'palme', name: "Palm d'Or", blurb: 'Film of the Year', kind: 'winner' },
  { slug: 'fallon', name: "Fallon d'Floor", blurb: 'Worst winning film of the year', kind: 'winner' },
  { slug: 'charm-he', name: "Charm d'Or (He/Him)", blurb: 'Best acting performance', kind: 'cast-he', placeholder: 'Actor – Film' },
  { slug: 'charm-she', name: "Charm d'Or (She/Her)", blurb: 'Best acting performance', kind: 'cast-she', placeholder: 'Actor – Film' },
  { slug: 'scene-stealer', name: 'Scene Stealer', blurb: 'Best supporting performance', kind: 'cast-support', placeholder: 'Actor – Film', isNew: true },
  { slug: 'rusure', name: "R U'sure?", blurb: 'Worst nomination of the year', kind: 'any' },
  { slug: 'brock-purdy', name: 'The Brock Purdy Award', blurb: 'Most surprising film of the year', kind: 'winner' },
  { slug: 'merrence-talick', mode: 'showcase', name: 'The Merrence Talick Award', blurb: 'Best shot / cinematic sequence', kind: 'scene', placeholder: 'Describe the scene or shot' },
  { slug: 'morpheus', name: 'The Morpheus Red Pill Award', blurb: 'Film that opened your mind', kind: 'winner' },
  { slug: 'eddy-curry', mode: 'showcase', name: 'The Eddy Curry "We Chose the Wrong One" Award', blurb: 'The week we picked the wrong film', kind: 'pair' },
  { slug: 'robbed', name: 'Robbed!', blurb: 'Best film that lost its week', kind: 'any', isNew: true },
  { slug: 'side-quest', name: 'Side Quest Award', blurb: "Best film that wasn't an official nomination", kind: 'text', placeholder: 'Film' },
  { slug: 'best-week', mode: 'showcase', name: 'Best Theme Week', blurb: 'Your favourite theme week of the year', kind: 'week', placeholder: 'Pick a theme week', isNew: true },
  { slug: 'worst-week', mode: 'showcase', name: 'Worst Theme Week', blurb: 'The theme week you never want to see again', kind: 'week', placeholder: 'Pick a theme week', isNew: true },
  { slug: 'quote', mode: 'showcase', name: 'Quote of the Year', blurb: 'Best line said at (or about) film club', kind: 'quote', placeholder: '"Quote" – who', isNew: true },
];

// Non-voting awards. Values are a starting point taken from the Film Club
// sheet on 10 Dec 2026; the admin can edit them before revealing.
const MANUAL_AWARDS = [
  {
    slug: 'nominator',
    name: "Nom In'ator",
    blurb: 'Member with the most winning nominations',
    winner: 'Scott',
    detail: 'Scott 20 · Bels 12 · Andy 6 · Camby 5 · Trung 3',
  },
  {
    slug: 'sole-loser',
    name: 'Sole Loser',
    blurb: 'Most lowest-vote finishes',
    winner: 'Trung',
    detail: 'Trung 16 · Andy 14 · Scott 9 · Camby 6 · Bels 6',
    isNew: true,
  },
  {
    slug: 'miami-heat',
    name: '2010 Miami Heat Award',
    blurb: 'Most stars received on Letterboxd',
    winner: '',
    detail: '',
  },
  {
    slug: 'seven-seconds',
    name: 'Seven Seconds or Less Award',
    blurb: 'Fastest film club watch of the year',
    winner: '',
    detail: '',
  },
];

const MAX_NOMINATIONS = Number(process.env.MAX_NOMINATIONS || 3);

module.exports = { MEMBERS, CATEGORIES, MANUAL_AWARDS, MAX_NOMINATIONS };
