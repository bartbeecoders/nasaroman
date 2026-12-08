// Small canvas plots: histogram and line profile.

const COLORS = { r: '#ff6b6b', g: '#4fd08a', b: '#6aa8ff', l: '#e8eaee' };
const GRID = 'rgba(255,255,255,0.09)';
const TEXT = '#8b94a3';
const FONT = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

function prepare(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = canvas.clientWidth || canvas.width;
  const cssH = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.font = FONT;
  return { ctx, w: cssW, h: cssH };
}

// hist: { r, g, b, l: Uint32Array(256) }. marks: { black, white } optional.
export function drawHistogram(canvas, hist, { log = true, channels = ['l', 'r', 'g', 'b'], marks = null } = {}) {
  const { ctx, w, h } = prepare(canvas);
  const pad = { l: 4, r: 4, t: 4, b: 14 };
  const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
  const f = log ? (v) => Math.log1p(v) : (v) => v;

  let top = 0;
  for (const c of channels) {
    const bins = hist[c];
    // Ignore the two end bins when scaling: clipped black and white dominate.
    for (let i = 1; i < 255; i++) if (bins[i] > top) top = bins[i];
  }
  if (!top) for (const c of channels) for (let i = 0; i < 256; i++) if (hist[c][i] > top) top = hist[c][i];
  const scale = f(top) || 1;

  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1;
  ctx.fillStyle = TEXT;
  ctx.textBaseline = 'top';
  for (const v of [0, 64, 128, 192, 255]) {
    const x = pad.l + (v / 255) * pw;
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, pad.t); ctx.lineTo(Math.round(x) + 0.5, pad.t + ph); ctx.stroke();
    ctx.textAlign = v === 0 ? 'left' : v === 255 ? 'right' : 'center';
    ctx.fillText(String(v), x, pad.t + ph + 3);
  }

  // Luminance as a filled area, the colour channels as lines over it.
  for (const c of channels) {
    const bins = hist[c];
    ctx.beginPath();
    if (c === 'l') ctx.moveTo(pad.l, pad.t + ph);
    for (let i = 0; i < 256; i++) {
      const x = pad.l + (i / 255) * pw;
      const y = pad.t + ph - Math.min(1, f(bins[i]) / scale) * ph;
      if (i === 0 && c !== 'l') ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    if (c === 'l') {
      ctx.lineTo(pad.l + pw, pad.t + ph);
      ctx.closePath();
      ctx.fillStyle = 'rgba(232, 234, 238, 0.22)';
      ctx.fill();
    } else {
      ctx.strokeStyle = COLORS[c];
      ctx.lineWidth = 1.2;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  }

  if (marks) {
    const xb = pad.l + (marks.black / 255) * pw, xw = pad.l + (marks.white / 255) * pw;
    ctx.fillStyle = 'rgba(7,9,13,0.62)';
    ctx.fillRect(pad.l, pad.t, Math.max(0, xb - pad.l), ph);
    ctx.fillRect(xw, pad.t, Math.max(0, pad.l + pw - xw), ph);
    ctx.strokeStyle = '#f2b25c';
    ctx.lineWidth = 1.5;
    for (const x of [xb, xw]) { ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke(); }
  }
}

function niceStep(range, target) {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * mag;
}

// profile: { n, length, r, g, b, l }. xScale converts sample index to the unit shown.
export function drawProfile(canvas, profile, { channels = ['r', 'g', 'b', 'l'], length, unit = 'px', mark = null } = {}) {
  const { ctx, w, h } = prepare(canvas);
  const pad = { l: 28, r: 6, t: 6, b: 16 };
  const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
  const total = length ?? profile.length;

  ctx.strokeStyle = GRID;
  ctx.fillStyle = TEXT;
  ctx.lineWidth = 1;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  for (const v of [0, 64, 128, 192, 255]) {
    const y = Math.round(pad.t + ph - (v / 255) * ph) + 0.5;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
    ctx.fillText(String(v), pad.l - 4, y);
  }
  ctx.textBaseline = 'top';
  const step = niceStep(total || 1, 4);
  for (let v = 0; v <= total + 1e-9; v += step) {
    const x = pad.l + (v / (total || 1)) * pw;
    ctx.textAlign = v === 0 ? 'left' : x > pad.l + pw - 14 ? 'right' : 'center';
    ctx.fillText(`${+v.toFixed(2)}${v === 0 ? ' ' + unit : ''}`, x, pad.t + ph + 4);
  }

  if (mark) {
    const xa = pad.l + (mark.from / (profile.n - 1)) * pw, xb = pad.l + (mark.to / (profile.n - 1)) * pw;
    ctx.fillStyle = 'rgba(242,178,92,0.16)';
    ctx.fillRect(xa, pad.t, xb - xa, ph);
  }

  for (const c of channels) {
    const v = profile[c];
    ctx.beginPath();
    for (let i = 0; i < profile.n; i++) {
      const x = pad.l + (i / (profile.n - 1)) * pw;
      const y = pad.t + ph - (Math.min(255, v[i]) / 255) * ph;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.strokeStyle = COLORS[c];
    ctx.lineWidth = c === 'l' ? 1.6 : 1;
    ctx.globalAlpha = c === 'l' ? 1 : 0.75;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

export const CHANNEL_COLORS = COLORS;
