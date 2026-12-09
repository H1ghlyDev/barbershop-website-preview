// Face tracking: MediaPipe Face Landmarker (runs on the phone, nothing is uploaded),
// plus the maths that turns 478 landmarks into a stable place to draw the hair.

const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

// Landmark indices used.
export const LM = {
  foreheadTop: 10,
  templeA: 127,
  templeB: 356,
  noseBridge: 168,
  noseTip: 1,
  chin: 152,
  foreheadMid: 151,
  cheekA: 50,
  cheekB: 280,
};

let landmarker = null;
let mode = 'VIDEO';

export async function loadTracker() {
  if (landmarker) return landmarker;
  const vision = await import(`${MP_BASE}/vision_bundle.mjs`);
  const files = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numFaces: 1,
    minFaceDetectionConfidence: 0.5,
    minFacePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  try {
    landmarker = await vision.FaceLandmarker.createFromOptions(files, options('GPU'));
  } catch (err) {
    console.warn('GPU face tracking unavailable, using CPU', err);
    landmarker = await vision.FaceLandmarker.createFromOptions(files, options('CPU'));
  }
  mode = 'VIDEO';
  return landmarker;
}

async function setMode(next) {
  if (mode === next) return;
  await landmarker.setOptions({ runningMode: next });
  mode = next;
}

let lastTs = 0;
export function detectVideo(video, now) {
  if (!landmarker || mode !== 'VIDEO') return undefined;
  const ts = Math.max(now, lastTs + 1);
  lastTs = ts;
  const result = landmarker.detectForVideo(video, ts);
  return result.faceLandmarks?.[0] || null;
}

export async function detectImage(image) {
  await setMode('IMAGE');
  const result = landmarker.detect(image);
  return result.faceLandmarks?.[0] || null;
}

export async function useVideoMode() {
  await setMode('VIDEO');
}

// ------------------------------------------------------------------ pose

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

/**
 * Solve where canonical hair space sits on screen.
 * point(i) returns landmark i in canvas px (already mirrored if the view is).
 * Returns { o, u, v, yaw }: origin and one unit along x / y in px.
 */
export function solvePose(point, calib) {
  const top = point(LM.foreheadTop);
  const a = point(LM.templeA), b = point(LM.templeB);
  const bridge = point(LM.noseBridge), nose = point(LM.noseTip);

  const half = Math.hypot(b.x - a.x, b.y - a.y) / 2;
  if (half < 4) return null;
  let ux = (b.x - a.x) / (2 * half), uy = (b.y - a.y) / (2 * half);
  // The y axis (x rotated +90°) must point from forehead towards the nose; this
  // also fixes left/right when the view is mirrored.
  if ((bridge.x - top.x) * -uy + (bridge.y - top.y) * ux < 0) { ux = -ux; uy = -uy; }

  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  // Turning the head moves the nose tip off the temple midline.
  const yaw = ((nose.x - mid.x) * ux + (nose.y - mid.y) * uy) / half;
  const tanT = clamp(yaw / 1.3, -1.2, 1.2);
  const cosT = 1 / Math.sqrt(1 + tanT * tanT);
  const trueHalf = half / cosT;
  // A head is round: its outline narrows less than the face does when turning.
  const sx = lerp(half, trueHalf, 0.55);

  const forehead = (bridge.x - top.x) * -uy + (bridge.y - top.y) * ux;
  const q = forehead / trueHalf;
  if (calib && Math.abs(yaw) < 0.12 && q > 0.3 && q < 1.5) calib.q0 += (q - calib.q0) * 0.04;
  const sy = trueHalf * clamp(q / (calib?.q0 || q), 0.8, 1.12);

  // The hair mass sits behind the forehead, so it lags when the head turns.
  const shift = -0.5 * yaw * sx;
  return {
    // Flat placement (the 2D fallback): origin and one unit along x / y.
    o: { x: top.x + ux * shift, y: top.y + uy * shift },
    u: { x: ux * sx, y: uy * sx },
    v: { x: -uy * sy, y: ux * sy },
    yaw,
    // For the GPU renderer, which turns the hair with the head instead:
    // the forehead top, one unit along x on the head itself, and the turn angle.
    top: { x: top.x, y: top.y },
    w: { x: ux * trueHalf, y: uy * trueHalf },
    phi: Math.atan(tanT),
  };
}

