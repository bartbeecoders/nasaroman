// Colour maps as 256-entry RGBA lookup tables, interpolated from anchor colours.
// viridis / inferno / magma are the perceptually uniform matplotlib maps.

const STOPS = {
  gray: ['#000000', '#ffffff'],
  viridis: ['#440154', '#482878', '#3e4a89', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'],
  inferno: ['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'],
  magma: ['#000004', '#140e36', '#3b0f70', '#641a80', '#8c2981', '#b73779', '#de4968', '#f7705c', '#fe9f6d', '#fecf92', '#fcfdbf'],
  heat: ['#000000', '#5a0000', '#c21500', '#ff6a00', '#ffd000', '#ffffff'],
  cool: ['#000000', '#06224d', '#0b5fa5', '#25a7d9', '#9be4f5', '#ffffff'],
};

export const COLORMAPS = [
  ['none', 'Natural colour'],
  ['gray', 'Greyscale'],
  ['viridis', 'Viridis'],
  ['inferno', 'Inferno'],
  ['magma', 'Magma'],
  ['heat', 'Heat'],
  ['cool', 'Ice'],
];

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

const cache = new Map();

export function lut(name) {
  const key = STOPS[name] ? name : 'gray';
  if (cache.has(key)) return cache.get(key);
  const stops = STOPS[key].map(hex);
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (stops.length - 1);
    const a = Math.min(Math.floor(t), stops.length - 2);
    const f = t - a;
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(stops[a][c] + (stops[a + 1][c] - stops[a][c]) * f);
    out[i * 4 + 3] = 255;
  }
  cache.set(key, out);
  return out;
}

export function paintBar(canvas, name) {
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(256, 1);
  img.data.set(lut(name === 'none' ? 'gray' : name));
  ctx.putImageData(img, 0, 0);
}
