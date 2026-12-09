// GPU compositing of the try-on, so the new cut sits in the picture instead of
// on top of it:
//
// - The hair is drawn on a mesh wrapped around a rounded head, so when the
//   customer turns, the front of the cut turns with the face while its outline
//   stays on the head (a flat picture would slide sideways instead).
// - It takes the light of the room: brightness follows the face, and the side
//   of the face that is brighter makes that side of the hair brighter too.
// - It is exactly as sharp as the camera (mipmapped to the camera's resolution)
//   and carries the camera's grain, both over the hair and over the area where
//   the old hair was painted out.
// - The painted-out skin gets real skin texture: the fine detail of the
//   customer's own cheek, mirrored and tiled, so it reads as skin, not a smudge.
//
// Everything is drawn into one transparent WebGL canvas that the card then
// draws over the frame. Without WebGL 2, app.js keeps the flat 2D drawing.

import { PX, SPRITE } from './hair.js';

// The bald head in canonical units (as SKULL in hair.js).
const HEAD = { r: 1.17, cy: 0.3, ry: 1.36 };
const BOX = { x0: -SPRITE.ox / PX, y0: -SPRITE.oy / PX, w: SPRITE.w / PX, h: SPRITE.h / PX };
const f = (v) => v.toFixed(4);

const NOISE = `
float hash(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}
// Camera grain: fine noise per camera pixel, plus a little blotchiness.
float grain(vec2 frag, float px, float seed) {
  vec2 c = floor(frag / px);
  float fine = hash(c + seed) - 0.5;
  vec2 g = frag / (px * 4.0);
  vec2 i = floor(g), t = fract(g);
  t = t * t * (3.0 - 2.0 * t);
  float a = hash(i + seed * 0.37), b = hash(i + vec2(1, 0) + seed * 0.37);
  float c2 = hash(i + vec2(0, 1) + seed * 0.37), d = hash(i + vec2(1, 1) + seed * 0.37);
  float blot = mix(mix(a, b, t.x), mix(c2, d, t.x), t.y) - 0.5;
  return fine + 0.45 * blot;
}`;

const VS_HAIR = `#version 300 es
in vec2 a_pos;
uniform vec2 u_res;
uniform vec2 u_c;
uniform vec2 u_w;
uniform vec2 u_v;
uniform float u_phi;
out vec2 v_uv;
out float v_nx;
void main() {
  float x = a_pos.x, y = a_pos.y;
  float e = (y - ${f(HEAD.cy)}) / ${f(HEAD.ry)};
  float R = ${f(HEAD.r)} * sqrt(max(0.0, 1.0 - e * e));
  float xs = x;
  if (abs(x) < R) {
    // A point on the head at angle th turns by phi in front and not at all at
    // the outline, which stays where the head is.
    float th = asin(clamp(x / R, -1.0, 1.0));
    float c = cos(th);
    xs = R * sin(th + u_phi * c * c);
  }
  vec2 p = u_c + u_w * xs + u_v * y;
  vec2 clip = p / u_res * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = (a_pos - vec2(${f(BOX.x0)}, ${f(BOX.y0)})) / vec2(${f(BOX.w)}, ${f(BOX.h)});
  v_nx = clamp(xs / ${f(HEAD.r * 1.05)}, -1.0, 1.0);
}`;

const FS_HAIR = `#version 300 es
precision highp float;
in vec2 v_uv;
in float v_nx;
uniform sampler2D u_tex;
uniform float u_lod, u_alpha, u_exposure, u_light, u_grain, u_grainPx, u_seed;
out vec4 o;
${NOISE}
void main() {
  vec4 c = textureLod(u_tex, v_uv, u_lod);
  c.rgb *= u_exposure * (1.0 + u_light * v_nx);
  c.rgb += grain(gl_FragCoord.xy, u_grainPx, u_seed) * u_grain * c.a;
  c.rgb = clamp(c.rgb, 0.0, c.a);
  o = c * u_alpha;
}`;

