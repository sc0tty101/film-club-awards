'use strict';

// ------------------------------------------------------------ tiny helpers

// h('div.card', {onclick}, child, 'text') builds an element; strings become text nodes.
function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel) => document.querySelector(sel);

let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 2600);
}

async function api(method, url, body, admin) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers['x-admin-pin'] = sessionStorage.getItem('adminPin') || '';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ------------------------------------------------------------ state

let state = null;
let member = localStorage.getItem('member') || '';
// /stats and /weeks are shareable links; with no link the site opens on Stats until voting opens.
const PATH_TABS = { '/stats': 'stats', '/weeks': 'weeks' };
let tab = location.hash.slice(1) || PATH_TABS[location.pathname.replace(/\/+$/, '')] || '';
// Unsaved ranking edits, per category id, so a refresh does not undo dragging.
const drafts = new Map();
const revealedSeen = new Set(JSON.parse(sessionStorage.getItem('revealedSeen') || '[]'));

let stateKey = '';
// poll: a background refresh. It redraws only when something changed, so the
// page does not rebuild (and re-request its images) every few seconds.
async function load({ poll = false } = {}) {
  let next;
  try {
    next = await api('GET', '/api/state?member=' + encodeURIComponent(member));
  } catch (e) {
    if (!poll) toast(e.message, true);
    return;
  }
  const key = member + '|' + JSON.stringify(next);
  const metaChanged = await loadMeta();
  if (poll && key === stateKey && !metaChanged) return;
  state = next;
  stateKey = key;
  document.body.classList.toggle('voting-closed', !state.votingOpen);
  $('#nav-voting-label').textContent = state.votingOpen ? 'Awards' : 'Awards · not open yet';
  renderMemberSelect();
  renderHero();
  $('#max-noms').textContent = state.maxNominations;
  renderNominate();
  renderNominate('showcase');
  renderVote();
  if (tab === 'results') renderResults();
  if (tab === 'admin' && sessionStorage.getItem('adminPin')) renderAdmin();
}

function renderMemberSelect() {
  const sel = $('#member');
  if (sel.options.length > 1) return;
  for (const m of state.members) sel.append(h('option', { value: m }, m));
  sel.value = state.members.includes(member) ? member : '';
}

$('#member').addEventListener('change', (e) => {
  member = e.target.value;
  localStorage.setItem('member', member);
  drafts.clear();
  load();
});

function needName(container) {
  if (member) return false;
  container.replaceChildren(h('div.card', h('p.empty', 'Pick your name at the top first.')));
  return true;
}

// ------------------------------------------------------------ tabs

function showTab(name) {
  tab = name;
  document.body.dataset.tab = name;
  history.replaceState(null, '', '#' + name);
  document.querySelectorAll('.tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(b.dataset.tab === name));
  });
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + name));
  if (name === 'results') renderResults();
  if (name === 'stats') renderStats();
  if (name === 'weeks') renderWeeks();
  if (name === 'admin') renderAdmin();
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ------------------------------------------------------------ film details (TMDB)

let filmMeta = {};
let metaLoadedAt = 0;
const IMG = 'https://image.tmdb.org/t/p/';

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’'`"“”]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the /, '')
    .trim();

async function loadMeta() {
  if (Date.now() - metaLoadedAt < 60000) return false;
  metaLoadedAt = Date.now();
  try {
    const sig = (films) => JSON.stringify(Object.entries(films).map(([k, m]) => [k, m.tmdbId, m.poster]));
    const before = sig(filmMeta);
    filmMeta = (await api('GET', '/api/meta')).films || {};
    // Changed if a film was added or re-matched (a new poster).
    return sig(filmMeta) !== before;
  } catch {
    return false;
  }
}

const metaFor = (title) => filmMeta[norm(title)] || null;

// Picture and a second line for any nomination label:
//   a film -> its poster, "1995 · Terry Gilliam"
//   "Actor – Film" -> the actor's photo (else the poster), "Film (year)"
//   "Loser over Winner" -> the loser's poster
//   "Theme (Week 90)" -> the poster of that week's winner
// "Film: scene" -> Film (titles can contain colons, so known films win).
function sceneFilm(label) {
  const known = (state && state.suggestions.scene) || [];
  const hit = known
    .filter((t) => label.toLowerCase().startsWith(t.toLowerCase() + ':'))
    .sort((a, b) => b.length - a.length)[0];
  return hit || label.split(/:\s/)[0];
}

const posterOf = (m) => (m && m.poster ? IMG + 'w154' + m.poster : null);

function visualFor(label, kind) {
  const s = String(label || '').trim();
  if (kind === 'scene') {
    const film = sceneFilm(s);
    const m = metaFor(film);
    return { img: posterOf(m), sub: [m && m.year, m && m.director].filter(Boolean).join(' · ') };
  }
  const pair = s.match(/^(Week \d+):\s*(.+?)\s+over\s+(.+)$/i);
  if (pair) {
    const w = state && state.weeks.find((x) => x.week === pair[1]);
    return { img: posterOf(metaFor(pair[2])), sub: w ? w.theme : '' };
  }
  const week = s.match(/\((Week \d+)\)$/);
  if (week && state && state.weeks) {
    const w = state.weeks.find((x) => x.week === week[1]);
    const m = w && w.winners.map(metaFor).find(Boolean);
    return { img: m && m.poster ? IMG + 'w154' + m.poster : null, sub: w ? 'Won by ' + w.winners.join(' & ') : '' };
  }
  if (kind === 'quote') return { img: null, sub: '' };
  const dash = s.split(/\s[–—-]\s/);
  if (dash.length > 1) {
    const film = dash[dash.length - 1];
    const who = dash.slice(0, -1).join(' – ');
    const m = metaFor(film);
    const person = m && (m.cast || []).find((c) => norm(c.name) === norm(who));
    const photo = person && person.profile_path;
    const filmText = m && m.year ? `${film} (${m.year})` : film;
    return {
      img: photo ? IMG + 'w185' + photo : m && m.poster ? IMG + 'w154' + m.poster : null,
      round: !!photo,
      sub: person && person.character ? `${filmText} · as ${person.character}` : filmText,
    };
  }
  const over = s.split(/\s+over\s+/i);
  if (over.length === 2) {
    const m = metaFor(over[0]);
    return { img: m && m.poster ? IMG + 'w154' + m.poster : null, sub: 'instead of ' + over[1] };
  }
  const m = metaFor(s);
  if (!m) return { img: null, sub: '' };
  return {
    img: m.poster ? IMG + 'w154' + m.poster : null,
    sub: [m.year, m.director].filter(Boolean).join(' · '),
    overview: m.overview,
  };
}

function thumb(v, cls = 'thumb') {
  if (v && v.img) return h('img.' + cls + (v.round ? '.round' : ''), { src: v.img, alt: '', loading: 'lazy' });
  return h('span.' + cls + '.blank', { 'aria-hidden': 'true' });
}

function renderHero() {
  const strip = $('#hero');
  if (!state || !strip) return;
  const posters = [];
  for (const w of state.weeks) for (const t of w.winners) {
    const m = metaFor(t);
    if (m && m.poster) posters.push({ src: IMG + 'w154' + m.poster, title: t });
  }
  if (posters.length < 6) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  if (strip.childElementCount === posters.length * 2) return;
  // Two copies, so the strip can scroll forever.
  strip.replaceChildren(
    h('div.hero-track', [...posters, ...posters].map((p) => h('img', { src: p.src, alt: p.title, title: p.title, loading: 'lazy' })))
  );
}

// ------------------------------------------------------------ suggestion picker
// A searchable list under the input. Works on phones (unlike <datalist>), and
// whatever is typed can still be nominated as free text.

function combo(cat, input, submit) {
  const all = (state.suggestions[cat.kind] || []).map((label) => ({ label, key: norm(label) }));
  const list = h('ul.combo-list', { role: 'listbox' });
  list.hidden = true;
  let items = [];
  let active = -1;

  function paint() {
    const q = norm(input.value);
    const words = q.split(' ').filter(Boolean);
    items = all.filter((s) => words.every((w) => s.key.includes(w))).slice(0, 60);
    active = -1;
    const typed = input.value.trim();
    const exact = items.some((i) => i.key === q);
    const rows = items.map((it, i) => {
      const v = visualFor(it.label, cat.kind);
      return h(
        'li.combo-item',
        {
          role: 'option',
          dataset: { i },
          onmousedown: (e) => {
            e.preventDefault();
            pick(i);
          },
        },
        thumb(v, 'thumb'),
        h('span.combo-text', h('span.combo-label', it.label), v.sub ? h('span.combo-sub', v.sub) : null)
      );
    });
    if (typed && !exact)
      rows.push(
        h(
          'li.combo-free',
          {
            onmousedown: (e) => {
              e.preventDefault();
              list.hidden = true;
              submit();
            },
          },
          all.length ? `Not listed? Nominate “${typed}” as typed` : `Nominate “${typed}”`
        )
      );
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
  }
  function pick(i) {
    input.value = items[i].label;
    list.hidden = true;
    submit();
  }
  function highlight(n) {
    const lis = list.querySelectorAll('.combo-item');
    if (!lis.length) return;
    active = (n + lis.length) % lis.length;
    lis.forEach((li, i) => li.classList.toggle('active', i === active));
    lis[active].scrollIntoView({ block: 'nearest' });
  }
  if (all.length) {
    input.addEventListener('focus', paint);
    input.addEventListener('input', paint);
    input.addEventListener('blur', () => setTimeout(() => (list.hidden = true), 150));
    input.addEventListener('keydown', (e) => {
      if (list.hidden) return;
      if (e.key === 'ArrowDown') (e.preventDefault(), highlight(active + 1));
      else if (e.key === 'ArrowUp') (e.preventDefault(), highlight(active - 1));
      else if (e.key === 'Escape') list.hidden = true;
      else if (e.key === 'Enter' && active >= 0) {
        e.preventDefault();
        pick(active);
      }
    });
  }
  return h('div.combo', input, list);
}

// ------------------------------------------------------------ phase 1

// Nominate tab (voted awards) and Showcase tab share this. Showcase cards
// stay listed after submissions close, to show the entries once revealed.
// Shown in place of nominating and voting until Scott opens them.
function votingClosed(box) {
  if (state.votingOpen) return false;
  box.replaceChildren(
    h(
      'div.closed-panel',
      h('p.eyebrow', 'Not open yet'),
      h('h3', "Voting isn't open yet. ", h('span.serif', 'Scott will unlock it soon.')),
      h('p', 'Nominations, votes and the showcase open together when the awards start. In the meantime, have a look through the year in Stats.'),
      h('p', h('button.ghost', { onclick: () => showTab('stats') }, 'See the Stats'))
    )
  );
  return true;
}

