// Measurements on the decoded pixels. Everything here works on a plain
// { data: Uint8ClampedArray (RGBA), width, height } buffer and in that buffer's
// pixel coordinates. Values are 8-bit display values, not calibrated flux.

export const LUMA = [0.2126, 0.7152, 0.0722]; // Rec. 709

export function clampRect(buf, r) {
  const x0 = Math.max(0, Math.min(buf.width, Math.floor(Math.min(r.x0, r.x1))));
  const x1 = Math.max(0, Math.min(buf.width, Math.ceil(Math.max(r.x0, r.x1))));
  const y0 = Math.max(0, Math.min(buf.height, Math.floor(Math.min(r.y0, r.y1))));
  const y1 = Math.max(0, Math.min(buf.height, Math.ceil(Math.max(r.y0, r.y1))));
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

export function histogram(buf, rect) {
  const { x0, y0, x1, y1 } = rect ? clampRect(buf, rect) : { x0: 0, y0: 0, x1: buf.width, y1: buf.height };
  const r = new Uint32Array(256), g = new Uint32Array(256), b = new Uint32Array(256), l = new Uint32Array(256);
  const d = buf.data;
  const w = buf.width;
  for (let y = y0; y < y1; y++) {
    let i = (y * w + x0) * 4;
    for (let x = x0; x < x1; x++, i += 4) {
      const R = d[i], G = d[i + 1], B = d[i + 2];
      r[R]++; g[G]++; b[B]++;
      l[(R * 0.2126 + G * 0.7152 + B * 0.0722 + 0.5) | 0]++;
    }
  }
  return { r, g, b, l, n: Math.max(0, (x1 - x0) * (y1 - y0)) };
}

export function percentile(bins, n, p) {
  if (!n) return 0;
  const want = n * p;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += bins[i];
    if (acc >= want) return i;
  }
  return 255;
}

export function channelStats(bins, n) {
  if (!n) return null;
  let min = 255, max = 0, sum = 0, sum2 = 0;
  for (let i = 0; i < 256; i++) {
    const c = bins[i];
    if (!c) continue;
    if (i < min) min = i;
    if (i > max) max = i;
    sum += c * i;
    sum2 += c * i * i;
  }
  const mean = sum / n;
  return {
    min, max, mean,
    std: Math.sqrt(Math.max(0, sum2 / n - mean * mean)),
    median: percentile(bins, n, 0.5),
    saturated: bins[255] / n,
  };
}

// Cumulative distribution of luminance as a 256-entry table, indexed by the
// value *after* the levels step (so entry v describes input black + v/255 x range).
export function cdfTable(bins, n, black = 0, white = 255) {
  const cum = new Float64Array(256);
  let acc = 0;
  for (let i = 0; i < 256; i++) { acc += bins[i]; cum[i] = n ? acc / n : i / 255; }
  const lo = cum[Math.max(0, black - 1)] * (black > 0 ? 1 : 0);
  const span = Math.max(1e-9, cum[white] - lo);
  const out = new Uint8Array(256 * 4);
  for (let v = 0; v < 256; v++) {
    const input = Math.round(black + (v / 255) * (white - black));
    const t = Math.max(0, Math.min(1, (cum[input] - lo) / span));
    out[v * 4] = out[v * 4 + 1] = out[v * 4 + 2] = Math.round(t * 255);
    out[v * 4 + 3] = 255;
  }
  return out;
}

function sample(buf, x, y, out) {
  const w = buf.width, h = buf.height, d = buf.data;
  const fx = Math.max(0, Math.min(w - 1, x - 0.5));
  const fy = Math.max(0, Math.min(h - 1, y - 0.5));
  const xa = Math.floor(fx), ya = Math.floor(fy);
  const xb = Math.min(w - 1, xa + 1), yb = Math.min(h - 1, ya + 1);
  const tx = fx - xa, ty = fy - ya;
  for (let c = 0; c < 3; c++) {
    const p00 = d[(ya * w + xa) * 4 + c], p10 = d[(ya * w + xb) * 4 + c];
    const p01 = d[(yb * w + xa) * 4 + c], p11 = d[(yb * w + xb) * 4 + c];
    out[c] = (p00 * (1 - tx) + p10 * tx) * (1 - ty) + (p01 * (1 - tx) + p11 * tx) * ty;
  }
  return out;
}

export function pixelAt(buf, x, y) {
  const px = Math.floor(x), py = Math.floor(y);
  if (px < 0 || py < 0 || px >= buf.width || py >= buf.height) return null;
  const i = (py * buf.width + px) * 4;
  const d = buf.data;
  return { r: d[i], g: d[i + 1], b: d[i + 2], l: d[i] * LUMA[0] + d[i + 1] * LUMA[1] + d[i + 2] * LUMA[2] };
}

// Brightness along a line, one bilinear sample per pixel of length.
export function lineProfile(buf, a, b) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(2, Math.min(4096, Math.round(len) + 1));
  const r = new Float32Array(n), g = new Float32Array(n), bl = new Float32Array(n), l = new Float32Array(n);
  const px = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    sample(buf, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, px);
    r[i] = px[0]; g[i] = px[1]; bl[i] = px[2];
    l[i] = px[0] * LUMA[0] + px[1] * LUMA[1] + px[2] * LUMA[2];
  }
  return { n, length: len, r, g, b: bl, l };
}

