// Gallery, routing and catalogue sync.

import { createViewer } from './viewer.js';
import { $, h, fmtDate, fmtAgo, fmtMP, fmtInt, toast, CATEGORY_LABEL } from './util.js';

const TABS = [
  ['observation', 'Telescope observations', 'Images recorded by Roman\'s instruments and released by NASA and STScI, with the close-up crops published alongside them.'],
  ['commissioning', 'Commissioning', 'The journey to L2 and the alignment of the optics, before science operations began.'],
  ['visualization', 'Visualisations', 'Illustrations, simulations, infographics and video stills. Not telescope data.'],
  ['mission', 'Mission photography', 'The observatory on the ground, the launch, and the people behind it.'],
  ['all', 'Everything', 'All images NASA has published about Roman, from both sources.'],
];
const PAGE = 48;
const NEW_DAYS = 7;

const state = {
  items: [],
  byId: new Map(),
  sync: null,
  loaded: false,
  cat: 'observation',
  target: null,
  q: '',
  sort: 'new',
  shown: PAGE,
  filtered: [],
  lastVisit: Number(localStorage.getItem('roman.lastVisit')) || 0,
  etag: null,
  scrollY: 0,
};

// Leaving the viewer goes back in history when it was opened from the gallery,
// so the browser's Back button never bounces into the image again.
let openedFromGallery = false;
const viewer = createViewer({
  back() { if (openedFromGallery && history.length > 1) history.back(); else location.replace('#/'); },
  go(id) { location.replace(`#/image/${encodeURIComponent(id)}`); },
});

// ------------------------------------------------------------------ data
async function loadCatalog({ silent = false } = {}) {
  try {
    const res = await fetch('api/catalog', { headers: state.etag ? { 'If-None-Match': state.etag } : {} });
    if (res.status === 304) { renderSync(); return; }
    if (!res.ok) throw new Error(`server answered ${res.status}`);
    state.etag = res.headers.get('ETag');
    applyCatalog(await res.json(), silent);
  } catch (err) {
    if (!state.loaded) {
      $('syncText').textContent = 'Server unreachable';
      $('syncDot').className = 'dot bad';
      $('count').textContent = '';
      $('grid').replaceChildren(h('div', { class: 'empty' },
        h('h2', null, 'The image server is not answering'),
        h('p', null, `Could not load the catalogue (${err.message}).`),
        h('button', { class: 'btn', type: 'button', onclick: () => loadCatalog() }, 'Try again')));
    }
  }
}

function applyCatalog(data, silent) {
  const before = state.byId;
  const wasLoaded = state.loaded;
  state.items = data.items || [];
  state.byId = new Map(state.items.map((i) => [i.id, i]));
  state.sync = data.sync;
  state.loaded = true;
  if (wasLoaded && !silent) {
    const fresh = state.items.filter((i) => !before.has(i.id)).length;
    if (fresh) toast(`${fresh} new image${fresh === 1 ? '' : 's'} from NASA.`);
  }
  renderSync();
  renderHero();
  renderNotice();
  renderTabs();
  renderGrid();
  route();
}

function isNew(item) {
  if (state.lastVisit && item.firstSeen && Date.parse(item.firstSeen) > state.lastVisit) return true;
  return item.date && Date.now() - Date.parse(item.date) < NEW_DAYS * 86400e3;
}

// ------------------------------------------------------------------ header
function renderSync() {
  const s = state.sync;
  if (!s) return;
  const dot = $('syncDot'), text = $('syncText'), btn = $('syncBtn');
  btn.disabled = s.running;
  if (s.running) {
    dot.className = 'dot busy';
    text.textContent = state.items.length ? 'Checking NASA for new images…' : 'First check of NASA in progress…';
  } else if (!s.checkedAt) {
    dot.className = 'dot bad';
    text.textContent = 'NASA has not been reached yet';
  } else {
    const failed = (s.sources || []).filter((x) => !x.ok);
    dot.className = failed.length ? 'dot warn' : 'dot ok';
    text.textContent = failed.length
      ? `${failed.map((x) => x.name).join(' and ')} could not be reached ${fmtAgo(s.checkedAt)} · showing saved images`
      : `NASA checked ${fmtAgo(s.checkedAt)} · every ${s.intervalMinutes} min`;
    text.title = (s.sources || []).map((x) => `${x.name}: ${x.count} images${x.ok ? '' : ' (' + x.error + ')'}`).join('\n');
  }
}

async function syncNow() {
  const btn = $('syncBtn');
  btn.disabled = true;
  $('syncDot').className = 'dot busy';
  $('syncText').textContent = 'Checking NASA for new images…';
  const known = new Set(state.byId.keys());
  try {
    const res = await fetch('api/sync', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) { toast(data.error || 'NASA could not be checked right now.'); renderSync(); return; }
    state.etag = null;
    applyCatalog(data, true);
    const fresh = state.items.filter((i) => !known.has(i.id)).length;
    const failed = (data.sync.sources || []).filter((x) => !x.ok);
    toast(failed.length
      ? `Could not reach ${failed.map((x) => x.name).join(' and ')}. Showing the saved images.`
      : fresh ? `${fresh} new image${fresh === 1 ? '' : 's'} found.` : `No new images. NASA still lists ${fmtInt(state.items.length)}.`);
  } catch {
    toast('The server did not answer. Try again in a moment.');
    renderSync();
  } finally {
    btn.disabled = false;
  }
}

