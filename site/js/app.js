import { SHOP, STYLES, COLORS, formatPrice } from './catalog.js';
import { getSprite, hasSprite, drawSprite, hexToRgb, rgbToHex, project } from './hair.js';
import { getPhotoSprite, hasPhotoSprite, requestLook, lookStatus } from './photohair.js';
import { HairEraser } from './eraser.js';
import { HairGL, lookFor, eraseFor } from './glhair.js';
import {
  loadTracker, detectVideo, detectImage, useVideoMode, solvePose, newCalibration,
  PoseSmoother, sampleColours, measureLight,
} from './tracker.js';

const $ = (sel, root = document) => root.querySelector(sel);
const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const coarse = matchMedia('(pointer: coarse)').matches;

const video = $('#video');

const state = {
  index: 0,
  history: [],
  picks: new Map(),
  colourId: 'natural',
  natural: null,
  skin: null,
  ai: { enabled: false, mock: false },
  source: null,
  lms: null,
  lastFaceAt: -1e9,
  faceFrames: 0,
  pose: null,
  hairAlpha: 0,
  // How the face is lit: { y, y0 (when the colours were sampled), lx, noise }.
  scene: null,
  running: false,
  trackerReady: false,
  trackerFailed: false,
  busy: false,
};

const calib = newCalibration();
const smoother = new PoseSmoother();
const eraser = new HairEraser();
// ?flat draws the old 2D way, for comparison.
const glr = params.has('flat') ? null : new HairGL();

// ------------------------------------------------------------------ boot

document.querySelectorAll('[data-shop-name]').forEach((el) => { el.textContent = SHOP.name; });
document.title = `${SHOP.name}: prøv klippet`;

$('#boardList').innerHTML = STYLES.map((s) => `
  <li><span class="name">${s.name}</span><i class="leader"></i><span class="price">${formatPrice(s.price)}</span></li>`).join('');

fetch('/api/config').then((r) => r.json()).then((cfg) => { state.ai = cfg.ai; }).catch(() => {});

// ------------------------------------------------------------------ membership