// Full width at half maximum of the strongest peak in a 1-D profile, measured
// above the profile's own baseline (its 10th percentile). Null when the peak
// runs off either end.
export function profileFwhm(values) {
  const n = values.length;
  if (n < 5) return null;
  const sorted = Float32Array.from(values).sort();
  const base = sorted[Math.floor(n * 0.1)];
  let peak = 0;
  for (let i = 1; i < n; i++) if (values[i] > values[peak]) peak = i;
  const amp = values[peak] - base;
  if (amp < 15) return null;                 // a ripple, not a peak
  const half = base + amp / 2;
  let lo = peak, hi = peak;
  while (lo > 0 && values[lo] > half) lo--;
  while (hi < n - 1 && values[hi] > half) hi++;
  if (values[lo] > half || values[hi] > half) return null;
  const left = lo + (half - values[lo]) / (values[lo + 1] - values[lo] || 1);
  const right = hi - (half - values[hi]) / (values[hi - 1] - values[hi] || 1);
  return { fwhm: right - left, peak, amplitude: amp, base };
}

// ---------------------------------------------------------------------------
// Point-source detection.
//
// 1. Luminance of the region (decimated if the region is very large).
// 2. Background per 48 px mesh cell (median), interpolated bilinearly and
//    subtracted, so nebulosity does not count as signal.
// 3. 3x3 mean smoothing.
// 4. Noise per mesh cell, measured on the *smoothed* image itself as
//    1.4826 x MAD. Measuring it there is what makes "k sigma" mean k sigma:
//    JPEG and resampled pixels are correlated, so smoothing does not reduce
//    their noise by the textbook factor.
// 5. A source is the maximum of its 7x7 neighbourhood and exceeds k x noise.
//    Peaks on the blank border of a mosaic are skipped.
// 6. FWHM from the half-maximum area, then centroid and aperture flux with
//    radii that follow the measured size.

const MESH = 48;
const MAX_WORK_PIXELS = 6e6;
const NOISE_BIN = 0.125;          // display units per noise-histogram bin
const NOISE_BINS = 1024;          // covers +-64 units
const WIN = 14;                   // measurement window half-size

