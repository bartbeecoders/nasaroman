// WebGL2 renderer: draws one image with pan/zoom and applies every adjustment
// in a fragment shader, so sliders respond at full frame rate on large images.

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uImg;
uniform sampler2D uLut;
uniform sampler2D uCdf;
uniform vec2 uViewport;   // device pixels
uniform vec2 uCenter;     // image pixels at the viewport centre
uniform float uZoom;      // device pixels per image pixel
uniform vec2 uNative;     // image size in image pixels
uniform vec2 uTexel;      // 1 / texture size
uniform float uBlack, uWhite, uGamma, uBright, uContrast, uSat, uSharpen;
uniform int uStretch, uChannel, uMap;
uniform bool uInvert, uEdge;
uniform float uSplit;     // device x of the compare divider, < 0 when off
out vec4 outColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
const vec3 BG = vec3(0.027, 0.035, 0.051);

float curve(float x) {
  x = clamp(x, 0.0, 1.0);
  if (uStretch == 1) return sqrt(x);
  if (uStretch == 2) return log(1.0 + 100.0 * x) / log(101.0);
  if (uStretch == 3) return asinh(8.0 * x) / asinh(8.0);
  if (uStretch == 4) return texture(uCdf, vec2((x * 255.0 + 0.5) / 256.0, 0.5)).r;
  return x;
}

