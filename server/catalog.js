// Builds the image catalogue from NASA's two public image services.
//
//   science.nasa.gov  WordPress media API - the telescope's released images,
//                     commissioning frames and visualisations.
//   images.nasa.gov   NASA Image and Video Library - mission photography.
//
// Nothing here is scraped from HTML: both are documented JSON APIs.

'use strict';

const USER_AGENT = 'RomanImageExplorer/1.0';
const SCIENCE_API = 'https://science.nasa.gov/wp-json/wp/v2/media';
const LIBRARY_API = 'https://images-api.nasa.gov/search';

const SCIENCE_FIELDS = [
  'id', 'date_gmt', 'link', 'title', 'caption', 'alt_text', 'mime_type',
  'source_url', 'media_details',
].join(',');

// Order matters: the first match wins.
const TARGETS = [
  ['Orion Nebula', /orion/i],
  ['Carina Nebula', /carina[- ]nebula|carina nebula complex|roman[ _-]carina/i],
  ['11 Ursae Minoris', /\b11[- _](?:ursae[- _]minoris|umi)\b/i],
  ['Beta Carinae', /beta[- _]carina/i],
  ['Large Magellanic Cloud', /\blmc\b|magellanic/i],
  ['Fornax A', /fornax|ngc[ _-]?1316|ngc[ _-]?1317/i],
  ['Abell 3128', /abell|a3128|a3138/i],
  ['Galactic Center', /galactic[- _]cent|galaxy[- _]?cent|galcen|milky way/i],
];

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', deg: '°',
};

function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function plainText(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// "Roman_SCIPA_TL_Still_iPad.jpg" -> "Roman SCIPA TL Still iPad"
function tidyTitle(raw) {
  let t = plainText(raw);
  try { t = decodeURIComponent(t); } catch { /* keep as is */ }
  if (/\.(jpe?g|png|tiff?|gif)$/i.test(t) || (/_/.test(t) && !/\s/.test(t))) {
    t = t.replace(/\.(jpe?g|png|tiff?|gif)$/i, '').replace(/[_]+/g, ' ');
  }
  return t.replace(/\s+/g, ' ').trim();
}

function findTarget(text) {
  for (const [name, re] of TARGETS) if (re.test(text)) return name;
  return null;
}

async function getJson(url, timeoutMs = 30000) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const why = (err.cause && (err.cause.code || err.cause.message)) || err.name || 'network error';
    throw new Error(`${new URL(url).host} unreachable (${why})`);
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    err.status = res.status;
    throw err;
  }
  return { body: await res.json(), headers: res.headers };
}

// ---------------------------------------------------------------------------
// science.nasa.gov

// Some of the telescope's images are filed in the mission's general web-images/
// folder, next to logos, portraits and artwork. The folder says nothing there, so
// go by the text: published since first light, captioned as something an
// instrument or the telescope recorded, and not titled as a graphic.
const FIRST_LIGHT = '2026-12-01';
const ROMAN = "(?:NASA['\u2019]s )?(?:the )?(?:Nancy Grace )?Roman";
const RECORDED = [
  // "seen ... inside NASA's Roman Coronagraph Instrument", not "image shows the Wide Field Instrument"
  new RegExp(`\\b(?:seen|imaged|captured|observed|recorded|taken|image|view)\\b[^.]*\\b(?:by|from|with|using|inside) (?:the )?(?:${ROMAN}(?:['\u2019]s)? (?:Space Telescope['\u2019]s )?)?(?:Coronagraph|Wide Field) Instrument\\b`, 'i'),
  new RegExp(`\\b(?:seen|image|view)\\b[^.]*\\b(?:by|from) ${ROMAN}\\b`, 'i'),
  new RegExp(`\\b(?:imaged|captured|observed|recorded|taken)\\b[^.]*\\b(?:by|from|with|using) ${ROMAN}\\b`, 'i'),
];
const NOT_RECORDED = /infographic|illustration|artist|concept|simulat|render|logo|banner|certificate|poster|key art|screenshot|clean ?room|engineer|technician|portrait/i;