const VS_QUAD = `#version 300 es
in vec2 a_pos;
uniform vec2 u_res;
uniform vec4 u_rect;
uniform float u_mirror;
out vec2 v_uv;
out vec2 v_screen;
void main() {
  vec2 p = u_rect.xy + a_pos * u_rect.zw;
  if (u_mirror > 0.5) p.x = u_res.x - p.x;
  vec2 clip = p / u_res * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = a_pos;
  v_screen = p;
}`;

const FS_QUAD = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_screen;
uniform sampler2D u_tex;     // the eraser's fill (premultiplied)
uniform sampler2D u_zone;    // where that fill is skin rather than wall
uniform sampler2D u_frame;   // the camera frame
uniform vec2 u_res;
uniform vec4 u_rect;
uniform float u_mirror;
uniform vec2 u_patch;        // a patch of cheek, screen px
uniform float u_patchSize;
uniform float u_frameLod, u_detail;
uniform vec2 u_top;          // forehead top, screen px
uniform vec4 u_inv;          // screen px -> canonical head units (2x2, column-major)
uniform float u_round;       // how much the sides of the head darken as they turn away
uniform float u_alpha, u_grain, u_grainPx, u_seed;
out vec4 o;
${NOISE}
vec2 frameUv(vec2 p) {
  if (u_mirror > 0.5) p.x = u_res.x - p.x;
  return (p - u_rect.xy) / u_rect.zw;
}
void main() {
  vec4 c = texture(u_tex, v_uv);
  if (u_detail > 0.0 && c.a > 0.004) {
    // Mirror-tile the cheek patch over the painted area and keep only its fine
    // detail (pores, fine hairs, grain).
    vec2 t = abs(mod((v_screen - u_patch) / u_patchSize + 1.0, 2.0) - 1.0) - 0.5;
    vec2 q = frameUv(u_patch + t * u_patchSize);
    vec3 fine = textureLod(u_frame, q, u_frameLod).rgb;
    vec3 coarse = textureLod(u_frame, q, u_frameLod + 2.5).rgb;
    float d = dot(fine - coarse, vec3(0.299, 0.587, 0.114));
    float skin = texture(u_zone, v_uv).a;
    // The head is round: filled skin darkens towards its outline.
    vec2 k = mat2(u_inv.xy, u_inv.zw) * (v_screen - u_top);
    float rr = length(vec2(k.x / 1.15, (k.y - 0.34) / 1.2));
    c.rgb *= 1.0 - u_round * skin * smoothstep(0.72, 1.18, rr);
    c.rgb += clamp(d, -0.12, 0.12) * u_detail * skin * c.a;
    c.rgb += grain(gl_FragCoord.xy, u_grainPx, u_seed + 17.0) * u_grain * c.a * (1.0 - 0.6 * skin);
  } else {
    c.rgb += grain(gl_FragCoord.xy, u_grainPx, u_seed + 17.0) * u_grain * c.a;
  }
  c.rgb = clamp(c.rgb, 0.0, c.a);
  o = c * u_alpha;
}`;

function compile(gl, vs, fs) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    gl.attachShader(prog, sh);
  }
  gl.bindAttribLocation(prog, 0, 'a_pos');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const uni = {};
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(prog, i).name;
    uni[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, uni };
}

export class HairGL {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 2; this.canvas.height = 2;
    this.gl = null;
    this.sprites = new Map();   // sprite canvas -> texture, most recent last
    this.erase = { tex: null, zone: null, src: null, version: -1 };
    this.frame = { tex: null, el: null, key: null };
    try {
      const gl = this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false });
      if (!gl) return;
      this.hair = compile(gl, VS_HAIR, FS_HAIR);
      this.quad = compile(gl, VS_QUAD, FS_QUAD);
      this.gl = gl;
      this.buildMeshes();
      this.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.gl = null; });
    } catch (err) {
      console.warn('WebGL hair renderer unavailable, using 2D', err);
      this.gl = null;
    }
  }

  get ok() { return Boolean(this.gl) && !this.gl.isContextLost(); }

  buildMeshes() {
    const gl = this.gl;
    // The sprite box as a grid of canonical points.
    const NX = 48, NY = 48;
    const pos = new Float32Array((NX + 1) * (NY + 1) * 2);
    let k = 0;
    for (let j = 0; j <= NY; j++) {
      for (let i = 0; i <= NX; i++) {
        pos[k++] = BOX.x0 + (BOX.w * i) / NX;
        pos[k++] = BOX.y0 + (BOX.h * j) / NY;
      }
    }
    const idx = new Uint16Array(NX * NY * 6);
    k = 0;
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i, b = a + 1, c = a + NX + 1, d = c + 1;
        idx.set([a, b, c, b, d, c], k);
        k += 6;
      }
    }
    this.mesh = { vao: gl.createVertexArray(), count: idx.length };
    gl.bindVertexArray(this.mesh.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

    this.square = gl.createVertexArray();
    gl.bindVertexArray(this.square);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  upload(tex, source, mips) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (mips) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
  }

  spriteTexture(sprite) {
    const gl = this.gl;
    let tex = this.sprites.get(sprite);
    if (tex) {
      this.sprites.delete(sprite);
      this.sprites.set(sprite, tex);
      return tex;
    }
    tex = gl.createTexture();
    this.upload(tex, sprite, true);
    this.sprites.set(sprite, tex);
    while (this.sprites.size > 4) {
      const [oldest, t] = this.sprites.entries().next().value;
      gl.deleteTexture(t);
      this.sprites.delete(oldest);
    }
    return tex;
  }

  /**
   * Draw one card's overlay and return the canvas (draw it over the frame
   * straight away: its contents are only kept until the next render).
   * erase: { canvas, zone, version, fit, mirror, alpha, frame, frameKey,
   *          patch: {x, y}, patchSize, frameLod } or null (frame: the camera
   *          video or photo; frameKey changes whenever it shows a new frame)
   * hair:  { sprite, pose, alpha, lod, exposure, light } or null
   * look:  { grain, grainPx, seed } shared by both
   */
  render(W, H, erase, hair, look) {
    if (!this.ok) return null;
    const gl = this.gl;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);

    if (erase?.canvas && erase.alpha > 0.01) {
      if (!this.erase.tex) { this.erase.tex = gl.createTexture(); this.erase.zone = gl.createTexture(); }
      if (this.erase.src !== erase.canvas || this.erase.version !== erase.version) {
        this.upload(this.erase.tex, erase.canvas, false);
        if (erase.zone) this.upload(this.erase.zone, erase.zone, false);
        this.erase.src = erase.canvas;
        this.erase.version = erase.version;
      }
      const detail = Boolean(erase.frame && erase.zone && erase.patch);
      if (detail && (this.frame.el !== erase.frame || this.frame.key !== erase.frameKey)) {
        if (!this.frame.tex) this.frame.tex = gl.createTexture();
        try {
          this.upload(this.frame.tex, erase.frame, true);
          this.frame.el = erase.frame;
          this.frame.key = erase.frameKey;
        } catch (err) {
          this.frame.el = null;
        }
      }
      const { prog, uni } = this.quad;
      gl.useProgram(prog);
      gl.bindTexture(gl.TEXTURE_2D, this.erase.tex);
      gl.uniform1i(uni.u_tex, 0);
      const useDetail = detail && this.frame.el === erase.frame;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.erase.zone);
      gl.uniform1i(uni.u_zone, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, useDetail ? this.frame.tex : this.erase.tex);
      gl.uniform1i(uni.u_frame, 2);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1f(uni.u_detail, useDetail ? 1 : 0);
      const hp = erase.pose;
      const det = hp?.w ? hp.w.x * hp.v.y - hp.w.y * hp.v.x : 0;
      gl.uniform1f(uni.u_round, det ? 0.3 : 0);
      if (det) {
        gl.uniform2f(uni.u_top, hp.top.x, hp.top.y);
        gl.uniform4f(uni.u_inv, hp.v.y / det, -hp.w.y / det, -hp.v.x / det, hp.w.x / det);
      }
      if (useDetail) {
        gl.uniform2f(uni.u_patch, erase.patch.x, erase.patch.y);
        gl.uniform1f(uni.u_patchSize, erase.patchSize);
        gl.uniform1f(uni.u_frameLod, erase.frameLod);
      }
      gl.uniform2f(uni.u_res, W, H);
      gl.uniform4f(uni.u_rect, erase.fit.x, erase.fit.y, erase.fit.w, erase.fit.h);
      gl.uniform1f(uni.u_mirror, erase.mirror ? 1 : 0);
      gl.uniform1f(uni.u_alpha, erase.alpha);
      gl.uniform1f(uni.u_grain, look.grain);
      gl.uniform1f(uni.u_grainPx, look.grainPx);
      gl.uniform1f(uni.u_seed, look.seed);
      gl.bindVertexArray(this.square);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    if (hair?.sprite && hair.pose?.w && hair.alpha > 0.01) {
      const p = hair.pose;
      // Head centre on the hairline line: the forehead top sits R(0)·sin(phi)
      // in front of it, along the head's x axis.
      const e0 = -HEAD.cy / HEAD.ry;
      const r0 = HEAD.r * Math.sqrt(1 - e0 * e0) * Math.sin(p.phi);
      const { prog, uni } = this.hair;
      gl.useProgram(prog);
      gl.bindTexture(gl.TEXTURE_2D, this.spriteTexture(hair.sprite));
      gl.uniform1i(uni.u_tex, 0);
      gl.uniform2f(uni.u_res, W, H);
      gl.uniform2f(uni.u_c, p.top.x - p.w.x * r0, p.top.y - p.w.y * r0);
      gl.uniform2f(uni.u_w, p.w.x, p.w.y);
      gl.uniform2f(uni.u_v, p.v.x, p.v.y);
      gl.uniform1f(uni.u_phi, p.phi);
      gl.uniform1f(uni.u_lod, hair.lod);
      gl.uniform1f(uni.u_alpha, hair.alpha);
      gl.uniform1f(uni.u_exposure, hair.exposure);
      gl.uniform1f(uni.u_light, hair.light);
      gl.uniform1f(uni.u_grain, look.grain);
      gl.uniform1f(uni.u_grainPx, look.grainPx);
      gl.uniform1f(uni.u_seed, look.seed);
      gl.bindVertexArray(this.mesh.vao);
      gl.drawElements(gl.TRIANGLES, this.mesh.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
    return this.canvas;
  }
}

/**
 * The look settings for a card, from the scene measurements.
 * scene: { y, y0, lx, noise } (see measureLight); camScale: screen px per
 * camera px; unitPx: one canonical unit in screen px; video: live camera.
 */
export function lookFor(scene, camScale, unitPx, video) {
  const cam = Math.max(1, camScale);
  // Mip level so the hair is no sharper than the camera (which is softer
  // than its pixel count, more so live than in a still).
  const lod = Math.log2(Math.max(1, (PX / Math.max(1, unitPx)) * cam * (video ? 1.6 : 1.25)));
  const ratio = scene?.y && scene?.y0 ? scene.y / scene.y0 : 1;
  const exposure = Math.min(1.35, Math.max(0.7, ratio ** (1 / 2.2)));
  // lx compares linear brightness; the shader scales display values, and the
  // cheeks it was measured on face about 0.6 of the way to the side.
  const lx = Math.max(-0.8, Math.min(0.8, scene?.lx || 0));
  const r = ((1 + lx) / (1 - lx)) ** (1 / 2.2);
  const light = Math.max(-0.32, Math.min(0.32, (r - 1) / (r + 1) / 0.6));
  const sigma = Math.min(0.03, Math.max(0.003, scene?.noise ?? 0.008));
  return { lod, exposure, light, grain: sigma / 0.32, grainPx: cam };
}

/**
 * The eraser part of a render: its layer plus where to borrow skin texture
 * (a patch of the cheek at landmark 50, which stays clear of hair and beards).
 */
export function eraseFor(eraser, src, fit, W, lms, unitPx, frameKey, alpha, pose) {
  if (!eraser?.layer) return null;
  let patch = null;
  if (lms?.[50]) {
    let x = fit.x + lms[50].x * fit.w;
    if (src.mirror) x = W - x;
    patch = { x, y: fit.y + lms[50].y * fit.h };
  }
  return {
    canvas: eraser.layer, zone: eraser.zone, version: eraser.version, fit, mirror: src.mirror, alpha, pose,
    frame: src.el, frameKey, patch, patchSize: Math.max(6, 0.24 * unitPx),
    frameLod: Math.log2(Math.max(1, src.w / fit.w)),
  };
}