void main() {
  vec2 frag = vec2(gl_FragCoord.x, uViewport.y - gl_FragCoord.y);
  vec2 pos = uCenter + (frag - uViewport * 0.5) / uZoom;
  if (pos.x < 0.0 || pos.y < 0.0 || pos.x > uNative.x || pos.y > uNative.y) { outColor = vec4(BG, 1.0); return; }
  vec2 uv = pos / uNative;
  vec3 raw = texture(uImg, uv).rgb;
  if (uSplit >= 0.0 && gl_FragCoord.x > uSplit) { outColor = vec4(raw, 1.0); return; }

  vec3 c = raw;
  if (uEdge) {
    float tl = dot(texture(uImg, uv + uTexel * vec2(-1.0, -1.0)).rgb, LUMA);
    float tc = dot(texture(uImg, uv + uTexel * vec2( 0.0, -1.0)).rgb, LUMA);
    float tr = dot(texture(uImg, uv + uTexel * vec2( 1.0, -1.0)).rgb, LUMA);
    float ml = dot(texture(uImg, uv + uTexel * vec2(-1.0,  0.0)).rgb, LUMA);
    float mr = dot(texture(uImg, uv + uTexel * vec2( 1.0,  0.0)).rgb, LUMA);
    float bl = dot(texture(uImg, uv + uTexel * vec2(-1.0,  1.0)).rgb, LUMA);
    float bc = dot(texture(uImg, uv + uTexel * vec2( 0.0,  1.0)).rgb, LUMA);
    float br = dot(texture(uImg, uv + uTexel * vec2( 1.0,  1.0)).rgb, LUMA);
    float gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
    float gy = (bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr);
    c = vec3(length(vec2(gx, gy)));
  } else if (uSharpen > 0.0) {
    vec3 blur = (texture(uImg, uv + uTexel * vec2(-1.0, 0.0)).rgb + texture(uImg, uv + uTexel * vec2(1.0, 0.0)).rgb +
                 texture(uImg, uv + uTexel * vec2(0.0, -1.0)).rgb + texture(uImg, uv + uTexel * vec2(0.0, 1.0)).rgb) * 0.25;
    c = c + uSharpen * (c - blur);
  }

  // Levels: map [black, white] to [0, 1].
  c = clamp((c - uBlack) / max(uWhite - uBlack, 1.0 / 255.0), 0.0, 1.0);

  bool mono = uChannel != 0 || uMap != 0 || uEdge;
  if (mono) {
    float v = uChannel == 1 ? c.r : uChannel == 2 ? c.g : uChannel == 3 ? c.b : dot(c, LUMA);
    v = curve(v);
    v = pow(v, 1.0 / uGamma);
    v = (v - 0.5) * uContrast + 0.5 + uBright;
    v = clamp(v, 0.0, 1.0);
    if (uInvert) v = 1.0 - v;
    if (uMap != 0) {
      c = texture(uLut, vec2((v * 255.0 + 0.5) / 256.0, 0.5)).rgb;
    } else if (uChannel == 1) { c = vec3(v, 0.0, 0.0); }
    else if (uChannel == 2) { c = vec3(0.0, v, 0.0); }
    else if (uChannel == 3) { c = vec3(0.0, 0.0, v); }
    else c = vec3(v);
  } else {
    // Stretch the luminance and carry the colour with it, so hues survive.
    float l = dot(c, LUMA);
    float s = curve(l);
    // The gain is limited so the brightest channel just reaches 1: no hue shift from clipping.
    float top = max(c.r, max(c.g, c.b));
    c = l > 1e-5 ? c * min(s / l, 1.0 / max(top, 1e-5)) : vec3(s);
    c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / uGamma));
    c = (c - 0.5) * uContrast + 0.5 + uBright;
    c = mix(vec3(dot(c, LUMA)), c, uSat);
    c = clamp(c, 0.0, 1.0);
    if (uInvert) c = 1.0 - c;
  }
  outColor = vec4(c, 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader failed');
  return s;
}

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL 2 is not available in this browser.');
    this.gl = gl;
    this.canvas = canvas;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link failed');
    gl.useProgram(prog);
    this.u = {};
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(prog, i);
      this.u[info.name] = gl.getUniformLocation(prog, info.name);
    }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.img = this._texture(0);
    this.lutTex = this._texture(1);
    this.cdfTex = this._texture(2);
    this.setLut(new Uint8Array(256 * 4));
    this.setCdf(new Uint8Array(256 * 4));
    gl.uniform1i(this.u.uImg, 0);
    gl.uniform1i(this.u.uLut, 1);
    gl.uniform1i(this.u.uCdf, 2);
    this.texW = 0;
    this.texH = 0;
    this.hasImage = false;
  }

  _texture(unit) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  }

  _table(unit, tex, data) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  setLut(data) { this._table(1, this.lutTex, data); }
  setCdf(data) { this._table(2, this.cdfTex, data); }

  // source: ImageBitmap or canvas, already no larger than maxTexture.
  setImage(source) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.img);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    this.texW = source.width;
    this.texH = source.height;
    this.hasImage = true;
  }

  clearImage() { this.hasImage = false; }

  resize(cssW, cssH, dpr) {
    const w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.gl.viewport(0, 0, w, h);
  }

  // view: { cx, cy, zoom (CSS px per image px) }, native: { w, h }, p: adjustments
  draw(view, native, p, dpr, splitCssX) {
    const gl = this.gl, u = this.u;
    if (!this.hasImage) {
      gl.clearColor(0.027, 0.035, 0.051, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.img);
    // Screen pixels per texture pixel decides whether we are magnifying.
    const texZoom = view.zoom * dpr * (native.w / this.texW);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, p.smooth || texZoom < 2 ? gl.LINEAR : gl.NEAREST);

    gl.uniform2f(u.uViewport, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uCenter, view.cx, view.cy);
    gl.uniform1f(u.uZoom, view.zoom * dpr);
    gl.uniform2f(u.uNative, native.w, native.h);
    gl.uniform2f(u.uTexel, 1 / this.texW, 1 / this.texH);
    gl.uniform1f(u.uBlack, p.black / 255);
    gl.uniform1f(u.uWhite, p.white / 255);
    gl.uniform1f(u.uGamma, p.gamma);
    gl.uniform1f(u.uBright, p.bright);
    gl.uniform1f(u.uContrast, p.contrast);
    gl.uniform1f(u.uSat, p.sat);
    gl.uniform1f(u.uSharpen, p.sharpen);
    gl.uniform1i(u.uStretch, p.stretch);
    gl.uniform1i(u.uChannel, p.channel);
    gl.uniform1i(u.uMap, p.map === 'none' ? 0 : 1);
    gl.uniform1i(u.uInvert, p.invert ? 1 : 0);
    gl.uniform1i(u.uEdge, p.edge ? 1 : 0);
    gl.uniform1f(u.uSplit, splitCssX == null ? -1 : splitCssX * dpr);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
