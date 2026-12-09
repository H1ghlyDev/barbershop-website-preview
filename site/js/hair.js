// Procedural hair for the live preview.
//
// Each cut is painted once into a sprite, then placed on the live face every
// frame with a single affine transform, so the camera view stays smooth on a phone.
//
// Painting a sprite:
//   1. The cut's outline is built from its look in canonical space.
//   2. Every pixel inside it is shaded as hair: a flow field gives the strand
//      direction, noise smeared along that direction (line integral convolution)
//      gives fine streaks and clumps, and an anisotropic (Kajiya-Kay) highlight
//      gives the sheen bands real hair has. Curls get the same treatment around
//      the centre of each ringlet. The edge breaks up into strand tips.
//   3. Fine strands, flyaways, the part line, fades and a contact shadow go on top.
//
// Canonical space: origin at the top-of-forehead landmark, x to the viewer's
// right, y down, 1 unit = half the temple-to-temple width.
//
// Look fields (all optional, see DEFAULTS):
//   top / side      hair thickness over the crown / at the sides (units)
//   peak            how much the volume concentrates on top (higher = taller, narrower)
//   skew            asymmetry of the volume (+ = more on the viewer's right)
//   bump            lumpiness of the outline (curls)
//   taper           how much the sides narrow towards the bottom
//   sideBottom      how far down the sides go (sideburns / length)
//   hairline        shifts the front hairline (+ = lower)
//   fringe          { y, jag, curve } hair falling onto the forehead
//   crisp           razor-sharp hairline (shape-up)
//   ragged          uneven hem where long hair ends
//   texture         'strand' | 'curl' | 'coil' | 'stubble'
//   flow            'forward' | 'back' | 'side' | 'flow' strand direction field
//   focus           [x, y] origin of the flow field
//   len, bend, jitter, width   strand length, curvature, direction noise, thickness
//   lockW           width of the clumps strands gather into
//   gloss           0 matte … 1 wet-look shine
//   fade            { top, bottom, skin, until, ear } sides fading to skin
//   scalp           0…1 skin-toned underlay over the whole head (buzz cuts)
//   part            { x, soft } side part position
//   tail            { y } mullet length at the back

export const PX = 240;
const BOX = { x0: -2.1, x1: 2.1, y0: -2.2, y1: 2.6 };
export const SPRITE = {
  w: Math.round((BOX.x1 - BOX.x0) * PX),
  h: Math.round((BOX.y1 - BOX.y0) * PX),
  ox: -BOX.x0 * PX,
  oy: -BOX.y0 * PX,
};

// Bald head outline in canonical space.
// Measured on real faces: eyes and the temple landmarks sit ~0.78 below the origin, chin ~2.5.
const SKULL = { cx: 0, cy: 0.3, rx: 1.17, ry: 1.36 };

const DEFAULTS = {
  top: 0.16, side: 0.06, peak: 1.3, skew: 0, bump: 0.012, taper: 0.13, sideBottom: 1.12,
  hairline: 0, recede: 0, fringe: null, crisp: false, ragged: 0,
  texture: 'strand', flow: 'back', focus: null, len: 0.24, bend: 0.15, jitter: 0.25, width: 1,
  lockW: 0.08, density: 1, gloss: 0.4, curlR: 0.04,
  fade: null, scalp: 0, part: null, tail: null,
};

// Shading runs at this fraction of the sprite resolution; fine strands drawn
// at full resolution on top restore the crisp detail.
const TS = 0.5;
// Key light from the upper left, slightly in front, like a shop's ceiling light.
const LIGHT = unit([-0.36, -0.74, 0.57]);
const HALF = unit([LIGHT[0], LIGHT[1], LIGHT[2] + 1]);
const LIGHT_COLOUR = [1, 0.965, 0.92];

// ------------------------------------------------------------------ utilities

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