// The mirror is a member perk; AI photos come with a monthly allowance. For the
// concept it is counted on the phone (add ?reset to the address to refill it).
const MEMBER = SHOP.membership?.aiPhotosPerMonth ? SHOP.membership : null;
const MONTHS = ['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'december'];
const ALLOWANCE_KEY = 'lookbook.ai-photos';
const monthKey = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}`;
if (params.has('reset')) localStorage.removeItem(ALLOWANCE_KEY);

function allowance() {
  if (!MEMBER) return null;
  let used = 0;
  try {
    const saved = JSON.parse(localStorage.getItem(ALLOWANCE_KEY) || '{}');
    if (saved.month === monthKey()) used = saved.used || 0;
  } catch { /* fresh */ }
  const total = MEMBER.aiPhotosPerMonth;
  return { total, used, left: Math.max(0, total - used) };
}

function spendAllowance() {
  const a = allowance();
  if (!a) return;
  try { localStorage.setItem(ALLOWANCE_KEY, JSON.stringify({ month: monthKey(), used: a.used + 1 })); } catch { /* private mode */ }
  updateMember();
}

const photosText = (n) => `${n} AI-${n === 1 ? 'foto' : 'fotos'}`;

function allowanceLine() {
  const a = allowance();
  if (!a) return '';
  const month = MONTHS[new Date().getMonth()];
  return a.left ? `${photosText(a.left)} tilbage i ${month}.` : `Månedens AI-fotos er brugt. Nye fra 1. ${MONTHS[(new Date().getMonth() + 1) % 12]}.`;
}

function updateMember() {
  const a = allowance();
  $('#memberCard').hidden = !a;
  const count = $('#aiLeft');
  count.hidden = !a;
  if (!a) return;
  $('#memberClub').textContent = MEMBER.name;
  const month = MONTHS[new Date().getMonth()];
  $('#memberPerk').innerHTML = a.left
    ? `Spejlet er en del af dit medlemskab. Prøv alle klip, så tit du vil, og få <strong>${photosText(a.left)}</strong> lavet i ${month}.`
    : `Spejlet er en del af dit medlemskab. Månedens AI-fotos er brugt; der kommer nye den 1. ${MONTHS[(new Date().getMonth() + 1) % 12]}.`;
  count.textContent = a.left;
  $('#btnRender').classList.toggle('is-spent', !a.left);
  $('#btnRender').setAttribute('aria-label', a.left ? `AI-foto, ${photosText(a.left)} tilbage` : 'AI-foto, ingen tilbage denne måned');
}
updateMember();

const trackerLoading = loadTracker()
  .then(() => {
    state.trackerReady = true;
    // Hair segmentation loads after the face tracker, so the mirror opens fast.
    eraser.init().then(() => { if (state.source?.kind === 'image') eraseStill(); });
  })
  .catch((err) => {
    console.error('Face tracking failed to load', err);
    state.trackerFailed = true;
  });

// ------------------------------------------------------------------ screens

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('is-active', s.id === id));
  state.running = id === 'tryon';
  if (id === 'tryon') requestAnimationFrame(sizeCanvases);
}

let toastTimer;
function toast(message, ms = 2600) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), ms);
}

function welcomeError(message) {
  const note = $('#welcomeNote');
  note.textContent = message;
  note.classList.add('is-error');
}

// ------------------------------------------------------------------ sources

async function startCamera() {
  const btn = $('#btnStart');
  if (!navigator.mediaDevices?.getUserMedia) {
    welcomeError(window.isSecureContext
      ? 'Denne browser kan ikke åbne kameraet. Brug et foto i stedet.'
      : 'Kameraet virker kun på https://-adressen. Åbn den, eller brug et foto i stedet.');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Åbner spejlet…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    video.srcObject = stream;
    await video.play();
    for (let i = 0; i < 50 && !video.videoWidth; i++) await wait(50);
    if (state.source?.kind === 'image') await useVideoMode();
    state.source = { kind: 'video', el: video, w: video.videoWidth, h: video.videoHeight, mirror: true };
    resetFace();
    $('#btnChangePhoto').hidden = true;
    enterTryOn();
    keepAwake();
  } catch (err) {
    console.error(err);
    welcomeError(err.name === 'NotAllowedError'
      ? 'Adgang til kameraet blev blokeret. Tillad det i browserens indstillinger for siden, eller brug et foto i stedet.'
      : err.name === 'NotFoundError'
        ? 'Der er ikke fundet et kamera på enheden. Brug et foto i stedet.'
        : 'Kameraet startede ikke. Luk andre apps, der bruger det, eller brug et foto i stedet.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Åbn spejlet';
  }
}

function stopCamera() {
  const stream = video.srcObject;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
}

async function usePhoto(blob) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch {
    toast('Filen kunne ikke åbnes. Vælg et JPG- eller PNG-foto.');
    return;
  }
  toast('Finder dit ansigt…', 6000);
  await trackerLoading;
  let lms = null;
  if (state.trackerReady) {
    try { lms = await detectImage(img); } catch (err) { console.error(err); }
  }
  if (state.trackerReady && !lms) {
    toast('Der er intet ansigt på fotoet. Prøv med et tydeligt foto taget forfra.', 3600);
    return;
  }
  $('#toast').classList.remove('is-visible');
  stopCamera();
  state.source = { kind: 'image', el: img, w: img.naturalWidth, h: img.naturalHeight, mirror: false };
  resetFace();
  if (lms) {
    state.lms = lms;
    state.lastFaceAt = performance.now();
    sampleFrame();
    eraseStill();
  }
  $('#btnChangePhoto').hidden = false;
  enterTryOn();
}

function eraseStill() {
  const src = state.source;
  if (src?.kind !== 'image' || !state.lms) return;
  try { eraser.update(src.el, src.w, src.h, state.lms, performance.now()); } catch (err) { console.warn(err); }
}

function resetFace() {
  eraser.clear();
  state.lms = null;
  state.pose = null;
  state.hairAlpha = 0;
  state.faceFrames = 0;
  state.lastFaceAt = -1e9;
  smoother.reset();
}

// The face's light, so the new hair can follow it. `reset` makes the current
// brightness the reference the hair colours were sampled in.
function updateScene(reset) {
  const src = state.source;
  if (!src || !state.lms) return;
  let m = null;
  try { m = measureLight(src.el, src.w, src.h, state.lms); } catch (err) { console.warn(err); }
  if (!m) return;
  const sc = state.scene;
  if (reset || !sc) {
    state.scene = { y: m.y, y0: m.y, lx: m.lx, noise: m.noise };
    return;
  }
  const k = 0.25;
  sc.y += (m.y - sc.y) * k;
  sc.lx += (m.lx - sc.lx) * k;
  sc.noise += (m.noise - sc.noise) * k;
}

function sampleFrame() {
  const src = state.source;
  if (!src || !state.lms) return;
  try {
    const { skin, hair } = sampleColours(src.el, src.w, src.h, state.lms);
    const q = (c) => c.map((v) => Math.round(v / 6) * 6);
    state.skin = skin ? q(skin) : [196, 154, 128];
    state.natural = hair ? q(hair) : null;
    updateScene(true);
  } catch (err) {
    console.warn('Colour sampling failed', err);
    state.skin = [196, 154, 128];
  }
  updateNaturalSwatch();
}

let wakeLock = null;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.source?.kind === 'video' && (!wakeLock || wakeLock.released)) keepAwake();
});

// ------------------------------------------------------------------ deck

const deck = $('#deck');
const cards = [createCard(), createCard()];
let topCard = cards[0];
let underCard = cards[1];

function createCard() {
  const el = document.createElement('article');
  el.className = 'card';
  el.innerHTML = `
    <canvas></canvas>
    <p class="card-hint"></p>
    <span class="stamp stamp-keep" aria-hidden="true">Gem</span>
    <span class="stamp stamp-pass" aria-hidden="true">Nej tak</span>
    <button class="card-info" type="button">
      <h2 class="card-name"></h2>
      <p class="card-line"></p>
      <p class="card-meta"><span class="price"></span><span class="time"></span><span class="more">Detaljer</span></p>
    </button>`;
  deck.appendChild(el);
  const canvas = el.querySelector('canvas');
  const card = {
    el,
    canvas,
    ctx: canvas.getContext('2d', { alpha: false }),
    index: -1,
    sprite: null,
    fade: 0,
    hint: el.querySelector('.card-hint'),
    keep: el.querySelector('.stamp-keep'),
    pass: el.querySelector('.stamp-pass'),
  };
  el.querySelector('.card-info').addEventListener('click', () => {
    if (performance.now() - lastDragEnd < 300 || card !== topCard) return;
    openDetail(STYLES[card.index]);
  });
  return card;
}

function assign(card, index) {
  card.index = index;
  const style = STYLES[index];
  card.el.hidden = !style;
  if (!style) return;
  card.el.querySelector('.card-name').textContent = style.name;
  card.el.querySelector('.card-line').textContent = style.line;
  card.el.querySelector('.price').textContent = formatPrice(style.price);
  card.el.querySelector('.time').textContent = `${style.minutes} min.`;
  card.el.querySelector('.card-info').setAttribute('aria-label', `${style.name}, ${formatPrice(style.price)}. Vis detaljer`);
  card.keep.style.opacity = 0;
  card.pass.style.opacity = 0;
}

function layoutDeck() {
  topCard.el.classList.add('is-top');
  topCard.el.classList.remove('is-under');
  underCard.el.classList.add('is-under');
  underCard.el.classList.remove('is-top');
  deck.insertBefore(underCard.el, topCard.el);
  const done = state.index >= STYLES.length;
  $('#deckEnd').hidden = !done;
  if (done) {
    const n = state.picks.size;
    $('#deckEndSub').textContent = n ? `Du har gemt ${n} af ${STYLES.length} klip.` : 'Intet gemt endnu. Start forfra, og swipe til højre på dem, du kan lide.';
    $('#btnEndPicks').hidden = !n;
  }
  for (const id of ['#btnPass', '#btnKeep', '#btnRender']) $(id).disabled = done;
  const progress = $('#progress');
  if (progress.children.length !== STYLES.length) progress.innerHTML = STYLES.map(() => '<i></i>').join('');
  [...progress.children].forEach((seg, i) => {
    seg.className = i < state.index ? 'is-seen' : i === state.index ? 'is-current' : '';
  });
  progress.setAttribute('aria-label', done ? `Alle ${STYLES.length} klip er set` : `Klip ${state.index + 1} af ${STYLES.length}`);
  $('#btnUndo').disabled = !state.history.length;
}

function enterTryOn() {
  for (let i = 0; i < 3; i++) requestLook(STYLES[state.index + i]);
  if (topCard.index === -1) {
    assign(topCard, state.index);
    assign(underCard, state.index + 1);
  }
  layoutDeck();
  showScreen('tryon');
}

function sizeCanvases() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (const card of cards) {
    const w = Math.round(card.el.offsetWidth * dpr);
    const h = Math.round(card.el.offsetHeight * dpr);
    if (w && h && (card.canvas.width !== w || card.canvas.height !== h)) {
      card.canvas.width = w;
      card.canvas.height = h;
      smoother.reset();
    }
  }
}
window.addEventListener('resize', () => { if (state.running) sizeCanvases(); });

// ------------------------------------------------------------------ hair sprites

function hairRgb() {
  const c = COLORS.find((x) => x.id === state.colourId);
  if (c?.hex) return hexToRgb(c.hex);
  return state.natural || [52, 36, 27];
}

// True when the colour was sampled from the customer's own hair in this light.
function naturalColour() {
  const c = COLORS.find((x) => x.id === state.colourId);
  return !c?.hex && Boolean(state.natural);
}

const queue = [];
let idleScheduled = false;
const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 80));

function haveSprite(style) {
  const status = lookStatus(style);
  if (status === 'ready') return hasPhotoSprite(style, hairRgb(), state.skin, naturalColour());
  if (status === 'missing') return hasSprite(style, hairRgb(), state.skin);
  return false;
}

function buildSprite(style) {
  const status = lookStatus(style);
  if (status === 'ready') return getPhotoSprite(style, hairRgb(), state.skin, naturalColour());
  if (status === 'missing') return getSprite(style, hairRgb(), state.skin);
  return null;
}

function spriteFor(style, urgent) {
  const status = lookStatus(style);
  if (status === 'none' || status === 'loading') {
    // Wait for the cut's photo rather than flash the drawn fallback.
    requestLook(style).promise.then(() => prerender(style));
    return null;
  }
  if (urgent || haveSprite(style)) return buildSprite(style);
  prerender(style);
  return null;
}

function prerender(style) {
  if (!style) return;
  requestLook(style);
  if (queue.includes(style)) return;
  queue.push(style);
  if (!idleScheduled) {
    idleScheduled = true;
    idle(runQueue);
  }
}

function runQueue() {
  idleScheduled = false;
  const style = queue.shift();
  if (style && state.skin) {
    const status = lookStatus(style);
    if (status === 'loading') requestLook(style).promise.then(() => prerender(style));
    else if (!haveSprite(style)) buildSprite(style);
  }
  if (queue.length) {
    idleScheduled = true;
    idle(runQueue);
  }
}

// ------------------------------------------------------------------ frame loop

let lastVideoTime = -1;

function coverFit(sw, sh, W, H) {
  const s = Math.max(W / sw, H / sh);
  const w = sw * s, h = sh * s;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

// Where the source is drawn on a card. Photos are framed on the head, so a
// full-length shot still fills the mirror with the face; the live camera
// stays put (re-framing while moving would feel seasick).
function viewFit(src, W, H) {
  const fit = coverFit(src.w, src.h, W, H);
  if (src.kind !== 'image' || !state.lms) return fit;
  const lms = state.lms;
  const top = lms[10].y * src.h, chin = lms[152].y * src.h;
  const cx = ((lms[127].x + lms[356].x) / 2) * src.w;
  const cover = fit.w / src.w;
  const s = clamp((0.3 * H) / Math.max(1, chin - top), cover, cover * 3);
  const w = src.w * s, h = src.h * s;
  return {
    x: clamp(W / 2 - cx * s, W - w, 0),
    y: clamp(0.3 * H - top * s, H - h, 0),
    w,
    h,
  };
}

function updatePose(now) {
  const src = state.source;
  const cv = topCard.canvas;
  if (!src || !state.lms || !cv.width) return;
  const W = cv.width, H = cv.height;
  const fit = viewFit(src, W, H);
  const lms = state.lms;
  const point = (i) => {
    const p = lms[i];
    let x = fit.x + p.x * fit.w;
    if (src.mirror) x = W - x;
    return { x, y: fit.y + p.y * fit.h };
  };
  const raw = solvePose(point, calib);
  if (raw) state.pose = smoother.push(raw, now);
}

function loop(now) {
  requestAnimationFrame(loop);
  if (!state.running) return;
  const src = state.source;

  if (src?.kind === 'video' && state.trackerReady && video.readyState >= 2 && video.videoWidth) {
    src.w = video.videoWidth;
    src.h = video.videoHeight;
    if (video.currentTime !== lastVideoTime) {
      lastVideoTime = video.currentTime;
      let lms;
      try { lms = detectVideo(video, now); } catch (err) { console.warn(err); }
      if (lms) {
        state.lms = lms;
        state.lastFaceAt = now;
        state.faceFrames++;
        if (!state.skin || state.faceFrames === 12) sampleFrame();
        else if (state.faceFrames % 6 === 0) updateScene(false);
        updatePose(now);
        if (eraser.due(now)) {
          try { eraser.update(video, src.w, src.h, lms, now); } catch (err) { console.warn(err); }
        }
      }
    }
  } else if (src?.kind === 'image' && state.lms) {
    state.lastFaceAt = now;
    updatePose(now);
  }

  const faceVisible = now - state.lastFaceAt < 350 && state.pose && state.skin;
  state.hairAlpha += ((faceVisible ? 1 : 0) - state.hairAlpha) * 0.2;

  let hint = '';
  if (src?.kind === 'video') {
    if (state.trackerFailed) hint = 'Live-visningen virker ikke her. AI-fotos virker stadig.';
    else if (!state.trackerReady) hint = 'Spejlet varmer op…';
    else if (now - state.lastFaceAt > 900) hint = 'Placer dit ansigt midt i spejlet';
  }
  topCard.hint.textContent = hint;
  topCard.hint.classList.toggle('is-visible', Boolean(hint));
  underCard.hint.classList.remove('is-visible');

  drawCard(topCard, true);
  if (!underCard.el.hidden) drawCard(underCard, false);
}
requestAnimationFrame(loop);

function drawCard(card, urgent) {
  const { canvas: cv, ctx } = card;
  const W = cv.width, H = cv.height;
  if (!W || card.el.hidden) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const src = state.source;
  if (!src || !src.w) {
    ctx.fillStyle = '#140809';
    ctx.fillRect(0, 0, W, H);
    return;
  }
  const fit = viewFit(src, W, H);
  ctx.save();
  if (src.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src.el, fit.x, fit.y, fit.w, fit.h);
  ctx.restore();

  const style = STYLES[card.index];
  if (style && state.pose && state.skin && state.hairAlpha > 0.02) {
    const sprite = spriteFor(style, urgent);
    if (sprite !== card.sprite) { card.sprite = sprite; card.fade = 0; }
    if (sprite) {
      card.fade = Math.min(1, card.fade + 0.14);
      const a = state.hairAlpha * (1 - (1 - card.fade) ** 2);
      if (!drawOverlayGL(ctx, W, H, fit, sprite, a)) {
        eraser.draw(ctx, fit, src.mirror, W, a);
        drawSprite(ctx, sprite, state.pose, a);
      }
    }
  }
  if (DEBUG && urgent) drawDebug(ctx, fit, W);
}

// The painted-out old hair and the new cut, lit and textured like the camera
// image (see glhair.js). False when WebGL 2 is not available.
let grainSeed = 0;
function drawOverlayGL(ctx, W, H, fit, sprite, alpha) {
  if (!glr?.ok || !state.pose?.w) return false;
  const src = state.source;
  const live = src.kind === 'video';
  if (live) grainSeed = (grainSeed + 7.31) % 1000;
  const unitPx = Math.hypot(state.pose.w.x, state.pose.w.y);
  const look = lookFor(state.scene, fit.w / src.w, unitPx, live);
  const frameKey = live ? video.currentTime : src.el;
  const out = glr.render(W, H,
    eraseFor(eraser, src, fit, W, state.lms, unitPx, frameKey, alpha, state.pose),
    { sprite, pose: state.pose, alpha, lod: look.lod, exposure: look.exposure, light: look.light },
    { grain: look.grain, grainPx: look.grainPx, seed: grainSeed });
  if (!out) return false;
  ctx.drawImage(out, 0, 0);
  return true;
}

function drawDebug(ctx, fit, W) {
  const src = state.source;
  if (!state.lms || !state.pose) return;
  const pose = state.pose;
  const pt = (p) => ({ x: src.mirror ? W - (fit.x + p.x * fit.w) : fit.x + p.x * fit.w, y: fit.y + p.y * fit.h });
  // Inverse of the pose, to read landmarks in canonical units.
  const det = pose.u.x * pose.v.y - pose.u.y * pose.v.x;
  const toCanon = (q) => {
    const dx = q.x - pose.o.x, dy = q.y - pose.o.y;
    return [(dx * pose.v.y - dy * pose.v.x) / det, (pose.u.x * dy - pose.u.y * dx) / det];
  };
  const keys = { 10: 'top', 127: 'tA', 356: 'tB', 168: 'bridge', 1: 'nose', 234: 'cheekA', 454: 'cheekB', 152: 'chin', 21: 'uTA', 251: 'uTB', 162: 'tA2', 389: 'tB2', 33: 'eyeA', 263: 'eyeB' };
  const canon = {};
  ctx.save();
  ctx.font = `${Math.round(W / 45)}px sans-serif`;
  for (const [i, name] of Object.entries(keys)) {
    const q = pt(state.lms[i]);
    canon[name] = toCanon(q).map((v) => +v.toFixed(2));
    ctx.fillStyle = '#0f0';
    ctx.beginPath(); ctx.arc(q.x, q.y, 4, 0, 7); ctx.fill();
    ctx.fillText(name, q.x + 6, q.y - 6);
  }
  ctx.strokeStyle = 'rgba(255,0,255,.8)';
  ctx.lineWidth = 2;
  for (let y = -1; y <= 2; y += 0.5) {
    const a = project(pose, -1.5, y), b = project(pose, 1.5, y);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  ctx.restore();
  window.__lookbook = { canon, q0: calib.q0, yaw: pose.yaw };
}

// ------------------------------------------------------------------ gestures

let drag = null;
let lastDragEnd = 0;

deck.addEventListener('pointerdown', (e) => {
  if (state.busy || !topCard.el.contains(e.target) || topCard.el.hidden) return;
  drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, t0: performance.now(), moved: false };
  topCard.el.classList.remove('is-animating', 'is-returning');
  underCard.el.classList.remove('is-animating');
});

deck.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag.dx = e.clientX - drag.x0;
  drag.dy = e.clientY - drag.y0;
  if (!drag.moved && Math.hypot(drag.dx, drag.dy) > 8) {
    drag.moved = true;
    try { topCard.el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }
  if (drag.moved) applyDrag(drag.dx, drag.dy);
});

function applyDrag(dx, dy) {
  const W = topCard.el.offsetWidth || 1;
  topCard.el.style.transform = `translate(${dx}px, ${dy * 0.3}px) rotate(${(dx / W) * 16}deg)`;
  topCard.keep.style.opacity = clamp(dx / (W * 0.25), 0, 1);
  topCard.pass.style.opacity = clamp(-dx / (W * 0.25), 0, 1);
  const p = clamp(Math.abs(dx) / (W * 0.6), 0, 1);
  underCard.el.style.transform = `translateY(${14 * (1 - p)}px) scale(${0.95 + 0.05 * p})`;
  underCard.el.style.filter = `brightness(${0.6 + 0.4 * p})`;
}

function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  drag = null;
  if (!d.moved) return;
  lastDragEnd = performance.now();
  const W = topCard.el.offsetWidth || 1;
  const v = d.dx / Math.max(1, performance.now() - d.t0);
  if (Math.abs(d.dx) > W * 0.3 || (Math.abs(v) > 0.6 && Math.abs(d.dx) > 40)) {
    flyOut(d.dx > 0 ? 'right' : 'left', d.dy);
  } else {
    topCard.el.classList.add('is-returning');
    underCard.el.classList.add('is-animating');
    topCard.el.style.transform = '';
    underCard.el.style.transform = '';
    underCard.el.style.filter = '';
    topCard.keep.style.opacity = 0;
    topCard.pass.style.opacity = 0;
  }
}
deck.addEventListener('pointerup', endDrag);
deck.addEventListener('pointercancel', endDrag);

function flyOut(dir, dy = 0) {
  if (state.busy || state.index >= STYLES.length) return;
  state.busy = true;
  const card = topCard;
  const sign = dir === 'right' ? 1 : -1;
  const W = card.el.offsetWidth;
  if (dir === 'right') captureThumb(card).then((thumb) => keepStyle(STYLES[card.index], thumb));
  (dir === 'right' ? card.keep : card.pass).style.opacity = 1;
  card.el.classList.remove('is-returning');
  card.el.classList.add('is-animating');
  underCard.el.classList.add('is-animating');
  requestAnimationFrame(() => {
    card.el.style.transform = `translate(${sign * (window.innerWidth / 2 + W)}px, ${dy * 0.3 + 60}px) rotate(${sign * 24}deg)`;
    underCard.el.style.transform = 'none';
    underCard.el.style.filter = 'none';
  });
  navigator.vibrate?.(10);
  setTimeout(() => commitSwipe(dir), 400);
}

function commitSwipe(dir) {
  state.history.push({ index: state.index, dir });
  state.index++;
  const old = topCard;
  topCard = underCard;
  underCard = old;
  for (const c of cards) c.el.classList.remove('is-animating', 'is-returning');
  topCard.el.style.transform = '';
  topCard.el.style.filter = '';
  old.el.style.transform = '';
  old.el.style.filter = '';
  old.el.style.opacity = '0';
  assign(old, state.index + 1);
  layoutDeck();
  requestAnimationFrame(() => {
    old.el.style.transition = 'opacity .35s ease';
    old.el.style.opacity = '';
    setTimeout(() => { old.el.style.transition = ''; }, 400);
  });
  prerender(STYLES[state.index + 1]);
  prerender(STYLES[state.index + 2]);
  state.busy = false;
}

function undo() {
  if (state.busy || !state.history.length) return;
  state.busy = true;
  const last = state.history.pop();
  if (last.dir === 'right') {
    const pick = state.picks.get(STYLES[last.index].id);
    if (pick && !pick.renders.length) { state.picks.delete(STYLES[last.index].id); updatePicks(); }
  }
  state.index = last.index;
  const incoming = underCard;
  const current = topCard;
  const sign = last.dir === 'right' ? 1 : -1;
  assign(incoming, state.index);
  incoming.el.classList.remove('is-under', 'is-animating');
  incoming.el.classList.add('is-top');
  incoming.el.style.filter = 'none';
  incoming.el.style.transform = `translate(${sign * (window.innerWidth / 2 + incoming.el.offsetWidth)}px, 60px) rotate(${sign * 24}deg)`;
  deck.appendChild(incoming.el);
  $('#deckEnd').hidden = true;
  void incoming.el.offsetWidth;
  incoming.el.classList.add('is-animating');
  current.el.classList.add('is-animating');
  current.el.classList.remove('is-top');
  current.el.hidden = !STYLES[state.index + 1];
  requestAnimationFrame(() => {
    incoming.el.style.transform = 'none';
    current.el.style.transform = 'translateY(14px) scale(.95)';
    current.el.style.filter = 'brightness(.6)';
  });
  setTimeout(() => {
    topCard = incoming;
    underCard = current;
    for (const c of cards) {
      c.el.classList.remove('is-animating');
      c.el.style.transform = '';
      c.el.style.filter = '';
    }
    assign(underCard, state.index + 1);
    layoutDeck();
    state.busy = false;
  }, 430);
}

$('#btnPass').addEventListener('click', () => flyOut('left'));
$('#btnKeep').addEventListener('click', () => flyOut('right'));
$('#btnUndo').addEventListener('click', undo);
$('#btnRender').addEventListener('click', () => renderStyle(STYLES[state.index]));
$('#btnRestart').addEventListener('click', () => {
  state.index = 0;
  state.history = [];
  assign(topCard, 0);
  assign(underCard, 1);
  layoutDeck();
});

document.addEventListener('keydown', (e) => {
  if (!state.running || document.querySelector('.sheet.is-open')) return;
  if (e.key === 'ArrowRight') flyOut('right');
  else if (e.key === 'ArrowLeft') flyOut('left');
  else if (e.key === 'Backspace' || e.key.toLowerCase() === 'z') undo();
  else if (e.key.toLowerCase() === 'r') renderStyle(STYLES[state.index]);
});

// ------------------------------------------------------------------ picks

function captureThumb(card) {
  const w = 240, h = Math.round(240 * (card.canvas.height / card.canvas.width));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(card.canvas, 0, 0, w, h);
  return Promise.resolve(c.toDataURL('image/jpeg', 0.82));
}

function keepStyle(style, thumb) {
  if (!style) return;
  const existing = state.picks.get(style.id);
  if (existing) { if (thumb) existing.thumb = thumb; }
  else state.picks.set(style.id, { style, thumb, renders: [] });
  updatePicks(true);
}

function updatePicks(bump) {
  $('#picksCount').textContent = state.picks.size;
  if (bump) {
    const chip = $('#btnPicks');
    chip.classList.remove('bump');
    void chip.offsetWidth;
    chip.classList.add('bump');
  }
  if ($('#sheetPicks').classList.contains('is-open')) renderPicks();
}

function renderPicks() {
  const list = $('#picksList');
  list.innerHTML = '';
  $('#picksEmpty').hidden = state.picks.size > 0;
  for (const pick of state.picks.values()) {
    const { style } = pick;
    const last = pick.renders[pick.renders.length - 1];
    const li = document.createElement('li');
    li.className = 'pick';
    li.innerHTML = `
      <div class="pick-thumbs">${pick.thumb ? `<img src="${pick.thumb}" alt="">` : ''}${last ? `<img src="${last.after}" alt="">` : ''}</div>
      <div>
        <p class="pick-name">${style.name}</p>
        <p class="pick-meta"><span class="price">${formatPrice(style.price)}</span>&ensp;${style.minutes} min.</p>
      </div>
      <div class="pick-actions">
        ${last ? '<button class="pick-btn pick-btn-view" type="button" data-act="view">Se AI-foto</button>' : ''}
        <button class="pick-btn pick-btn-render" type="button" data-act="render">${last ? 'Lav et nyt' : 'AI-foto'}</button>
        <button class="btn-text pick-remove" type="button" data-act="remove">Fjern</button>
      </div>`;
    li.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'view') { closeSheets(); openStudioResult(style, last); }
      else if (act === 'render') { closeSheets(); renderStyle(style); }
      else if (act === 'remove') { state.picks.delete(style.id); updatePicks(); renderPicks(); }
    });
    list.appendChild(li);
  }
}

// ------------------------------------------------------------------ sheets

function openSheet(id) {
  closeSheets(true);
  const sheet = $(id);
  const scrim = $('#scrim');
  sheet.hidden = false;
  scrim.hidden = false;
  requestAnimationFrame(() => {
    sheet.classList.add('is-open');
    scrim.classList.add('is-open');
  });
  setTimeout(() => sheet.querySelector('[data-close]')?.focus({ preventScroll: true }), 50);
}

function closeSheets(instant) {
  document.querySelectorAll('.sheet.is-open').forEach((s) => {
    s.classList.remove('is-open');
    if (instant) s.hidden = true;
    else setTimeout(() => { if (!s.classList.contains('is-open')) s.hidden = true; }, 420);
  });
  const scrim = $('#scrim');
  scrim.classList.remove('is-open');
  if (instant) scrim.hidden = true;
  else setTimeout(() => { if (!document.querySelector('.sheet.is-open')) scrim.hidden = true; }, 320);
}

$('#scrim').addEventListener('click', () => closeSheets());
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheets()));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

$('#btnPicks').addEventListener('click', () => { renderPicks(); openSheet('#sheetPicks'); });
$('#btnEndPicks').addEventListener('click', () => { renderPicks(); openSheet('#sheetPicks'); });

let detailStyle = null;
function openDetail(style) {
  if (!style) return;
  detailStyle = style;
  $('#detailName').textContent = style.name;
  $('#detailAbout').textContent = style.about;
  $('#detailPrice').textContent = formatPrice(style.price);
  $('#detailTime').textContent = `${style.minutes} min.`;
  $('#detailUpkeep').textContent = style.upkeep;
  openSheet('#sheetDetail');
}
$('#btnDetailRender').addEventListener('click', () => { closeSheets(); renderStyle(detailStyle); });
$('#btnDetailKeep').addEventListener('click', () => {
  closeSheets();
  if (STYLES[state.index] === detailStyle) setTimeout(() => flyOut('right'), 250);
  else keepStyle(detailStyle, null);
});

// Colour
function buildSwatches() {
  const wrap = $('#swatches');
  wrap.innerHTML = COLORS.map((c) => `
    <button class="swatch${c.hex ? '' : ' swatch-natural'}" type="button" role="radio" data-id="${c.id}" aria-checked="${c.id === state.colourId}">
      <i style="${c.hex ? `background:${c.hex}` : ''}"></i>${c.name}
    </button>`).join('');
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch');
    if (!btn) return;
    state.colourId = btn.dataset.id;
    wrap.querySelectorAll('.swatch').forEach((s) => s.setAttribute('aria-checked', String(s === btn)));
    updateColourDot();
    setTimeout(() => closeSheets(), 220);
  });
}
function updateNaturalSwatch() {
  const nat = state.natural ? rgbToHex(state.natural) : '#3b2a20';
  document.documentElement.style.setProperty('--natural', nat);
  updateColourDot();
}
function updateColourDot() {
  const c = COLORS.find((x) => x.id === state.colourId);
  const dot = $('#colourDot');
  dot.style.background = c?.hex || (state.natural ? rgbToHex(state.natural) : '');
}
buildSwatches();
$('#btnColour').addEventListener('click', () => openSheet('#sheetColour'));

// ------------------------------------------------------------------ capture

function capturePortrait() {
  const src = state.source;
  const outW = 1024, outH = 1536;
  let x, y, w, h;
  if (state.lms) {
    const xs = state.lms.map((p) => p.x * src.w), ys = state.lms.map((p) => p.y * src.h);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const faceH = bottom - top;
    h = faceH * 2.7;
    w = (h * 2) / 3;
    const s = Math.min(1, src.w / w, src.h / h);
    w *= s;
    h *= s;
    x = clamp(cx - w / 2, 0, src.w - w);
    y = clamp(top - faceH * 0.85 * s, 0, src.h - h);
  } else {
    h = Math.min(src.h, (src.w * 3) / 2);
    w = (h * 2) / 3;
    x = (src.w - w) / 2;
    y = (src.h - h) / 2;
  }
  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  const c = out.getContext('2d');
  c.imageSmoothingQuality = 'high';
  if (src.mirror) { c.translate(outW, 0); c.scale(-1, 1); }
  c.drawImage(src.el, x, y, w, h, 0, 0, outW, outH);
  return out.toDataURL('image/jpeg', 0.92);
}

async function countdown() {
  const holder = document.createElement('div');
  holder.className = 'countdown';
  topCard.el.appendChild(holder);
  for (const n of [3, 2, 1]) {
    holder.innerHTML = `<small>Hold dig i ro</small><span>${n}</span>`;
    navigator.vibrate?.(6);
    await wait(850);
  }
  holder.remove();
}

function flash() {
  const f = $('#flash');
  f.classList.remove('is-firing');
  void f.offsetWidth;
  f.classList.add('is-firing');
}

// ------------------------------------------------------------------ studio

const studio = $('#studio');
const STEPS = (style) => [
  'Aflæser dine ansigtstræk',
  'Deler håret op',
  `Klipper ${style.name}`,
  'Blender siderne',
  'Finpudser hårgrænsen',
  'Sidste detaljer',
];
let studioJob = null;
let statusTimer = null;

async function renderStyle(style) {
  if (!style || state.busy) return;
  if (!state.source) { toast('Åbn spejlet først.'); return; }
  if (!state.ai.enabled) {
    const thumb = await captureThumb(topCard);
    openStudioShell(style, thumb);
    setStudio('error', 'AI-fotos er ikke slået til endnu. Tilføj en OpenAI API-nøgle i .env-filen ved siden af server.js, og genindlæs siden.');
    $('#btnRetry').hidden = true;
    return;
  }
  const left = allowance()?.left;
  if (left === 0) { toast(allowanceLine() + ' Spejlet virker stadig.', 4200); return; }
  const faceRecent = state.source.kind === 'image'
    ? Boolean(state.lms)
    : performance.now() - state.lastFaceAt < 800;
  if (state.trackerReady && !faceRecent) { toast('Placer dit ansigt midt i spejlet først.'); return; }

  state.busy = true;
  try {
    if (state.source.kind === 'video') await countdown();
    const shot = capturePortrait();
    flash();
    navigator.vibrate?.(18);
    const thumb = STYLES[topCard.index] === style ? await captureThumb(topCard) : null;
    keepStyle(style, thumb);
    startJob(style, shot, state.colourId);
  } finally {
    state.busy = false;
  }
}

function openStudioShell(style, before) {
  $('#studioTitle').textContent = style.name;
  $('#shotBefore').src = before;
  const after = $('#shotAfter');
  after.removeAttribute('src');
  after.classList.remove('has-partial');
  after.alt = '';
  $('#compare').hidden = true;
  $('#btnRetry').hidden = false;
  studio.style.setProperty('--split', '0%');
  showScreen('studio');
}

function setStudio(mode, message) {
  studio.classList.toggle('is-working', mode === 'working');
  studio.classList.toggle('is-done', mode === 'done');
  studio.classList.toggle('is-revealed', false);
  $('#studioStatus').hidden = mode === 'error';
  $('#studioActions').hidden = mode !== 'done';
  $('#studioError').hidden = mode !== 'error';
  $('#compare').hidden = mode !== 'done';
  if (mode === 'error') $('#studioErrorText').textContent = message;
  if (mode !== 'working') stopStatus();
}

function startStatus(job) {
  stopStatus();
  const steps = STEPS(job.style);
  let i = 0;
  const line = $('#statusLine');
  line.textContent = steps[0];
  const tick = () => {
    const secs = Math.round((performance.now() - job.started) / 1000);
    $('#statusSub').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  };
  tick();
  statusTimer = setInterval(() => {
    tick();
    const next = Math.min(steps.length - 1, Math.floor((performance.now() - job.started) / 5200));
    if (next !== i) {
      i = next;
      line.classList.add('is-swapping');
      setTimeout(() => { line.textContent = steps[i]; line.classList.remove('is-swapping'); }, 350);
    }
  }, 500);
}

function stopStatus() {
  clearInterval(statusTimer);
  statusTimer = null;
}

function startJob(style, shot, colourId) {
  const job = { style, shot, colourId, started: performance.now(), ctrl: new AbortController(), done: false };
  studioJob = job;
  openStudioShell(style, shot);
  setStudio('working');
  startStatus(job);
  runJob(job);
}

async function runJob(job) {
  const isShown = () => studioJob === job && studio.classList.contains('is-active');
  try {
    const res = await fetch('/api/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: job.shot, styleId: job.style.id, colorId: job.colourId }),
      signal: job.ctrl.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'AI-fotoet kunne ikke starte. Prøv igen.');
    }
    let final = null;
    await readNdjson(res, (msg) => {
      if (msg.type === 'partial' && isShown()) showPartial(msg.image);
      else if (msg.type === 'final') final = msg.image;
      else if (msg.type === 'error') throw new Error(msg.message);
    });
    if (!final) throw new Error('AI-fotoet stoppede, før det var færdigt. Prøv igen.');
    const result = { before: job.shot, after: final, colourId: job.colourId, at: Date.now(), took: performance.now() - job.started };
    job.done = true;
    spendAllowance();
    keepStyle(job.style, null);
    state.picks.get(job.style.id).renders.push(result);
    updatePicks(true);
    if (isShown()) await revealResult(job.style, result);
    else toast(`Dit AI-foto med ${job.style.name} ligger klar under dine favoritter.`, 4000);
  } catch (err) {
    job.ctrl.abort();
    if (err.name === 'AbortError') return;
    const message = err instanceof TypeError
      ? 'Forbindelsen til studiet blev afbrudt. Tjek, at telefonen er på samme wifi som computeren, og prøv igen.'
      : err.message;
    if (isShown()) setStudio('error', message);
    else toast(message, 4500);
  }
}

async function readNdjson(res, onMessage) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onMessage(JSON.parse(line));
    }
  }
  if (buffer.trim()) onMessage(JSON.parse(buffer));
}

function showPartial(src) {
  const after = $('#shotAfter');
  after.src = src;
  after.classList.add('has-partial');
}

let currentResult = null;
async function revealResult(style, result) {
  currentResult = { style, ...result };
  const after = $('#shotAfter');
  after.src = result.after;
  after.alt = `Dig med ${style.name}`;
  try { await after.decode(); } catch { /* show anyway */ }
  $('#shotBefore').src = result.before;
  studio.style.setProperty('--split', '0%');
  setStudio('done');
  $('#statusLine').textContent = 'Træk i linjen for at sammenligne';
  const secs = Math.round((result.took || 0) / 1000);
  const made = secs ? `Lavet på ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}. ` : '';
  $('#statusSub').textContent = made + allowanceLine();
  $('#btnBook').hidden = !SHOP.bookingUrl;
  if (SHOP.bookingUrl) $('#btnBook').href = SHOP.bookingUrl;
  void studio.offsetWidth;
  studio.classList.add('is-revealed');
  // After the reveal, slide the before/after line in to invite a comparison.
  setTimeout(() => animateSplit(0, 50, 900), 1500);
}

function openStudioResult(style, result) {
  studioJob = null;
  openStudioShell(style, result.before);
  revealResult(style, result);
}

function animateSplit(from, to, ms) {
  const t0 = performance.now();
  const step = (now) => {
    const t = clamp((now - t0) / ms, 0, 1);
    const e = 1 - Math.pow(1 - t, 3);
    studio.style.setProperty('--split', `${from + (to - from) * e}%`);
    if (t < 1 && !splitDragging) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

let splitDragging = false;
const frame = $('#studioFrame');
const setSplitFromEvent = (e) => {
  const r = frame.getBoundingClientRect();
  studio.style.setProperty('--split', `${clamp(((e.clientX - r.left) / r.width) * 100, 0, 100)}%`);
};
frame.addEventListener('pointerdown', (e) => {
  if (!studio.classList.contains('is-done')) return;
  splitDragging = true;
  frame.setPointerCapture(e.pointerId);
  setSplitFromEvent(e);
});
frame.addEventListener('pointermove', (e) => { if (splitDragging) setSplitFromEvent(e); });
frame.addEventListener('pointerup', () => { splitDragging = false; });
frame.addEventListener('pointercancel', () => { splitDragging = false; });

function leaveStudio() {
  const job = studioJob;
  if (job && !job.done && studio.classList.contains('is-working')) {
    toast('AI-fotoet bliver stadig lavet. Det dukker op under dine favoritter.', 3200);
  }
  studioJob = null;
  stopStatus();
  enterTryOn();
}

$('#btnStudioBack').addEventListener('click', leaveStudio);
$('#btnAnother').addEventListener('click', leaveStudio);
$('#btnErrorBack').addEventListener('click', leaveStudio);
$('#btnRetry').addEventListener('click', () => {
  const job = studioJob;
  if (job) startJob(job.style, job.shot, job.colourId);
  else leaveStudio();
});

$('#btnSave').addEventListener('click', async () => {
  if (!currentResult) return;
  const blob = await (await fetch(currentResult.after)).blob();
  const slug = SHOP.name.toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const name = `${currentResult.style.id}-${slug}.jpg`;
  const file = new File([blob], name, { type: blob.type || 'image/jpeg' });
  if (coarse && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: currentResult.style.name });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('Gemt i dine overførsler.');
});

// ------------------------------------------------------------------ wiring

$('#btnStart').addEventListener('click', startCamera);
$('#photoInput').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  usePhoto(file);
});

// Developer aid: ?photo=<url of a CORS-enabled image> loads a test face.
if (params.get('photo')) {
  fetch(params.get('photo'))
    .then((r) => r.blob())
    .then(usePhoto)
    .catch((err) => welcomeError(`Testfotoet kunne ikke indlæses: ${err.message}`));
}
