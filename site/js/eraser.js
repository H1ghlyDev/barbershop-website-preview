// Paints the customer's own hair out of the picture, so a shorter cut doesn't
// sit on top of their current hair.
//
// Each update: the hair segmenter finds their hair in a small copy of the frame,
// the face below the brows is protected, and the hair area is filled in from
// the pixels around it (pull-push: average down to a few pixels, then build
// back up, so every hole takes the colour of what surrounds it). The result is
// a small layer that is drawn over the frame, under the new cut.

import { loadSegmenter, segmentHair, segmenterReady } from './segment.js';

const MAX_DIM = 288;
const FACE = [127, 70, 63, 105, 66, 107, 9, 336, 296, 334, 293, 300, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234];
const OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const BROWS = new Set([70, 63, 105, 66, 107, 9, 336, 296, 334, 293, 300]);

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

export class HairEraser {
  constructor() {
    this.ready = false;
    this.failed = false;
    this.layer = null;       // canvas in source-frame coordinates (scaled down)
    this.version = 0;        // bumped whenever the layer changes
    this.size = { w: 0, h: 0 };
    this.lastRun = -1e9;
    this.cost = 30;
    this.pyramid = [];
  }

  async init() {
    try {
      await loadSegmenter();
      this.ready = true;
    } catch (err) {
      console.warn('Hair segmentation unavailable; the new cut is drawn over the old hair', err);
      this.failed = true;
    }
  }

  clear() {
    this.layer = null;
    this.version++;
  }

  // Throttled so it never takes more than about a third of the frame budget.
  due(now) {
    return this.ready && segmenterReady() && now - this.lastRun > Math.max(45, this.cost * 2.5);
  }

  resize(srcW, srcH) {
    const s = Math.min(1, MAX_DIM / Math.max(srcW, srcH));
    const w = Math.max(8, Math.round(srcW * s)), h = Math.max(8, Math.round(srcH * s));
    if (w === this.size.w && h === this.size.h) return;
    this.size = { w, h };
    this.frame = makeCanvas(w, h);
    this.mask = makeCanvas(w, h);
    this.holed = makeCanvas(w, h);
    this.out = makeCanvas(w, h);
    this.fillSkin = makeCanvas(w, h);
    this.zone = makeCanvas(w, h);
    this.zoneWide = makeCanvas(w, h);
    this.maskData = new ImageData(w, h);
    this.tmpA = new Float32Array(w * h);
    this.tmpB = new Float32Array(w * h);
    this.pyramid = [];
    let pw = w, ph = h;
    while (pw > 3 && ph > 3) {
      pw = Math.ceil(pw / 2); ph = Math.ceil(ph / 2);
      this.pyramid.push({ down: makeCanvas(pw, ph), up: makeCanvas(pw, ph) });
    }
    this.layer = null;
  }