function renderHero() {
  const obs = state.items.filter((i) => i.category === 'observation');
  const open = $('heroOpen'), note = $('heroNote'), img = $('heroImg');
  if (!obs.length) { open.hidden = true; note.textContent = ''; return; }
  // The widest field of the newest release makes the best backdrop.
  const newest = obs[0].date ? obs[0].date.slice(0, 10) : '';
  const recent = obs.filter((i) => i.date && Math.abs(Date.parse(i.date) - Date.parse(obs[0].date)) < 4 * 86400e3);
  const bySize = (a, b) => b.width * b.height - a.width * a.height;
  // A release's main image is titled after its target; the rest are crops of it.
  const mains = recent.filter((i) => i.target && i.title.toLowerCase().includes(i.target.toLowerCase().split(' ')[0]) && !/crop|close|roman /i.test(i.title));
  const lead = [...(mains.length ? mains : recent)].sort(bySize)[0] || obs[0];
  img.style.backgroundImage = `url("img/${encodeURIComponent(lead.id)}/view")`;
  open.hidden = false;
  open.href = `#/image/${encodeURIComponent(lead.id)}`;
  open.textContent = `Explore ${lead.target || lead.title}`;
  const targets = new Set(obs.map((i) => i.target).filter(Boolean));
  note.textContent = `${obs.length} telescope images of ${targets.size} targets · latest released ${fmtDate(newest)}`;
}

function renderNotice() {
  const el = $('notice');
  const fresh = state.lastVisit ? state.items.filter((i) => i.firstSeen && Date.parse(i.firstSeen) > state.lastVisit) : [];
  if (!fresh.length) { el.hidden = true; return; }
  const obs = fresh.filter((i) => i.category === 'observation').length;
  el.hidden = false;
  el.replaceChildren(
    h('b', null, `${fresh.length} new image${fresh.length === 1 ? '' : 's'} since your last visit`),
    obs ? `, ${obs} from the telescope itself. ` : '. ',
    'They are marked NEW below.');
}

// ------------------------------------------------------------------ filters
function inCategory(item, cat) { return cat === 'all' || item.category === cat; }

function renderTabs() {
  const tabs = $('tabs');
  tabs.replaceChildren();
  for (const [key, name] of TABS) {
    const n = state.items.filter((i) => inCategory(i, key)).length;
    tabs.append(h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(state.cat === key), tabindex: state.cat === key ? 0 : -1,
      dataset: { cat: key },
      onclick: () => { state.cat = key; state.target = null; state.shown = PAGE; renderTabs(); renderGrid(); },
    }, name, h('span', { class: 'n' }, fmtInt(n))));
  }
  $('tabHelp').textContent = TABS.find((t) => t[0] === state.cat)[2];

  const chips = $('chips');
  chips.replaceChildren();
  const pool = state.items.filter((i) => inCategory(i, state.cat) && i.target);
  const counts = new Map();
  for (const i of pool) counts.set(i.target, (counts.get(i.target) || 0) + 1);
  if (counts.size > 1) {
    const chip = (label, value, n) => h('button', {
      type: 'button', class: 'chip', 'aria-pressed': String(state.target === value),
      onclick: () => { state.target = value; state.shown = PAGE; renderTabs(); renderGrid(); },
    }, label, n != null ? h('span', { class: 'n' }, n) : null);
    chips.append(chip('All targets', null));
    for (const [t, n] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) chips.append(chip(t, t, n));
  }
}

$('tabs').addEventListener('keydown', (e) => {
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  const idx = TABS.findIndex((t) => t[0] === state.cat);
  const next = TABS[(idx + step + TABS.length) % TABS.length][0];
  state.cat = next; state.target = null; state.shown = PAGE;
  renderTabs(); renderGrid();
  $('tabs').querySelector('[aria-selected="true"]').focus();
});

