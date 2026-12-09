// Photo hair: each cut comes from a real photograph of that cut (see
// public/dev/bake.html), already cut out and placed in the same canonical head
// space as the procedural sprites in hair.js, so drawSprite() places it.
//
// Here the photo's hair is re-coloured to the customer's own hair colour (or a
// colour they pick) and lit to match their camera, and any scalp showing
// through a fade takes their skin tone.

import { PX, SPRITE, rgbToHex } from './hair.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const toLin = new Float32Array(256).map((_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const LIN_STEPS = 4096;
const toSrgb = new Uint8ClampedArray(LIN_STEPS + 1).map((_, i) => {
  const c = i / LIN_STEPS;
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
});
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const lin = (rgb) => rgb.map((v) => toLin[clamp(Math.round(v), 0, 255)]);

// Skin under the neutral studio light the reference photos were taken in.
const REF_SKIN = lin([214, 168, 144]);
const REF_SKIN_Y = lum(...REF_SKIN);

let metaPromise = null;
function loadMeta() {
  if (!metaPromise) {
    metaPromise = fetch('./looks/looks.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  }
  return metaPromise;
}

// id -> { status: 'loading' | 'ready' | 'missing', img, meta, promise }
const looks = new Map();

export function requestLook(style) {
  if (!style) return null;
  let entry = looks.get(style.id);
  if (entry) return entry;
  entry = { status: 'loading', img: null, meta: null, promise: null };
  looks.set(style.id, entry);
  entry.promise = (async () => {
    const all = await loadMeta();
    const meta = all[style.id];
    if (!meta?.file) { entry.status = 'missing'; return entry; }
    const img = new Image();
    img.decoding = 'async';
    img.src = `./looks/${meta.file}`;
    try {
      await img.decode();
      entry.img = img;
      entry.meta = meta;
      entry.status = 'ready';
    } catch (err) {
      console.warn(`Look ${style.id} failed to load`, err);
      entry.status = 'missing';
    }
    return entry;
  })();
  return entry;
}

export function lookStatus(style) {
  return looks.get(style?.id)?.status || 'none';
}

let scratch = null;
function scratchCtx(w, h) {
  if (!scratch) scratch = document.createElement('canvas');
  if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h; }
  return scratch.getContext('2d', { willReadFrequently: true });
}

/**
 * Paint a photo look in the given colours.
 * hairRgb: target hair colour (sRGB). natural: true when it was sampled from the
 * customer's own hair in this light, false for a colour picked from the menu.
 */
function paint(entry, hairRgb, skinRgb, natural) {
  const { img, meta } = entry;
  const W = meta.w || SPRITE.w, H = meta.h || SPRITE.h;
  const x = scratchCtx(W, H * 2);
  x.clearRect(0, 0, W, H * 2);
  x.drawImage(img, 0, 0);
  const src = x.getImageData(0, 0, W, H * 2).data;

  const skin = lin(skinRgb || [196, 154, 128]);
  const skinY = lum(...skin);
  let T = lin(hairRgb);
  if (!natural) {
    // A menu colour is defined in neutral light: dim and tint it to the room.
    const exposure = clamp((skinY / REF_SKIN_Y) ** 0.85, 0.35, 1.3);
    T = T.map((v, k) => v * exposure * (1 + ((skin[k] / skinY) / (REF_SKIN[k] / REF_SKIN_Y) - 1) * 0.5));
  }
  const TY = lum(...T);
  // Dark colours keep the photo's full contrast; light ones flatten a little,
  // as real blond hair does.
  const k = 1 - 0.42 * smooth(0.04, 0.45, TY);
  const R_STEPS = 2048, R_MAX = 4;
  const curve = new Float32Array(R_STEPS + 1);
  for (let i = 0; i <= R_STEPS; i++) curve[i] = ((i / R_STEPS) * R_MAX) ** k;
  const shoulder = (v) => (v < 0.82 ? v : 0.82 + 0.18 * (1 - Math.exp(-(v - 0.82) / 0.18)));

  const meanY = meta.meanY || 0.05;
  const srcSkinY = lum(...lin(meta.skin || [210, 165, 140]));
  const out = new ImageData(W, H);
  const od = out.data;
  // Only hair casts a shadow, not the scalp showing through a fade.
  const shade = new ImageData(W, H);
  const sd = shade.data;
  const N = W * H;
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    const a = src[o + 3];
    if (!a) continue;
    const r = toLin[src[o]], g = toLin[src[o + 1]], b = toLin[src[o + 2]];
    const Y = lum(r, g, b);
    const s = src[(N + i) * 4] / 255;
    // The hair part of the pixel (what is left after the scalp showing through).
    const Yh = s < 0.92 ? Math.max(0, Y - s * srcSkinY) / (1 - s) : meanY;
    const ratio = Math.min(R_MAX, Yh / meanY);
    const f = curve[Math.round((ratio / R_MAX) * R_STEPS)];
    let cr = shoulder(T[0] * f), cg = shoulder(T[1] * f), cb = shoulder(T[2] * f);
    let al = a;
    if (s > 0.01) {
      // Scalp showing through a fade: the customer's own skin under the layer
      // (or the eraser's fill of it) shows through, darkened only by the
      // stubble and shadow in the photo. Over what is below, this gives
      //   below · (1 − a + a·s·shade) + a·(1 − s)·hair.
      const expect = s * srcSkinY + (1 - s) * meanY;
      const shade = Math.min(1, clamp(Y / expect, 0.35, 1.5) ** 0.75);
      const keep = 1 - s * shade;
      const k2 = keep > 1e-3 ? (1 - s) / keep : 0;
      cr *= k2; cg *= k2; cb *= k2;
      al = a * keep;
    }
    od[o] = toSrgb[Math.round(clamp(cr, 0, 1) * LIN_STEPS)];
    od[o + 1] = toSrgb[Math.round(clamp(cg, 0, 1) * LIN_STEPS)];
    od[o + 2] = toSrgb[Math.round(clamp(cb, 0, 1) * LIN_STEPS)];
    od[o + 3] = Math.round(al);
    sd[o + 3] = a * (1 - s);
  }

  const hair = document.createElement('canvas');
  hair.width = W; hair.height = H;
  hair.getContext('2d').putImageData(out, 0, 0);
  const caster = document.createElement('canvas');
  caster.width = W; caster.height = H;
  caster.getContext('2d').putImageData(shade, 0, 0);

  // Final sprite at the standard size, with a soft contact shadow on the skin.
  const sprite = document.createElement('canvas');
  sprite.width = SPRITE.w; sprite.height = SPRITE.h;
  const sx = sprite.getContext('2d');
  sx.imageSmoothingQuality = 'high';
  // The caster is drawn off-canvas so only its shadow lands.
  const away = SPRITE.w * 2;
  sx.save();
  sx.shadowColor = 'rgba(16,8,6,0.34)';
  sx.shadowBlur = 0.045 * PX;
  sx.shadowOffsetX = away;
  sx.shadowOffsetY = 0.022 * PX;
  sx.drawImage(caster, -away, 0, SPRITE.w, SPRITE.h);
  sx.restore();
  sx.drawImage(hair, 0, 0, SPRITE.w, SPRITE.h);
  return sprite;
}

const cache = new Map();
const keyOf = (style, hairRgb, skinRgb, natural) => `${style.id}|${rgbToHex(hairRgb)}|${skinRgb ? rgbToHex(skinRgb) : '-'}|${natural ? 'n' : 'c'}`;

export function hasPhotoSprite(style, hairRgb, skinRgb, natural) {
  return cache.has(keyOf(style, hairRgb, skinRgb, natural));
}

/** The painted sprite, or null while the look's photo is still loading or if it has none. */
export function getPhotoSprite(style, hairRgb, skinRgb, natural) {
  const key = keyOf(style, hairRgb, skinRgb, natural);
  if (cache.has(key)) {
    const v = cache.get(key);
    cache.delete(key);
    cache.set(key, v);
    return v;
  }
  const entry = requestLook(style);
  if (entry.status !== 'ready') return null;
  const sprite = paint(entry, hairRgb, skinRgb, natural);
  cache.set(key, sprite);
  while (cache.size > 8) cache.delete(cache.keys().next().value);
  return sprite;
}