  /**
   * source: video or image element; srcW/srcH its pixel size; lms: normalized face landmarks.
   * Returns true when the layer was refreshed.
   */
  update(source, srcW, srcH, lms, now) {
    if (!this.ready || !lms) return false;
    const t0 = performance.now();
    this.lastRun = now;
    this.resize(srcW, srcH);
    const { w, h } = this.size;

    const fx = this.frame.getContext('2d', { willReadFrequently: false });
    fx.drawImage(source, 0, 0, w, h);
    let seg;
    try { seg = segmentHair(this.frame, now); } catch (err) { console.warn(err); return false; }
    if (!seg || seg.width !== w || seg.height !== h) return false;

    // Firm up and grow the mask a little so the hair's soft edge is covered too.
    const a = this.tmpA, b = this.tmpB;
    for (let i = 0; i < w * h; i++) {
      const c = seg.data[i];
      a[i] = c < 0.12 ? 0 : c > 0.45 ? 1 : (c - 0.12) / 0.33;
    }
    const R = Math.max(2, Math.round(w / 80));
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let m = 0;
        for (let k = Math.max(0, x - R), e = Math.min(w - 1, x + R); k <= e; k++) if (a[row + k] > m) m = a[row + k];
        b[row + x] = m;
      }
    }
    const md = this.maskData.data;
    let any = 0;
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let m = 0;
        for (let k = Math.max(0, y - R), e = Math.min(h - 1, y + R); k <= e; k++) if (b[k * w + x] > m) m = b[k * w + x];
        const i = (y * w + x) * 4;
        md[i + 3] = Math.round(m * 255);
        any += m;
      }
    }
    const mx = this.mask.getContext('2d');
    mx.putImageData(this.maskData, 0, 0);
    if (any < 4) { this.layer = null; this.version++; this.cost = performance.now() - t0; return true; }

    // Never touch the face below the brows (brows, eyes, beard).
    const top = lms[10];
    mx.save();
    mx.globalCompositeOperation = 'destination-out';
    mx.beginPath();
    FACE.forEach((idx, k) => {
      const p = lms[idx];
      let px = p.x, py = p.y;
      if (BROWS.has(idx)) { px += (top.x - px) * 0.22; py += (top.y - py) * 0.22; }
      if (k) mx.lineTo(px * w, py * h); else mx.moveTo(px * w, py * h);
    });
    mx.closePath();
    mx.fillStyle = '#000';
    mx.fill();
    mx.restore();

    // Two fills, so skin never smears into the wall and wall never into skin:
    // hair on the head (a fringe, the scalp around a shorter cut) is filled
    // from the face, hair beyond the head from the background around it.
    const oval = this.zone.getContext('2d');
    oval.clearRect(0, 0, w, h);
    oval.fillStyle = '#000';
    this.trace(oval, lms, w, h, 1);
    oval.fill();
    this.skull(oval, lms, w, h, 1);
    oval.fill();
    const wide = this.zoneWide.getContext('2d');
    wide.clearRect(0, 0, w, h);
    wide.fillStyle = '#000';
    this.trace(wide, lms, w, h, 1.45);
    wide.fill();
    this.skull(wide, lms, w, h, 1.15);
    wide.fill();

    // Skin fill: sources are the face only.
    const hx = this.holed.getContext('2d');
    hx.globalCompositeOperation = 'copy';
    hx.drawImage(this.frame, 0, 0);
    hx.globalCompositeOperation = 'destination-in';
    hx.fillStyle = '#000';
    this.trace(hx, lms, w, h, 1);
    hx.fill();
    hx.globalCompositeOperation = 'destination-out';
    hx.drawImage(this.mask, 0, 0);
    hx.globalCompositeOperation = 'source-over';
    this.pullPush(this.holed, this.fillSkin);
    this.cutOut(this.zoneWide, 'destination-out');
    this.pullPush(this.holed, this.out);

    const ox = this.out.getContext('2d');
    const sx = this.fillSkin.getContext('2d');
    sx.globalCompositeOperation = 'destination-in';
    sx.drawImage(this.zone, 0, 0);
    sx.globalCompositeOperation = 'source-over';
    ox.drawImage(this.fillSkin, 0, 0);
    // Keep only the hair area, feathered so the fill has no visible edge on
    // the forehead (the mask was grown by R, so the hair itself stays covered).
    ox.globalCompositeOperation = 'destination-in';
    ox.filter = `blur(${(R * 0.6).toFixed(1)}px)`;
    ox.drawImage(this.mask, 0, 0);
    ox.filter = 'none';
    ox.globalCompositeOperation = 'source-over';
    this.layer = this.out;
    this.version++;
    this.cost = performance.now() - t0;
    return true;
  }

  // Face oval, scaled sideways about its centre (1.45 also covers the ears).
  trace(ctx, lms, w, h, sx) {
    const cx = (lms[234].x + lms[454].x) / 2;
    ctx.beginPath();
    OVAL.forEach((idx, k) => {
      const p = lms[idx];
      const x = (cx + (p.x - cx) * sx) * w, y = p.y * h;
      if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.closePath();
  }

  // The bald head in canonical space (as SKULL in hair.js): origin at the top
  // of the forehead, one unit = half the temple width. A head is round, so
  // when it turns its outline stays put while the forehead moves: the outline
  // is centred behind the forehead and not narrowed (as in glhair.js).
  skull(ctx, lms, w, h, k) {
    const a = { x: lms[127].x * w, y: lms[127].y * h }, b = { x: lms[356].x * w, y: lms[356].y * h };
    const half = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y) / 2);
    const ux = (b.x - a.x) / 2 / half, uy = (b.y - a.y) / 2 / half;
    const nose = { x: lms[1].x * w - (a.x + b.x) / 2, y: lms[1].y * h - (a.y + b.y) / 2 };
    const tanT = Math.max(-1.2, Math.min(1.2, (nose.x * ux + nose.y * uy) / half / 1.3));
    const cosT = 1 / Math.sqrt(1 + tanT * tanT);
    const s = half / cosT;
    const shift = -1.13 * tanT * cosT * s;
    const o = { x: lms[10].x * w + ux * shift, y: lms[10].y * h + uy * shift };
    const u = { x: ux * s, y: uy * s };
    let v = { x: -u.y, y: u.x };
    const chin = { x: lms[152].x * w - o.x, y: lms[152].y * h - o.y };
    if (v.x * chin.x + v.y * chin.y < 0) v = { x: -v.x, y: -v.y };
    ctx.save();
    ctx.transform(u.x, u.y, v.x, v.y, o.x, o.y);
    ctx.beginPath();
    // Out to the ears at their height, so the side of the head stays head.
    ctx.ellipse(0, 0.34, 1.15 * k, 1.2 * k, 0, 0, Math.PI * 2);
    ctx.restore();
  }

  // this.holed = frame, limited by a zone (destination-in keeps it,
  // destination-out removes it), minus the hair.
  cutOut(zone, op) {
    const hx = this.holed.getContext('2d');
    hx.globalCompositeOperation = 'copy';
    hx.drawImage(this.frame, 0, 0);
    hx.globalCompositeOperation = op;
    hx.drawImage(zone, 0, 0);
    hx.globalCompositeOperation = 'destination-out';
    hx.drawImage(this.mask, 0, 0);
    hx.globalCompositeOperation = 'source-over';
  }

  // Fill every transparent pixel of src from its surroundings, into target.
  pullPush(src, target) {
    let prev = src;
    for (const lv of this.pyramid) {
      const x = lv.down.getContext('2d');
      x.globalCompositeOperation = 'copy';
      x.imageSmoothingQuality = 'high';
      x.drawImage(prev, 0, 0, lv.down.width, lv.down.height);
      x.globalCompositeOperation = 'source-over';
      prev = lv.down;
    }
    // The coarsest level: stack it on itself until every pixel is solid.
    const last = this.pyramid[this.pyramid.length - 1];
    let filled = last.up;
    const lx = filled.getContext('2d');
    lx.globalCompositeOperation = 'copy';
    lx.drawImage(last.down, 0, 0);
    lx.globalCompositeOperation = 'source-over';
    for (let i = 0; i < 10; i++) lx.drawImage(filled, 0, 0);
    for (let i = this.pyramid.length - 2; i >= -1; i--) {
      const out = i >= 0 ? this.pyramid[i].up : target;
      const own = i >= 0 ? this.pyramid[i].down : src;
      const x = out.getContext('2d');
      x.globalCompositeOperation = 'copy';
      x.imageSmoothingQuality = 'high';
      x.drawImage(filled, 0, 0, out.width, out.height);
      x.globalCompositeOperation = 'source-over';
      x.drawImage(own, 0, 0);
      filled = out;
    }
  }

  /** Draw the layer with the same placement as the frame (fit rect, mirrored or not). */
  draw(ctx, fit, mirror, W, alpha = 1) {
    if (!this.layer || alpha <= 0.01) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.layer, fit.x, fit.y, fit.w, fit.h);
    ctx.restore();
  }
}
