// The image viewer: pan/zoom, adjustments and measurements for one image.
//
// Coordinates: the view, regions, profiles and sources are all kept in *image
// pixels* of the full-resolution original, whatever resolution level is loaded.
// The analysis buffer is the loaded level (capped), `bufScale` converts.

import { Renderer } from './render.js';
import { COLORMAPS, lut, paintBar } from './colormaps.js';
import * as A from './analysis.js';
import { drawHistogram, drawProfile } from './charts.js';
import { $, h, fmtDate, fmtBytes, fmtMP, fmtInt, download, slug, toast, CATEGORY_LABEL } from './util.js';

const DEFAULTS = {
  black: 0, white: 255, stretch: 0, gamma: 1, bright: 0, contrast: 1, sat: 1,
  channel: 0, map: 'none', invert: false, sharpen: 0, edge: false, smooth: true,
};

const PRESETS = [
  ['Original', {}],
  ['Faint detail', { stretch: 3 }],
  ['Punchy', { contrast: 1.35, sat: 1.3, sharpen: 0.6 }],
  ['Negative', { channel: 4, map: 'gray', invert: true }],
  ['Heat map', { channel: 4, map: 'inferno', stretch: 1 }],
  ['Structure', { edge: true, map: 'gray', stretch: 1 }],
];

const STRETCH_HINT = [
  'Linear: output is proportional to input. The image as NASA published it.',
  'Square root: lifts mid-tones moderately. A common first look at nebulae.',
  'Logarithmic: strongly lifts the faintest pixels; bright cores compress.',
  'Asinh: linear for faint pixels, logarithmic for bright ones. Shows faint structure without burning out stars.',
  'Histogram equalisation: spreads brightness values so each is used equally often. Maximum local contrast, not photometric.',
];

const LEVEL_NAME = { view: 'Standard', hi: 'High', orig: 'Full resolution' };
const SLIDERS = [
  ['sBlack', 'black', (v) => String(v)],
  ['sWhite', 'white', (v) => String(v)],
  ['sGamma', 'gamma', (v) => v.toFixed(2)],
  ['sBright', 'bright', (v) => (v > 0 ? '+' : '') + v.toFixed(2)],
  ['sContrast', 'contrast', (v) => v.toFixed(2) + '×'],
  ['sSat', 'sat', (v) => v.toFixed(2) + '×'],
  ['sSharpen', 'sharpen', (v) => v.toFixed(2)],
];