function renderNominate(mode = 'vote') {
  const showcase = mode === 'showcase';
  const box = $(showcase ? '#showcase-list' : '#nominate-list');
  if (votingClosed(box)) return;
  if (needName(box)) return;
  const open = state.categories.filter((c) => (c.mode || 'vote') === mode && (showcase || c.phase === 'nominating'));
  if (!open.length) {
    box.replaceChildren(h('div.card', h('p.empty', 'No categories are taking nominations right now. Check the Vote tab.')));
    return;
  }
  // Keep whatever someone is typing when the list refreshes.
  const typing = {};
  box.querySelectorAll('input[data-cat]').forEach((i) => (typing[i.dataset.cat] = i.value));
  const focused = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.cat;

  box.replaceChildren(
    ...open.map((cat) => {
      const closed = cat.phase !== 'nominating';
      const full = closed || cat.myNominations.length >= state.maxNominations;
      const input = h('input', {
        type: 'text',
        placeholder: closed ? 'Closed' : full ? 'You have used all your nominations' : cat.placeholder || 'Film',
        disabled: full,
        maxLength: 200,
        dataset: { cat: cat.id },
      });
      input.value = typing[cat.id] || '';
      const submitNomination = async () => {
            const label = input.value.trim();
            if (!label) return;
            try {
              await api('POST', `/api/categories/${cat.id}/nominations`, { member, label });
              input.value = '';
              toast('Nominated: ' + label);
              await load();
            } catch (err) {
              toast(err.message, true);
            }
      };
      let form;
      if (cat.kind === 'pair') form = pairForm(cat, full);
      else if (cat.kind === 'scene') form = sceneForm(cat, full, typing);
      else
        form = h(
          'form.row',
          {
            onsubmit: (e) => {
              e.preventDefault();
              submitNomination();
            },
          },
          full ? input : combo(cat, input, submitNomination),
          h('button', { type: 'submit', disabled: full }, showcase ? 'Add' : 'Nominate')
        );
      const others = cat.shortlist.filter(
        (s) => !cat.myNominations.some((m) => m.label.toLowerCase() === s.toLowerCase())
      );
      const card = h(
        'div.card',
        h('h2', cat.name, cat.isNew ? h('span.badge.new', 'new') : null),
        h('p.blurb', cat.blurb),
        closed && !cat.myNominations.length ? null : closed ? h('p.empty', 'Submissions are closed.') : form,
        cat.myNominations.length
          ? [
              h('div.label', `${showcase ? 'Yours' : 'Your nominations'} (${cat.myNominations.length}/${state.maxNominations})`),
              h(
                'div.chips',
                cat.myNominations.map((n) =>
                  h(
                    'span.chip.mine',
                    thumb(visualFor(n.label, cat.kind), 'chip-thumb'),
                    n.label,
                    closed ? null : h(
                      'button',
                      {
                        title: 'Remove',
                        'aria-label': 'Remove ' + n.label,
                        onclick: async () => {
                          try {
                            await api('DELETE', `/api/nominations/${n.id}`, { member });
                            await load();
                          } catch (err) {
                            toast(err.message, true);
                          }
                        },
                      },
                      '×'
                    )
                  )
                )
              ),
            ]
          : null,
        others.length
          ? [h('div.label', 'Also on the shortlist'), h('div.chips', others.map((s) => h('span.chip', thumb(visualFor(s, cat.kind), 'chip-thumb'), s)))]
          : null,
        showcase
          ? showcaseEntries(cat)
          : h('div.meta', cat.nominatedBy.length ? 'Nominated so far: ' + cat.nominatedBy.join(', ') : 'No nominations yet')
      );
      return card;
    })
  );
  if (focused) {
    const again = box.querySelector(`input[data-cat="${focused}"]`);
    if (again) again.focus();
  }
}

function showcaseEntries(cat) {
  if (!cat.entries)
    return h(
      'div.meta',
      cat.entryCount
        ? `${cat.entryCount} shared so far by ${cat.nominatedBy.join(', ')}. Everyone's go up on awards night.`
        : 'Nothing shared yet'
    );
  if (!cat.entries.length) return h('p.empty', 'Nobody shared anything here.');
  return h(
    'div.gallery',
    cat.entries.map((e) => {
      const v = visualFor(e.label, cat.kind);
      return h(
        'div.moment',
        v.img ? h('img.moment-img' + (v.round ? '.round' : ''), { src: v.img, alt: '', loading: 'lazy' }) : null,
        h('div.moment-text', h('div.moment-label', e.label), v.sub ? h('div.sub', v.sub) : null, h('div.moment-who', '— ' + e.members.join(', ')))
      );
    })
  );
}