function unit(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function hash2(x, y, seed) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function makeCanvas(w = SPRITE.w, h = SPRITE.h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function toUnits(ctx) {
  ctx.setTransform(PX, 0, 0, PX, SPRITE.ox, SPRITE.oy);
}

function angleLerp(a, b, t) {
  const d = ((b - a + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
  return a + d * t;
}

// ---- colour

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
}

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

function hsl(h, s, l, a = 1) {
  return `hsla(${h.toFixed(1)}, ${(clamp(s, 0, 1) * 100).toFixed(1)}%, ${(clamp(l, 0, 1) * 100).toFixed(1)}%, ${a})`;
}

function palette(rgb) {
  const [h, s, l] = rgbToHsl(rgb);
  return {
    h, s, l,
    tone: (k, a = 1, sat = 1) => hsl(h, s * sat, k, a),
    deep: l * 0.42,
    shadow: l * 0.68,
    base: l,
    mid: Math.min(0.92, l * 1.16 + 0.025),
    light: Math.min(0.94, l + 0.13 + (1 - l) * 0.1),
    shine: Math.min(0.97, l + 0.26 + (1 - l) * 0.12),
  };
}

const toLinear = (c) => Math.pow(c / 255, 2.2);
const SRGB = new Uint8ClampedArray(4096);
for (let i = 0; i < 4096; i++) SRGB[i] = Math.round(255 * Math.pow(i / 4095, 1 / 2.2));
const srgb = (v) => SRGB[v >= 1 ? 4095 : v <= 0 ? 0 : (v * 4095) | 0];

// ------------------------------------------------------------------ geometry

function outerContour(L, rand, override = {}) {
  const o = { ...L, ...override };
  const pts = [];
  const span = Math.max(0.05, o.sideBottom - SKULL.cy);
  const sideX = (y) => {
    const k = clamp((y - SKULL.cy) / span, 0, 1);
    return (SKULL.rx + o.side) * (1 - o.taper * Math.pow(k, 1.4));
  };
  const ph1 = rand() * 6.283, ph2 = rand() * 6.283, ph3 = rand() * 6.283;
  for (let i = 0; i <= 10; i++) {
    const y = lerp(o.sideBottom, SKULL.cy, i / 10);
    pts.push([-sideX(y), y]);
  }
  const N = 96;
  for (let i = 1; i < N; i++) {
    const f = Math.PI + (Math.PI * i) / N;
    const up = Math.max(0, -Math.sin(f));
    let t = o.side + (o.top - o.side) * Math.pow(up, o.peak);
    t *= 1 + o.skew * Math.cos(f) * up;
    if (o.bump) t += o.bump * (0.55 * Math.sin(f * 11 + ph1) + 0.3 * Math.sin(f * 23 + ph2) + 0.15 * Math.sin(f * 41 + ph3));
    pts.push([SKULL.cx + (SKULL.rx + t) * Math.cos(f), SKULL.cy + (SKULL.ry + t) * Math.sin(f)]);
  }
  for (let i = 0; i <= 10; i++) {
    const y = lerp(SKULL.cy, o.sideBottom, i / 10);
    pts.push([sideX(y), y]);
  }
  return pts;
}

// Hairline on the face side, from the viewer's right sideburn to the left one.
function hairlinePoints(L, rand, withFringe) {
  const hb = L.sideBottom, h = L.hairline, r = L.recede;
  const inner = L.sideBottom > 1.1 ? 1.0 : 0.975;
  const right = [
    [inner, hb],
    [inner - 0.005, lerp(0.42, hb, 0.55)],
    [0.95, 0.42],
    [0.88 - r * 0.08, 0.24 - r * 0.5 + h * 0.3],
    [0.72 - r * 0.1, 0.08 - r * 0.45 + h * 0.6],
    [0.47, -0.02 - r * 0.15 + h],
    [0.22, -0.055 + h],
  ];
  const left = right.map(([x, y]) => [-x, y]).reverse();

  if (withFringe && L.fringe) {
    const { y: fy, jag = 0.02, curve = 0.1, w = 0.84 } = L.fringe;
    const fringe = [];
    const steps = 36;
    for (let i = 0; i <= steps; i++) {
      const x = w - (2 * w * i) / steps;
      const edge = Math.pow(Math.abs(x) / w, 2);
      const spike = (i % 2 ? 1 : -0.35) * jag * (0.4 + rand());
      fringe.push([x, fy - curve * edge + spike]);
    }
    return [right[0], right[1], right[2], [0.9, 0.24], ...fringe, [-0.9, 0.24], ...left.slice(-3)];
  }
  return [...right, [0, -0.06 + h], ...left];
}

function pathFrom(pts, smooth = true) {
  const p = new Path2D();
  const n = pts.length;
  if (!smooth) {
    p.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n; i++) p.lineTo(pts[i][0], pts[i][1]);
    p.closePath();
    return p;
  }
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const start = mid(pts[n - 1], pts[0]);
  p.moveTo(start[0], start[1]);
  for (let i = 0; i < n; i++) {
    const c = pts[i];
    const m = mid(c, pts[(i + 1) % n]);
    p.quadraticCurveTo(c[0], c[1], m[0], m[1]);
  }
  p.closePath();
  return p;
}

function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

function tailLobes(L) {
  if (!L.tail) return [];
  const ty = L.tail.y;
  // Seen from the front, the length at the back shows beside the neck, behind
  // the jaw, spreading a little where it rests on the shoulders.
  const right = [[1.02, 0.62], [1.3, 0.66], [1.42, 1.15], [1.5, ty - 0.3], [1.46, ty], [1.24, ty + 0.05], [1.0, ty - 0.08], [0.97, 1.6], [1.02, 1.1]];
  return [right, right.map(([x, y]) => [-x, y]).reverse()];
}

function buildRegion(L, rand, { fringe = true, override = {} } = {}) {
  const outer = outerContour(L, rand, override);
  const line = hairlinePoints(L, rand, fringe);
  const hem = (from, to) => {
    if (!L.ragged) return [];
    const pts = [];
    for (let i = 1; i < 6; i++) {
      const t = i / 6;
      pts.push([lerp(from[0], to[0], t), lerp(from[1], to[1], t) + (rand() - 0.35) * L.ragged]);
    }
    return pts;
  };
  const main = [...outer, ...hem(outer[outer.length - 1], line[0]), ...line, ...hem(line[line.length - 1], outer[0])];
  const path = pathFrom(main, !L.crisp);
  const sign = Math.sign(signedArea(main));
  for (const lobe of tailLobes(L)) {
    const pts = Math.sign(signedArea(lobe)) === sign ? lobe : [...lobe].reverse();
    path.addPath(pathFrom(pts));
  }
  return { path, outer };
}

// ------------------------------------------------------------------ flow field

function flowAngle(L, x, y) {
  switch (L.flow) {
    case 'forward': {
      const [fx, fy] = L.focus || [0, -2.4];
      return Math.atan2(y - fy, x - fx);
    }
    case 'side': {
      // Combed away from the part, arcing over the dome of the head:
      // clockwise around a point below the part on the big side,
      // anticlockwise on the small side.
      const P = L.part?.x ?? -0.4;
      const dx = x - P, dy = y - 1.0;
      return x >= P ? Math.atan2(dx, -dy) : Math.atan2(-dx, dy);
    }
    case 'flow': {
      const top = Math.atan2(y - 1.1, x);
      const fall = Math.atan2(1, (x >= 0 ? 1 : -1) * 0.28);
      return angleLerp(top, fall, clamp((y + 0.05) / 0.55, 0, 1));
    }
    case 'back':
    default: {
      const [fx, fy] = L.focus || [0, 1.1];
      return Math.atan2(y - fy, x - fx);
    }
  }
}

// ------------------------------------------------------------------ masks and noise

// Coverage of a path at shading resolution, optionally blurred, as 0…1 floats.
// Blur uses the shadow of a far-offset fill, which every browser supports.
function coverage(path, W, H, blurPx, ts) {
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const s = PX * ts;
  const off = blurPx > 0.5 ? 20000 : 0;
  if (off) {
    ctx.shadowColor = '#000';
    ctx.shadowBlur = blurPx;
    ctx.shadowOffsetX = off;
  }
  ctx.setTransform(s, 0, 0, s, SPRITE.ox * ts - off, SPRITE.oy * ts);
  ctx.fillStyle = '#000';
  ctx.fill(path);
  const d = ctx.getImageData(0, 0, W, H).data;
  const out = new Float32Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4 + 3] / 255;
  return out;
}

function valueNoise(W, H, cell, rand) {
  const gw = Math.ceil(W / cell) + 2, gh = Math.ceil(H / cell) + 2;
  const g = new Float32Array(gw * gh);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const fy = y / cell, iy = fy | 0;
    let ty = fy - iy; ty = ty * ty * (3 - 2 * ty);
    for (let x = 0; x < W; x++) {
      const fx = x / cell, ix = fx | 0;
      let tx = fx - ix; tx = tx * tx * (3 - 2 * tx);
      const a = g[iy * gw + ix], b = g[iy * gw + ix + 1];
      const c = g[(iy + 1) * gw + ix], d = g[(iy + 1) * gw + ix + 1];
      out[y * W + x] = lerp(lerp(a, b, tx), lerp(c, d, tx), ty);
    }
  }
  return out;
}

