#!/usr/bin/env node
// Roman Image Explorer - server.
//
// Checks NASA for new Nancy Grace Roman Space Telescope images on a schedule,
// downloads them into a local cache and serves the browser app. No npm
// dependencies: Node 20+ is all it needs.
//
//   GET  /api/catalog         the image catalogue + sync state
//   POST /api/sync            check NASA now (at most once a minute)
//   GET  /api/health          liveness / readiness
//   GET  /img/<id>/<level>    a cached image: thumb | view | hi | orig
//   GET  /*                   the static site in public/

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { buildCatalog, USER_AGENT } = require('./catalog');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const CATALOG_FILE = path.join(DATA_DIR, 'catalog.json');

const PORT = Number(process.env.PORT) || 8130;
const HOST = process.env.HOST || '0.0.0.0';
const SYNC_MINUTES = Math.max(5, Number(process.env.SYNC_INTERVAL_MIN) || 30);
const CACHE_MAX_BYTES = (Number(process.env.CACHE_MAX_MB) || 2560) * 1024 * 1024;
const MAX_IMAGE_BYTES = 200 * 1024 * 1024;
const MANUAL_SYNC_GAP_MS = 60 * 1000;
const PREFETCH = process.env.PREFETCH !== '0';

const LEVELS = new Set(['thumb', 'view', 'hi', 'orig']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---------------------------------------------------------------------------
// Catalogue state

let catalog = { items: [], sources: [], checkedAt: null, added: 0, ok: false };
let byId = new Map();
let publicCatalog = null;      // { json, gzip, etag } for /api/catalog
const sync = { running: false, lastAttempt: 0, lastError: null, changedAt: null, promise: null };

function setCatalog(next) {
  catalog = next;
  byId = new Map(next.items.map((i) => [i.id, i]));
  publicCatalog = null;
}

function catalogPayload() {
  if (publicCatalog) return publicCatalog;
  const items = catalog.items.map(({ upstream, ...rest }) => ({
    ...rest,
    // Which cached level the "Download original" button fetches; null = link to NASA.
    download: !upstream.orig ? 'view' : rest.bytes <= MAX_IMAGE_BYTES ? 'orig' : null,
  }));
  const body = {
    items,
    sync: {
      checkedAt: catalog.checkedAt,
      changedAt: sync.changedAt,
      running: sync.running,
      intervalMinutes: SYNC_MINUTES,
      sources: catalog.sources,
      error: sync.lastError,
    },
  };
  const json = Buffer.from(JSON.stringify(body));
  publicCatalog = {
    json,
    gzip: zlib.gzipSync(json),
    etag: `"${crypto.createHash('sha1').update(json).digest('hex').slice(0, 20)}"`,
  };
  return publicCatalog;
}

async function loadCatalog() {
  try {
    const saved = JSON.parse(await fsp.readFile(CATALOG_FILE, 'utf8'));
    if (saved && Array.isArray(saved.items)) {
      setCatalog(saved);
      sync.changedAt = saved.changedAt || saved.checkedAt;
      log(`catalogue loaded from disk: ${saved.items.length} images`);
    }
  } catch { /* first run */ }
}

function runSync(reason) {
  if (sync.running) return sync.promise;
  sync.running = true;
  sync.lastAttempt = Date.now();
  publicCatalog = null;
  sync.promise = (async () => {
    log(`sync started (${reason})`);
    try {
      const before = new Set(catalog.items.map((i) => i.id));
      const next = await buildCatalog(catalog, { log: (m) => log('  ' + m) });
      const changed = next.items.length !== before.size || next.items.some((i) => !before.has(i.id));
      if (changed || !sync.changedAt) sync.changedAt = next.checkedAt;
      next.changedAt = sync.changedAt;
      setCatalog(next);
      sync.lastError = next.sources.filter((s) => !s.ok).map((s) => s.error).join('; ') || null;
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tmp = `${CATALOG_FILE}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(next));
      await fsp.rename(tmp, CATALOG_FILE);
      log(`sync done: ${next.items.length} images, ${next.added} new`);
      if (PREFETCH) prefetch().catch((e) => log('prefetch stopped:', e.message));
    } catch (err) {
      sync.lastError = String(err.message || err);
      log('sync failed:', sync.lastError);
    } finally {
      sync.running = false;
      publicCatalog = null;
    }
  })();
  return sync.promise;
}

// ---------------------------------------------------------------------------
// Image cache: data/cache/<id>/<level>

const inFlight = new Map();     // file path -> Promise<{file, type}>
const cacheIndex = new Map();   // file path -> { size, used }
let cacheBytes = 0;

async function scanCache() {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  for (const dir of await fsp.readdir(CACHE_DIR)) {
    const full = path.join(CACHE_DIR, dir);
    let names;
    try { names = await fsp.readdir(full); } catch { continue; }
    for (const name of names) {
      const file = path.join(full, name);
      if (name.endsWith('.tmp')) { await fsp.rm(file, { force: true }); continue; }
      const st = await fsp.stat(file);
      cacheIndex.set(file, { size: st.size, used: st.mtimeMs });
      cacheBytes += st.size;
    }
  }
  log(`image cache: ${cacheIndex.size} files, ${(cacheBytes / 1048576).toFixed(0)} MB`);
}

async function evict() {
  if (cacheBytes <= CACHE_MAX_BYTES) return;
  const oldest = [...cacheIndex.entries()].sort((a, b) => a[1].used - b[1].used);
  for (const [file, meta] of oldest) {
    if (cacheBytes <= CACHE_MAX_BYTES * 0.9) break;
    await fsp.rm(file, { force: true });
    cacheIndex.delete(file);
    cacheBytes -= meta.size;
  }
}

function cachePath(item, level) {
  const ext = /\.png(\?|$)/i.test(item.upstream[level]) ? 'png' : 'jpg';
  return path.join(CACHE_DIR, item.id, `${level}.${ext}`);
}

const failures = new Map();     // file path -> { until, status, message }
const FAILURE_TTL_MS = 10 * 60 * 1000;

function upstreamError(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

async function openUpstream(url, level) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/*' },
      signal: AbortSignal.timeout(level === 'orig' ? 900000 : 120000),
    });
  } catch (err) {
    throw upstreamError(`NASA unreachable (${(err.cause && err.cause.code) || err.name})`);
  }
  if (!res.ok || !res.body) {
    if (res.body) res.body.cancel().catch(() => {});
    throw Object.assign(upstreamError(`NASA answered HTTP ${res.status}`), { upstream: res.status });
  }
  return res;
}

// tap: an optional http response that receives the bytes while they are being
// saved, so a large original starts arriving at once instead of after the
// whole file has been fetched.
async function download(item, level, file, tap) {
  let res;
  try {
    res = await openUpstream(item.upstream[level], level);
  } catch (err) {
    // A few older assets are not known to NASA's resizer: use the file itself.
    const fallback = item.upstream.orig;
    const small = item.bytes && item.bytes <= 12 * 1024 * 1024;
    if (err.upstream !== 404 || !fallback || fallback === item.upstream[level] || !small) throw err;
    res = await openUpstream(fallback, level);
  }
  const type = (res.headers.get('content-type') || '').split(';')[0];
  const declared = Number(res.headers.get('content-length')) || 0;
  if (!/^image\/(jpeg|png)$/.test(type) || declared > MAX_IMAGE_BYTES) {
    res.body.cancel().catch(() => {});
    throw upstreamError(declared > MAX_IMAGE_BYTES ? 'image too large' : `unexpected content type ${type}`);
  }

  const ext = type === 'image/png' ? '.png' : '.jpg';
  if (path.extname(file) !== ext) file = file.slice(0, -path.extname(file).length) + ext;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  let live = tap && !tap.destroyed ? tap : null;
  if (live) {
    live.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=604800',
      ...(declared ? { 'Content-Length': declared } : {}),
      ...SECURITY_HEADERS,
    });
    live.on('close', () => { live = null; });     // the download carries on for the cache
  }
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(res.body),
      async function* limit(source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) throw upstreamError('image too large');
          if (live && !live.write(chunk)) {
            // Respect a slow client, but never stall the cache for one.
            await Promise.race([
              new Promise((r) => live && live.once('drain', r)),
              new Promise((r) => setTimeout(r, 5000)),
            ]);
          }
          yield chunk;
        }
      },
      fs.createWriteStream(tmp),
    );
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    if (live) live.destroy();
    throw err;
  }
  if (live) live.end();
  cacheIndex.set(file, { size, used: Date.now() });
  cacheBytes += size;
  evict().catch(() => {});
  return file;
}

function cachedFile(item, level) {
  const base = path.join(CACHE_DIR, item.id, level);
  for (const ext of ['.jpg', '.png']) if (cacheIndex.has(base + ext)) return base + ext;
  return null;
}

// Resolves to { file, streamed }: the cached file, downloaded first if needed.
// streamed is true when the bytes have already been written to `tap`.
function ensureImage(item, level, tap) {
  const hit = cachedFile(item, level);
  if (hit) { cacheIndex.get(hit).used = Date.now(); return Promise.resolve({ file: hit, streamed: false }); }
  const key = path.join(CACHE_DIR, item.id, level);
  if (inFlight.has(key)) return inFlight.get(key).then((file) => ({ file, streamed: false }));
  const failed = failures.get(key);
  if (failed && failed.until > Date.now()) return Promise.reject(upstreamError(failed.message, failed.status));
  let usedTap = false;
  const job = download(item, level, cachePath(item, level), tap)
    .then((file) => { failures.delete(key); return file; })
    .catch((err) => {
      failures.set(key, { until: Date.now() + FAILURE_TTL_MS, status: err.status || 502, message: err.message });
      throw err;
    })
    .finally(() => inFlight.delete(key));
  usedTap = Boolean(tap);
  inFlight.set(key, job);
  return job.then((file) => ({ file, streamed: usedTap }));
}

// Download thumbnails for everything and the viewing size of the telescope's
// own images, so the gallery is instant and survives a NASA outage.
let prefetching = false;
async function prefetch() {
  if (prefetching) return;
  prefetching = true;
  try {
    const jobs = [];
    for (const item of catalog.items) {
      jobs.push([item, 'thumb']);
      if (item.category === 'observation') jobs.push([item, 'view']);
    }
    const todo = jobs.filter(([item, level]) => !cachedFile(item, level));
    if (!todo.length) return;
    log(`prefetch: downloading ${todo.length} images from NASA`);
    let failed = 0;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const [item, level] = todo[next++];
        if (!byId.has(item.id)) continue;
        try { await ensureImage(item, level); } catch { failed++; }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    log(`prefetch done${failed ? `, ${failed} failed` : ''}; cache ${(cacheBytes / 1048576).toFixed(0)} MB`);
  } finally {
    prefetching = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(buf);
}

function acceptsGzip(req) {
  return /\bgzip\b/.test(req.headers['accept-encoding'] || '');
}

async function serveImage(req, res, id, level) {
  const item = byId.get(id);
  if (!item || !LEVELS.has(level) || !item.upstream[level]) return send(res, 404, { error: 'No such image' });
  let file;
  try {
    // Large originals are relayed while they download; everything else is small
    // enough to fetch first and serve from disk.
    const relay = level === 'orig' && req.method === 'GET' && !req.headers['if-none-match'];
    const got = await ensureImage(item, level, relay ? res : null);
    if (got.streamed && res.headersSent) return undefined;
    file = got.file;
  } catch (err) {
    log(`image ${id}/${level} failed: ${err.message}`);
    if (res.headersSent) return res.destroy();
    return send(res, err.status || 502, { error: `NASA did not deliver this image (${err.message}). Try again in a few minutes.` });
  }
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    const gone = cacheIndex.get(file);              // evicted between lookup and read
    if (gone) { cacheBytes -= gone.size; cacheIndex.delete(file); }
    return send(res, 503, { error: 'Image is being refreshed, retry.' }, { 'Retry-After': '1' });
  }
  const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/jpeg',
    'Cache-Control': 'public, max-age=604800',
    ETag: etag,
    ...SECURITY_HEADERS,
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  headers['Content-Length'] = st.size;
  if (/[?&]download\b/.test(req.url)) {
    const base = (item.title || item.id).replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80) || item.id;
    headers['Content-Disposition'] = `attachment; filename="${base}${path.extname(file)}"`;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

const staticCache = new Map();  // file -> { mtimeMs, body, gzip, etag }

async function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Bad path' }); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
  let st;
  try { st = await fsp.stat(file); } catch { st = null; }
  if (!st || !st.isFile()) {
    return send(res, 404, '<!doctype html><title>Not found</title><p>Not found. <a href="/">Back to the image explorer</a>', {
      'Content-Type': 'text/html; charset=utf-8',
    });
  }
  let entry = staticCache.get(file);
  if (!entry || entry.mtimeMs !== st.mtimeMs) {
    const body = await fsp.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    entry = {
      mtimeMs: st.mtimeMs,
      body,
      type,
      gzip: /^(text\/|application\/(json|manifest)|image\/svg)/.test(type) ? zlib.gzipSync(body) : null,
      etag: `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 20)}"`,
    };
    staticCache.set(file, entry);
  }
  const headers = {
    'Content-Type': entry.type,
    'Cache-Control': 'no-cache',     // always revalidate: deploys show up at once
    ETag: entry.etag,
    Vary: 'Accept-Encoding',
    ...SECURITY_HEADERS,
  };
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }
  let body = entry.body;
  if (entry.gzip && acceptsGzip(req)) { body = entry.gzip; headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, { error: 'Bad request' }); }
  if (url.host !== 'localhost') return send(res, 400, { error: 'Bad request' });
  const p = url.pathname;

  if (p === '/api/sync') {
    if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
    const wait = MANUAL_SYNC_GAP_MS - (Date.now() - sync.lastAttempt);
    if (!sync.running && wait > 0) {
      return send(res, 429, { error: `NASA was checked moments ago. Try again in ${Math.ceil(wait / 1000)} s.` },
        { 'Retry-After': String(Math.ceil(wait / 1000)) });
    }
    await runSync('requested');
    return send(res, 200, catalogPayload().json);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });

  if (p === '/api/health') {
    return send(res, 200, {
      ok: true,
      images: catalog.items.length,
      checkedAt: catalog.checkedAt,
      syncing: sync.running,
      cacheMB: Math.round(cacheBytes / 1048576),
    });
  }

  if (p === '/api/catalog') {
    const payload = catalogPayload();
    const headers = { ETag: payload.etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match'] === payload.etag) { res.writeHead(304, { ...headers, ...SECURITY_HEADERS }); return res.end(); }
    if (acceptsGzip(req)) return send(res, 200, payload.gzip, { ...headers, 'Content-Encoding': 'gzip' });
    return send(res, 200, payload.json, headers);
  }

  const img = /^\/img\/([A-Za-z0-9_.~-]{1,120})\/([a-z]+)$/.exec(p);
  if (img) return serveImage(req, res, img[1], img[2]);
  if (p.startsWith('/api/') || p.startsWith('/img/')) return send(res, 404, { error: 'Not found' });

  return serveStatic(req, res, p);
}

async function main() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await scanCache();
  await loadCatalog();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('request failed:', req.method, req.url, err.stack || err);
      if (!res.headersSent) send(res, 500, { error: 'Internal error' });
      else res.destroy();
    });
  });
  server.listen(PORT, HOST, () => log(`Roman Image Explorer on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/  (data: ${DATA_DIR})`));

  runSync('startup');
  setInterval(() => runSync('scheduled'), SYNC_MINUTES * 60 * 1000).unref();

  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => { console.error(err); process.exit(1); });