function applyFilters() {
  const words = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  let list = state.items.filter((i) => inCategory(i, state.cat) && (!state.target || i.target === state.target));
  if (words.length) {
    list = list.filter((i) => {
      const hay = `${i.title} ${i.caption} ${i.target || ''} ${i.credit}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }
  const byDate = (a, b) => String(b.date || '').localeCompare(String(a.date || ''));
  if (state.sort === 'new') list.sort((a, b) => byDate(a, b) || b.width * b.height - a.width * a.height);
  if (state.sort === 'old') list.sort((a, b) => byDate(b, a));
  if (state.sort === 'big') list.sort((a, b) => b.width * b.height - a.width * a.height);
  if (state.sort === 'az') list.sort((a, b) => a.title.localeCompare(b.title));
  state.filtered = list;
}

// ------------------------------------------------------------------ grid
function card(item) {
  const img = h('img', {
    src: `img/${encodeURIComponent(item.id)}/thumb`, alt: '', loading: 'lazy', decoding: 'async',
    width: item.width || 640, height: item.height || 360,
  });
  img.addEventListener('error', () => { img.closest('.thumb').classList.add('broken'); }, { once: true });
  return h('a', { class: 'card', href: `#/image/${encodeURIComponent(item.id)}` },
    h('div', { class: 'thumb' }, img, isNew(item) ? h('span', { class: 'badge' }, 'NEW') : null),
    h('div', { class: 'meta' },
      h('h3', null, item.title),
      h('p', null,
        state.cat === 'all' ? h('span', null, CATEGORY_LABEL[item.category]) : item.target && !state.target ? h('span', null, item.target) : null,
        h('span', null, fmtDate(item.date)),
        item.width ? h('span', { class: 'mono' }, `${fmtInt(item.width)} × ${fmtInt(item.height)}`) : null,
        item.width * item.height >= 12e6 ? h('span', { class: 'mono hi' }, fmtMP(item.width, item.height)) : null)));
}

function renderGrid() {
  if (!state.loaded) return;
  applyFilters();
  const grid = $('grid');
  const list = state.filtered;
  const total = state.items.filter((i) => inCategory(i, state.cat)).length;
  if (!state.items.length) {
    $('count').textContent = '';
    grid.replaceChildren(h('div', { class: 'empty' },
      h('h2', null, state.sync && state.sync.running ? 'Fetching the image list from NASA…' : 'No images yet'),
      h('p', null, state.sync && state.sync.running
        ? 'This takes a few seconds the first time. The page fills in by itself.'
        : (state.sync && state.sync.error) ? `NASA could not be reached: ${state.sync.error}` : 'Press "Check NASA now" to fetch the list.')));
    $('moreBtn').hidden = true;
    return;
  }
  $('count').textContent = list.length === total
    ? `${fmtInt(total)} image${total === 1 ? '' : 's'}`
    : `${fmtInt(list.length)} of ${fmtInt(total)} images`;
  if (!list.length) {
    grid.replaceChildren(h('div', { class: 'empty' },
      h('h2', null, 'Nothing matches'),
      h('p', null, state.q ? `No image in this collection mentions "${state.q}".` : 'No image in this collection for that target.'),
      h('button', { class: 'btn', type: 'button', onclick: () => { state.q = ''; $('q').value = ''; state.target = null; renderTabs(); renderGrid(); } }, 'Clear filters')));
    $('moreBtn').hidden = true;
    return;
  }
  grid.replaceChildren(...list.slice(0, state.shown).map(card));
  const more = $('moreBtn');
  more.hidden = list.length <= state.shown;
  more.textContent = `Show ${Math.min(PAGE, list.length - state.shown)} more (${fmtInt(list.length - state.shown)} left)`;
}

let qTimer = 0;
$('q').addEventListener('input', (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { state.q = e.target.value.trim(); state.shown = PAGE; renderGrid(); }, 140);
});
$('sort').addEventListener('change', (e) => { state.sort = e.target.value; state.shown = PAGE; renderGrid(); });
$('moreBtn').addEventListener('click', () => { state.shown += PAGE; renderGrid(); });
$('syncBtn').addEventListener('click', syncNow);

// ------------------------------------------------------------------ routing
let galleryShown = false;      // true once the gallery has been on screen in this visit
function route() {
  const m = /^#\/image\/(.+)$/.exec(location.hash);
  const gallery = $('gallery'), view = $('viewer');
  if (!m) {
    openedFromGallery = false;
    galleryShown = true;
    if (!view.hidden) {
      viewer.close();
      view.hidden = true;
      gallery.hidden = false;
      document.title = 'Roman Image Explorer';
      window.scrollTo(0, state.scrollY);
    }
    return;
  }
  if (!state.loaded) return;                    // route() runs again once the catalogue is in
  let id;
  try { id = decodeURIComponent(m[1]); } catch { id = m[1]; }
  const item = state.byId.get(id);
  if (!item) {
    toast('That image is no longer in NASA\'s list.');
    history.replaceState(null, '', '#/');
    route();
    return;
  }
  if (view.hidden) {
    openedFromGallery = galleryShown;
    state.scrollY = window.scrollY;
    gallery.hidden = true;
    view.hidden = false;
  }
  // Previous / next follow the list the user was browsing.
  const list = state.filtered.some((i) => i.id === id) ? state.filtered : state.items.filter((i) => i.category === item.category);
  viewer.open(item, list);
}
window.addEventListener('hashchange', route);

// ------------------------------------------------------------------ start
loadCatalog().then(() => {
  // Remember this visit only after the first render, so NEW badges survive it.
  setTimeout(() => localStorage.setItem('roman.lastVisit', String(Date.now())), 3000);
});
// Poll quickly while the server is still syncing, slowly afterwards.
setInterval(() => { if (state.sync && state.sync.running) loadCatalog({ silent: !state.items.length }); }, 3000);
setInterval(() => loadCatalog(), 5 * 60 * 1000);
setInterval(renderSync, 30 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCatalog(); });