export function newCalibration() {
  return { q0: 0.78 };
}

// ------------------------------------------------------------------ smoothing

class OneEuro {
  constructor(minCutoff, beta, dCutoff = 1.2) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = null;
    this.dx = 0;
  }
  static alpha(dt, cutoff) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  filter(x, dt) {
    if (this.x === null) { this.x = x; return x; }
    const dx = (x - this.x) / dt;
    this.dx += OneEuro.alpha(dt, this.dCutoff) * (dx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(dt, cutoff) * (x - this.x);
    return this.x;
  }
}

export class PoseSmoother {
  constructor() { this.reset(); }
  reset() {
    // Ten values in px, then the turn angle in radians (its own tuning).
    this.f = Array.from({ length: 10 }, () => new OneEuro(1.6, 0.012));
    this.f.push(new OneEuro(1.4, 0.9));
    this.t = null;
  }
  push(pose, nowMs) {
    const dt = this.t === null ? 1 / 30 : clamp((nowMs - this.t) / 1000, 1 / 240, 0.25);
    this.t = nowMs;
    const raw = [pose.o.x, pose.o.y, pose.u.x, pose.u.y, pose.v.x, pose.v.y, pose.top.x, pose.top.y, pose.w.x, pose.w.y, pose.phi];
    const s = raw.map((v, i) => this.f[i].filter(v, dt));
    return {
      o: { x: s[0], y: s[1] }, u: { x: s[2], y: s[3] }, v: { x: s[4], y: s[5] }, yaw: pose.yaw,
      top: { x: s[6], y: s[7] }, w: { x: s[8], y: s[9] }, phi: s[10],
    };
  }
}

// ------------------------------------------------------------------ colour sampling

const sampler = document.createElement('canvas');
const sctx = sampler.getContext('2d', { willReadFrequently: true });

function rgbDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function luminance([r, g, b]) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/**
 * Estimate skin and current hair colour from a frame.
 * source: video or image element; w/h: its pixel size; lms: normalized landmarks.
 */
export function sampleColours(source, w, h, lms) {
  const scale = Math.min(1, 320 / Math.max(w, h));
  const W = Math.round(w * scale), H = Math.round(h * scale);
  sampler.width = W;
  sampler.height = H;
  sctx.drawImage(source, 0, 0, W, H);
  const img = sctx.getImageData(0, 0, W, H).data;
  const px = (x, y) => {
    const out = [0, 0, 0];
    let n = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const xi = Math.round(x + dx), yi = Math.round(y + dy);
        if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue;
        const i = (yi * W + xi) * 4;
        out[0] += img[i]; out[1] += img[i + 1]; out[2] += img[i + 2];
        n++;
      }
    }
    return n ? out.map((v) => v / n) : null;
  };
  const P = (i) => ({ x: lms[i].x * W, y: lms[i].y * H });
  const median = (list) => {
    const ok = list.filter(Boolean);
    if (!ok.length) return null;
    return [0, 1, 2].map((c) => ok.map((p) => p[c]).sort((x, y) => x - y)[Math.floor(ok.length / 2)]);
  };

  const skin = median([LM.foreheadMid, LM.cheekA, LM.cheekB].map((i) => { const p = P(i); return px(p.x, p.y); }));

  const pose = solvePose(P, null);
  let hair = null;
  if (pose) {
    // Points above the hairline. Anything that looks like skin, or a bright
    // wall behind a short cut, is ignored.
    const spots = [[0, -0.42], [-0.38, -0.36], [0.38, -0.36], [-0.2, -0.66], [0.2, -0.66], [0, -0.86], [-0.62, -0.12], [0.62, -0.12]];
    const colours = spots
      .map(([x, y]) => px(pose.o.x + pose.u.x * x + pose.v.x * y, pose.o.y + pose.u.y * x + pose.v.y * y))
      .filter((c) => c && (!skin || rgbDist(c, skin) > 55) && luminance(c) < 0.8)
      .sort((a, b) => luminance(a) - luminance(b));
    // Whole samples, not a per-channel median (that mixes hues into mauve),
    // leaning dark: spots on the hairline blend skin in and read too light.
    if (colours.length >= 3) hair = colours[Math.floor((colours.length - 1) / 3)];
  }
  return { skin, hair };
}