async function nominate(cat, label, clear) {
  try {
    await api('POST', `/api/categories/${cat.id}/nominations`, { member, label });
    if (clear) clear(); // before the refresh, which keeps whatever is still typed
    toast('Nominated: ' + label);
    await load();
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

// Eddy Curry: pick the week, then a film that lost that week.
function pairForm(cat, full) {
  const weeks = state.weeks.filter((w) => w.losers.length && w.winners.length);
  const weekSel = h(
    'select',
    { disabled: full, dataset: { cat: cat.id } },
    h('option', { value: '' }, 'Pick the week…'),
    weeks.map((w) => h('option', { value: w.week }, `${w.week}: ${w.theme} (won by ${w.winners.join(' & ')})`))
  );
  const filmSel = h('select', { disabled: true }, h('option', { value: '' }, 'Then the film that should have won…'));
  const preview = h('div.pick-preview');
  const button = h('button', { type: 'submit', disabled: true }, cat.mode === 'showcase' ? 'Add' : 'Nominate');
  const week = () => weeks.find((w) => w.week === weekSel.value);
  const paintPreview = () => {
    const w = week();
    if (!w || !filmSel.value) return preview.replaceChildren();
    const v = visualFor(`${w.week}: ${filmSel.value} over ${w.winners.join(' & ')}`, 'pair');
    preview.replaceChildren(thumb(v, 'thumb'), h('span', `${filmSel.value} should have beaten ${w.winners.join(' & ')}`));
  };
  weekSel.addEventListener('change', () => {
    const w = week();
    filmSel.replaceChildren(
      h('option', { value: '' }, w ? 'Which film should have won?' : 'Then the film that should have won…'),
      ...(w ? w.losers.map((t) => h('option', { value: t }, t)) : [])
    );
    filmSel.disabled = !w;
    button.disabled = true;
    paintPreview();
  });
  filmSel.addEventListener('change', () => {
    button.disabled = !filmSel.value;
    paintPreview();
  });
  return h(
    'form.stack',
    {
      onsubmit: (e) => {
        e.preventDefault();
        const w = week();
        if (w && filmSel.value) nominate(cat, `${w.week}: ${filmSel.value} over ${w.winners.join(' & ')}`);
      },
    },
    weekSel,
    filmSel,
    preview,
    h('div', button)
  );
}

// Merrence Talick: pick a film, then describe the scene. The nominee is "Film: scene".
function sceneForm(cat, full, typing) {
  const filmInput = h('input', { type: 'text', placeholder: full ? 'You have used all your nominations' : 'Film', disabled: full, maxLength: 120, dataset: { cat: cat.id } });
  const sceneInput = h('input', { type: 'text', placeholder: cat.placeholder || 'Describe the scene or shot', disabled: full, maxLength: 160, dataset: { cat: cat.id + '-scene' } });
  filmInput.value = typing[cat.id] || '';
  sceneInput.value = typing[cat.id + '-scene'] || '';
  const submit = async () => {
    const film = filmInput.value.trim();
    const scene = sceneInput.value.trim();
    if (!film) return filmInput.focus();
    if (!scene) return sceneInput.focus();
    await nominate(cat, `${film}: ${scene}`, () => {
      filmInput.value = '';
      sceneInput.value = '';
    });
  };
  // Picking a film from the list moves on to the scene box instead of submitting.
  const picker = full ? filmInput : combo(cat, filmInput, () => sceneInput.focus());
  return h(
    'form.stack',
    {
      onsubmit: (e) => {
        e.preventDefault();
        submit();
      },
    },
    picker,
    sceneInput,
    h('div', h('button', { type: 'submit', disabled: full }, cat.mode === 'showcase' ? 'Add' : 'Nominate'))
  );
}

// ------------------------------------------------------------ phase 2

// Stable shuffle per member and category, so nobody starts with the same order
// and the first-listed nominee gets no advantage.
function seededShuffle(items, seedText) {
  let seed = 0;
  for (const ch of seedText) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function currentOrder(cat) {
  const ids = cat.nominees.map((n) => n.id);
  if (drafts.has(cat.id)) {
    const d = drafts.get(cat.id).filter((id) => ids.includes(id));
    return d.concat(ids.filter((id) => !d.includes(id)));
  }
  if (cat.myBallot) {
    const b = cat.myBallot.filter((id) => ids.includes(id));
    return b.concat(ids.filter((id) => !b.includes(id)));
  }
  return seededShuffle(ids, member + ':' + cat.id);
}

function ballotComplete(cat) {
  if (!cat.myBallot) return false;
  const ids = new Set(cat.nominees.map((n) => n.id));
  return cat.myBallot.length === ids.size && cat.myBallot.every((id) => ids.has(id));
}

function renderVote() {
  const box = $('#vote-list');
  if (votingClosed(box)) return;
  if (needName(box)) return;
  const cats = state.categories.filter((c) => (c.mode || 'vote') === 'vote' && (c.phase === 'voting' || c.phase === 'closed'));
  if (!cats.length) {
    box.replaceChildren(h('div.card', h('p.empty', 'Nothing to vote on yet. Scott opens voting once nominations in a category are locked.')));
    return;
  }
  box.replaceChildren(...cats.map(voteCard));
}

function voteCard(cat) {
  const labels = new Map(cat.nominees.map((n) => [n.id, n.label]));
  const n = cat.nominees.length;
  const header = [
    h('h2', cat.name, cat.isNew ? h('span.badge.new', 'new') : null, ballotComplete(cat) ? h('span.badge.done', 'voted') : null),
    h('p.blurb', cat.blurb),
  ];
  if (cat.phase === 'closed') {
    return h('div.card', header, h('p.empty', 'Voting has closed for this category.'),
      h('div.meta', 'Voted: ' + (cat.votedBy.join(', ') || 'nobody')));
  }
  const order = currentOrder(cat);
  const list = h('ol.rank-list');
  const status = h('span');
  const dirty = () => drafts.has(cat.id);

  function paint() {
    const ord = currentOrder(cat);
    list.replaceChildren(
      ...ord.map((id, i) =>
        h(
          'li.rank-item',
          { draggable: true, dataset: { id } },
          h('span.pos', String(i + 1)),
          thumb(visualFor(labels.get(id), cat.kind), 'thumb'),
          (() => {
            const v = visualFor(labels.get(id), cat.kind);
            return h('span.name', h('span', labels.get(id)), v.sub ? h('span.sub', v.sub) : null);
          })(),
          h('span.pts', `${n - 1 - i} pt${n - 1 - i === 1 ? '' : 's'}`),
          h(
            'span.arrows',
            h('button', { type: 'button', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(i, i - 1) }, '↑'),
            h('button', { type: 'button', 'aria-label': 'Move down', disabled: i === ord.length - 1, onclick: () => move(i, i + 1) }, '↓')
          )
        )
      )
    );
    if (dirty()) {
      status.className = 'status-warn';
      status.textContent = 'Not saved yet';
    } else if (ballotComplete(cat)) {
      status.className = 'status-ok';
      status.textContent = 'Your ranking is saved ✓';
    } else if (cat.myBallot) {
      status.className = 'status-warn';
      status.textContent = 'The shortlist changed: check your order and save again';
    } else {
      status.className = 'status-warn';
      status.textContent = "You haven't voted yet. The order above is random.";
    }
  }
  function move(from, to) {
    const ord = currentOrder(cat);
    const [x] = ord.splice(from, 1);
    ord.splice(to, 0, x);
    drafts.set(cat.id, ord);
    paint();
  }

  // Drag and drop (desktop). Arrows cover touch screens.
  let dragId = null;
  list.addEventListener('dragstart', (e) => {
    const li = e.target.closest('.rank-item');
    if (!li) return;
    dragId = Number(li.dataset.id);
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  list.addEventListener('dragend', () => {
    dragId = null;
    paint();
  });
  list.addEventListener('dragover', (e) => {
    if (dragId === null) return;
    e.preventDefault();
    const over = e.target.closest('.rank-item');
    if (!over || Number(over.dataset.id) === dragId) return;
    const ord = currentOrder(cat);
    const from = ord.indexOf(dragId);
    const to = ord.indexOf(Number(over.dataset.id));
    ord.splice(from, 1);
    ord.splice(to, 0, dragId);
    drafts.set(cat.id, ord);
    // Move the node only; full repaint happens on dragend.
    const node = list.querySelector(`[data-id="${dragId}"]`);
    if (from < to) over.after(node);
    else over.before(node);
  });

  paint();
  return h(
    'div.card',
    header,
    list,
    h(
      'div.vote-actions',
      h(
        'button',
        {
          onclick: async () => {
            try {
              await api('PUT', `/api/categories/${cat.id}/ballot`, { member, ranking: currentOrder(cat) });
              drafts.delete(cat.id);
              toast('Ranking saved for ' + cat.name);
              await load();
            } catch (err) {
              toast(err.message, true);
            }
          },
        },
        cat.myBallot ? 'Update my ranking' : 'Save my ranking'
      ),
      status
    ),
    h('div.meta', 'Voted so far: ' + (cat.votedBy.join(', ') || 'nobody yet'))
  );
}

// ------------------------------------------------------------ results

const MEDALS = ['1st', '2nd', '3rd'];

function podiumView(r, key) {
  return h(
    'div.podium',
    r.podium.map((p, i) => {
      const fresh = key && !revealedSeen.has(key + ':' + i);
      if (key) revealedSeen.add(key + ':' + i);
      return h(
        'div.place.p' + (i + 1) + (fresh ? '.reveal-in' : ''),
        h('span.medal', MEDALS[i]),
        thumb(visualFor(p.label, r.kind), i === 0 ? 'poster-lg' : 'poster'),
        h(
          'span.name',
          h('span', p.label, p.rank !== i + 1 ? ' (tie)' : ''),
          (() => {
            const v = visualFor(p.label, r.kind);
            return v.sub ? h('span.sub', v.sub) : null;
          })(),
          h('span.score', `${p.points} pts · ${p.firstPlaces} first-place vote${p.firstPlaces === 1 ? '' : 's'}`)
        )
      );
    })
  );
}

function fullTable(r) {
  if (!r.table) return null;
  return h(
    'details',
    h('summary', `Full results (${r.ballots} ballot${r.ballots === 1 ? '' : 's'})`),
    h(
      'table',
      h('thead', h('tr', h('th', '#'), h('th', 'Nominee'), h('th.num', 'Points'), h('th.num', '#1 votes'))),
      h(
        'tbody',
        r.table.map((row) =>
          h('tr', h('td', String(row.rank)), h('td', row.label), h('td.num', String(row.points)), h('td.num', String(row.firstPlaces)))
        )
      )
    ),
    r.irv
      ? h(
          'p.irv',
          r.irv.agrees
            ? `Instant-runoff agrees: ${r.irv.winner} wins that way too.`
            : `Under instant-runoff, ${r.irv.winner} would have won instead.`
        )
      : null
  );
}

async function renderResults() {
  const box = $('#results-list');
  await loadMeta();
  let data;
  try {
    data = await api('GET', '/api/results');
  } catch (e) {
    toast(e.message, true);
    return;
  }
  const cards = data.categories.map((r) =>
    h('div.card', h('h2', r.name), h('p.blurb', r.blurb), podiumView(r, 'c' + r.id), fullTable(r))
  );
  const awards = (state ? state.awards : []).filter((a) => a.revealed);
  if (awards.length) {
    cards.push(h('h2.section-title', 'Non-voting awards'));
    for (const a of awards)
      cards.push(
        h(
          'div.card.manual',
          h('h2', a.name, a.isNew ? h('span.badge.new', 'new') : null),
          h('p.blurb', a.blurb),
          h('div.place.p1', h('span.medal', 'Winner'), h('span.name', h('span', a.winner || '—'))),
          a.detail ? h('div.meta', a.detail) : null
        )
      );
  }
  sessionStorage.setItem('revealedSeen', JSON.stringify([...revealedSeen]));
  box.replaceChildren(
    ...(cards.length
      ? cards
      : [h('div.card', h('p.empty', 'No results revealed yet. They appear here on awards night.'))])
  );
}

// ------------------------------------------------------------ stats

const pct = (x) => `${Math.round(x * 100)}%`;

function tile(value, label, opts = {}) {
  return h(
    'div.tile',
    opts.img ? h('img.tile-img' + (opts.round ? '.round' : ''), { src: opts.img, alt: '', loading: 'lazy' }) : null,
    h('div', h('div.tile-value', String(value)), h('div.tile-label', label), opts.sub ? h('div.sub', opts.sub) : null)
  );
}

// Ranked horizontal bars, one hue; the leader is emphasised and the rest recede.
// Films behind a stats row: poster, title, year and whether it won its week.
const winnerTitles = () => new Set(((state && state.weeks) || []).flatMap((w) => w.winners.map(norm)));
function filmList(titles) {
  const won = winnerTitles();
  return h(
    'ul.film-list',
    titles.map((raw) => {
      // Award entries read "Film (Award)": look the film up without the award.
      const tag = raw.match(/^(.*) \(([^()]*)\)$/);
      const m = metaFor(raw) || (tag && metaFor(tag[1]));
      const title = m || !tag ? raw : tag[1];
      const note = tag && metaFor(tag[1]) ? tag[2] : null;
      const name = tag && metaFor(tag[1]) ? tag[1] : raw;
      return h(
        'li',
        m && m.poster ? h('img.fl-poster', { src: IMG + 'w92' + m.poster, alt: '', loading: 'lazy' }) : h('span.fl-poster.blank', { 'aria-hidden': 'true' }),
        h(
          'span.fl-text',
          h('span.fl-title', name),
          h(
            'span.sub',
            [m && m.year ? String(m.year) : null, m && m.director ? m.director : null, note].filter(Boolean).join(' · ')
          )
        ),
        won.has(norm(name)) ? h('span.fl-won', 'Won') : null,
        m && m.tmdbId
          ? h('a.fl-link', { href: `https://www.themoviedb.org/movie/${m.tmdbId}`, target: '_blank', rel: 'noopener', 'aria-label': `${name} on TMDB` }, '↗')
          : null
      );
    })
  );
}

// Make a row open a list of its films underneath. Several rows can be open at once.
function expandable(row, films) {
  if (!films || !films.length) return row;
  const id = 'fl-' + Math.random().toString(36).slice(2, 9);
  const panel = h('div.fl-panel', { id, hidden: true });
  row.classList.add('can-open');
  row.setAttribute('role', 'button');
  row.setAttribute('tabindex', '0');
  row.setAttribute('aria-expanded', 'false');
  row.setAttribute('aria-controls', id);
  row.append(h('span.chev', { 'aria-hidden': 'true' }));
  const toggle = () => {
    const open = row.getAttribute('aria-expanded') !== 'true';
    if (open && !panel.firstChild) panel.append(filmList(films));
    row.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
  };
  row.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    toggle();
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });
  return h('div.bar-item', row, panel);
}

function bars(rows, { format = String, sub, img, max, films, wrap } = {}) {
  if (!rows || !rows.length) return h('p.empty', 'Nothing yet.');
  const top = max || Math.max(...rows.map((r) => r.value), 1);
  const filmsOf = films || ((r) => r.films || (r.a && r.a.films) || (r.o && r.o.films) || null);
  return h(
    'div.bars' + (wrap ? '.wrap' : ''),
    rows.map((r, i) => {
      const row = h(
        'div.bar-row' + (i === 0 && (rows.length === 1 || r.value > rows[1].value) ? '.lead' : ''),
        { title: `${r.label}: ${format(r.value)}${sub && sub(r) ? ' · ' + sub(r) : ''}` },
        img && img(r) ? h('img.bar-img' + (img(r).round ? '.round' : ''), { src: img(r).src, alt: '', loading: 'lazy' }) : null,
        h('div.bar-name', h('span', r.label), sub && sub(r) ? h('span.sub', sub(r)) : null),
        h('div.bar-track', h('div.bar-fill', { style: `width:${Math.max(2, (r.value / top) * 100)}%` })),
        h('div.bar-value', format(r.value))
      );
      return expandable(row, filmsOf(r));
    })
  );
}

const money = (n) => (n >= 1e9 ? `$${(n / 1e9).toFixed(1)}b` : n >= 1e6 ? `$${Math.round(n / 1e6)}m` : `$${Math.round(n / 1e3)}k`);
const listFilms = (films, n = 3) => films.slice(0, n).join(', ') + (films.length > n ? ` +${films.length - n}` : '');

// Decades as columns, oldest on the left, gaps left in.
function timeline(decades) {
  const top = Math.max(...decades.map((d) => d.value), 1);
  return h(
    'div.timeline',
    { role: 'table', 'aria-label': 'Films of the Week by decade' },
    decades.map((d, i) =>
      h(
        'div.tl-col' + (d.value === top ? '.lead' : ''),
        { role: 'row', title: d.value ? `${d.decade}s: ${d.value} film${d.value === 1 ? '' : 's'}: ${d.films.join(', ')}` : `${d.decade}s: none` },
        h('span.tl-value', { role: 'cell' }, d.value ? String(d.value) : ''),
        h('span.tl-bar', { style: `height:${(d.value / top) * 100}%;animation-delay:${i * 40}ms` }),
        h('span.tl-label', { role: 'cell' }, d.label)
      )
    )
  );
}

// Everything built on the stored TMDB details.
// A small tag under a section title saying which films it covers.
function scoped(text, el) {
  const h2 = el.querySelector('h2');
  if (h2) h2.append(h('span.scope', text));
  return el;
}

// Stacked decade columns: every nominated film, with the winners in the accent colour.
function stackedTimeline(decades) {
  const top = Math.max(...decades.map((d) => d.value), 1);
  return h(
    'div',
    h(
      'div.timeline.stacked',
      { role: 'table', 'aria-label': 'Nominated films by decade' },
      decades.map((d) =>
        h(
          'div.tl-col',
          { role: 'row', title: `${d.decade}s: ${d.value} nominated, ${d.won} won` },
          h('span.tl-value', { role: 'cell' }, d.value ? `${d.won}/${d.value}` : ''),
          h('span.tl-bar.rest', { style: `height:${((d.value - d.won) / top) * 100}%` }),
          h('span.tl-bar.won', { style: `height:${(d.won / top) * 100}%` }),
          h('span.tl-label', { role: 'cell' }, d.label)
        )
      )
    ),
    h('div.legend', h('span.key.won', 'Won the week'), h('span.key.rest', 'Nominated, lost'))
  );
}

function filmSections(f, out) {
  if (!f || !f.enriched) return;
  const n = f.films;
  const N = f.nominated;
  const ALL = `All ${N.titles} nominated films`;
  const WEEK = `Films of the Week only (${n})`;
  const start = out.length;
  const v = f.versus;
  if (v) {
    const fmt = {
      rating: (x) => (x == null ? '—' : x.toFixed(2)),
      year: (x) => (x == null ? '—' : String(x)),
      runtime: (x) => (x == null ? '—' : `${x} min`),
      medianBudget: (x) => (x == null ? '—' : money(x)),
      nonEnglish: (x) => (x == null ? '—' : pct(x)),
      popularity: (x) => (x == null ? '—' : Math.round(x).toLocaleString()),
      topGenre: (x) => x || '—',
    };
    const rows = [
      ['TMDB rating', 'rating'],
      ['Average release year', 'year'],
      ['Average length', 'runtime'],
      ['Median budget', 'medianBudget'],
      ['Not in English', 'nonEnglish'],
      ['TMDB votes (how well known)', 'popularity'],
      ['Most common genre', 'topGenre'],
    ];
    const older = v.winners.year && v.rest.year ? v.winners.year - v.rest.year : 0;
    out.push(
      scoped(
        `${ALL} · ${N.contested} nominations in weeks with a vote`,
        section(
          'Winners vs the rest',
          `What wins the week? Our winners average ${v.winners.rating.toFixed(1)} on TMDB against ${v.rest.rating.toFixed(1)} for the films that lost` +
            (older ? `, and they're ${Math.abs(older)} year${Math.abs(older) === 1 ? '' : 's'} ${older < 0 ? 'older' : 'newer'} on average.` : '.'),
          h(
            'table.versus',
            h('thead', h('tr', h('th', ''), h('th', `Won (${v.winners.films})`), h('th', `Lost (${v.rest.films})`))),
            h('tbody', rows.map(([label, k]) => h('tr', h('th', label), h('td', fmt[k](v.winners[k])), h('td', fmt[k](v.rest[k])))))
          ),
          f.decadesAll.length ? h('div', h('div.label.gap', `Every nominated film by decade (won/nominated)`), stackedTimeline(f.decadesAll)) : null
        )
      )
    );
  }
  if (f.nomActors.length || f.nomDirectors.length)
    out.push(
      scoped(
        ALL,
        section(
          'The usual suspects',
          f.nomActors[0]
            ? `${f.nomActors[0].label} turned up in ${f.nomActors[0].value} of the films we nominated, and ${f.nomActors[0].won} of them won the week.`
            : null,
          f.nomActors.length
            ? h(
                'div',
                h('div.label', 'Actors (top 10 billed) in the most nominated films'),
                bars(f.nomActors, {
                  sub: (r) => `won ${r.won} of ${r.value} · ${listFilms(r.films, 2)}`,
                  img: (r) => (r.photo ? { src: IMG + 'w92' + r.photo, round: true } : null),
                })
              )
            : null,
          f.nomDirectors.length
            ? h('div', h('div.label.gap', 'Directors with more than one nominated film'), bars(f.nomDirectors, { sub: (r) => `won ${r.won} of ${r.value} · ${listFilms(r.films, 2)}` }))
            : null
        )
      )
    );
  if (f.genreMix.length) {
    const g = f.genreMix[0];
    const odds = f.genreOdds;
    out.push(
      section(
        'Genre',
        `${g.label} led the way: ${g.value} of our ${n} Films of the Week.` +
          (odds.length > 1 ? ` When it came to the vote, ${odds[0].label} won ${pct(odds[0].rate)} of the time and ${odds[odds.length - 1].label} only ${pct(odds[odds.length - 1].rate)}.` : ''),
        h('div.label', `What we watched · ${WEEK}`),
        bars(f.genreMix.slice(0, 10).map((x) => ({ ...x })), { sub: (r) => listFilms(r.films) }),
        odds.length
          ? h(
              'div',
              h('div.label.gap', `Win rate when it was up for the week · ${ALL}`),
              bars(odds.map((o) => ({ label: o.label, value: o.rate, o })), { format: pct, max: 1, sub: (r) => `won ${r.o.won} of ${r.o.nominated}` })
            )
          : null
      )
    );
  }
  const c = f.critics;
  if (c)
    out.push(
      section(
        'Critics vs club',
        `The week went to TMDB's highest-rated film only ${c.agreed} times in ${c.weeks}. We march to our own beat.`,
        h(
          'div.tiles',
          tile(c.avgWinner.toFixed(2), 'average TMDB rating of the films we picked'),
          tile(c.avgLoser.toFixed(2), 'average for the films we passed on'),
          ...c.upsets.map((u) =>
            tile(`−${u.gap.toFixed(1)}`, `Upset: ${u.winner} (${u.winnerRating.toFixed(1)}) beat ${u.loser} (${u.loserRating.toFixed(1)})`, { sub: `${u.week} · ${u.theme}`, img: posterImg(u.winner) })
          )
        )
      )
    );
  const m = f.money;
  if (m && m.known)
    out.push(
      section(
        'Follow the money',
        `Our Films of the Week cost about ${money(m.totalBudget)} to make and took ${money(m.totalRevenue)} at the box office.` +
          (m.comparable ? ` ${m.flops} of ${m.comparable} never made their budget back.` : ''),
        h(
          'div.tiles',
          m.biggestBudget ? tile(money(m.biggestBudget.budget), `Biggest budget: ${m.biggestBudget.title}`, { img: posterImg(m.biggestBudget.title) }) : null,
          m.smallestBudget ? tile(money(m.smallestBudget.budget), `Smallest budget: ${m.smallestBudget.title}`, { img: posterImg(m.smallestBudget.title) }) : null,
          m.biggestGross ? tile(money(m.biggestGross.revenue), `Biggest box office: ${m.biggestGross.title}`, { img: posterImg(m.biggestGross.title) }) : null,
          m.bestReturn ? tile(`×${m.bestReturn.multiple}`, `Best return: ${m.bestReturn.title}`, { sub: `${money(m.bestReturn.budget)} in, ${money(m.bestReturn.revenue)} back`, img: posterImg(m.bestReturn.title) }) : null
        ),
        h('p.meta', `Budgets are known for ${m.known} of ${n} films.`)
      )
    );
  if (f.countries.length)
    out.push(
      section(
        'Around the world',
        `${f.nonEnglish} of ${n} weren't in English. We covered ${f.languageCount} languages and ${f.countryCount} countries.`,
        h('div.label', `Countries · ${WEEK}`),
        bars(f.countries, { sub: (r) => listFilms(r.films) }),
        f.nomCountries.length ? h('div', h('div.label.gap', `Countries · ${ALL}`), bars(f.nomCountries, { sub: (r) => listFilms(r.films) })) : null,
        h('div.label.gap', `Original language · ${WEEK}`),
        bars(f.languages)
      )
    );
  if (f.studios.length)
    out.push(
      section(
        'Studios',
        `${f.studios[0].label} had a hand in ${f.studios[0].value} Films of the Week.`,
        h('div.label', `Films of the Week · ${WEEK}`),
        bars(f.studios, { sub: (r) => listFilms(r.films) }),
        f.nomStudios.length ? h('div', h('div.label.gap', `Most nominated · ${ALL}`), bars(f.nomStudios, { sub: (r) => `won ${r.won} of ${r.value} · ${listFilms(r.films, 2)}` })) : null,
        f.studioOdds.length
          ? h('div', h('div.label.gap', `Win rate when up for the week (3+ nominations) · ${ALL}`), bars(f.studioOdds.map((o) => ({ label: o.label, value: o.rate, o })), { format: pct, max: 1, sub: (r) => `won ${r.o.won} of ${r.o.nominated}` }))
          : null
      )
    );
  const crewJobs = [
    ['Writer', 'Writers'],
    ['Composer', 'Composers'],
    ['Cinematographer', 'Cinematographers'],
    ['Editor', 'Editors'],
  ].filter(([job]) => f.crew[job] && f.crew[job].length);
  if (crewJobs.length)
    out.push(
      section(
        'Behind the camera',
        'The writers, composers and camera crew we kept coming back to.',
        ...crewJobs.map(([job, title], i) => h('div', h('div.label' + (i ? '.gap' : ''), title), bars(f.crew[job], { sub: (r) => listFilms(r.films) })))
      )
    );
  if (f.franchises.length || f.keywords.length)
    out.push(
      section(
        'Franchises and themes',
        f.franchises.length ? `${f.franchises.length} franchise${f.franchises.length === 1 ? '' : 's'} came up in the weekly nominations.` : 'What our films were about, by TMDB keyword.',
        f.franchises.length
          ? h('div', h('div.label', 'Franchises (all nominations)'), bars(f.franchises))
          : null,
        f.keywords.length
          ? h('div', h('div.label.gap', 'Keywords across the Films of the Week'), bars(f.keywords))
          : null,
        f.certs.length ? h('div', h('div.label.gap', 'Age ratings'), bars(f.certs)) : null
      )
    );
  const P = f.profiles;
  if (P && P.people.length) {
    const pc = (x) => `${Math.round(x * 100)}%`;
    const idx = (x) => `${(x / 100).toFixed(1)}×`;
    const memberCard = (p) =>
      h(
        'details.profile',
        h(
          'summary',
          h('span.profile-name', p.name),
          h('span.profile-lean', p.leans[0] ? `${p.leans[0].label} ${idx(p.leans[0].index)}` : p.genres[0] ? p.genres[0].label : ''),
          h('span.profile-meta', `${p.picks} picks · won ${p.wins} of ${p.contested}`)
        ),
        h('ul.insights', p.insights.map((t) => h('li', t))),
        h(
          'dl.profile-facts',
          h('div', h('dt', 'Avg year'), h('dd', p.avgYear ? String(p.avgYear) : '—')),
          h('div', h('dt', 'Avg TMDB'), h('dd', p.avgRating ? p.avgRating.toFixed(2) : '—')),
          h('div', h('dt', 'Avg length'), h('dd', p.avgRuntime ? `${p.avgRuntime} min` : '—')),
          h('div', h('dt', 'Median budget'), h('dd', p.medianBudget ? money(p.medianBudget) : '—')),
          h('div', h('dt', 'Typical TMDB votes'), h('dd', p.medianVotes ? Math.round(p.medianVotes).toLocaleString() : '—')),
          h('div', h('dt', 'Not in English'), h('dd', pc(p.nonEnglish)))
        ),
        p.flavours.length
          ? h(
              'div',
              h('div.label.gap', 'What sits behind each leaning'),
              bars(
                p.flavours.map((x) => ({ label: x.genre, value: x.index / 100, films: x.films, x })),
                {
                  format: (v) => `${v.toFixed(1)}×`,
                  sub: (r) =>
                    [r.x.decade, r.x.country, r.x.pairedWith && `+ ${r.x.pairedWith}`, r.x.director, r.x.keyword, r.x.rating && `TMDB ${r.x.rating}`, r.x.runtime && `${r.x.runtime} min`]
                      .filter(Boolean)
                      .join(' · '),
                }
              )
            )
          : null,
        h('div.label.gap', 'Genre mix: share of their picks (vs the club)'),
        bars(
          p.genres.slice(0, 10).map((g) => ({ label: g.label, value: g.share, films: g.films, g })),
          { format: pc, max: Math.max(...p.genres.map((g) => g.share)), sub: (r) => `${r.g.value} picks · club ${pc(r.g.club)} · ${idx(r.g.index)}` }
        ),
        p.hitByGenre.length
          ? h('div', h('div.label.gap', 'Hit rate by genre (contested weeks, 3+ picks)'), bars(p.hitByGenre, { format: pc, max: 1, sub: (r) => `won ${r.won} of ${r.contested}` }))
          : null,
        p.directors.length ? h('div', h('div.label.gap', 'Directors they return to'), bars(p.directors)) : null,
        h('div.label.gap', 'Decades'),
        bars(p.decades),
        h('div.label.gap', 'Countries'),
        bars(p.countries),
        p.studios.length ? h('div', h('div.label.gap', 'Studios'), bars(p.studios)) : null
      );
    out.push(
      section(
        'Taste profiles',
        `Tap a member for the full picture: what they over-index on, what's behind it, and how often it wins. Club average: ${P.club.avgYear}, TMDB ${P.club.avgRating.toFixed(1)}.`,
        h('div.profiles', P.people.map(memberCard))
      )
    );
    if (P.standouts.length)
      out.push(
        section(
          'Standouts',
          'Who takes each title, from everyone\'s weekly picks.',
          h(
            'div.standouts',
            P.standouts.map((x) =>
              expandable(h('div.standout', h('span.st-title', x.title), h('span.st-name', x.name), h('span.st-why', x.why)), x.films)
            )
          )
        )
      );
    if (P.pairs.length) {
      const twins = P.pairs[0];
      const apart = P.pairs[P.pairs.length - 1];
      out.push(
        section(
          'Taste twins',
          `${twins.a} and ${twins.b} are the closest match (${twins.similarity}% alike). ${apart.a} and ${apart.b} are furthest apart (${apart.similarity}%).`,
          bars(
            P.pairs.map((x) => ({ label: `${x.a} & ${x.b}`, value: x.similarity / 100, films: x.shared, x })),
            {
              format: pc,
              max: 1,
              wrap: true,
              sub: (r) =>
                [
                  r.x.shared.length ? `${r.x.shared.length} film${r.x.shared.length === 1 ? '' : 's'} both nominated` : 'no films in common',
                  r.x.together && `both like ${r.x.together}`,
                  r.x.split && `split on ${r.x.split.genre} (${r.x.split.more} more)`,
                ]
                  .filter(Boolean)
                  .join(' · '),
            }
          ),
          h('p.meta', 'Alike compares how each member strays from the club average on genre, decade, country, language and director. 50% is unrelated, higher means they stray the same way.')
        )
      );
    }
  }
  if (f.habits && f.habits.length) {
    const star = f.habits.flatMap((m) => m.habits.map((x) => ({ ...x, name: m.name }))).sort((a, b) => b.score - a.score)[0];
    out.push(
      section(
        'Creatures of habit',
        star ? `${star.name}: ${star.line.charAt(0).toLowerCase() + star.line.slice(1)}.` : null,
        h(
          'div.habits',
          f.habits.map((m) =>
            h(
              'div.habit-row',
              h('div.habit-name', m.name, h('span.sub', `${m.picks} picks`)),
              h('div.habit-lines', m.habits.map((x) => expandable(h('div.habit-line', x.line), x.films)))
            )
          )
        ),
        h(
          'p.meta',
          'Patterns each member leans on much more than the rest of the club, from the weekly nominations' +
            (f.habitsIncludeAwards ? ' and the awards nominations.' : '. Award nominations join in once Scott reveals who nominated what.')
        )
      )
    );
  }
  if (f.awardStudios.length)
    out.push(
      section(
        'Award winners, traced back',
        'The studios and genres behind the films that have won an award so far.',
        h('div.label', 'Studios'),
        bars(f.awardStudios, { format: (v) => `${v} award${v === 1 ? '' : 's'}`, sub: (r) => listFilms(r.films, 2) }),
        f.awardGenres.length ? h('div', h('div.label.gap', 'Genres'), bars(f.awardGenres, { format: (v) => `${v} award${v === 1 ? '' : 's'}` })) : null
      )
    );
  // Say which films each section covers.
  const scopes = {
    'Critics vs club': `${ALL} · weeks with a vote`,
    'Follow the money': WEEK,
    'Behind the camera': WEEK,
    'Franchises and themes': `Franchises: ${ALL} · keywords and ratings: ${WEEK}`,
    'Taste profiles': `Each member's weekly nominations · ${ALL}`,
    Standouts: `Each member's weekly nominations · ${ALL}`,
    'Taste twins': `Each member's weekly nominations · ${ALL}`,
    'Creatures of habit': `Each member's weekly nominations · ${ALL}`,
    'Award winners, traced back': 'Winners of the revealed awards',
  };
  for (const el of out.slice(start)) {
    const t = el.querySelector && el.querySelector('h2');
    if (t && !el.querySelector('.scope') && scopes[t.textContent]) scoped(scopes[t.textContent], el);
  }
}

function section(title, headline, ...body) {
  return h('div.card.stat-card', h('h2', title), headline ? h('p.headline', headline) : null, ...body);
}

const posterImg = (title) => {
  const m = metaFor(title);
  return m && m.poster ? IMG + 'w154' + m.poster : null;
};

async function renderStats() {
  const box = $('#stats-list');
  let s;
  try {
    await loadMeta();
    s = await api('GET', '/api/stats');
  } catch (e) {
    toast(e.message, true);
    return;
  }
  const out = [];
  const c = s.club;
  const w = s.watched;

  // 1. The year at a glance
  out.push(
    h(
      'div.tiles',
      tile(c.filmsWatched, 'Films of the Week'),
      tile(c.votedWeeks, 'weeks we voted on'),
      tile(c.nominations, 'weekly nominations', { sub: `${c.uniqueNominated} different films` }),
      w && w.totalMinutes ? tile(Math.round(w.totalMinutes / 60), 'hours of film', { sub: `about ${Math.round(w.totalMinutes / 60 / 24)} days straight` }) : null
    )
  );

  // 2. Weekly nominations
  const members = [...c.members].sort((a, b) => b.wins - a.wins);
  const leader = members[0];
  out.push(
    section(
      'Who won the week',
      leader ? `${leader.name}'s picks won ${leader.wins} weeks from ${leader.nominations} nominations, a ${pct(leader.winRate)} strike rate.` : null,
      bars(members.map((m) => ({ label: m.name, value: m.wins, m, films: m.wonFilms })), { sub: (r) => `${pct(r.m.winRate)} of ${r.m.nominations}` })
    )
  );
  const losers = [...c.members].sort((a, b) => b.lastPlaces - a.lastPlaces);
  out.push(
    section(
      'The Sole Loser race',
      losers[0] ? `${losers[0].name} finished last (or joint last) ${losers[0].lastPlaces} times. Someone has to.` : null,
      bars(losers.map((m) => ({ label: m.name, value: m.lastPlaces, films: m.lostFilms })))
    )
  );
  const bigWeeks = [];
  if (c.closest)
    bigWeeks.push(tile(`${c.closest.margin} vote${c.closest.margin === 1 ? '' : 's'}`, `Closest week: ${c.closest.winner} edged ${c.closest.runnerUp}`, { sub: `${c.closest.week} · ${c.closest.theme}`, img: posterImg(c.closest.winner) }));
  if (c.landslide)
    bigWeeks.push(tile(`+${c.landslide.margin}`, `Biggest landslide: ${c.landslide.winner} over ${c.landslide.runnerUp}`, { sub: `${c.landslide.week} · ${c.landslide.theme}`, img: posterImg(c.landslide.winner) }));
  if (c.bestVoted)
    bigWeeks.push(tile(c.bestVoted.votes, `Most votes for one film: ${c.bestVoted.title}`, { sub: `${c.bestVoted.week}${c.bestVoted.by ? ' · nominated by ' + c.bestVoted.by : ''}`, img: posterImg(c.bestVoted.title) }));
  if (bigWeeks.length)
    out.push(section('Big weeks', c.ties.length ? `${c.ties.length} week${c.ties.length === 1 ? '' : 's'} ended in a tie at the top (${c.ties.join(', ')}).` : null, h('div.tiles', bigWeeks)));
  if (c.repeat.length)
    out.push(
      section(
        'They kept coming back',
        'Films nominated more than once in 2026.',
        h('div.chips', c.repeat.map((r) => h('span.chip', thumb({ img: posterImg(r.label) }, 'chip-thumb'), `${r.label} ×${r.value}`, h('span.sub', r.won ? ' · won' : ' · never won'))))
      )
    );

  // 3. What we watched (TMDB)
  if (w) {
    out.push(
      section(
        'What we watched',
        w.medianYear ? `The typical Film of the Week came out around ${w.medianYear}. The oldest was ${w.oldest.title} (${w.oldest.year}).` : null,
        s.films && s.films.decades.length
          ? timeline(s.films.decades)
          : bars(w.decades, { format: (v) => `${v} film${v === 1 ? '' : 's'}`, max: Math.max(...w.decades.map((d) => d.value)) }),
        s.films && s.films.age
          ? h('p.meta', `On average a Film of the Week was ${s.films.age.average} years old when we watched it. ${s.films.age.pre1990} came out before 1990.`)
          : null,
        h(
          'div.tiles',
          w.longest ? tile(`${w.longest.runtime} min`, `Longest: ${w.longest.title}`, { img: posterImg(w.longest.title) }) : null,
          w.shortest ? tile(`${w.shortest.runtime} min`, `Shortest: ${w.shortest.title}`, { img: posterImg(w.shortest.title) }) : null,
          w.highestRated ? tile(w.highestRated.rating.toFixed(1), `TMDB's favourite: ${w.highestRated.title}`, { img: posterImg(w.highestRated.title) }) : null,
          w.lowestRated ? tile(w.lowestRated.rating.toFixed(1), `TMDB's least favourite: ${w.lowestRated.title}`, { img: posterImg(w.lowestRated.title) }) : null
        ),
        w.matched < w.of ? h('p.meta', `Based on the ${w.matched} of ${w.of} films matched on TMDB.`) : null
      )
    );
    filmSections(s.films, out);
    if (w.actors.length)
      out.push(
        section(
          'Actors we saw the most',
          `${w.actors[0].name} turned up in ${w.actors[0].films.length} of our Films of the Week, counting everyone credited in each film.`,
          bars(
            w.actors.map((a) => ({ label: a.name, value: a.films.length, a })),
            { sub: (r) => r.a.films.join(', '), img: (r) => (r.a.photo ? { src: IMG + 'w185' + r.a.photo, round: true } : null) }
          )
        )
      );
    if (w.directors.length)
      out.push(
        scoped(
          `Films of the Week only (${w.matched})`,
          section(
            'Directors on repeat',
            `${w.matched} Films of the Week came from ${w.directorCount} different directors. ${w.directors.length === 1 ? 'Only one has' : `Only ${w.directors.length} have`} more than one.`,
            bars(w.directors, { sub: (r) => r.films.join(', ') })
          )
        )
      );
  }

  // 4. Awards nominations
  const n = s.nominations;
  if (n.total) {
    out.push(
      section(
        'Awards nominations',
        `${n.total} nominations and showcase entries so far. ${n.perMember[0].name} has been the busiest.`,
        bars(n.perMember.map((m) => ({ ...m, label: m.label || m.name, value: m.value != null ? m.value : m.count })))
      )
    );
    if (n.films.length) out.push(section('Most-nominated films in the awards', null, bars(n.films, { img: (r) => (posterImg(r.label) ? { src: posterImg(r.label) } : null) })));
    if (n.spread.length)
      out.push(section('Films that turned up everywhere', 'Nominated across the most different awards.', bars(n.spread, { sub: (r) => r.categories.join(', '), format: (v) => `${v} awards` })));
    if (n.actors.length) out.push(section('Most-nominated performers', null, bars(n.actors)));
  }

  // 5. Voting (revealed categories only)
  const v = s.voting;
  if (!v)
    out.push(section('How we voted', `Unlocks as results are revealed (${s.revealedCategories} of ${s.votedCategories} so far).`));
  else {
    out.push(
      section(
        'How we voted',
        v.mostInTune && v.contrarian
          ? `${v.mostInTune.name} is the most in tune with the group; ${v.contrarian.name} is the club contrarian.`
          : null,
        bars(
          v.voters.map((x) => ({ label: x.name, value: x.agreement, x })),
          { format: pct, max: 1, sub: (r) => `top pick won ${r.x.topPickWon} of ${r.x.ballots}` }
        ),
        h('p.meta', 'How closely each ballot matched the final order (100% = identical), across revealed awards.')
      )
    );
    out.push(
      section(
        'Finishes',
        null,
        h(
          'div.tiles',
          tile(v.closest.margin ? v.closest.margin + ' pts' : 'Tied', v.closest.margin ? `Closest: ${v.closest.winner} over ${v.closest.runnerUp}` : `Level on points: ${v.closest.winner} won on #1 votes over ${v.closest.runnerUp}`, { sub: v.closest.category, img: posterImg(filmOf(v.closest)) }),
          v.landslide !== v.closest ? tile(v.landslide.margin + ' pts', `Landslide: ${v.landslide.winner}`, { sub: v.landslide.category, img: posterImg(filmOf(v.landslide)) }) : null
        ),
        v.unanimous.length ? h('p', 'Unanimous: ' + v.unanimous.join(', ') + '. Everyone ranked the same winner first.') : null,
        v.irvDiffers.length
          ? h('p.meta', 'Instant-runoff would have changed: ' + v.irvDiffers.map((x) => `${x.category} (${x.irv} instead of ${x.borda})`).join('; '))
          : h('p.meta', 'Instant-runoff agreed with every result so far.')
      )
    );
    if (v.filmWins.length) out.push(section('Multiple award winners', null, bars(v.filmWins, { format: (x) => `${x} awards`, img: (r) => (posterImg(r.label) ? { src: posterImg(r.label) } : null) })));
  }

  // 6. Showcase
  const fav = s.showcase.filter((x) => x.favourite);
  if (fav.length)
    out.push(
      section(
        'Great minds',
        'Showcase entries more than one of us picked.',
        h('div.tiles', fav.map((x) => tile(`×${x.favourite.count}`, x.favourite.label, { sub: x.category, img: visualFor(x.favourite.label, x.kind).img })))
      )
    );

  // 7. Who nominated what (admin switch)
  if (s.nominators && s.revealedCategories)
    out.push(
      section(
        'Kingmakers',
        'Whose nominations went on to win (or make the podium) in the revealed awards.',
        bars(
          s.nominators.map((x) => ({ label: x.name, value: x.wins, x })),
          { format: (x) => `${x} win${x === 1 ? '' : 's'}`, sub: (r) => `${r.x.podium} on the podium${r.x.winners.length ? ' · ' + r.x.winners.map((w) => w.label).join(', ') : ''}` }
        )
      )
    );

  box.replaceChildren(...out);
}

// The film behind an award winner, for its poster.
function filmOf(r) {
  if (r.kind === 'scene') return sceneFilm(r.winner);
  const parts = String(r.winner).split(/\s[–—-]\s/);
  return parts[parts.length - 1];
}

// ------------------------------------------------------------ weeks

// Every week from the sheet, newest first, searchable by film title.
let weeksData = null;
let weeksPainted = '';

async function renderWeeks() {
  try {
    const metaChanged = await loadMeta();
    if (!weeksData) weeksData = (await api('GET', '/api/weeks')).weeks;
    else if (!metaChanged && weeksPainted) return filterWeeks();
  } catch (e) {
    toast(e.message, true);
    return;
  }
  const box = $('#weeks-list');
  box.replaceChildren(...weeksData.map(weekCard));
  weeksPainted = 'yes';
  filterWeeks();
}

function weekCard(w) {
  const films = w.off
    ? [h('p.week-off', 'Week off. No film this week.')]
    : [
        h(
          'ol.week-films',
          w.films.map((f) => {
            const m = f.title ? metaFor(f.title) : null;
            return h(
              'li.wf' + (f.winner ? '.won' : '') + (f.last ? '.last' : ''),
              { dataset: { key: f.title ? norm(f.title) : '' } },
              h('span.wf-place', f.placeLabel || (f.winner && f.title ? '★' : '–')),
              m && m.poster ? h('img.wf-poster', { src: IMG + 'w92' + m.poster, alt: '', loading: 'lazy' }) : h('span.wf-poster.blank', { 'aria-hidden': 'true' }),
              h(
                'span.wf-text',
                h('span.wf-title', f.title || 'No film'),
                h('span.sub', f.title ? [f.by ? `Picked by ${f.by}` : null, m && m.year ? String(m.year) : null] : [`${f.by}'s row on the sheet has no film`].filter(Boolean).join(' · '))
              ),
              f.winner && f.title ? h('span.wf-tag.won', w.noVote ? 'Film of the Week' : 'Won') : f.last ? h('span.wf-tag.last', 'Last') : null,
              h('span.wf-votes', typeof f.votes === 'number' ? `${f.votes} vote${f.votes === 1 ? '' : 's'}` : '')
            );
          })
        ),
        w.noVote && w.films.length === 1 ? h('p.meta', 'No vote this week: one film.') : null,
      ];
  return h(
    'article.card.week-card' + (w.off ? '.off' : ''),
    { dataset: { num: String(w.num) } },
    h(
      'header.week-head',
      h('h2', w.week, w.off ? h('span.serif', ' (Week off)') : null),
      h('p.week-dates', `${w.start} – ${w.end}`),
      w.off ? null : h('p.week-theme', w.theme)
    ),
    h('div.week-body', ...films)
  );
}

function filterWeeks() {
  const raw = $('#week-q').value.trim();
  const q = norm(raw);
  const num = raw.match(/^(?:week\s*)?(\d{1,3})$/i);
  let shown = 0;
  const cards = document.querySelectorAll('#weeks-list .week-card');
  cards.forEach((card) => {
    let hit = !q;
    card.querySelectorAll('.wf').forEach((li) => {
      const match = !!q && !!li.dataset.key && li.dataset.key.includes(q);
      li.classList.toggle('hit', match);
      if (match) hit = true;
    });
    if (num && card.dataset.num === num[1]) hit = true;
    card.hidden = !hit;
    if (hit) shown++;
  });
  const count = $('#week-count');
  count.textContent = q ? (shown ? `${shown} week${shown === 1 ? '' : 's'}` : 'No week has that film') : `${cards.length} weeks`;
}
$('#week-q').addEventListener('input', filterWeeks);
// The search bar sticks just under the header, whatever height the header wraps to.
const setTopHeight = () => document.documentElement.style.setProperty('--top-h', $('.top').offsetHeight + 'px');
setTopHeight();
addEventListener('resize', setTopHeight);
if (document.fonts) document.fonts.ready.then(setTopHeight);

// ------------------------------------------------------------ admin

$('#pin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  sessionStorage.setItem('adminPin', $('#pin').value);
  try {
    await api('POST', '/api/admin/check', {}, true);
    $('#pin').value = '';
    renderAdmin();
  } catch (err) {
    sessionStorage.removeItem('adminPin');
    toast(err.message, true);
  }
});

async function adminAction(method, url, body, msg) {
  try {
    await api(method, url, body, true);
    if (msg) toast(msg);
    await load();
    await renderAdmin();
  } catch (err) {
    toast(err.message, true);
  }
}

const PHASE_TEXT = { nominating: 'Taking nominations', voting: 'Voting open', closed: 'Voting closed' };

async function renderAdmin() {
  if (!sessionStorage.getItem('adminPin')) {
    $('#admin-login').hidden = false;
    $('#admin-panel').hidden = true;
    return;
  }
  let res;
  try {
    res = await api('GET', '/api/admin/results', null, true);
    res.showcase = (await api('GET', '/api/admin/showcase', null, true)).entries;
  } catch (err) {
    sessionStorage.removeItem('adminPin');
    $('#admin-login').hidden = false;
    $('#admin-panel').hidden = true;
    toast(err.message, true);
    return;
  }
  if (!state) return;
  $('#admin-login').hidden = true;
  const panel = $('#admin-panel');
  panel.hidden = false;
  const resultsById = new Map(res.categories.map((r) => [r.id, r]));
  const members = state.members;

  const cards = state.categories.map((cat) => {
    const r = resultsById.get(cat.id);
    const missing = (done) => members.filter((m) => !done.includes(m));
    const body = [];
    if (cat.mode === 'showcase') {
      const entries = res.showcase.filter((e) => e.category_id === cat.id);
      return h(
        'div.card.admin-cat',
        { dataset: { mode: 'showcase' } },
        h('div.head', h('h2', cat.name), h('span.phase.' + (cat.phase === 'nominating' ? 'nominating' : 'closed'), cat.phase === 'nominating' ? 'Open' : 'Closed')),
        h('div.who-list', h('b', 'Shared: '), cat.nominatedBy.join(', ') || 'nobody', ' · ', h('b', 'Not yet: '), missing(cat.nominatedBy).join(', ') || 'nobody'),
        entries.length
          ? h(
              'details',
              h('summary', `Entries (${entries.length})` + (cat.revealStage > 0 ? '' : ': only you can see these until you reveal')),
              ...entries.map((e) =>
                h(
                  'div.nominee-edit',
                  h('span', { style: 'flex:1' }, e.label, h('span.sub', ' — ' + e.member)),
                  h(
                    'button.danger.small',
                    {
                      onclick: () => {
                        if (confirm(`Remove "${e.label}" (${e.member})?`)) adminAction('DELETE', `/api/admin/nominations/${e.id}`, null, 'Removed');
                      },
                    },
                    'Remove'
                  )
                )
              )
            )
          : null,
        h(
          'div.row',
          cat.phase === 'nominating'
            ? h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/phase`, { phase: 'closed' }, 'Submissions closed') }, 'Close submissions')
            : h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/phase`, { phase: 'nominating' }, 'Submissions reopened') }, 'Reopen submissions'),
          cat.revealStage > 0
            ? h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/reveal`, { revealed: false }, 'Hidden again') }, 'Hide showcase')
            : h('button', { disabled: !entries.length, onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/reveal`, { revealed: true }, 'Showcase revealed') }, 'Reveal showcase'),
          cat.revealStage > 0 ? h('span.status-ok', 'Showing to everyone') : null
        )
      );
    }
    if (cat.phase === 'nominating') {
      body.push(
        h('div.who-list', h('b', 'Nominated: '), cat.nominatedBy.join(', ') || 'nobody', ' · ', h('b', 'Waiting on: '), missing(cat.nominatedBy).join(', ') || 'nobody'),
        cat.shortlist.length ? h('div.chips', cat.shortlist.map((s) => h('span.chip', s))) : null,
        h(
          'div.row',
          h(
            'button',
            {
              disabled: cat.shortlist.length < 2,
              onclick: () => {
                if (confirm(`Lock nominations for ${cat.name} and open voting on ${cat.shortlist.length} nominees?`))
                  adminAction('POST', `/api/admin/categories/${cat.id}/lock`, {}, 'Locked: voting is open');
              },
            },
            'Lock nominations & open voting'
          )
        )
      );
    } else {
      body.push(
        h('div.who-list', h('b', 'Voted: '), cat.votedBy.join(', ') || 'nobody', ' · ', h('b', 'Waiting on: '), missing(cat.votedBy).join(', ') || 'nobody'),
        h(
          'details',
          h('summary', `Shortlist (${cat.nominees.length}): rename to tidy up, or remove duplicates`),
          ...cat.nominees.map((nm) => {
            const inp = h('input', { type: 'text', value: nm.label, maxLength: 200 });
            return h(
              'div.nominee-edit',
              inp,
              h('button.ghost.small', { onclick: () => adminAction('POST', `/api/admin/nominees/${nm.id}/rename`, { label: inp.value }, 'Renamed') }, 'Save'),
              h(
                'button.danger.small',
                {
                  onclick: () => {
                    if (confirm(`Remove "${nm.label}" from the shortlist? It is taken out of everyone's ranking.`))
                      adminAction('DELETE', `/api/admin/nominees/${nm.id}`, null, 'Removed');
                  },
                },
                'Remove'
              )
            );
          })
        ),
        h(
          'div.row',
          cat.phase === 'voting'
            ? h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/phase`, { phase: 'closed' }, 'Voting closed') }, 'Close voting')
            : h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/phase`, { phase: 'voting' }, 'Voting reopened') }, 'Reopen voting'),
          h(
            'button.danger',
            {
              onclick: () => {
                if (confirm(`Reopen nominations for ${cat.name}? This deletes the shortlist and every vote in this category.`))
                  adminAction('POST', `/api/admin/categories/${cat.id}/reopen`, {}, 'Nominations reopened');
              },
            },
            'Back to nominations'
          )
        ),
        h(
          'div.row',
          cat.revealStage > 0
            ? h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/categories/${cat.id}/reveal`, { revealed: false }, 'Hidden again') }, 'Hide results')
            : h(
                'button',
                {
                  disabled: !r || r.ballots === 0,
                  onclick: () => {
                    if (cat.phase === 'voting' && !confirm(`Reveal ${cat.name}? This closes voting for this category.`)) return;
                    adminAction('POST', `/api/admin/categories/${cat.id}/reveal`, { revealed: true }, 'Revealed');
                  },
                },
                'Reveal results'
              ),
          cat.revealStage > 0 ? h('span.status-ok', 'Revealed to everyone') : null
        ),
        r && r.ballots
          ? h('details', h('summary', 'Peek at the results (only you can see this)'), podiumView(r), fullTable(r))
          : null
      );
    }
    return h(
      'div.card.admin-cat',
      h('div.head', h('h2', cat.name), h('span.phase.' + cat.phase, PHASE_TEXT[cat.phase])),
      ...body
    );
  });

  const awardCards = res.awards.map((a) => {
    const winner = h('input', { type: 'text', value: a.winner, placeholder: 'Winner', maxLength: 200 });
    const detail = h('input', { type: 'text', value: a.detail, placeholder: 'Detail (optional)', maxLength: 200 });
    return h(
      'div.card.admin-cat',
      h('div.head', h('h2', a.name), h('span.phase.' + (a.revealed ? 'voting' : 'closed'), a.revealed ? 'Revealed' : 'Hidden')),
      h('p.blurb', a.blurb),
      h('div.row', winner, detail),
      h(
        'div.row',
        h('button.ghost', { onclick: () => adminAction('POST', `/api/admin/awards/${a.slug}`, { winner: winner.value, detail: detail.value }, 'Saved') }, 'Save'),
        h(
          'button' + (a.revealed ? '.ghost' : ''),
          { onclick: () => adminAction('POST', `/api/admin/awards/${a.slug}`, { winner: winner.value, detail: detail.value, revealed: !a.revealed }, a.revealed ? 'Hidden' : 'Revealed') },
          a.revealed ? 'Hide' : 'Reveal'
        )
      )
    );
  });

  const filmInput = h('input', { type: 'text', placeholder: 'Film title', maxLength: 200 });
  panel.replaceChildren(
    h('h2.section-title', 'Voting'),
    (() => {
      const box = h('label.toggle', h('input', { type: 'checkbox', checked: !!state.votingOpen }), ' Open voting to the group');
      const cb = box.querySelector('input');
      cb.addEventListener('change', async () => {
        await adminAction('POST', '/api/admin/settings', { votingOpen: cb.checked }, cb.checked ? 'Voting is open' : 'Voting is closed again');
        await load();
      });
      return h(
        'div.card',
        h(
          'p.blurb',
          state.votingOpen
            ? 'Open: members can nominate, vote and share showcase entries.'
            : "Closed: everyone sees Stats, and the awards tabs say voting isn't open yet. Nothing can be nominated or voted on until you open it."
        ),
        box,
        h('p.sub', 'Share the Stats on their own with ', h('a', { href: '/stats' }, location.origin + '/stats'))
      );
    })(),
    h('h2.section-title', 'Voted awards'),
    h('div.cards', cards.filter((c) => c.dataset.mode !== 'showcase')),
    h('h2.section-title', 'Showcase'),
    h('div.cards', cards.filter((c) => c.dataset.mode === 'showcase')),
    h('h2.section-title', 'Non-voting awards'),
    h('div.cards', awardCards),
    h('h2.section-title', 'Films list'),
    h(
      'div.card',
      h('p.blurb', 'Watched a film since the list was taken from the sheet? Add it so it shows in the nomination suggestions.'),
      h(
        'form.row',
        {
          onsubmit: (e) => {
            e.preventDefault();
            adminAction('POST', '/api/admin/films', { title: filmInput.value }, 'Film added');
            filmInput.value = '';
          },
        },
        filmInput,
        h('button', { type: 'submit' }, 'Add film')
      )
    ),
    h('h2.section-title', 'Posters'),
    h('div.card', { id: 'poster-report' }, h('p.empty', 'Checking posters…')),
    h('h2.section-title', 'Cast audit'),
    h('div.card', { id: 'cast-audit' }, h('p.empty', 'Checking the cast lists…')),
    h('h2.section-title', 'Stats'),
    (() => {
      const box = h('label.toggle', h('input', { type: 'checkbox', disabled: true }), ' Show who nominated what (adds a "Kingmakers" chart for revealed awards)');
      const cb = box.querySelector('input');
      api('GET', '/api/stats').then((st) => {
        cb.checked = st.revealNominators;
        cb.disabled = false;
      });
      cb.addEventListener('change', () => adminAction('POST', '/api/admin/settings', { revealNominators: cb.checked }, cb.checked ? 'Nominators shown in Stats' : 'Nominators hidden'));
      return h('div.card', h('p.blurb', 'Nominations were anonymous. Leave this off until you want to reveal who nominated the winners.'), box);
    })(),
    h('h2.section-title', 'Start over'),
    h(
      'div.card',
      h('p.blurb', 'Wipes every nomination, vote, lock and reveal, and puts all categories back to taking nominations. Categories, the films list and the non-voting award text are kept.'),
      h(
        'button.danger',
        {
          onclick: () => {
            const typed = prompt('This deletes all nominations and votes and cannot be undone. Type RESET to confirm.');
            if (typed === null) return;
            if (typed.trim().toUpperCase() !== 'RESET') return toast('Not reset: you need to type RESET', true);
            drafts.clear();
            adminAction('POST', '/api/admin/reset', { confirm: 'RESET' }, 'Everything is back to the start');
          },
        },
        'Reset everything'
      )
    ),
    h('p', h('button.ghost', { onclick: () => { sessionStorage.removeItem('adminPin'); renderAdmin(); } }, 'Lock admin'))
  );
  renderPosterReport();
  renderCastAudit();
}

// Admin: proof that every Film of the Week had its cast pulled from TMDB.
async function renderCastAudit() {
  const box = document.getElementById('cast-audit');
  if (!box) return;
  let a;
  try {
    a = await api('GET', '/api/admin/cast-audit', null, true);
  } catch (err) {
    box.replaceChildren(h('p.empty', err.message));
    return;
  }
  if (!a.enabled) return box.replaceChildren(h('p.blurb', 'Cast lists need TMDB_API_KEY in the Railway variables.'));
  const t = a.totals;
  const figure = (n, label) => h('div.audit-fig', h('b', String(n)), h('span', label));
  const filmRow = (f) =>
    h(
      'details.audit-film' + (f.flags.length ? '.flagged' : ''),
      h(
        'summary',
        h('span.audit-title', f.title),
        h('span.audit-weeks', f.weeks.join(', ')),
        h('span.audit-num', f.tmdbId ? `${f.counted} counted` : '—'),
        f.directors ? h('span.audit-weeks', 'dir. ' + f.directors) : null,
        f.flags.length ? h('span.audit-flag', f.flags.join(' · ')) : null
      ),
      h(
        'p.sub',
        f.tmdbId
          ? h(
              'span',
              'TMDB ',
              h('a', { href: 'https://www.themoviedb.org/movie/' + f.tmdbId + '/cast', target: '_blank', rel: 'noopener' }, `#${f.tmdbId} ↗`),
              ` · ${f.tmdbTitle || ''}${f.year ? ' (' + f.year + ')' : ''}${f.pinned ? ' · fixed by hand' : ''} · ${f.fetched} fetched, ${f.counted} counted` +
                (f.uncredited ? `, ${f.uncredited} uncredited left out` : '')
            )
          : 'No TMDB match, so no cast. Fix it in Posters above.'
      ),
      f.cast.length
        ? h(
            'ol.audit-cast',
            f.cast.map((c) => h('li' + (c.uncredited ? '.uncredited' : ''), h('b', c.name), c.character ? ' as ' + c.character : ''))
          )
        : null
    );
  const flagged = a.films.filter((f) => f.flags.length);
  const resync = h(
    'button.ghost.small',
    {
      onclick: async () => {
        try {
          const r = await api('POST', '/api/admin/meta/refresh', {}, true);
          toast(`Re-syncing ${r.queued} films from TMDB. This takes a minute or two.`);
          setTimeout(renderCastAudit, 5000);
        } catch (err) {
          toast(err.message, true);
        }
      },
    },
    'Re-sync everything from TMDB'
  );
  box.replaceChildren(...[
    h(
      'p.blurb',
      'Film details, posters and cast lists are stored in the database. Pages and Stats only read from there: TMDB is only asked when the site starts, when a new title is added, when you fix a poster, or when you press Re-sync.'
    ),
    h('p', resync),
    h(
      'p.blurb',
      'Stats counts every credited cast member of each Film of the Week, matched by TMDB person id and counted once per film. Uncredited parts are left out. Open any film to see the full list TMDB returned.'
    ),
    h(
      'div.audit-figs',
      figure(`${t.matched}/${t.films}`, 'films matched on TMDB'),
      figure(t.withCast, 'films with a cast list'),
      figure(t.counted, 'credited cast rows counted'),
      figure(t.distinctActors, 'different actors'),
      figure(t.repeatActors, 'actors in 2+ films')
    ),
    a.pending ? h('p.sub', `${a.pending} films are still being refreshed from TMDB. Reload in a minute.`) : null,
    flagged.length
      ? h('p.audit-warn', `${flagged.length} film${flagged.length > 1 ? 's need' : ' needs'} a look (flagged in red below).`)
      : h('p.status-ok', 'Every Film of the Week has a full cast list.'),
    h('div.label', 'Actors in the most Films of the Week'),
    a.top.length
      ? h(
          'ol.audit-top',
          a.top.map((p) => h('li', h('b', p.name), ` ${p.films.length} films: `, h('span.sub', p.films.map((f, i) => `${f} (#${p.billing[i]})`).join(', '))))
        )
      : h('p.empty', 'Nobody appears twice yet.'),
    h('div.label', `Every Film of the Week (${a.films.length})`),
    h('div.audit-films', a.films.map(filmRow))
  ].filter(Boolean));
}