export function createViewer(nav) {
  const stage = $('stage');
  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  let renderer = null;
  let glError = null;
  try { renderer = new Renderer($('gl')); } catch (err) { glError = err; }

  const S = {
    open: false,
    item: null, list: [], index: -1,
    native: { w: 1, h: 1 },
    view: { cx: 0, cy: 0, zoom: 1 },
    fitZoom: 1,
    p: { ...DEFAULTS },
    tool: 'pan',
    level: null, loadedLevel: null, loading: null, autoTried: new Set(),
    buf: null, bufScale: 1, bufCapped: false, hist: null,
    region: null, profile: null, profileData: null, sources: null, showSources: true,
    compare: false, split: 0.5,
    scale: 0,
    cursor: null,
    dirty: true,
    space: false,
  };
  const dpr = () => Math.min(window.devicePixelRatio || 1, 2);
  const size = () => ({ w: stage.clientWidth, h: stage.clientHeight });

  // ------------------------------------------------------------- geometry
  const toImg = (sx, sy) => {
    const { w, h: hh } = size();
    return { x: S.view.cx + (sx - w / 2) / S.view.zoom, y: S.view.cy + (sy - hh / 2) / S.view.zoom };
  };
  const toScreen = (x, y) => {
    const { w, h: hh } = size();
    return { x: (x - S.view.cx) * S.view.zoom + w / 2, y: (y - S.view.cy) * S.view.zoom + hh / 2 };
  };
  const maxZoom = () => {
    const tex = renderer && renderer.hasImage ? renderer.texW : S.native.w;
    return Math.max(4, 24 * (tex / S.native.w));
  };

  function computeFit() {
    const { w, h: hh } = size();
    S.fitZoom = Math.min(w / S.native.w, hh / S.native.h) * 0.94 || 1;
  }
  function clampView() {
    const v = S.view;
    v.zoom = Math.max(S.fitZoom * 0.5, Math.min(maxZoom(), v.zoom));
    v.cx = Math.max(0, Math.min(S.native.w, v.cx));
    v.cy = Math.max(0, Math.min(S.native.h, v.cy));
  }
  function fit() {
    computeFit();
    S.view = { cx: S.native.w / 2, cy: S.native.h / 2, zoom: S.fitZoom };
    changedView();
  }
  function zoomAt(factor, sx, sy) {
    const { w, h: hh } = size();
    if (sx == null) { sx = w / 2; sy = hh / 2; }
    const before = toImg(sx, sy);
    S.view.zoom *= factor;
    clampView();
    S.view.cx = before.x - (sx - w / 2) / S.view.zoom;
    S.view.cy = before.y - (sy - hh / 2) / S.view.zoom;
    changedView();
  }
  function setZoom(z) { zoomAt(z / S.view.zoom); }

  function changedView() {
    clampView();
    S.dirty = true;
    const pct = S.view.zoom * 100;
    $('zVal').textContent = `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
    $('roZoom').textContent = `zoom ${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
    updateMinimap();
    maybeUpgrade();
  }

  // ------------------------------------------------------------- drawing
  function frame() {
    requestAnimationFrame(frame);
    if (!S.open || !S.dirty) return;
    S.dirty = false;
    const { w, h: hh } = size();
    const d = dpr();
    if (renderer) {
      renderer.resize(w, hh, d);
      renderer.draw(S.view, S.native, S.p, d, S.compare ? S.split * w : null);
    }
    drawOverlay(w, hh, d);
  }

  function drawOverlay(w, hh, d) {
    if (overlay.width !== Math.round(w * d) || overlay.height !== Math.round(hh * d)) {
      overlay.width = Math.round(w * d);
      overlay.height = Math.round(hh * d);
    }
    const c = octx;
    c.setTransform(d, 0, 0, d, 0, 0);
    c.clearRect(0, 0, w, hh);
    c.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    c.lineWidth = 1.5;

    if (S.sources && S.showSources) {
      c.strokeStyle = 'rgba(102, 224, 255, 0.95)';
      c.lineWidth = 1.2;
      const list = S.sources.sources;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        const p = toScreen(s.x, s.y);
        if (p.x < -20 || p.y < -20 || p.x > w + 20 || p.y > hh + 20) continue;
        const r = Math.max(5, Math.min(40, s.fwhm * S.view.zoom * 1.2));
        c.beginPath();
        c.arc(p.x, p.y, r, 0, Math.PI * 2);
        c.stroke();
      }
    }

    if (S.region) {
      const a = toScreen(S.region.x0, S.region.y0), b = toScreen(S.region.x1, S.region.y1);
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), rw = Math.abs(b.x - a.x), rh = Math.abs(b.y - a.y);
      c.fillStyle = 'rgba(242, 178, 92, 0.08)';
      c.fillRect(x, y, rw, rh);
      c.strokeStyle = '#0b0d12'; c.lineWidth = 3; c.strokeRect(x, y, rw, rh);
      c.strokeStyle = '#f2b25c'; c.lineWidth = 1.5; c.strokeRect(x, y, rw, rh);
      label(c, `${fmtInt(Math.abs(S.region.x1 - S.region.x0))} × ${fmtInt(Math.abs(S.region.y1 - S.region.y0))} px`, x, y - 6, '#f2b25c');
    }

    if (S.profile) {
      const a = toScreen(S.profile.a.x, S.profile.a.y), b = toScreen(S.profile.b.x, S.profile.b.y);
      for (const [color, width] of [['#0b0d12', 4], ['#ffffff', 1.5]]) {
        c.strokeStyle = color; c.lineWidth = width;
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
      }
      for (const [p, t] of [[a, 'A'], [b, 'B']]) {
        c.fillStyle = '#ffffff'; c.beginPath(); c.arc(p.x, p.y, 3.5, 0, Math.PI * 2); c.fill();
        label(c, t, p.x + 7, p.y - 7, '#ffffff');
      }
    }

    if (S.compare) {
      const x = Math.round(S.split * w) + 0.5;
      c.strokeStyle = 'rgba(0,0,0,0.6)'; c.lineWidth = 3;
      c.beginPath(); c.moveTo(x, 0); c.lineTo(x, hh); c.stroke();
      c.strokeStyle = '#ffffff'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(x, 0); c.lineTo(x, hh); c.stroke();
      c.fillStyle = '#ffffff';
      c.beginPath(); c.arc(x, hh / 2, 9, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#0b0d12';
      c.beginPath(); c.moveTo(x - 5, hh / 2); c.lineTo(x - 1.5, hh / 2 - 4); c.lineTo(x - 1.5, hh / 2 + 4); c.fill();
      c.beginPath(); c.moveTo(x + 5, hh / 2); c.lineTo(x + 1.5, hh / 2 - 4); c.lineTo(x + 1.5, hh / 2 + 4); c.fill();
      c.textAlign = 'right'; label(c, 'ADJUSTED', x - 12, 20, '#ffffff', 'right');
      label(c, 'ORIGINAL', x + 12, 20, '#ffffff', 'left');
    }

    if (S.scale > 0) drawScaleBar(c, w, hh);
  }

  function label(c, text, x, y, color, align = 'left') {
    c.textAlign = align;
    c.textBaseline = 'alphabetic';
    const m = c.measureText(text).width;
    const bx = align === 'right' ? x - m - 4 : x - 4;
    c.fillStyle = 'rgba(7, 9, 13, 0.78)';
    c.fillRect(bx, y - 11, m + 8, 15);
    c.fillStyle = color;
    c.fillText(text, x, y);
  }

  function drawScaleBar(c, w, hh) {
    // Pick a round angular length close to 120 screen pixels.
    const arcsecPerScreen = S.scale / S.view.zoom;
    const target = 120 * arcsecPerScreen;
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000];
    let len = steps[0];
    for (const s of steps) if (s <= target) len = s;
    const px = len / arcsecPerScreen;
    const text = len >= 3600 ? `${len / 3600}°` : len >= 60 ? `${len / 60}′` : `${len}″`;
    const x = w - 18 - px, y = hh - 22;
    c.strokeStyle = '#0b0d12'; c.lineWidth = 4;
    c.beginPath(); c.moveTo(x, y); c.lineTo(x + px, y); c.stroke();
    c.strokeStyle = '#ffffff'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(x, y - 4); c.lineTo(x, y); c.lineTo(x + px, y); c.lineTo(x + px, y - 4); c.stroke();
    label(c, text, x + px / 2, y - 8, '#ffffff', 'center');
  }

  // ------------------------------------------------------------- minimap
  function updateMinimap() {
    const mini = $('minimap');
    const { w, h: hh } = size();
    const vw = w / S.view.zoom, vh = hh / S.view.zoom;
    const whole = vw >= S.native.w * 0.98 && vh >= S.native.h * 0.98;
    mini.hidden = whole || !S.item;
    if (mini.hidden) return;
    const r = $('miniRect');
    const x0 = Math.max(0, (S.view.cx - vw / 2) / S.native.w), x1 = Math.min(1, (S.view.cx + vw / 2) / S.native.w);
    const y0 = Math.max(0, (S.view.cy - vh / 2) / S.native.h), y1 = Math.min(1, (S.view.cy + vh / 2) / S.native.h);
    r.style.left = `${x0 * 100}%`;
    r.style.top = `${y0 * 100}%`;
    r.style.width = `${Math.max(0, x1 - x0) * 100}%`;
    r.style.height = `${Math.max(0, y1 - y0) * 100}%`;
  }
  function minimapJump(e) {
    const box = $('miniImg').getBoundingClientRect();
    S.view.cx = ((e.clientX - box.left) / box.width) * S.native.w;
    S.view.cy = ((e.clientY - box.top) / box.height) * S.native.h;
    changedView();
  }
  $('minimap').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    $('minimap').setPointerCapture(e.pointerId);
    minimapJump(e);
  });
  $('minimap').addEventListener('pointermove', (e) => { if (e.buttons) minimapJump(e); });

  // ------------------------------------------------------------- loading
  function levelsFor(item) {
    const out = [['view', item.levels.view]];
    if (item.levels.hi) out.push(['hi', item.levels.hi]);
    if (item.levels.orig) out.push(['orig', item.levels.orig]);
    return out;
  }

  function fillLevels() {
    const sel = $('level');
    sel.replaceChildren();
    for (const [key, px] of levelsFor(S.item)) {
      const extra = key === 'orig' && S.item.bytes ? `, ${fmtBytes(S.item.bytes)}` : '';
      const full = px >= Math.max(S.item.width, S.item.height);
      sel.append(h('option', { value: key }, `${full ? LEVEL_NAME.orig : LEVEL_NAME[key]} · ${fmtInt(px)} px${extra}`));
    }
    sel.disabled = sel.options.length < 2;
  }

  async function loadLevel(level, { quiet = false } = {}) {
    if (!renderer) return;
    if (S.loading) S.loading.abort();
    const ctl = new AbortController();
    S.loading = ctl;
    const item = S.item;
    S.level = level;
    $('level').value = level;
    $('stageError').hidden = true;
    const loader = $('loader');
    const px = fmtInt(item.levels[level] || 0);
    $('loaderText').textContent = quiet ? `Loading more detail (${px} px)…` : `Loading ${LEVEL_NAME[level].toLowerCase()} image (${px} px)…`;
    $('loaderBar').style.width = '0%';
    loader.hidden = false;
    loader.classList.toggle('quiet', quiet);

    try {
      const res = await fetch(`img/${encodeURIComponent(item.id)}/${level}`, { signal: ctl.signal });
      if (!res.ok) {
        let msg = `The server answered ${res.status}.`;
        try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
        throw new Error(msg);
      }
      const total = Number(res.headers.get('content-length')) || 0;
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (total) $('loaderBar').style.width = `${Math.min(100, (got / total) * 100).toFixed(1)}%`;
      }
      const blob = new Blob(chunks, { type: res.headers.get('content-type') || 'image/jpeg' });
      $('loaderText').textContent = 'Decoding…';
      let bmp = await createImageBitmap(blob);
      if (ctl.signal.aborted) { bmp.close(); return; }
      const long = Math.max(bmp.width, bmp.height);
      if (long > renderer.maxTexture) {
        const k = renderer.maxTexture / long;
        const small = await createImageBitmap(bmp, { resizeWidth: Math.floor(bmp.width * k), resizeHeight: Math.floor(bmp.height * k), resizeQuality: 'high' });
        bmp.close();
        bmp = small;
        toast(`This device can show at most ${fmtInt(renderer.maxTexture)} px; the image was reduced to fit.`);
      }
      if (ctl.signal.aborted) { bmp.close(); return; }

      if (item.levels[level] && Math.max(bmp.width, bmp.height) < item.levels[level] * 0.9 && long <= renderer.maxTexture) {
        toast(`NASA delivered ${fmtInt(Math.max(bmp.width, bmp.height))} px instead of the ${fmtInt(item.levels[level])} px it lists for this image.`, 7000);
      }
      if (!item.width || !item.height) {         // metadata without dimensions
        S.native = { w: bmp.width, h: bmp.height };
        fit();
      }
      renderer.setImage(bmp);
      buildBuffer(bmp);
      bmp.close();
      S.loadedLevel = level;
      S.loading = null;
      loader.hidden = true;
      $('roRes').textContent = `${fmtInt(renderer.texW)} × ${fmtInt(renderer.texH)} px loaded` +
        (level !== 'orig' && item.levels.orig ? ' · full resolution available' : '');
      syncControls();
      updateBasis();
      refreshAnalysis();
      changedView();
    } catch (err) {
      if (ctl.signal.aborted) return;
      S.loading = null;
      loader.hidden = true;
      if (S.loadedLevel) {
        S.level = S.loadedLevel;
        $('level').value = S.loadedLevel;
        toast(`Could not load the ${LEVEL_NAME[level].toLowerCase()} image: ${err.message}`);
      } else {
        $('stageErrorText').textContent = `This image could not be loaded. ${err.message}`;
        $('stageError').hidden = false;
      }
    }
  }

  // When the user zooms past what is loaded, fetch the next level once.
  function maybeUpgrade() {
    if (!renderer || !renderer.hasImage || S.loading || S.loadedLevel !== 'view' || !S.item.levels.hi) return;
    if (S.autoTried.has(S.item.id)) return;
    const texZoom = S.view.zoom * dpr() * (S.native.w / renderer.texW);
    if (texZoom > 1.15) {
      S.autoTried.add(S.item.id);
      loadLevel('hi', { quiet: true });
    }
  }

  function buildBuffer(bmp) {
    const cap = (navigator.deviceMemory && navigator.deviceMemory <= 2) || Math.min(screen.width, screen.height) < 700 ? 2048 : 4096;
    const k = Math.min(1, cap / Math.max(bmp.width, bmp.height));
    S.bufCapped = k < 1;
    const w = Math.max(1, Math.round(bmp.width * k)), hh = Math.max(1, Math.round(bmp.height * k));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = hh;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, w, hh);
    try {
      S.buf = ctx.getImageData(0, 0, w, hh);
    } catch {
      S.buf = null;
    }
    cv.width = cv.height = 0;
    S.bufScale = S.buf ? S.buf.width / S.native.w : 1;
    S.hist = S.buf ? A.histogram(S.buf) : null;
    drawMainHist();
  }

  // ------------------------------------------------------------- adjust
  function drawMainHist() {
    if (!S.hist || $('pane-adjust').hidden) return;
    drawHistogram($('histCanvas'), S.hist, { log: $('histLog').checked, marks: { black: S.p.black, white: S.p.white } });
  }

  function syncControls() {
    for (const [id, key, fmt] of SLIDERS) {
      const el = $(id);
      el.value = S.p[key];
      el.nextElementSibling.textContent = fmt(Number(S.p[key]));
      el.closest('.slider').classList.toggle('changed', S.p[key] !== DEFAULTS[key]);
    }
    $('sStretch').value = S.p.stretch;
    $('stretchHint').textContent = STRETCH_HINT[S.p.stretch];
    $('sMap').value = S.p.map;
    paintBar($('mapBar'), S.p.map);
    $('mapBar').hidden = S.p.map === 'none';
    $('sInvert').checked = S.p.invert;
    $('sEdge').checked = S.p.edge;
    $('sSmooth').checked = S.p.smooth;
    for (const b of $('channelSeg').children) b.setAttribute('aria-pressed', String(Number(b.dataset.ch) === S.p.channel));
    $('sSat').disabled = S.p.channel !== 0 || S.p.map !== 'none' || S.p.edge;
    $('sSharpen').disabled = S.p.edge;
    const changed = Object.keys(DEFAULTS).some((k) => k !== 'smooth' && S.p[k] !== DEFAULTS[k]);
    $('resetBtn').disabled = !changed;
    $('tab-adjust').classList.toggle('flag', changed);
    for (const b of $('presets').children) {
      const want = { ...DEFAULTS, ...PRESETS[Number(b.dataset.i)][1], smooth: S.p.smooth };
      b.setAttribute('aria-pressed', String(Object.keys(DEFAULTS).every((k) => want[k] === S.p[k])));
    }
    if (renderer && S.p.map !== 'none') renderer.setLut(lut(S.p.map));
    if (renderer && S.hist && S.p.stretch === 4) renderer.setCdf(A.cdfTable(S.hist.l, S.hist.n, S.p.black, S.p.white));
    drawMainHist();
    S.dirty = true;
  }

  function setParams(patch) {
    Object.assign(S.p, patch);
    if (S.p.white <= S.p.black) {
      if ('black' in patch) S.p.white = Math.min(255, S.p.black + 1);
      else S.p.black = Math.max(0, S.p.white - 1);
    }
    syncControls();
  }
  function resetParams() { S.p = { ...DEFAULTS, smooth: S.p.smooth }; syncControls(); }

  for (const [id, key] of SLIDERS) {
    const el = $(id);
    el.addEventListener('input', () => setParams({ [key]: Number(el.value) }));
    el.addEventListener('dblclick', () => setParams({ [key]: DEFAULTS[key] }));
    el.title = 'Double-click to reset';
  }
  $('sStretch').addEventListener('change', (e) => setParams({ stretch: Number(e.target.value) }));
  for (const [value, name] of COLORMAPS) $('sMap').append(h('option', { value }, name));
  $('sMap').addEventListener('change', (e) => setParams({ map: e.target.value }));
  $('sInvert').addEventListener('change', (e) => setParams({ invert: e.target.checked }));
  $('sEdge').addEventListener('change', (e) => setParams({ edge: e.target.checked }));
  $('sSmooth').addEventListener('change', (e) => setParams({ smooth: e.target.checked }));
  $('histLog').addEventListener('change', drawMainHist);
  $('channelSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) setParams({ channel: Number(b.dataset.ch) });
  });
  $('resetBtn').addEventListener('click', resetParams);
  $('autoBtn').addEventListener('click', () => {
    if (!S.hist) return;
    const black = A.percentile(S.hist.l, S.hist.n, 0.005);
    const white = Math.max(black + 1, A.percentile(S.hist.l, S.hist.n, 0.998));
    setParams({ black, white });
    toast(`Levels set to ${black}–${white} (0.5th to 99.8th percentile of luminance).`);
  });
  PRESETS.forEach(([name, patch], i) => {
    $('presets').append(h('button', {
      type: 'button', class: 'chip', dataset: { i }, 'aria-pressed': 'false',
      onclick: () => { S.p = { ...DEFAULTS, ...patch, smooth: S.p.smooth }; syncControls(); },
    }, name));
  });

  // ------------------------------------------------------------- analyse
  const unit = () => (S.scale > 0 ? '″' : 'px');
  const toUnit = (px) => (S.scale > 0 ? px * S.scale : px);
  const fmtLen = (px) => (S.scale > 0 ? `${(px * S.scale).toFixed(px * S.scale < 10 ? 2 : 1)}″` : `${px.toFixed(1)} px`);

  function updateBasis() {
    const el = $('anaBasis');
    if (!S.buf) { el.textContent = 'Measurements are unavailable: this device could not hold the pixels in memory.'; return; }
    const k = 1 / S.bufScale;
    el.replaceChildren(
      'Measured on the ', h('b', null, `${fmtInt(S.buf.width)} × ${fmtInt(S.buf.height)} px`), ' currently loaded',
      k <= 1.01 ? ' (full resolution)'
        : S.bufCapped ? ` (1 measured pixel = ${k.toFixed(2)} image pixels; this is the most this device can measure at once)`
          : ` (1 measured pixel = ${k.toFixed(2)} image pixels; choose a higher resolution in the toolbar for finer measurements)`,
      '. Values are 8-bit display units, 0–255, of NASA\'s processed image: good for relative comparisons, not calibrated flux.',
    );
  }

  const bufRect = (r) => ({ x0: r.x0 * S.bufScale, y0: r.y0 * S.bufScale, x1: r.x1 * S.bufScale, y1: r.y1 * S.bufScale });
  function viewRect() {
    const { w, h: hh } = size();
    const a = toImg(0, 0), b = toImg(w, hh);
    return {
      x0: Math.round(Math.max(0, a.x)), y0: Math.round(Math.max(0, a.y)),
      x1: Math.round(Math.min(S.native.w, b.x)), y1: Math.round(Math.min(S.native.h, b.y)),
    };
  }

  function showRegion() {
    const out = $('regionOut');
    $('regionClearBtn').hidden = !S.region;
    if (!S.region || !S.buf) { out.hidden = true; $('regionHint').hidden = false; S.dirty = true; return; }
    const r = bufRect(S.region);
    const hist = A.histogram(S.buf, r);
    if (hist.n < 4) { out.hidden = true; return; }
    $('regionHint').hidden = true;
    out.hidden = false;
    const x = Math.min(S.region.x0, S.region.x1), y = Math.min(S.region.y0, S.region.y1);
    const rw = Math.abs(S.region.x1 - S.region.x0), rh = Math.abs(S.region.y1 - S.region.y0);
    $('regionBox').textContent =
      `x ${fmtInt(x)}  y ${fmtInt(y)}   ${fmtInt(rw)} × ${fmtInt(rh)} px` +
      (S.scale > 0 ? `  (${fmtLen(rw)} × ${fmtLen(rh)})` : '') + `   ${fmtInt(hist.n)} measured px`;
    const table = $('regionTable');
    table.replaceChildren(h('thead', null, h('tr', null, ...['', 'Mean', 'Median', 'σ', 'Min', 'Max'].map((t) => h('th', { scope: 'col' }, t)))));
    const body = h('tbody');
    for (const [key, name] of [['r', 'Red'], ['g', 'Green'], ['b', 'Blue'], ['l', 'Luminance']]) {
      const s = A.channelStats(hist[key], hist.n);
      body.append(h('tr', null,
        h('th', { scope: 'row', class: `ch-${key}` }, name),
        h('td', null, s.mean.toFixed(1)), h('td', null, s.median), h('td', null, s.std.toFixed(1)),
        h('td', null, s.min), h('td', null, s.max)));
    }
    table.append(body);
    const sat = Math.max(...['r', 'g', 'b'].map((c) => hist[c][255] / hist.n));
    if (sat > 0.0005) body.append(h('tr', null, h('td', { colspan: 6, class: 'warn' }, `${(sat * 100).toFixed(2)} % of pixels are saturated (255) in at least one channel: means are a lower bound.`)));
    drawHistogram($('regionHist'), hist, { log: true });
    S.dirty = true;
  }

  function showProfile() {
    const out = $('profileOut');
    if (!S.profile || !S.buf) { out.hidden = true; $('profileHint').hidden = false; S.profileData = null; S.dirty = true; return; }
    const a = { x: S.profile.a.x * S.bufScale, y: S.profile.a.y * S.bufScale };
    const b = { x: S.profile.b.x * S.bufScale, y: S.profile.b.y * S.bufScale };
    const prof = A.lineProfile(S.buf, a, b);
    S.profileData = prof;
    const lenNative = Math.hypot(S.profile.b.x - S.profile.a.x, S.profile.b.y - S.profile.a.y);
    if (lenNative < 2) { out.hidden = true; return; }
    $('profileHint').hidden = true;
    out.hidden = false;
    const fw = A.profileFwhm(prof.l);
    const perSample = lenNative / (prof.n - 1);
    const bits = [`A→B ${fmtLen(lenNative)}`];
    if (fw) bits.push(`peak ${Math.round(fw.amplitude + fw.base)} at ${fmtLen(fw.peak * perSample)}`, `FWHM ${fmtLen(fw.fwhm * perSample)}`);
    else bits.push('no clear peak to measure a width');
    $('profileInfo').textContent = bits.join('   ');
    drawProfile($('profileCanvas'), prof, {
      length: toUnit(lenNative), unit: unit(),
      mark: fw ? { from: fw.peak - fw.fwhm / 2, to: fw.peak + fw.fwhm / 2 } : null,
    });
    S.dirty = true;
  }

  function showSources() {
    const res = S.sources;
    $('detectOut').hidden = !res;
    $('detectClearBtn').hidden = !res;
    $('detectCsvBtn').hidden = !res || !res.sources.length;
    S.dirty = true;
    if (!res) return;
    const list = res.sources;
    const areaPx = res.areaNative;
    const fwhms = list.filter((s) => !s.saturated).map((s) => s.fwhm);
    const summary = $('detectSummary');
    summary.replaceChildren();
    const row = (k, v) => summary.append(h('div', null, h('dt', null, k), h('dd', null, v)));
    row('Sources', res.truncated ? `${fmtInt(res.total)} found, brightest ${fmtInt(list.length)} kept` : fmtInt(list.length));
    row('Searched area', `${(areaPx / 1e6).toFixed(2)} MP${S.scale > 0 ? ` (${((areaPx * S.scale * S.scale) / 3600).toFixed(1)} arcmin²)` : ''}`);
    row('Surface density', S.scale > 0
      ? `${((res.total || list.length) / ((areaPx * S.scale * S.scale) / 3600)).toFixed(1)} per arcmin²`
      : `${fmtInt((res.total || list.length) / (areaPx / 1e6))} per megapixel`);
    if (fwhms.length) row('Median FWHM', fmtLen(A.median(fwhms)));
    row('Saturated', fmtInt(list.filter((s) => s.saturated).length));
    if (res.step > 1) row('Note', `Region was sampled every ${res.step} pixels to stay responsive; draw a smaller region for full sampling.`);

    const table = $('detectTable');
    table.replaceChildren(h('thead', null, h('tr', null, ...['#', 'x', 'y', 'Peak', 'Flux', 'FWHM'].map((t) => h('th', { scope: 'col' }, t)))));
    const body = h('tbody');
    const fx = (v) => Math.floor(v).toLocaleString('en-US');
    list.slice(0, 12).forEach((s, i) => {
      body.append(h('tr', {
        tabindex: 0, title: 'Centre the view on this source',
        onclick: () => goTo(s),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goTo(s); } },
      },
      h('td', null, i + 1), h('td', null, fx(s.x)), h('td', null, fx(s.y)),
      h('td', null, s.saturated ? 'sat.' : s.peak.toFixed(0)), h('td', null, fmtInt(s.flux)), h('td', null, (s.extended ? '> ' : '') + fmtLen(s.fwhm))));
    });
    table.append(body);
    if (!list.length) table.replaceChildren(h('caption', null, 'Nothing above the threshold. Lower it, or pick an area with stars.'));
  }

  function goTo(s) {
    S.view.cx = s.x; S.view.cy = s.y;
    S.view.zoom = Math.max(S.view.zoom, Math.min(maxZoom(), 4 / Math.max(1, S.native.w / (renderer ? renderer.texW : S.native.w))));
    changedView();
  }

  function detect() {
    if (!S.buf) return;
    const region = S.region || viewRect();
    const btn = $('detectBtn');
    btn.disabled = true;
    btn.textContent = 'Detecting…';
    // Let the button repaint before the (synchronous) search.
    setTimeout(() => {
      try {
        const res = A.detectSources(S.buf, bufRect(region), { k: Number($('sSigma').value) });
        const k = 1 / S.bufScale;
        // Everything in image pixels: lengths scale by k, summed flux by k squared.
        res.sources = res.sources.map((s) => ({ ...s, x: s.x * k, y: s.y * k, fwhm: s.fwhm * k, flux: s.flux * k * k }));
        res.areaNative = res.rect.w * res.rect.h * k * k;
        res.total = res.total ?? res.sources.length;
        S.sources = res;
        S.showSources = true;
        showSources();
      } finally {
        btn.disabled = false;
        btn.textContent = 'Detect sources';
      }
    }, 30);
  }

  function refreshAnalysis() {
    showRegion();
    showProfile();
    if (S.sources) { S.sources = null; showSources(); }
  }

  $('regionViewBtn').addEventListener('click', () => { S.region = viewRect(); showRegion(); });
  $('regionClearBtn').addEventListener('click', () => { S.region = null; showRegion(); });
  $('profileClearBtn').addEventListener('click', () => { S.profile = null; showProfile(); });
  $('profileCsvBtn').addEventListener('click', () => {
    const p = S.profileData;
    if (!p) return;
    const lenNative = Math.hypot(S.profile.b.x - S.profile.a.x, S.profile.b.y - S.profile.a.y);
    const rows = ['distance_px,x,y,red,green,blue,luminance'];
    for (let i = 0; i < p.n; i++) {
      const t = i / (p.n - 1);
      rows.push([
        (t * lenNative).toFixed(2),
        (S.profile.a.x + (S.profile.b.x - S.profile.a.x) * t).toFixed(1),
        (S.profile.a.y + (S.profile.b.y - S.profile.a.y) * t).toFixed(1),
        p.r[i].toFixed(1), p.g[i].toFixed(1), p.b[i].toFixed(1), p.l[i].toFixed(1),
      ].join(','));
    }
    download(`${slug(S.item.title)}-profile.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }));
  });
  $('sSigma').addEventListener('input', (e) => { e.target.nextElementSibling.textContent = `${Number(e.target.value).toFixed(1)} σ`; });
  $('sSigma').dispatchEvent(new Event('input'));
  $('detectBtn').addEventListener('click', detect);
  $('detectClearBtn').addEventListener('click', () => { S.sources = null; showSources(); });
  $('detectCsvBtn').addEventListener('click', () => {
    if (!S.sources) return;
    const rows = ['id,x_px,y_px,peak,flux,fwhm_px,snr,saturated'];
    S.sources.sources.forEach((s, i) => rows.push([i + 1, s.x.toFixed(2), s.y.toFixed(2), s.peak.toFixed(1), s.flux.toFixed(0), s.fwhm.toFixed(2), s.snr.toFixed(1), s.saturated ? 1 : 0].join(',')));
    download(`${slug(S.item.title)}-sources.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }));
  });
  $('sScale').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    S.scale = Number.isFinite(v) && v >= 0.0001 && v <= 3600 ? v : 0;
    showRegion(); showProfile(); if (S.sources) showSources();
    S.dirty = true;
  });

  // ------------------------------------------------------------- pointer
  const pointers = new Map();
  let drag = null;     // { kind, ... }

  function localXY(e) {
    const box = stage.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }

  function setTool(tool) {
    S.tool = tool;
    for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
    stage.dataset.tool = tool;
    if (tool !== 'pan') selectTab('analyse');
  }

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.minimap, .help, .stage-error')) return;
    stage.focus({ preventScroll: true });
    const p = localXY(e);
    pointers.set(e.pointerId, p);
    stage.setPointerCapture(e.pointerId);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      drag = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return;
    }
    const { w } = size();
    if (S.compare && Math.abs(p.x - S.split * w) < 14) { drag = { kind: 'split' }; return; }
    const panning = S.tool === 'pan' || S.space || e.button === 1 || e.button === 2;
    if (panning) { drag = { kind: 'pan', last: p, moved: false }; stage.classList.add('grabbing'); return; }
    const at = toImg(p.x, p.y);
    const inside = { x: Math.max(0, Math.min(S.native.w, at.x)), y: Math.max(0, Math.min(S.native.h, at.y)) };
    if (S.tool === 'region') { S.region = { x0: inside.x, y0: inside.y, x1: inside.x, y1: inside.y }; drag = { kind: 'region' }; }
    if (S.tool === 'profile') { S.profile = { a: inside, b: inside }; drag = { kind: 'profile' }; }
    S.dirty = true;
  });

  stage.addEventListener('pointermove', (e) => {
    const p = localXY(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
    updateReadout(p);
    if (!drag) {
      if (S.compare) {
        const { w } = size();
        stage.classList.toggle('ew', Math.abs(p.x - S.split * w) < 14);
      }
      return;
    }
    if (drag.kind === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      S.view.cx -= (mid.x - drag.mid.x) / S.view.zoom;
      S.view.cy -= (mid.y - drag.mid.y) / S.view.zoom;
      zoomAt(dist / drag.dist, mid.x, mid.y);
      drag.dist = dist; drag.mid = mid;
    } else if (drag.kind === 'pan') {
      S.view.cx -= (p.x - drag.last.x) / S.view.zoom;
      S.view.cy -= (p.y - drag.last.y) / S.view.zoom;
      drag.last = p; drag.moved = true;
      changedView();
    } else if (drag.kind === 'split') {
      S.split = Math.max(0.02, Math.min(0.98, p.x / size().w));
      S.dirty = true;
    } else {
      const at = toImg(p.x, p.y);
      const x = Math.max(0, Math.min(S.native.w, at.x)), y = Math.max(0, Math.min(S.native.h, at.y));
      if (drag.kind === 'region') { S.region.x1 = x; S.region.y1 = y; }
      if (drag.kind === 'profile') { S.profile.b = { x, y }; }
      S.dirty = true;
    }
  });

  function endPointer(e) {
    pointers.delete(e.pointerId);
    stage.classList.remove('grabbing');
    if (!drag) return;
    const kind = drag.kind;
    if (kind === 'pinch') { drag = pointers.size ? { kind: 'pan', last: [...pointers.values()][0], moved: true } : null; return; }
    drag = null;
    if (kind === 'region') {
      if (Math.abs(S.region.x1 - S.region.x0) * S.view.zoom < 4 || Math.abs(S.region.y1 - S.region.y0) * S.view.zoom < 4) S.region = null;
      else for (const key of ['x0', 'y0', 'x1', 'y1']) S.region[key] = Math.round(S.region[key]);
      showRegion();
    }
    if (kind === 'profile') {
      if (Math.hypot(S.profile.b.x - S.profile.a.x, S.profile.b.y - S.profile.a.y) * S.view.zoom < 4) S.profile = null;
      showProfile();
    }
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);
  stage.addEventListener('pointerleave', () => { if (!drag) updateReadout(null); });
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  stage.addEventListener('dblclick', (e) => {
    if (e.target.closest('.minimap, .help')) return;
    const p = localXY(e);
    zoomAt(e.shiftKey ? 0.5 : 2, p.x, p.y);
  });
  stage.addEventListener('wheel', (e) => {
    if (e.target.closest('.help')) return;
    e.preventDefault();
    const p = localXY(e);
    const delta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
    zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.012 : 0.0018)), p.x, p.y);
  }, { passive: false });

  function updateReadout(p) {
    if (!p || !S.buf) {
      $('roPos').textContent = 'x —  y —';
      $('roVal').textContent = 'R —  G —  B —  L —';
      return;
    }
    const at = toImg(p.x, p.y);
    const px = at.x >= 0 && at.y >= 0 && at.x < S.native.w && at.y < S.native.h ? A.pixelAt(S.buf, at.x * S.bufScale, at.y * S.bufScale) : null;
    if (!px) { updateReadout(null); return; }
    $('roPos').textContent = `x ${String(Math.floor(at.x)).padStart(5)}  y ${String(Math.floor(at.y)).padStart(5)}`;
    const f = (v) => String(Math.round(v)).padStart(3);
    $('roVal').textContent = `R ${f(px.r)}  G ${f(px.g)}  B ${f(px.b)}  L ${f(px.l)}`;
  }

  // ------------------------------------------------------------- toolbar
  for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => setTool(b.dataset.tool));
  $('zIn').addEventListener('click', () => zoomAt(1.5));
  $('zOut').addEventListener('click', () => zoomAt(1 / 1.5));
  $('zFit').addEventListener('click', fit);
  $('zVal').addEventListener('click', () => setZoom(1));
  $('level').addEventListener('change', (e) => {
    const level = e.target.value;
    S.autoTried.add(S.item.id);
    if (level === 'orig' && S.item.bytes > 40e6) {
      toast(`Downloading ${fmtBytes(S.item.bytes)} at full resolution. This can take a while and needs a lot of memory.`, 7000);
    }
    loadLevel(level);
  });
  function toggleCompare(on = !S.compare) {
    S.compare = on;
    $('compareBtn').setAttribute('aria-pressed', String(on));
    stage.classList.remove('ew');
    S.dirty = true;
  }
  $('compareBtn').addEventListener('click', () => toggleCompare());

  function exportView() {
    if (!renderer || !renderer.hasImage) return;
    const { w, h: hh } = size();
    renderer.resize(w, hh, dpr());
    renderer.draw(S.view, S.native, S.p, dpr(), null);
    $('gl').toBlob((blob) => {
      if (blob) download(`${slug(S.item.title)}-view.png`, blob);
      S.dirty = true;
    }, 'image/png');
  }
  $('exportBtn').addEventListener('click', exportView);

  function toggleFull() {
    const el = $('viewer');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => toast('Full screen is not available here.'));
  }
  $('fullBtn').addEventListener('click', toggleFull);
  if (!document.fullscreenEnabled) $('fullBtn').hidden = true;

  function toggleHelp(on = $('help').hidden) {
    $('help').hidden = !on;
    $('helpBtn').setAttribute('aria-expanded', String(on));
  }
  $('helpBtn').addEventListener('click', () => toggleHelp());

  function togglePanel(on = $('panel').hidden) {
    $('panel').hidden = !on;
    $('vPanelBtn').setAttribute('aria-pressed', String(on));
    onResize();
  }
  $('vPanelBtn').addEventListener('click', () => togglePanel());

  function selectTab(name) {
    if ($('panel').hidden) togglePanel(true);
    for (const t of ['info', 'adjust', 'analyse']) {
      $(`tab-${t}`).setAttribute('aria-selected', String(t === name));
      $(`tab-${t}`).tabIndex = t === name ? 0 : -1;
      $(`pane-${t}`).hidden = t !== name;
    }
    if (name === 'adjust') drawMainHist();
    if (name === 'analyse') { showRegion(); showProfile(); }
  }
  const tabNames = ['info', 'adjust', 'analyse'];
  tabNames.forEach((t, i) => {
    $(`tab-${t}`).addEventListener('click', () => selectTab(t));
    $(`tab-${t}`).addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      const next = tabNames[(i + step + 3) % 3];
      selectTab(next);
      $(`tab-${next}`).focus();
    });
  });

  $('retryBtn').addEventListener('click', () => loadLevel(S.level || 'view'));
  $('vBack').addEventListener('click', (e) => { e.preventDefault(); nav.back(); });
  $('vPrev').addEventListener('click', () => step(-1));
  $('vNext').addEventListener('click', () => step(1));
  function step(d) {
    const next = S.list[S.index + d];
    if (next) nav.go(next.id);
  }

  // ------------------------------------------------------------- keyboard
  window.addEventListener('keydown', (e) => {
    if (!S.open) return;
    if (e.key === ' ' && e.target === stage) { S.space = true; stage.classList.add('space'); e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.startsWith('Arrow') && e.target.closest && e.target.closest('[role="tab"], [role="tablist"], button, a, summary')) return;
    const tag = e.target.tagName;
    const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    if (e.key === 'Escape') {
      if (!$('help').hidden) { toggleHelp(false); return; }
      if (typing) { e.target.blur(); return; }
      if (document.fullscreenElement) return;
      nav.back();
      return;
    }
    if (typing) return;
    const pan = 80 / S.view.zoom;
    switch (e.key) {
      case '+': case '=': zoomAt(1.5); break;
      case '-': case '_': zoomAt(1 / 1.5); break;
      case '0': fit(); break;
      case '1': setZoom(1); break;
      case 'ArrowLeft': S.view.cx -= pan; changedView(); break;
      case 'ArrowRight': S.view.cx += pan; changedView(); break;
      case 'ArrowUp': S.view.cy -= pan; changedView(); break;
      case 'ArrowDown': S.view.cy += pan; changedView(); break;
      case 'v': case 'V': setTool('pan'); break;
      case 'r': case 'R': setTool('region'); break;
      case 'l': case 'L': setTool('profile'); break;
      case 'c': case 'C': toggleCompare(); break;
      case 'x': case 'X': resetParams(); toast('Adjustments reset.', 1800); break;
      case '[': step(-1); break;
      case ']': step(1); break;
      case 's': case 'S': exportView(); break;
      case 'f': case 'F': toggleFull(); break;
      case 'p': case 'P': togglePanel(); break;
      case '?': toggleHelp(); break;
      default: return;
    }
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => { if (e.key === ' ') { S.space = false; stage.classList.remove('space'); } });

  function onResize() {
    if (!S.open) return;
    const wasFit = Math.abs(S.view.zoom - S.fitZoom) < 1e-9;
    computeFit();
    if (wasFit) S.view.zoom = S.fitZoom;
    changedView();
  }
  new ResizeObserver(onResize).observe(stage);

  // ------------------------------------------------------------- details
  function fillDetails(item) {
    $('iTag').textContent = [CATEGORY_LABEL[item.category], item.target].filter(Boolean).join(' · ');
    $('iTitle').textContent = item.title;
    $('iCaption').textContent = item.caption || item.alt || 'NASA published this image without a caption.';
    const facts = $('iFacts');
    facts.replaceChildren();
    const row = (k, v) => v && facts.append(h('div', null, h('dt', null, k), h('dd', null, v)));
    row('Target', item.target);
    row('Published', fmtDate(item.date));
    if (item.width && item.height) row('Full size', `${fmtInt(item.width)} × ${fmtInt(item.height)} px (${fmtMP(item.width, item.height)})`);
    row('File', [item.mime === 'image/png' ? 'PNG, lossless' : 'JPEG', fmtBytes(item.bytes)].filter(Boolean).join(', '));
    row('Credit', item.credit);
    row('Source', item.source);
    $('iNasa').href = item.page || item.original;
    const dl = $('iDownload');
    dl.href = item.download ? `img/${encodeURIComponent(item.id)}/${item.download}?download` : item.original;
    if (item.download) dl.removeAttribute('target'); else { dl.target = '_blank'; dl.rel = 'noopener'; }
    dl.textContent = `Download original${item.bytes ? ` (${fmtBytes(item.bytes)})` : ''}`;
    $('iNote').textContent = item.category === 'observation'
      ? 'A processed colour composite: visible and infrared exposures through several filters, stretched and mapped to red, green and blue for display. The numbers you measure here are 8-bit display values, useful for comparing brightness and structure within the image, but they are not calibrated fluxes and the colours are representative, not what an eye would see.'
      : item.category === 'visualization'
        ? 'An illustration, simulation or video still produced for outreach, not data recorded by the telescope. The tools work on it as on any picture.'
        : 'A photograph or rendering documenting the mission, not data recorded by the telescope. The tools work on it as on any picture.';
  }

  // ------------------------------------------------------------- open/close
  function open(item, list) {
    const same = S.item && S.item.id === item.id;
    S.open = true;
    S.list = list && list.some((i) => i.id === item.id) ? list : [item];
    S.index = S.list.findIndex((i) => i.id === item.id);
    $('vPos').textContent = S.list.length > 1 ? `${S.index + 1} / ${S.list.length}` : '';
    $('vPrev').disabled = S.index <= 0;
    $('vNext').disabled = S.index >= S.list.length - 1;
    if (same) { S.dirty = true; return; }

    if (S.loading) { S.loading.abort(); S.loading = null; }
    S.item = item;
    S.native = { w: item.width || 2048, h: item.height || 2048 };
    S.loadedLevel = null;
    S.buf = null; S.hist = null;
    S.region = null; S.profile = null; S.profileData = null; S.sources = null;
    S.p = { ...DEFAULTS, smooth: S.p.smooth };
    if (renderer) renderer.clearImage();
    toggleCompare(false);
    toggleHelp(false);

    $('vTitle').textContent = item.title;
    $('vSub').textContent = [item.target, fmtDate(item.date), item.width ? `${fmtInt(item.width)} × ${fmtInt(item.height)} px` : null].filter(Boolean).join('  ·  ');
    document.title = `${item.title} · Roman Image Explorer`;
    $('miniImg').src = `img/${encodeURIComponent(item.id)}/thumb`;
    $('minimap').classList.toggle('tall', item.height > item.width);
    fillDetails(item);
    fillLevels();
    syncControls();
    showSources();
    updateReadout(null);
    $('roRes').textContent = '';
    selectTab('info');
    $('pane-info').scrollTop = 0;

    if (glError) {
      $('stageErrorText').textContent = 'This browser cannot display the viewer: WebGL 2 is unavailable. Try a current version of Chrome, Firefox, Edge or Safari.';
      $('stageError').hidden = false;
      $('retryBtn').hidden = true;
      return;
    }
    // Layout must be visible before sizes are read.
    requestAnimationFrame(() => {
      fit();
      loadLevel('view');
      stage.focus({ preventScroll: true });
    });
  }

  function close() {
    S.open = false;
    if (S.loading) { S.loading.abort(); S.loading = null; }
    if (document.fullscreenElement) document.exitFullscreen();
  }

  setTool('pan');
  requestAnimationFrame(frame);
  return { open, close };
}
