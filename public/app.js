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
let tab = location.hash.slice(1) || 'nominate';
// Unsaved ranking edits, per category id, so a refresh does not undo dragging.
const drafts = new Map();
const revealedSeen = new Set(JSON.parse(sessionStorage.getItem('revealedSeen') || '[]'));

async function load() {
  try {
    state = await api('GET', '/api/state?member=' + encodeURIComponent(member));
  } catch (e) {
    toast(e.message, true);
    return;
  }
  await loadMeta();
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
  history.replaceState(null, '', '#' + name);
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + name));
  if (name === 'results') renderResults();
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
    const before = Object.keys(filmMeta).length;
    filmMeta = (await api('GET', '/api/meta')).films || {};
    return Object.keys(filmMeta).length !== before;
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
  return h('span.' + cls + '.blank', '🎬');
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
function renderNominate(mode = 'vote') {
  const showcase = mode === 'showcase';
  const box = $(showcase ? '#showcase-list' : '#nominate-list');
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

const MEDALS = ['🥇', '🥈', '🥉'];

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
          'div.card',
          h('h2', a.name, a.isNew ? h('span.badge.new', 'new') : null),
          h('p.blurb', a.blurb),
          h('div.place.p1', h('span.medal', '🏆'), h('span.name', a.winner || '—')),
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
  box.replaceChildren(
    h(
      'p.blurb',
      `${matched.length} matched · ${unmatched.length} not found` + (pending.length ? ` · ${pending.length} still being looked up (refresh in a minute)` : '')
    ),
    unmatched.length
      ? h('div', h('div.label', 'Not found on TMDB'), rows(unmatched, false))
      : h('p.status-ok', 'Every film found a match.'),
    h(
      'details',
      h('summary', `Check every match (${matched.length}): wrong poster? paste the right link`),
      ...rows(matched, true)
    )
  );
}

// ------------------------------------------------------------ boot

showTab(['nominate', 'vote', 'showcase', 'results', 'admin'].includes(tab) ? tab : 'nominate');
load();
// Keep everyone in sync (handy on awards night). Skip while someone is typing or dragging.
setInterval(() => {
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
  if (document.querySelector('.rank-item.dragging')) return;
  if (tab === 'admin') return;
  load();
}, 8000);