function isWebImageObservation(url, title, caption, date) {
  return /\/rst\/web-images\//.test(url)
    && String(date || '') >= FIRST_LIGHT
    && RECORDED.some((re) => re.test(caption))
    && !NOT_RECORDED.test(`${title} ${caption}`);
}

function classifyScience(url, title, caption, date) {
  // Charts and montages are published next to the images they explain.
  const graphic = /\bplot\b|graphic|montage|diagram|infographic/i.test(title);
  // A file directly in first-images/ (not in a target's folder) is a promo montage.
  if (/\/rst\/science\/first-images\/[^/]+$/.test(url)) return 'visualization';
  if (/\/rst\/science\/first-images\//.test(url)) return graphic ? 'visualization' : 'observation';
  if (/\/rst\/releases\//.test(url)) return graphic ? 'visualization' : 'observation';
  if (/\/rst\/commissioning\//.test(url)) return 'commissioning';
  if (!graphic && isWebImageObservation(url, title, caption, date)) return 'observation';
  if (/\/cds\/svs\//.test(url)) return 'visualization';
  if (/infographic|illustration|simulat|artist|diagram|lithograph/i.test(title)) return 'visualization';
  return 'mission';
}

// "The Roman trip to L2" is published as numbered frames with one shared title.
function frameTitle(title, path) {
  const m = /\/frame-0*(\d+)\.(?:jpe?g|png)$/i.exec(path);
  return m ? `${title} \u00b7 frame ${m[1]}` : title;
}

// Originals above these limits are not offered for in-browser viewing.
const VIEW_MAX_PIXELS = 120e6;
const VIEW_MAX_BYTES = 150 * 1024 * 1024;

function scienceItem(raw) {
  const url = String(raw.source_url || '');
  const md = raw.media_details || {};
  const width = Number(md.width) || 0;
  const height = Number(md.height) || 0;
  const title = tidyTitle(raw.title && raw.title.rendered);
  const caption = plainText(raw.caption && raw.caption.rendered);
  const alt = plainText(raw.alt_text);

  if (!/^https:\/\/assets\.science\.nasa\.gov\//.test(url)) return null;
  if (!/^image\/(jpeg|png)$/.test(raw.mime_type || '')) return null;
  if (!/\.(jpe?g|png)$/i.test(url)) return null;          // .tif renditions and the like
  if (Math.max(width, height) < 1000) return null;         // thumbnails and web stills
  // Placeholders NASA's own CMS leaves behind for video posters.
  if (/test video|test image|placeholder/i.test(title)) return null;
  let path = url;
  try { path = decodeURIComponent(url); } catch { /* keep */ }
  if (/yt[ _-]?thumb|[ _-]thumb\b|_thm\b|searchweb/i.test(path)) return null;
  // Other missions' images, podcast art and avatars that merely mention Roman.
  if (/\/missions\/(?!rst\/)[^/]+\//.test(path) || /\/podcasts\/|avat[ao]r/i.test(path)) return null;
  // Scientific Visualization Studio: keep full-size stills, not print/web renditions.
  if (/\/cds\/svs\//.test(path) && (/_print\.(jpe?g|png)$/i.test(path) || Math.max(width, height) < 1500)) return null;
  // The search is a plain text match on "roman": keep what is about the mission.
  const haystack = `${title} ${caption} ${alt} ${url}`;
  if (!/roman|\/rst\//i.test(haystack)) return null;

  let category = classifyScience(url, title, caption, raw.date_gmt);
  // An observation without a caption is a poster frame for a video or an article.
  if (category === 'observation' && /\/rst\/releases\//.test(url) && !caption && Math.max(width, height) <= 1920) {
    category = 'visualization';
  }

  // The descriptive file and folder names used elsewhere are missing in web-images/.
  const targetText = /\/rst\/web-images\//.test(url) ? `${title} ${path} ${caption}` : `${title} ${path}`;

  // The same asset has two addresses: /dynamicimage/assets/ resizes (and returns
  // a 1280 px default without parameters), /content/dam/ is the untouched file.
  const resizable = url.replace('/content/dam/', '/dynamicimage/assets/');
  const original = url.replace('/dynamicimage/assets/', '/content/dam/');
  const long = Math.max(width, height);
  const bytes = Number(md.filesize) || 0;
  const sized = (px) => `${resizable}?w=${px}&h=${px}&fit=clip`;
  const viewable = width * height <= VIEW_MAX_PIXELS && bytes <= VIEW_MAX_BYTES;
  return {
    id: `sci-${raw.id}`,
    source: 'science.nasa.gov',
    title: frameTitle(title, path),
    caption,
    alt,
    credit: plainText(md.credits) || 'NASA',
    date: raw.date_gmt ? `${raw.date_gmt}Z` : null,
    width,
    height,
    bytes,
    mime: raw.mime_type,
    category,
    target: category === 'observation' ? findTarget(targetText) : null,
    page: raw.link || null,
    original,
    // Never ask the resizer for more pixels than exist: it would upscale.
    upstream: {
      thumb: sized(640),
      view: long <= 2048 ? original : sized(2048),
      hi: long > 2048 ? (long <= 4096 ? original : sized(4096)) : null,
      orig: original,
    },
    levels: {
      view: Math.min(long, 2048),
      hi: long > 2048 ? Math.min(long, 4096) : null,
      orig: long > 4096 && viewable ? long : null,
    },
  };
}

async function fetchScience({ maxPages = 60, log = () => {} } = {}) {
  const byUrl = new Map();
  const pageUrl = (page) => `${SCIENCE_API}?search=roman&media_type=image&orderby=date&order=desc&per_page=100&page=${page}&_fields=${SCIENCE_FIELDS}`;
  const first = await getJson(pageUrl(1));
  const pages = Math.min(Number(first.headers.get('x-wp-totalpages')) || 1, maxPages);
  // Every remaining page, four at a time; results are merged newest first.
  const rest = new Array(Math.max(0, pages - 1));
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < rest.length) {
      const i = next++;
      rest[i] = (await getJson(pageUrl(i + 2), 45000)).body;
    }
  }));
  const bodies = [first.body, ...rest];
  for (let page = 1; page <= pages; page++) {
    for (const raw of bodies[page - 1]) {
      const item = scienceItem(raw);
      if (!item) continue;
      // The same asset is often attached to several posts: keep the best-described
      // copy and the earliest publication date.
      const key = item.original.replace('/content/dam/', '/dynamicimage/assets/');
      const seen = byUrl.get(key);
      if (!seen) { byUrl.set(key, item); continue; }
      const earliest = seen.date && item.date ? (seen.date < item.date ? seen.date : item.date) : (seen.date || item.date);
      const best = item.caption.length > seen.caption.length ? item : seen;
      best.date = earliest;
      byUrl.set(key, best);
    }
  }
  log(`science.nasa.gov: ${pages} pages read, ${byUrl.size} images kept`);
  return [...byUrl.values()];
}

// ---------------------------------------------------------------------------
// images.nasa.gov

function libraryItem(entry) {
  const data = entry.data && entry.data[0];
  if (!data || data.media_type !== 'image' || !/^[A-Za-z0-9_.~-]+$/.test(data.nasa_id || '')) return null;
  const links = (entry.links || []).filter((l) => l.render === 'image' && /^https:\/\/images-assets\.nasa\.gov\//.test(l.href || ''));
  if (!links.length) return null;
  const pick = (suffix) => links.find((l) => l.href.includes(`~${suffix}.`));
  const orig = pick('orig');
  const large = pick('large');
  const medium = pick('medium');
  const small = pick('small') || pick('thumb');
  const view = large || medium || orig || small;
  if (!view || !small) return null;
  // Only JPEG/PNG originals can be shown in a browser.
  const origOk = orig && /\.(jpe?g|png)$/i.test(orig.href) ? orig : null;
  const width = Number((origOk || view).width) || 0;
  const height = Number((origOk || view).height) || 0;
  const long = Math.max(width, height);
  const description = plainText(data.description);
  const title = tidyTitle(data.title);
  if (!/roman/i.test(`${title} ${description} ${(data.keywords || []).join(' ')}`)) return null;

  return {
    id: `lib-${data.nasa_id}`,
    source: 'images.nasa.gov',
    title,
    caption: description,
    alt: title,
    credit: [data.photographer, data.center ? `NASA ${data.center}` : 'NASA'].filter(Boolean).join(' / '),
    date: data.date_created || null,
    width,
    height,
    bytes: Number((origOk || view).size) || 0,
    mime: /\.png$/i.test(view.href) ? 'image/png' : 'image/jpeg',
    category: 'mission',
    target: null,
    page: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
    original: (origOk || view).href,
    upstream: {
      thumb: small.href,
      view: view.href,
      hi: null,
      orig: origOk && long > Math.max(Number(view.width) || 0, Number(view.height) || 0) ? origOk.href : null,
    },
    levels: {
      view: Math.max(Number(view.width) || 0, Number(view.height) || 0) || Math.min(long, 1920),
      hi: null,
      orig: origOk && long > Math.max(Number(view.width) || 0, Number(view.height) || 0) ? long : null,
    },
  };
}

async function fetchLibrary({ maxPages = 12, sinceYear, log = () => {} } = {}) {
  const items = new Map();
  for (let page = 1; page <= maxPages; page++) {
    const url = `${LIBRARY_API}?q=${encodeURIComponent('Roman Space Telescope')}&media_type=image&year_start=${sinceYear}&page_size=100&page=${page}`;
    const { body } = await getJson(url);
    const list = (body.collection && body.collection.items) || [];
    for (const entry of list) {
      const item = libraryItem(entry);
      if (item) items.set(item.id, item);
    }
    log(`images.nasa.gov page ${page}: ${items.size} images kept`);
    const total = body.collection && body.collection.metadata && body.collection.metadata.total_hits;
    if (list.length < 100 || (total && page * 100 >= total)) break;
  }
  return [...items.values()];
}

// ---------------------------------------------------------------------------

// Fetches both sources. A source that fails keeps its previous items, so a
// NASA outage never empties the site.
async function buildCatalog(previous, { log = () => {} } = {}) {
  const now = new Date();
  const prevItems = (previous && previous.items) || [];
  const sources = [];
  let items = [];

  const jobs = [
    ['science.nasa.gov', () => fetchScience({ log })],
    ['images.nasa.gov', () => fetchLibrary({ sinceYear: now.getUTCFullYear() - 1, log })],
  ];
  for (const [name, job] of jobs) {
    try {
      const got = await job();
      items = items.concat(got);
      sources.push({ name, ok: true, count: got.length });
    } catch (err) {
      const kept = prevItems.filter((i) => i.source === name);
      items = items.concat(kept);
      sources.push({ name, ok: false, count: kept.length, error: String(err.message || err) });
      log(`${name} failed: ${err.message || err}`);
    }
  }

  // An observation NASA no longer lists in its search stays in the archive.
  const have = new Set(items.map((i) => i.id));
  const urls = new Set(items.map((i) => i.original));
  for (const old of prevItems) {
    if (old.category === 'observation' && !have.has(old.id) && !urls.has(old.original)) items.push(old);
  }

  const known = new Map(prevItems.map((i) => [i.id, i.firstSeen]));
  const stamp = now.toISOString();
  let added = 0;
  for (const item of items) {
    item.firstSeen = known.get(item.id) || stamp;
    if (!known.has(item.id)) added++;
  }
  items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

  return {
    items,
    sources,
    checkedAt: stamp,
    added: prevItems.length ? added : 0,
    ok: sources.some((s) => s.ok),
  };
}

module.exports = { buildCatalog, USER_AGENT };
