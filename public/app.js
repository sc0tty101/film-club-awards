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
  renderMemberSelect();
  $('#max-noms').textContent = state.maxNominations;
  renderNominate();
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

// ------------------------------------------------------------ phase 1

function suggestionList(cat) {
  const id = 'sugg-' + cat.kind;
  if (!document.getElementById(id)) {
    const list = h('datalist', { id });
    for (const s of state.suggestions[cat.kind] || []) list.append(h('option', { value: s }));
    document.body.append(list);
  }
  return id;
}

function renderNominate() {
  const box = $('#nominate-list');
  if (needName(box)) return;
  const open = state.categories.filter((c) => c.phase === 'nominating');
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
      const full = cat.myNominations.length >= state.maxNominations;
      const input = h('input', {
        type: 'text',
        placeholder: full ? 'You have used all your nominations' : cat.placeholder || 'Film',
        disabled: full,
        maxLength: 200,
        dataset: { cat: cat.id },
      });
      input.setAttribute('list', suggestionList(cat));
      input.value = typing[cat.id] || '';
      const form = h(
        'form.row',
        {
          onsubmit: async (e) => {
            e.preventDefault();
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
          },
        },
        input,
        h('button', { type: 'submit', disabled: full }, 'Nominate')
      );
      const others = cat.shortlist.filter(
        (s) => !cat.myNominations.some((m) => m.label.toLowerCase() === s.toLowerCase())
      );
      const card = h(
        'div.card',
        h('h2', cat.name, cat.isNew ? h('span.badge.new', 'new') : null),
        h('p.blurb', cat.blurb),
        form,
        cat.myNominations.length
          ? [
              h('div.label', `Your nominations (${cat.myNominations.length}/${state.maxNominations})`),
              h(
                'div.chips',
                cat.myNominations.map((n) =>
                  h(
                    'span.chip.mine',
                    n.label,
                    h(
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
          ? [h('div.label', 'Also on the shortlist'), h('div.chips', others.map((s) => h('span.chip', s)))]
          : null,
        h('div.meta', cat.nominatedBy.length ? 'Nominated so far: ' + cat.nominatedBy.join(', ') : 'No nominations yet')
      );
      return card;
    })
  );
  if (focused) {
    const again = box.querySelector(`input[data-cat="${focused}"]`);
    if (again) again.focus();
  }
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
  const cats = state.categories.filter((c) => c.phase === 'voting' || c.phase === 'closed');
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
          h('span.name', labels.get(id)),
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
        h('span.name', p.label, p.rank !== i + 1 ? ' (tie)' : ''),
        h('span.score', `${p.points} pts · ${p.firstPlaces} first-place vote${p.firstPlaces === 1 ? '' : 's'}`)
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
    h('h2.section-title', 'Voting categories'),
    h('div.cards', cards),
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
}

// ------------------------------------------------------------ boot

showTab(['nominate', 'vote', 'results', 'admin'].includes(tab) ? tab : 'nominate');
load();
// Keep everyone in sync (handy on awards night). Skip while someone is typing or dragging.
setInterval(() => {
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
  if (document.querySelector('.rank-item.dragging')) return;
  if (tab === 'admin') return;
  load();
}, 8000);