// ------------------------------------------------------------------ scene light

const lightCv = document.createElement('canvas');
const lightCtx = lightCv.getContext('2d', { willReadFrequently: true });
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * How the face is lit right now, so the new hair can be lit the same way.
 * Returns { y: face brightness (linear 0..1), lx: -1..1, how much brighter the
 * side of landmark 356 is than the side of 127 (canonical +x vs -x), noise:
 * camera grain on the skin as an sRGB standard deviation (0..1) }.
 */
export function measureLight(source, w, h, lms) {
  const xs = lms.map((p) => p.x * w), ys = lms.map((p) => p.y * h);
  const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(w, Math.max(...xs));
  const y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(h, Math.max(...ys));
  if (x1 - x0 < 16 || y1 - y0 < 16) return null;
  const S = 96;
  lightCv.width = S; lightCv.height = S;
  lightCtx.drawImage(source, x0, y0, x1 - x0, y1 - y0, 0, 0, S, S);
  const img = lightCtx.getImageData(0, 0, S, S).data;
  const at = (x, y) => {
    let sum = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const xi = Math.round(x + dx), yi = Math.round(y + dy);
        if (xi < 0 || yi < 0 || xi >= S || yi >= S) continue;
        const i = (yi * S + xi) * 4;
        sum += 0.2126 * toLinear(img[i] / 255) + 0.7152 * toLinear(img[i + 1] / 255) + 0.0722 * toLinear(img[i + 2] / 255);
        n++;
      }
    }
    return n ? sum / n : 0;
  };
  const P = (i) => ({ x: ((lms[i].x * w - x0) / (x1 - x0)) * S, y: ((lms[i].y * h - y0) / (y1 - y0)) * S });
  const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  // Cheekbones, cheeks and the forehead above each brow.
  const side = (cheek, bone, brow) => {
    const f = mix(P(brow), P(10), 0.4);
    return (at(P(cheek).x, P(cheek).y) + at(P(bone).x, P(bone).y) + at(f.x, f.y)) / 3;
  };
  const yA = side(50, 117, 105), yB = side(280, 346, 334);
  const y = (yA + yB) / 2;
  if (y <= 0) return null;

  // Grain: the fine detail left on a patch of cheek at full resolution.
  const noiseAt = (i) => {
    const N = 20;
    const cx = lms[i].x * w, cy = lms[i].y * h;
    lightCv.width = N; lightCv.height = N;
    lightCtx.drawImage(source, cx - N / 2, cy - N / 2, N, N, 0, 0, N, N);
    const d = lightCtx.getImageData(0, 0, N, N).data;
    const Y = new Float32Array(N * N);
    for (let k = 0; k < N * N; k++) Y[k] = (0.2126 * d[k * 4] + 0.7152 * d[k * 4 + 1] + 0.0722 * d[k * 4 + 2]) / 255;
    let s2 = 0, n = 0;
    for (let yy = 1; yy < N - 1; yy++) {
      for (let xx = 1; xx < N - 1; xx++) {
        let m = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) m += Y[(yy + dy) * N + xx + dx];
        const r = Y[yy * N + xx] - m / 9;
        s2 += r * r; n++;
      }
    }
    return Math.sqrt(s2 / n) * 1.12;
  };
  const noise = Math.min(noiseAt(50), noiseAt(280));
  return { y, lx: (yB - yA) / (yB + yA), noise };
}