// Admin: which films matched on TMDB, with a fix box on each.
async function renderPosterReport() {
  const box = document.getElementById('poster-report');
  if (!box) return;
  let rep;
  try {
    rep = await api('GET', '/api/admin/meta-report', null, true);
  } catch (err) {
    box.replaceChildren(h('p.empty', err.message));
    return;
  }
  if (!rep.enabled) {
    box.replaceChildren(h('p.blurb', 'Posters are off: add TMDB_API_KEY to the service variables in Railway.'));
    return;
  }
  const fixRow = (f) => {
    const link = h('input', { type: 'text', placeholder: 'Paste themoviedb.org/movie/… link', maxLength: 200 });
    return h(
      'form.fix-row',
      {
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            const r = await api('POST', '/api/admin/meta', { title: f.title, tmdb: link.value }, true);
            toast(`${f.title} → ${r.title}${r.year ? ' (' + r.year + ')' : ''}`);
            metaLoadedAt = 0;
            await loadMeta();
            renderHero();
            renderPosterReport();
          } catch (err) {
            toast(err.message, true);
          }
        },
      },
      link,
      h('button.small', { type: 'submit' }, 'Fix')
    );
  };
  const searchLink = (f) =>
    h('a', { href: 'https://www.themoviedb.org/search/movie?query=' + encodeURIComponent(f.searched.query), target: '_blank', rel: 'noopener' }, 'Search TMDB ↗');
  const unmatched = rep.films.filter((f) => f.status === 'unmatched');
  const matched = rep.films.filter((f) => f.status === 'matched');
  const pending = rep.films.filter((f) => f.status === 'pending');
  const rows = (list, showMatch) =>
    list.map((f) =>
      h(
        'div.report-row',
        f.poster ? h('img.thumb', { src: IMG + 'w92' + f.poster, alt: '', loading: 'lazy' }) : h('span.thumb.blank', '?'),
        h(
          'div.report-text',
          h('b', f.title),
          showMatch
            ? h('span.sub', `→ ${f.tmdbTitle || '?'}${f.year ? ' (' + f.year + ')' : ''}${f.pinned ? ' · fixed by hand' : ''}`)
            : h('span.sub', `Searched for “${f.searched.query}”${f.searched.year ? ' (' + f.searched.year + ')' : ''} · `, searchLink(f)),
          fixRow(f)
        )
      )
    );
  box.replaceChildren(...[
    rep.coverage
      ? h(
          'div.audit-figs',
          h('div.audit-fig', h('b', `${rep.coverage.nominatedMatched}/${rep.coverage.nominated}`), h('span', '2026 nominated films matched')),
          h('div.audit-fig', h('b', `${rep.coverage.winnersMatched}/${rep.coverage.winners}`), h('span', 'Films of the Week matched'))
        )
      : null,
    h(
      'p.blurb',
      `Every title the site knows (including award nominations): ${matched.length} matched · ${unmatched.length} not found` + (pending.length ? ` · ${pending.length} still being looked up (refresh in a minute)` : '')
    ),
    unmatched.length
      ? h('div', h('div.label', 'Not found on TMDB'), rows(unmatched, false))
      : h('p.status-ok', 'Every film found a match.'),
    h(
      'details',
      h('summary', `Check every match (${matched.length}): wrong poster? paste the right link`),
      ...rows(matched, true)
    ),
  ].filter(Boolean));
}

// ------------------------------------------------------------ boot

showTab(['nominate', 'vote', 'showcase', 'results', 'stats', 'weeks', 'admin'].includes(tab) ? tab : 'stats');
load();
// Keep everyone in sync (handy on awards night). Skip while someone is typing or dragging.
// Not while the page is in the background (saves phone battery and data); it
// catches up as soon as it is back on screen.
setInterval(() => {
  if (document.hidden) return;
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
  if (document.querySelector('.rank-item.dragging')) return;
  if (tab === 'admin') return;
  load({ poll: true });
}, 8000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && tab !== 'admin') load({ poll: true });
});