// ------------------------------------------------------------------ shading

function shadeHair(L, hairRgb, seed, path, loose, face) {
  const curly = L.texture === 'curl' || L.texture === 'coil';
  const coil = L.texture === 'coil';
  const stubble = L.texture === 'stubble';
  // Stubble is all fine grain and needs no smearing, so it is cheap at full size.
  const ts = stubble ? 1 : TS;
  const W = Math.ceil(SPRITE.w * ts), H = Math.ceil(SPRITE.h * ts);
  const N = W * H;
  const s = PX * ts; // shading px per canonical unit
  const rand = rng(seed);
  const gloss = clamp(L.gloss, 0, 1);

  const A = coverage(loose, W, H, 0.8, ts);                                   // where hair may appear
  const M = coverage(path, W, H, L.crisp ? 0 : Math.max(1, lerp(0.05, 0.026, gloss) * s), ts); // the cut's outline
  const B = coverage(path, W, H, 0.16 * s, ts);                              // broad: shadow towards edges
  const F = face ? coverage(face, W, H, 0.075 * s, ts) : null;               // rises towards the hairline

  const fine = new Float32Array(N);
  for (let i = 0; i < N; i++) fine[i] = rand();
  const clump = valueNoise(W, H, clamp(L.lockW * s * 1.5, 3, 40), rand);
  const wave = valueNoise(W, H, 0.24 * s, rand);

  // Strand direction per pixel. Curls run around the centre of their ringlet;
  // ringlets are taller than wide, like springs hanging off the head.
  const cosA = new Float32Array(N), sinA = new Float32Array(N);
  const R = L.curlR * s * (coil ? 1.1 : 1.25);
  const cell = R * 1.85;
  const stretch = coil ? 1.15 : 1.6;
  const cx = curly ? new Float32Array(N) : null;
  const cy = curly ? new Float32Array(N) : null;
  const ce = curly ? new Float32Array(N) : null;
  const fore = new Float32Array(N).fill(1);
  const erx = SKULL.rx + L.side + 0.08, ery = SKULL.ry + L.top * 0.85, ecy = SKULL.cy + 0.1;
  const stubbleFlow = { ...L, flow: 'forward', focus: [0, -2.6] };
  for (let y = 0; y < H; y++) {
    const Y = (y + 0.5) / s + BOX.y0;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (A[i] <= 0) continue;
      const X = (x + 0.5) / s + BOX.x0;
      let a;
      if (curly) {
        // Work in a space squashed vertically so cells come out as tall ringlets,
        // with a little warp so they don't sit on a visible grid.
        const wx = x + 0.5 + (wave[i] - 0.5) * cell * 0.9;
        const wy = (y + 0.5) / stretch;
        const gx = Math.floor(wx / cell), gy = Math.floor(wy / cell);
        let f1 = 1e9, f2 = 1e9, dx1 = 0, dy1 = 0, spin = 1, size = 1;
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const ix = gx + ox, iy = gy + oy;
            const px = (ix + 0.12 + 0.76 * hash2(ix, iy, seed)) * cell;
            const py = (iy + 0.12 + 0.76 * hash2(ix + 911, iy - 377, seed)) * cell;
            const k = 0.75 + 0.5 * hash2(ix + 17, iy + 29, seed);
            const dx = (wx - px) / k, dy = (wy - py) / k, d = dx * dx + dy * dy;
            if (d < f1) { f2 = f1; f1 = d; dx1 = dx; dy1 = dy; size = k; spin = hash2(ix - 53, iy + 71, seed) < 0.5 ? 1 : -1; }
            else if (d < f2) f2 = d;
          }
        }
        f1 = Math.sqrt(f1); f2 = Math.sqrt(f2);
        // Strands spiral around the ringlet's axis: mostly around, partly along it.
        a = Math.atan2(dy1 * stretch, dx1) + spin * (Math.PI / 2 + (coil ? 0.25 : 0.55));
        cx[i] = (dx1 * size) / R; cy[i] = (dy1 * size) / R; ce[i] = (f2 - f1) / R;
      } else {
        a = flowAngle(stubble ? stubbleFlow : L, X, Y) + (wave[i] - 0.5) * L.jitter * 1.8;
      }
      cosA[i] = Math.cos(a);
      sinA[i] = Math.sin(a);
      // Hair turning away over the top of the head looks shorter (foreshortening).
      if (!curly) {
        const nx = X / erx, ny = (Y - ecy) / ery;
        const nz = Math.sqrt(Math.max(0.04, 1 - Math.min(0.96, nx * nx + ny * ny)));
        const tz = -(cosA[i] * nx + sinA[i] * ny) / Math.max(nz, 0.25);
        fore[i] = 1 / Math.sqrt(1 + tz * tz);
      }
    }
  }

  const halfLen = curly ? R * 0.85 : stubble ? 1.6 : clamp(L.len * s * 0.42, 3, 44);
  const K = Math.min(14, Math.ceil(halfLen));
  const step = halfLen / K;

  const alb = hairRgb.map(toLinear);
  const maxAlb = Math.max(alb[0], alb[1], alb[2], 1e-4);
  const tint = alb.map((v) => 0.3 + 0.7 * (v / maxAlb));
  const lum = 0.2126 * alb[0] + 0.7152 * alb[1] + 0.0722 * alb[2];
  // Matte hair has a wide, faint sheen; product makes it narrow and bright.
  const e1 = lerp(10, 80, gloss), e2 = e1 * 0.35;
  // Highlights scale with how light the hair is, but never vanish on black hair.
  const lift = 0.35 + 0.65 * Math.min(1, Math.sqrt(lum / 0.08));
  const k1 = (0.03 + 0.24 * gloss * gloss + 0.06 * gloss) * lift;
  const k2 = (0.02 + 0.07 * gloss) * lift * (curly ? 1.4 : 1);
  // Matte, textured cuts separate into pieces; glossy ones stay smooth.
  const piece = curly ? 0.35 : 1 - gloss;

  const out = makeCanvas(W, H);
  const octx = out.getContext('2d');
  const img = octx.createImageData(W, H);
  const px = img.data;

  for (let y = 0; y < H; y++) {
    const Y = (y + 0.5) / s + BOX.y0;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (A[i] <= 0) continue;
      const X = (x + 0.5) / s + BOX.x0;

      // Line integral convolution: average the noise along the strand both ways.
      // Clumps are sampled twice as far along the strand, so they come out as
      // long pieces rather than blotches.
      let sf = fine[i], sc = clump[i], n = 1;
      const st = step * fore[i];
      for (let dir = -1; dir <= 1; dir += 2) {
        let qx = x + 0.5, qy = y + 0.5, c = cosA[i], sn = sinA[i];
        for (let k = 0; k < K; k++) {
          qx += c * st * dir; qy += sn * st * dir;
          const xi = qx | 0, yi = qy | 0;
          if (xi < 0 || yi < 0 || xi >= W || yi >= H) break;
          const j = yi * W + xi;
          if (A[j] <= 0) break;
          const x2 = (2 * qx - x) | 0, y2 = (2 * qy - y) | 0;
          sc += x2 >= 0 && y2 >= 0 && x2 < W && y2 < H ? clump[y2 * W + x2] : clump[j];
          sf += fine[j]; n++;
          c = cosA[j]; sn = sinA[j];
        }
      }
      const z = (sf / n - 0.5) * Math.sqrt(12 * n);
      const streak = clamp(0.5 + z * 0.2, 0, 1);
      const tip = clamp(0.5 + z * 0.3, 0, 1);
      // Clumps: an S-curve on the smeared noise gives pieces with darker gaps.
      let cl = clamp((sc / n - 0.5) * 2.6 + 0.5, 0, 1);
      cl = lerp(cl, cl * cl * (3 - 2 * cl), piece);

      // Surface normal of the hair volume, plus the bulge of each curl.
      let nx = X / erx, ny = (Y - ecy) / ery;
      let r2 = nx * nx + ny * ny;
      if (r2 > 0.96) { const k = Math.sqrt(0.96 / r2); nx *= k; ny *= k; r2 = 0.96; }
      let nz = Math.sqrt(1 - r2);
      let ao = 0.5 + 0.5 * smoothstep(0.4, 0.97, B[i]);
      // Where hair grows out of the forehead it thins out instead of darkening.
      const root = F ? smoothstep(0.06, 0.5, F[i]) : 0;
      ao = lerp(ao, 0.88 + 0.12 * ao, root);
      // Long hair below the ears hangs behind the jaw, in the head's shadow.
      if (Y > 0.95 && Math.abs(X) > 0.9) ao *= lerp(1, 0.58, smoothstep(0.95, 1.6, Y));
      if (curly) {
        const lx = cx[i], ly = cy[i], d = Math.min(1.2, Math.hypot(lx, ly));
        const lz = Math.sqrt(Math.max(0.04, 1 - Math.min(1, d) ** 2));
        const bulge = coil ? 0.45 : 0.4;
        nx = nx * 0.6 + lx * bulge; ny = ny * 0.6 + ly * bulge; nz = nz * 0.6 + lz * bulge;
        const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
        ao *= lerp(coil ? 0.45 : 0.62, 1, smoothstep(0.02, coil ? 0.5 : 0.4, ce[i])) * lerp(1, 0.78, smoothstep(0.75, 1.2, d));
      }

      // Strand tangent lifted onto that surface; highlights shift along the
      // normal per clump and strand, which breaks the sheen into bands.
      const tx = cosA[i], ty = sinA[i];
      const tz = -(tx * nx + ty * ny) / Math.max(nz, 0.25);
      const shift = (cl - 0.5) * 0.22 + (streak - 0.5) * 0.12;
      const spec = (sh, e) => {
        let ax = tx + nx * sh, ay = ty + ny * sh, az = tz + nz * sh;
        const l = Math.hypot(ax, ay, az) || 1;
        const d = (ax * HALF[0] + ay * HALF[1] + az * HALF[2]) / l;
        return Math.pow(Math.sqrt(Math.max(0, 1 - d * d)), e);
      };
      const lam = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
      const lit = Math.min(1, lam * 2.2);
      const s1 = spec(-0.08 + shift, e1) * lit;
      const s2 = spec(0.16 + shift, e2) * lit * (0.4 + 1.2 * fine[i] * streak);
      const diffuse = 0.3 + 0.85 * lam;
      const vary = stubble
        ? 0.55 + 0.3 * streak
        : curly
          ? (0.5 + 1.0 * streak) * (0.85 + 0.3 * cl)
          : (0.66 + 0.68 * streak) * lerp(0.86 + 0.28 * cl, 0.58 + 0.84 * cl, piece);
      const sheen = (0.5 + streak) * ao;

      const o = i * 4;
      for (let ch = 0; ch < 3; ch++) {
        const v = alb[ch] * diffuse * vary * ao * 1.08
          + (s1 * k1 * LIGHT_COLOUR[ch] + s2 * k2 * tint[ch]) * sheen * (stubble ? 0 : 1);
        px[o + ch] = srgb(v);
      }

      // Alpha: solid inside, broken into strand tips along the outline.
      let a;
      if (stubble) {
        a = A[i] * M[i] * clamp(0.04 + 0.7 * fine[i] * fine[i] + (streak - 0.5) * 0.4, 0, 1);
      } else {
        const breakup = smoothstep(0.3, 0.62, M[i] + (tip - 0.5) * (curly ? 0.75 : 0.55) + (cl - 0.5) * 0.5 * piece);
        // A shape-up keeps its razor line at the face; only the outer edge is soft.
        a = L.crisp && Y > -0.08 && Math.abs(X) < 1.08 ? M[i] : breakup;
        // Fewer, finer hairs towards the hairline, as on a real head.
        if (root > 0) a *= clamp(1 - root * (1.3 - 1.15 * tip), 0, 1);
        a *= A[i];
      }
      px[o + 3] = a * 255;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

// ------------------------------------------------------------------ overlay detail

function samplePoints(ctx, path, n, rand, accept) {
  const pts = [];
  let guard = 0;
  while (pts.length < n && guard++ < n * 12) {
    const x = lerp(BOX.x0, BOX.x1, rand()), y = lerp(BOX.y0, BOX.y1, rand());
    if (!ctx.isPointInPath(path, x * PX + SPRITE.ox, y * PX + SPRITE.oy)) continue;
    if (accept && rand() > accept(x, y)) continue;
    pts.push([x, y]);
  }
  return pts;
}

function regionArea(ctx, path, rand) {
  let hits = 0;
  const N = 1500;
  for (let i = 0; i < N; i++) {
    const x = lerp(BOX.x0, BOX.x1, rand()), y = lerp(BOX.y0, BOX.y1, rand());
    if (ctx.isPointInPath(path, x * PX + SPRITE.ox, y * PX + SPRITE.oy)) hits++;
  }
  return (hits / N) * (BOX.x1 - BOX.x0) * (BOX.y1 - BOX.y0);
}

// Follow the flow field from a point, half backwards and half forwards, with the
// strand's own angle offset and curvature. Returns [x, y] samples.
function traceStrand(L, rand, cx, cy, len) {
  const steps = Math.max(6, Math.round(len / 0.02));
  const ds = len / steps;
  const off = (rand() - 0.5) * L.jitter * 0.8;
  const curve = ((rand() - 0.5) * 2 * L.bend * 2.5) / Math.max(0.15, len);
  const walk = (dir) => {
    const out = [];
    let x = cx, y = cy;
    for (let i = 0; i <= steps / 2; i++) {
      const a = flowAngle(L, x, y) + off + curve * dir * i * ds;
      out.push([x, y]);
      x += Math.cos(a) * ds * dir;
      y += Math.sin(a) * ds * dir;
    }
    return out;
  };
  const back = walk(-1).reverse();
  back.pop();
  return back.concat(walk(1));
}

// Crisp single strands over the shaded mass: light ones catch the eye on dark
// hair, dark ones give depth to light hair.
function drawFineStrands(ctx, path, L, pal, rand, area) {
  const count = Math.round(area * 900 * L.density);
  const pts = samplePoints(ctx, path, count, rand);
  const tones = [
    { k: pal.light, alpha: 0.16 },
    { k: pal.deep, alpha: 0.22 },
    { k: pal.mid, alpha: 0.12 },
  ];
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  tones.forEach((t, ti) => {
    ctx.beginPath();
    for (let i = ti; i < pts.length; i += tones.length) {
      const line = traceStrand(L, rand, pts[i][0], pts[i][1], L.len * (0.3 + rand() * 0.45));
      line.forEach(([x, y], j) => (j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    }
    ctx.strokeStyle = pal.tone(t.k);
    ctx.globalAlpha = t.alpha;
    ctx.lineWidth = 0.0042 * L.width;
    ctx.stroke();
  });
  ctx.globalAlpha = 1;
}

function drawStubble(ctx, path, L, pal, rand, area, { scale = 1, alpha = 1 } = {}) {
  const count = Math.round(5200 * area * scale);
  const pts = samplePoints(ctx, path, count, rand);
  for (let b = 0; b < 3; b++) {
    ctx.beginPath();
    for (let i = b; i < pts.length; i += 3) {
      const [x, y] = pts[i];
      const a = flowAngle({ ...L, flow: 'forward', focus: [0, -2.6] }, x, y) + (rand() - 0.5) * 0.8;
      const len = 0.012 + rand() * 0.012;
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
    }
    ctx.strokeStyle = pal.tone(clamp([pal.deep, pal.shadow, pal.base][b], 0.02, 0.9));
    ctx.globalAlpha = (0.55 - b * 0.1) * alpha;
    ctx.lineWidth = 0.0065;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawWisps(ctx, L, pal, rand, outer) {
  if (L.texture === 'stubble') return;
  const curly = L.texture === 'coil' || L.texture === 'curl';
  const count = L.texture === 'coil' ? 360 : curly ? 200 : 110;
  ctx.lineCap = 'round';
  for (let b = 0; b < 2; b++) {
    ctx.beginPath();
    for (let i = 0; i < count / 2; i++) {
      const p = outer[Math.floor(rand() * outer.length)];
      const x = p[0] + (rand() - 0.5) * 0.02, y = p[1] + (rand() - 0.5) * 0.02;
      if (curly) {
        const r = L.curlR * (0.4 + rand() * 0.5);
        const s = rand() * Math.PI * 2;
        ctx.moveTo(x + Math.cos(s) * r, y + Math.sin(s) * r);
        ctx.arc(x, y, r, s, s + 2.5 + rand() * 2.5);
      } else {
        const out = Math.atan2(y - SKULL.cy, x - SKULL.cx);
        const a = angleLerp(flowAngle(L, x, y), out, 0.15) + (rand() - 0.5) * 0.5;
        const len = 0.04 + rand() * 0.08;
        ctx.moveTo(x - Math.cos(a) * len * 0.5, y - Math.sin(a) * len * 0.5);
        ctx.quadraticCurveTo(x + (rand() - 0.5) * 0.03, y + (rand() - 0.5) * 0.03, x + Math.cos(a) * len, y + Math.sin(a) * len);
      }
    }
    ctx.strokeStyle = pal.tone(b ? pal.mid : pal.shadow);
    ctx.globalAlpha = b ? 0.2 : 0.28;
    ctx.lineWidth = curly ? L.curlR * 0.16 : 0.0035;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawBabyHairs(ctx, L, pal, rand) {
  if (L.crisp || L.fringe || L.texture === 'stubble') return;
  const line = hairlinePoints(L, rand, false).slice(2, -2);
  ctx.beginPath();
  for (let i = 0; i < 140; i++) {
    const j = Math.floor(rand() * (line.length - 1));
    const t = rand();
    const x = lerp(line[j][0], line[j + 1][0], t), y = lerp(line[j][1], line[j + 1][1], t);
    const a = flowAngle(L, x, y) + Math.PI + (rand() - 0.5) * 0.7;
    const len = 0.02 + rand() * 0.035;
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
  }
  ctx.strokeStyle = pal.tone(pal.shadow);
  ctx.globalAlpha = 0.3;
  ctx.lineWidth = 0.004;
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function fadeMask(L) {
  const f = L.fade;
  const m = makeCanvas();
  const c = m.getContext('2d');
  toUnits(c);
  const end = f.until ? f.until + 0.25 : f.bottom + 0.01;
  const g = c.createLinearGradient(0, f.top, 0, Math.max(end, f.bottom + 0.01));
  const pos = (y) => clamp((y - f.top) / (Math.max(end, f.bottom + 0.01) - f.top), 0, 1);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(pos(lerp(f.top, f.bottom, 0.5)), `rgba(0,0,0,${f.skin * 0.55})`);
  g.addColorStop(pos(f.bottom), `rgba(0,0,0,${f.skin})`);
  if (f.until) {
    g.addColorStop(pos(f.until), `rgba(0,0,0,${f.skin})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
  }
  c.fillStyle = g;
  c.fillRect(-3, f.top, 6, f.until ? end - f.top : 6);
  // Only the sides fade: keep the top and fringe.
  c.globalCompositeOperation = 'destination-in';
  const h = c.createLinearGradient(BOX.x0, 0, BOX.x1, 0);
  const sx = (x) => (x - BOX.x0) / (BOX.x1 - BOX.x0);
  if (f.ear) {
    // Burst fade: hair is taken away around the ear but kept behind it.
    h.addColorStop(0, 'rgba(0,0,0,0)');
    h.addColorStop(sx(-1.24), 'rgba(0,0,0,0)');
    h.addColorStop(sx(-1.12), '#000');
    h.addColorStop(sx(-0.97), '#000');
    h.addColorStop(sx(-0.7), 'rgba(0,0,0,0)');
    h.addColorStop(sx(0.7), 'rgba(0,0,0,0)');
    h.addColorStop(sx(0.97), '#000');
    h.addColorStop(sx(1.12), '#000');
    h.addColorStop(sx(1.24), 'rgba(0,0,0,0)');
    h.addColorStop(1, 'rgba(0,0,0,0)');
  } else {
    h.addColorStop(0, '#000');
    h.addColorStop(sx(-0.97), '#000');
    h.addColorStop(sx(-0.7), 'rgba(0,0,0,0)');
    h.addColorStop(sx(0.7), 'rgba(0,0,0,0)');
    h.addColorStop(sx(0.97), '#000');
    h.addColorStop(1, '#000');
  }
  c.fillStyle = h;
  c.fillRect(-3, -3, 6, 7);
  return m;
}

// Skin with a shadow of very short hair, shown where the sides are faded or
// buzzed. It hides some of the customer's current hair underneath.
function drawScalp(L, pal, skin, rand, mask) {
  const cv = makeCanvas();
  const ctx = cv.getContext('2d');
  const skull = buildRegion(L, rand, { fringe: false, override: { top: 0.012, side: 0.012, bump: 0, skew: 0, taper: 0.1 } }).path;
  const [sh, ss, sl] = rgbToHsl(skin);
  ctx.save();
  ctx.shadowColor = hsl(sh, ss * 0.85, sl * 0.9, 1);
  ctx.shadowBlur = 10;
  ctx.shadowOffsetX = 20000;
  ctx.setTransform(PX, 0, 0, PX, SPRITE.ox - 20000, SPRITE.oy);
  ctx.fillStyle = '#000';
  ctx.fill(skull);
  ctx.restore();
  toUnits(ctx);
  ctx.save();
  ctx.clip(skull);
  // Clipper shadow: the scalp reads slightly grey-blue under very short hair.
  ctx.fillStyle = pal.tone(pal.deep, 0.16, 0.4);
  ctx.fillRect(-3, -3, 6, 7);
  drawStubble(ctx, skull, L, pal, rand, regionArea(ctx, skull, rand), { scale: 0.9, alpha: 0.75 });
  ctx.restore();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  if (mask) ctx.drawImage(mask, 0, 0);
  else {
    ctx.fillStyle = `rgba(0,0,0,${L.scalp})`;
    ctx.fillRect(0, 0, cv.width, cv.height);
  }
  return cv;
}

// ------------------------------------------------------------------ public API

/**
 * Draw one cut into a sprite canvas.
 * @param look   style.look from the catalog
 * @param hair   [r,g,b] hair colour
 * @param skin   [r,g,b] skin colour, or null if unknown
 */
export function renderSprite(look, hair, skin, seedKey = '') {
  const L = { ...DEFAULTS, ...look };
  const seed = hashString(seedKey || JSON.stringify(look));
  const rand = rng(seed);
  const pal = palette(hair);
  const regionRand = () => rng(hashString('region' + seedKey));

  const { path, outer } = buildRegion(L, regionRand());
  // Strand tips may run a little past the cut's outline, so it isn't a hard shell.
  const loose = L.texture === 'stubble'
    ? path
    : buildRegion(
      L.fringe ? { ...L, fringe: { ...L.fringe, y: L.fringe.y + 0.05, jag: (L.fringe.jag ?? 0.02) * 1.4 } } : L,
      regionRand(),
      { override: { top: L.top + 0.06, side: L.side + 0.035 } },
    ).path;

  // The face below the hairline, so hair can thin out where it grows from the
  // skin. A fringe or a razor line-up covers that edge instead.
  let face = null;
  if (!L.fringe && !L.crisp && L.texture !== 'stubble') {
    const line = hairlinePoints(L, regionRand(), false);
    face = pathFrom([...line, [-1.1, 3], [1.1, 3]]);
  }

  // 1. Shaded hair mass.
  const hairCv = makeCanvas();
  const h = hairCv.getContext('2d');
  h.imageSmoothingEnabled = true;
  h.imageSmoothingQuality = 'high';
  h.drawImage(shadeHair(L, hair, seed, path, loose, face), 0, 0, SPRITE.w, SPRITE.h);

  // 2. Crisp strands and the part, only where there is hair.
  toUnits(h);
  h.save();
  h.globalCompositeOperation = 'source-atop';
  if (L.texture === 'strand') drawFineStrands(h, loose, L, pal, rand, regionArea(h, path, rand));
  if (L.part && skin) {
    const [sh, ss, sl] = rgbToHsl(skin);
    h.strokeStyle = hsl(sh, ss * 0.8, sl * 0.85, L.part.soft ? 0.25 : 0.55);
    h.lineWidth = L.part.soft ? 0.008 : 0.011;
    h.beginPath();
    h.moveTo(L.part.x, -0.02 + L.hairline);
    h.quadraticCurveTo(L.part.x * 0.95, -0.45, L.part.x * 0.85, -0.95 - L.top * 0.5);
    h.stroke();
  }
  h.restore();
  drawBabyHairs(h, L, pal, rand);

  // 3. Fade the sides down towards skin.
  const mask = L.fade ? fadeMask(L) : null;
  if (mask) {
    h.save();
    h.setTransform(1, 0, 0, 1, 0, 0);
    h.globalCompositeOperation = 'destination-out';
    h.drawImage(mask, 0, 0);
    h.restore();
  }

  // 4. Compose: scalp underlay, hair with its shadow on the forehead, loose wisps.
  const out = makeCanvas();
  const o = out.getContext('2d');
  if (skin && (mask || L.scalp)) o.drawImage(drawScalp(L, pal, skin, rand, mask), 0, 0);
  o.save();
  o.shadowColor = 'rgba(14,6,4,0.42)';
  o.shadowBlur = 0.07 * PX;
  o.shadowOffsetY = 0.03 * PX;
  o.drawImage(hairCv, 0, 0);
  o.restore();
  toUnits(o);
  drawWisps(o, L, pal, rand, outer.filter(([, y]) => y < (L.fade ? L.fade.top + 0.1 : 9)));
  return out;
}

/**
 * Place a sprite on a canvas.
 * pose.o = canonical origin in canvas px, pose.u / pose.v = one canonical unit along x / y in px.
 */
export function drawSprite(ctx, sprite, pose, alpha = 1) {
  const a = pose.u.x / PX, b = pose.u.y / PX, c = pose.v.x / PX, d = pose.v.y / PX;
  const e = pose.o.x - (a * SPRITE.ox + c * SPRITE.oy);
  const f = pose.o.y - (b * SPRITE.ox + d * SPRITE.oy);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(a, b, c, d, e, f);
  ctx.drawImage(sprite, 0, 0);
  ctx.restore();
}

/** Canonical point → canvas px for a pose. */
export function project(pose, x, y) {
  return { x: pose.o.x + pose.u.x * x + pose.v.x * y, y: pose.o.y + pose.u.y * x + pose.v.y * y };
}

// Small LRU cache: sprites are ~5 MB each.
const cache = new Map();
export function getSprite(style, hairRgb, skinRgb) {
  const key = `${style.id}|${rgbToHex(hairRgb)}|${skinRgb ? rgbToHex(skinRgb) : '-'}`;
  if (cache.has(key)) {
    const v = cache.get(key);
    cache.delete(key);
    cache.set(key, v);
    return v;
  }
  const sprite = renderSprite(style.look, hairRgb, skinRgb, style.id);
  cache.set(key, sprite);
  while (cache.size > 8) cache.delete(cache.keys().next().value);
  return sprite;
}

export function hasSprite(style, hairRgb, skinRgb) {
  return cache.has(`${style.id}|${rgbToHex(hairRgb)}|${skinRgb ? rgbToHex(skinRgb) : '-'}`);
}