export function detectSources(buf, rect, { k = 6, limit = 4000 } = {}) {
  const R = clampRect(buf, rect);
  if (R.w < 16 || R.h < 16) return { sources: [], total: 0, step: 1, rect: R, truncated: false };
  const step = Math.max(1, Math.ceil(Math.sqrt((R.w * R.h) / MAX_WORK_PIXELS)));
  const w = Math.floor(R.w / step), h = Math.floor(R.h / step);
  const d = buf.data, bw = buf.width;

  const lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let i = ((R.y0 + y * step) * bw + R.x0) * 4;
    const row = y * w;
    for (let x = 0; x < w; x++, i += 4 * step) lum[row + x] = d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722;
  }

  const mx = Math.max(1, Math.round(w / MESH)), my = Math.max(1, Math.round(h / MESH));
  const bg = new Float32Array(mx * my), sg = new Float32Array(mx * my);
  const bins = new Uint32Array(256);
  const cells = [];
  for (let cy = 0; cy < my; cy++) {
    const ya = Math.floor((cy * h) / my), yb = Math.floor(((cy + 1) * h) / my);
    for (let cx = 0; cx < mx; cx++) {
      const xa = Math.floor((cx * w) / mx), xb = Math.floor(((cx + 1) * w) / mx);
      bins.fill(0);
      let n = 0;
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { bins[lum[y * w + x] | 0]++; n++; }
      // Median with linear interpolation inside the bin: better than 1 unit.
      const med = percentile(bins, n, 0.5);
      let below = 0;
      for (let i = 0; i < med; i++) below += bins[i];
      bg[cy * mx + cx] = med + (bins[med] ? (n / 2 - below) / bins[med] : 0.5);
      cells.push([xa, xb, ya, yb]);
    }
  }
  const meshAt = (arr, x, y) => {
    const fx = Math.max(0, Math.min(mx - 1, ((x + 0.5) * mx) / w - 0.5));
    const fy = Math.max(0, Math.min(my - 1, ((y + 0.5) * my) / h - 0.5));
    const xa = Math.floor(fx), ya = Math.floor(fy);
    const xb = Math.min(mx - 1, xa + 1), yb = Math.min(my - 1, ya + 1);
    const tx = fx - xa, ty = fy - ya;
    return (arr[ya * mx + xa] * (1 - tx) + arr[ya * mx + xb] * tx) * (1 - ty)
         + (arr[yb * mx + xa] * (1 - tx) + arr[yb * mx + xb] * tx) * ty;
  };

  const sub = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sub[y * w + x] = lum[y * w + x] - meshAt(bg, x, y);
  const sm = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      sm[i] = (sub[i - w - 1] + sub[i - w] + sub[i - w + 1] + sub[i - 1] + sub[i] + sub[i + 1] + sub[i + w - 1] + sub[i + w] + sub[i + w + 1]) / 9;
    }
  }

  // Noise of the smoothed image per cell: 1.4826 x median |value - median|.
  const nb = new Uint32Array(NOISE_BINS);
  const half = NOISE_BINS / 2;
  cells.forEach(([xa, xb, ya, yb], c) => {
    nb.fill(0);
    let n = 0;
    for (let y = ya; y < yb; y++) {
      for (let x = xa; x < xb; x++) {
        const q = Math.round(sm[y * w + x] / NOISE_BIN) + half;
        nb[q < 0 ? 0 : q >= NOISE_BINS ? NOISE_BINS - 1 : q]++;
        n++;
      }
    }
    let acc = 0, med = 0;
    for (; med < NOISE_BINS; med++) { acc += nb[med]; if (acc >= n / 2) break; }
    let inside = nb[med], spread = 0;
    while (inside < n / 2 && spread < NOISE_BINS) {
      spread++;
      if (med - spread >= 0) inside += nb[med - spread];
      if (med + spread < NOISE_BINS) inside += nb[med + spread];
    }
    // Floor: 8-bit quantisation alone gives a smoothed noise of ~0.1 unit.
    sg[c] = Math.max(0.15, 1.4826 * (spread + 0.5) * NOISE_BIN);
  });

  const RAD = 3;
  const found = [];
  for (let y = RAD; y < h - RAD; y++) {
    for (let x = RAD; x < w - RAD; x++) {
      const i = y * w + x;
      const v = sm[i];
      if (v < 0.75) continue;                      // below anything 8 bits can resolve
      const noise = meshAt(sg, x, y);
      if (v < k * noise) continue;
      let isMax = true;
      for (let dy = -RAD; dy <= RAD && isMax; dy++) {
        const row = (y + dy) * w + x;
        for (let dx = -RAD; dx <= RAD; dx++) {
          const u = sm[row + dx];
          if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) { isMax = false; break; }
        }
      }
      if (!isMax) continue;

      // Pass 1: size from the half-maximum area; reject blank mosaic borders.
      const peak = Math.max(sub[i], v);
      const halfMax = peak / 2;
      let area = 0, blank = 0, seen = 0;
      for (let dy = -WIN; dy <= WIN; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -WIN; dx <= WIN; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const r2 = dx * dx + dy * dy;
          if (r2 > WIN * WIN) continue;
          const j = yy * w + xx;
          if (sub[j] >= halfMax) area++;
          if (r2 <= 64) { seen++; if (lum[j] <= 3) blank++; }
        }
      }
      if (blank > seen * 0.12) continue;            // on the empty edge of a mosaic
      const fwhm = 2 * Math.sqrt(area / Math.PI);

      // Pass 2: centroid over the core, flux in an aperture of 1.5 x FWHM.
      const rc = Math.max(3, Math.min(WIN, fwhm * 0.75));
      const ra = Math.max(4, Math.min(WIN + 6, fwhm * 1.5));
      // The centroid window is re-centred until it settles, so a clipped
      // plateau (whose first pixel is a corner) still yields its middle.
      let cx = x, cy = y, ox = 0, oy = 0;
      for (let pass = 0; pass < 4; pass++) {
        let sx = 0, sy = 0, sw = 0;
        const r = Math.ceil(rc);
        for (let dy = -r; dy <= r; dy++) {
          const yy = cy + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -r; dx <= r; dx++) {
            const xx = cx + dx;
            if (xx < 0 || xx >= w || dx * dx + dy * dy > rc * rc) continue;
            const u = sub[yy * w + xx];
            if (u > 0) { sx += u * dx; sy += u * dy; sw += u; }
          }
        }
        ox = sw ? sx / sw : 0; oy = sw ? sy / sw : 0;
        const mxs = Math.round(ox), mys = Math.round(oy);
        if (!mxs && !mys) break;
        cx += mxs; cy += mys; ox -= mxs; oy -= mys;
      }
      let flux = 0;
      const rr = Math.ceil(ra);
      for (let dy = -rr; dy <= rr; dy++) {
        const yy = cy + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -rr; dx <= rr; dx++) {
          const xx = cx + dx;
          if (xx < 0 || xx >= w || dx * dx + dy * dy > ra * ra) continue;
          flux += sub[yy * w + xx];
        }
      }
      found.push({
        x: R.x0 + (cx + ox) * step + 0.5,
        y: R.y0 + (cy + oy) * step + 0.5,
        peak: sub[i],
        snr: v / noise,
        flux: flux * step * step,
        fwhm: fwhm * step,
        // The size estimate tops out when the star fills the measuring window.
        extended: fwhm >= WIN * 1.6,
        saturated: lum[i] >= 250,
      });
    }
  }
  found.sort((a, b) => b.flux - a.flux);
  const truncated = found.length > limit;
  return { sources: truncated ? found.slice(0, limit) : found, total: found.length, step, rect: R, truncated };
}

export function median(values) {
  if (!values.length) return NaN;
  const s = Float64Array.from(values).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
