/**
 * worker.js — dot-grid renderer, off the main thread.
 *
 * Ported from the dotgrid prototype. The algorithm is unchanged: every cell of
 * the grid takes a luminance from the source, that luminance becomes a radius,
 * and the luminance band picks the glyph — triangle, circle (drawn as a hexagon,
 * which is cheaper and reads identically at dot scale) or square. Ripples add a
 * travelling sinc-falloff boost that momentarily inflates radii and randomises
 * glyphs along the ring.
 *
 * Two changes from the prototype:
 *   1. Colours arrive from the main thread, read from CSS tokens. The worker
 *      knows two colours and nothing about the brand.
 *   2. A procedural `field` source, so a grid needs no image asset.
 *
 * Drawing is batched into one path per glyph family — three fill() calls per
 * frame regardless of how many thousands of dots are on screen.
 */

'use strict';

let cell = 16, half = 8, maxDotR = 0, ringWidth = 0, ringSpeed = 0,
    lutScale = 0, offsetX = 0, offsetY = 0;

/* Background, then the dot tone(s) darkest → lightest: one by default
   (main.js sends what the CSS defines). */
let colBg = '#ff5e00', colDots = ['#161513'];

const RING_BOOST = 1220, RING_FALLOFF = 0.75, RING_MIN_STR = 4, FADE_MS = 1200,
      MAX_RIPPLES = 20, LUM_SKIP = 2, LUT_N = 64, SINC_SCALE = 11, NEG_BOOST = 3;

/* Waves ease off as they travel instead of holding one speed. Exponential, so
   the slowdown is steepest early and then nearly flat — at a 6.4s constant a
   ring is still at 85% speed after a second, which is about the most you can
   do before it reads as the wave stalling.
   The floor matters: velocity decaying to nothing would cap how far a wave can
   ever reach, and on a wide viewport the reveal front would stop short of the
   corners and never finish lighting the grid. */
const RING_GLIDE = 6.4, RING_GLIDE_MIN = 0.4;
const glide = (age) => Math.max(RING_GLIDE_MIN, Math.exp(-age / RING_GLIDE));

/* Sinc falloff, precomputed. Negative lobes are boosted so the ring reads as a
   wave with troughs, not merely a bright band. */
const falloffLUT = new Float32Array(2 * LUT_N + 1);
for (let i = 0; i <= 2 * LUT_N; i++) {
  const t = (i - LUT_N) / LUT_N * SINC_SCALE;
  const v = Math.abs(t) < 1e-6 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
  falloffLUT[i] = v < 0 ? v * NEG_BOOST : v;
}

let _rng = 1831565813;
function rand() {
  _rng ^= _rng << 13; _rng ^= _rng >> 17; _rng ^= _rng << 5;
  return (_rng >>> 0) * 2.3283064365386963e-10;
}

const MAX_CELLS = 320 * 220;
/* Per dot: cx, cy, radius, tone. */
const DOT = 4;
const triBuf = new Float32Array(MAX_CELLS * DOT),
      cirBuf = new Float32Array(MAX_CELLS * DOT),
      sqrBuf = new Float32Array(MAX_CELLS * DOT),
      boostBuf = new Float32Array(MAX_CELLS),
      visitedBuf = new Uint8Array(MAX_CELLS);
let triN = 0, cirN = 0, sqrN = 0;

/* Slots 0-10 are state the renderer rewrites every frame. Slot 11 is the
   ripple's amplitude and slot 12 its speed, both set once when it spawns —
   without somewhere to keep them, each is recomputed from a constant every
   frame and every ripple comes out identical. */
const RIPPLE_STRIDE = 13;

/* The opening ripple travels faster than the heartbeat that follows it: it has
   a whole screen to clear and it is a signal, not a pulse. The reveal front
   uses the same number, so the dots stay under the crest instead of running
   ahead of the wave that is meant to be lighting them. */
const REVEAL_SPEED = 1.6;
const rippleBuf = new Float32Array(MAX_RIPPLES * RIPPLE_STRIDE);
let rippleCount = 0;

let canvas, ctx, cols = 0, rows = 0;

/* All geometry below is in CSS pixels. The bitmap is dpr times larger and the
   context carries a matching scale, so nothing else in this file has to know
   what display it is drawing to. */
let dpr = 1, cssW = 0, cssH = 0;
let cachedLum = null, cachedShape = null, cachedTone = null, cachedCX = null, cachedCY = null;
let currentImg = null, fadeAge = 0;
let sourceMode = null, fieldVariant = 'drift';

/* Reveal: the grid starts dark and is lit behind a front expanding from the
   first ripple, so the opening reads as the wave switching the field on rather
   than as a crossfade. revealR grows at the ring's own speed, which puts the
   dots exactly under the crest. Until it is armed nothing draws, which is the
   blank field the intro opens on. */
let revealOn = false, revealDone = true, revealing = false;
let revealX = 0, revealY = 0, revealR = 0, revealMax = 0, revealAge = 0;
let baseCanvas = null, baseValid = false, buildingBase = false,
    dirty = true, postReadyAfterRender = false;

self.onmessage = function (e) {
  const d = e.data;
  if (d.type === 'init') {
    canvas = d.canvas;
    // Opaque: every frame starts with a full fillRect, so alpha only costs a
    // compositor blend over the whole bitmap.
    ctx = canvas.getContext('2d', { alpha: false });
    revealOn = !!d.reveal;
    applyColors(d.colors); applyResize(d);
  }
  if (d.type === 'reveal') { startReveal(d.x, d.y); addRipple(d.x, d.y, 1, REVEAL_SPEED); dirty = true; }
  // dt in seconds from the main thread: a worker's clock has its own origin.
  if (d.type === 'tick')   render(Math.min(d.dt, 0.15));
  if (d.type === 'resize') { applyResize(d); invalidateBase(); }
  if (d.type === 'ripple') { addRipple(d.x, d.y, d.scale); dirty = true; }
  if (d.type === 'purge')  { rippleCount = 0; dirty = true; }
  if (d.type === 'image') {
    sourceMode = 'image'; currentImg = d.bitmap;
    cachePixels(); fadeAge = 0; armReveal(); invalidateBase();
  }
  if (d.type === 'field') {
    sourceMode = 'field'; currentImg = null; fieldVariant = d.variant || 'drift';
    buildField(); fadeAge = 0; armReveal(); invalidateBase();
  }
};

function applyColors(c) {
  if (!c) return;
  if (c.bg) colBg = c.bg;
  if (Array.isArray(c.dots) && c.dots.length) colDots = c.dots;
}

function invalidateBase() {
  baseCanvas = null; baseValid = false; buildingBase = false;
  dirty = true; postReadyAfterRender = true;
}

/* Only a new source darkens the grid again — not a resize. Resetting on every
   invalidation would blank an already-revealed field whenever the window
   changed size, with nothing left to re-arm it. */
function armReveal() {
  if (!revealOn) return;
  revealDone = false; revealing = false; revealR = 0; revealAge = 0;
}

function startReveal(x, y) {
  if (!revealOn || revealDone) return;
  revealX = x; revealY = y;
  revealR = 0;
  revealAge = 0;
  revealing = true;
  // Far corner: the front has to clear the whole canvas before it is done.
  revealMax = Math.max(
    Math.hypot(x, y), Math.hypot(cssW - x, y),
    Math.hypot(x, cssH - y), Math.hypot(cssW - x, cssH - y)
  );
}

/** How lit a cell is: 0 ahead of the front, 1 behind it, soft across it. */
function revealAt(idx) {
  if (revealDone) return 1;
  if (!revealing) return 0;
  const dx = cachedCX[idx] - revealX, dy = cachedCY[idx] - revealY;
  const t = (revealR - Math.sqrt(dx * dx + dy * dy)) / ringWidth;
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

function applyResize(d) {
  cell = d.cell; half = cell * 0.5; cols = d.cols; rows = d.rows;
  maxDotR = cell * 0.525;
  ringWidth = 55 * cell / 16;
  ringSpeed = 333 * cell / 16;
  lutScale = LUT_N / ringWidth;
  dpr = d.dpr || 1;
  cssW = d.width; cssH = d.height;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  offsetX = (cols * cell - cssW) / 2;
  offsetY = (rows * cell - cssH) / 2;
  buildCellCache();
  if (currentImg) cachePixels();
  else if (sourceMode === 'field') buildField();
}

function buildCellCache() {
  cachedCX = new Float32Array(cols * rows);
  cachedCY = new Float32Array(cols * rows);
  for (let row = 0; row < rows; row++) {
    const base = row * cols, cy = row * cell + half - offsetY;
    for (let col = 0; col < cols; col++) {
      cachedCX[base + col] = col * cell + half - offsetX;
      cachedCY[base + col] = cy;
    }
  }
}

function bandShape(lum) { return lum < 120 ? 0 : lum < 170 ? 1 : 2; }

/* Tone: random per cell, independent of size and shape. Picked once per
   cell (when the source is cached), so the grid doesn't flicker. */
function randomTone() { return (rand() * colDots.length) | 0; }

function cachePixels() {
  const ofc = new OffscreenCanvas(cols, rows), ofCtx = ofc.getContext('2d', { alpha: false });
  const scale = Math.max(cols / currentImg.width, rows / currentImg.height);
  const dw = currentImg.width * scale, dh = currentImg.height * scale;
  ofCtx.fillStyle = colBg;
  ofCtx.fillRect(0, 0, cols, rows);
  ofCtx.drawImage(currentImg, (cols - dw) * 0.5, (rows - dh) * 0.5, dw, dh);
  const raw = ofCtx.getImageData(0, 0, cols, rows).data, n = cols * rows;
  cachedLum = new Float32Array(n);
  cachedShape = new Uint8Array(n);
  cachedTone = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = i << 2, lum = 0.21 * raw[p] + 0.72 * raw[p + 1] + 0.07 * raw[p + 2];
    cachedLum[i] = lum;
    cachedShape[i] = bandShape(lum);
    cachedTone[i] = randomTone();
  }
}

/**
 * Procedural luminance field — the intro source.
 *
 *   uniform  every cell the same size, glyph picked per cell. An even grid
 *            that only moves when a ripple passes. This is the intro.
 *   drift    summed sines plus a vignette: a halftone gradient.
 *   flat     the drift pattern without the vignette.
 *
 * `uniform` cannot take its glyph from luminance the way the other two do —
 * one luminance would mean one shape — so it assigns glyphs directly, which
 * is what puts squares, circles and triangles in the same even field.
 */
function buildField() {
  if (!cols || !rows) return;
  const n = cols * rows;
  cachedLum = new Float32Array(n);
  cachedShape = new Uint8Array(n);
  cachedTone = new Uint8Array(n);

  if (fieldVariant === 'uniform') {
    for (let i = 0; i < n; i++) {
      // ~50% of the cell filled at rest, as in the AOE preview's grid.
      // Ripples push this toward 255, which is the wave.
      cachedLum[i] = 122;
      cachedShape[i] = (rand() * 3) | 0;
      cachedTone[i] = randomTone();
    }
    return;
  }

  const flat = fieldVariant === 'flat';
  const sx = 2.9 / cols, sy = 2.9 / rows;

  for (let row = 0; row < rows; row++) {
    const rowBase = row * cols;
    const y = row * sy, ny = row / rows - 0.5;
    for (let col = 0; col < cols; col++) {
      const x = col * sx, nx = col / cols - 0.5;

      let v = Math.sin(x * 1.7 + y * 0.9) * 0.5
            + Math.sin(x * 3.1 - y * 2.3 + 1.7) * 0.3
            + Math.sin((x + y) * 4.7 + 2.9) * 0.2;
      v = v * 0.5 + 0.5;

      const vig = flat ? 1 : 1 - Math.min(1, nx * nx * 2.1 + ny * ny * 3.1);

      let lum = (0.34 + 0.66 * v) * (0.30 + 0.70 * vig) * 255;
      if (lum > 255) lum = 255;

      cachedLum[rowBase + col] = lum;
      cachedShape[rowBase + col] = bandShape(lum);
      cachedTone[rowBase + col] = randomTone();
    }
  }
}

function addRipple(x, y, scale, speed) {
  if (rippleCount >= MAX_RIPPLES) {
    rippleBuf.copyWithin(0, RIPPLE_STRIDE, rippleCount * RIPPLE_STRIDE);
    rippleCount--;
  }
  const amp = RING_BOOST * (scale > 0 ? scale : 1);
  const b = rippleCount++ * RIPPLE_STRIDE;
  rippleBuf[b] = x; rippleBuf[b + 1] = y; rippleBuf[b + 2] = 0;
  rippleBuf[b + 3] = 0; rippleBuf[b + 4] = amp;
  rippleBuf[b + 11] = amp;
  rippleBuf[b + 12] = speed > 0 ? speed : 1;
}

function pushDot(idx, dotR, s, t) {
  const cx = cachedCX[idx], cy = cachedCY[idx];
  if (s === 0)      { triBuf[triN++] = cx; triBuf[triN++] = cy; triBuf[triN++] = dotR; triBuf[triN++] = t; }
  else if (s === 1) { cirBuf[cirN++] = cx; cirBuf[cirN++] = cy; cirBuf[cirN++] = dotR; cirBuf[cirN++] = t; }
  else              { sqrBuf[sqrN++] = cx; sqrBuf[sqrN++] = cy; sqrBuf[sqrN++] = dotR; sqrBuf[sqrN++] = t; }
}

/* A passing ripple darkens the dots it lifts, so the wave reads. */
function toneAt(idx, boost) {
  return (boost > 0 && rand() < boost * 0.02) ? 0 : cachedTone[idx];
}

function collectCells(fade, useBoosts) {
  for (let row = 0; row < rows; row++) {
    const rowBase = row * cols;
    for (let col = 0; col < cols; col++) {
      const idx = rowBase + col;
      const lit = revealAt(idx);
      if (lit === 0) continue;
      const boost = useBoosts ? boostBuf[idx] : 0;
      // The boost is scaled too, so a ripple cannot light cells the front has
      // not reached yet and run ahead of its own wave.
      let lum = (cachedLum[idx] * fade + boost) * lit;
      if (lum < LUM_SKIP) continue;
      if (lum > 255) lum = 255;
      const dotR = maxDotR * lum * (1 / 255);
      if (dotR < 0.15) continue;
      const s = (boost > 0 && rand() < boost * 0.025) ? (rand() * 3) | 0 : cachedShape[idx];
      pushDot(idx, dotR, s, toneAt(idx, boost));
    }
  }
}

function stamp(idx) {
  if (visitedBuf[idx]) return;
  visitedBuf[idx] = 1;
  const boost = boostBuf[idx];
  if (!boost) return;
  if (boost < 0) {
    ctx.rect(cachedCX[idx] - half, cachedCY[idx] - half, cell, cell);
    return;
  }
  let lum = (cachedLum[idx] + boost) * revealAt(idx);
  if (lum > 255) lum = 255;
  if (lum < LUM_SKIP) return;
  const dotR = maxDotR * lum * (1 / 255);
  if (dotR < 0.15) return;
  const s = (rand() < boost * 0.025) ? (rand() * 3) | 0 : cachedShape[idx];
  pushDot(idx, dotR, s, toneAt(idx, boost));
}

/* One path per tone and glyph family: tones × 3 fills per frame, however
   many dots. Sets its own fill colours. */
function drawPasses(c) {
  for (let t = 0; t < colDots.length; t++) {
    c.fillStyle = colDots[t];

    c.beginPath();
    for (let i = 0; i < triN; i += DOT) {
      if (triBuf[i + 3] !== t) continue;
      const cx = triBuf[i], cy = triBuf[i + 1], r = triBuf[i + 2];
      c.moveTo(cx, cy - r);
      c.lineTo(cx + r * 0.866, cy + r * 0.5);
      c.lineTo(cx - r * 0.866, cy + r * 0.5);
      c.closePath();
    }
    c.fill();

    c.beginPath();
    for (let i = 0; i < cirN; i += DOT) {
      if (cirBuf[i + 3] !== t) continue;
      const cx = cirBuf[i], cy = cirBuf[i + 1], r = cirBuf[i + 2],
            rh = r * 0.5, r87 = r * 0.866;
      c.moveTo(cx + r, cy);
      c.lineTo(cx + rh, cy + r87);
      c.lineTo(cx - rh, cy + r87);
      c.lineTo(cx - r, cy);
      c.lineTo(cx - rh, cy - r87);
      c.lineTo(cx + rh, cy - r87);
      c.closePath();
    }
    c.fill();

    c.beginPath();
    for (let i = 0; i < sqrN; i += DOT) {
      if (sqrBuf[i + 3] !== t) continue;
      const cx = sqrBuf[i], cy = sqrBuf[i + 1], s = sqrBuf[i + 2] * 0.88;
      c.rect(cx - s, cy - s, s + s, s + s);
    }
    c.fill();
  }
}

/* The settled grid is painted once into an offscreen bitmap; after that only
   the cells a live ripple touches are redrawn on top of that blit. */
function scheduleBaseCanvas() {
  if (buildingBase || baseValid) return;
  buildingBase = true;
  setTimeout(function () {
    if (!cachedLum) { buildingBase = false; return; }
    baseCanvas = new OffscreenCanvas(canvas.width, canvas.height);
    const bCtx = baseCanvas.getContext('2d', { alpha: false });
    bCtx.setTransform(dpr, 0, 0, dpr, 0, 0);  // cached at device resolution too
    bCtx.fillStyle = colBg;
    bCtx.fillRect(0, 0, cssW, cssH);
    triN = cirN = sqrN = 0;
    collectCells(1, false);
    drawPasses(bCtx);
    baseValid = true; buildingBase = false; dirty = true;
  }, 0);
}

function computeBoosts() {
  // Only the live grid. The buffers are sized for the worst case the
  // layout allows, which is ~17x the cells any real viewport uses.
  boostBuf.fill(0, 0, cols * rows);
  for (let ri = 0; ri < rippleCount; ri++) {
    const rb = ri * RIPPLE_STRIDE;
    const rx = rippleBuf[rb], ry = rippleBuf[rb + 1],
          rr = rippleBuf[rb + 2], str = rippleBuf[rb + 4];
    const inner2 = rippleBuf[rb + 5], outer2 = rippleBuf[rb + 6];
    const mnC = rippleBuf[rb + 7] | 0, mxC = rippleBuf[rb + 8] | 0,
          mnR = rippleBuf[rb + 9] | 0, mxR = rippleBuf[rb + 10] | 0;
    for (let row = mnR; row <= mxR; row++) {
      const rowBase = row * cols, dy = cachedCY[rowBase] - ry, dy2 = dy * dy;
      if (dy2 >= outer2) continue;
      const outerDx = Math.sqrt(outer2 - dy2);
      const cL = Math.max(mnC, Math.floor((rx - outerDx - half + offsetX) / cell));
      const cR = Math.min(mxC, Math.ceil((rx + outerDx - half + offsetX) / cell));
      if (dy2 >= inner2) {
        for (let col = cL; col <= cR; col++) {
          const idx = rowBase + col, dx = cachedCX[idx] - rx, d2 = dx * dx + dy2;
          if (d2 < inner2 || d2 > outer2) continue;
          const li = ((Math.sqrt(d2) - rr) * lutScale + LUT_N) | 0;
          if (li >= 0 && li <= 2 * LUT_N) boostBuf[idx] += str * falloffLUT[li];
        }
      } else {
        const innerDx = Math.sqrt(inner2 - dy2);
        const iL = Math.floor((rx - innerDx - half + offsetX) / cell);
        const iR = Math.ceil((rx + innerDx - half + offsetX) / cell);
        for (let col = cL, e = Math.min(iL, cR); col <= e; col++) {
          const idx = rowBase + col, dx = cachedCX[idx] - rx, d2 = dx * dx + dy2;
          if (d2 > outer2) continue;
          const li = ((Math.sqrt(d2) - rr) * lutScale + LUT_N) | 0;
          if (li >= 0 && li <= 2 * LUT_N) boostBuf[idx] += str * falloffLUT[li];
        }
        for (let col = Math.max(iR, cL); col <= cR; col++) {
          const idx = rowBase + col, dx = cachedCX[idx] - rx, d2 = dx * dx + dy2;
          if (d2 > outer2) continue;
          const li = ((Math.sqrt(d2) - rr) * lutScale + LUT_N) | 0;
          if (li >= 0 && li <= 2 * LUT_N) boostBuf[idx] += str * falloffLUT[li];
        }
      }
    }
  }
}

function render(dt) {
  if (!cachedLum || (!dirty && baseValid)) {
    if (postReadyAfterRender) { postReadyAfterRender = false; self.postMessage({ type: 'ready' }); }
    return;
  }

  // Age the ripples, compacting the live ones to the front of the buffer.
  let write = 0;
  for (let i = 0; i < rippleCount; i++) {
    const rb = i * RIPPLE_STRIDE, age = rippleBuf[rb + 3] + dt,
          amp = rippleBuf[rb + 11], spd = rippleBuf[rb + 12],
          str = amp * Math.exp(-age / RING_FALLOFF);
    if (str < RING_MIN_STR) continue;
    const r = rippleBuf[rb + 2] + ringSpeed * spd * glide(age) * dt,
          x = rippleBuf[rb], y = rippleBuf[rb + 1];
    const out = r + ringWidth, inn = r - ringWidth, wb = write * RIPPLE_STRIDE;
    const gx = x + offsetX, gy = y + offsetY;
    rippleBuf[wb] = x; rippleBuf[wb + 1] = y; rippleBuf[wb + 2] = r;
    rippleBuf[wb + 3] = age; rippleBuf[wb + 4] = str;
    rippleBuf[wb + 5] = inn > 0 ? inn * inn : 0;
    rippleBuf[wb + 6] = out * out;
    rippleBuf[wb + 7] = Math.max(0, Math.floor((gx - out) / cell));
    rippleBuf[wb + 8] = Math.min(cols - 1, Math.ceil((gx + out) / cell));
    rippleBuf[wb + 9] = Math.max(0, Math.floor((gy - out) / cell));
    rippleBuf[wb + 10] = Math.min(rows - 1, Math.ceil((gy + out) / cell));
    // carried along as live ripples compact forward
    rippleBuf[wb + 11] = amp;
    rippleBuf[wb + 12] = spd;
    write++;
  }
  rippleCount = write;

  // In reveal mode the front replaces the timed crossfade entirely.
  fadeAge += dt;
  const fade = revealOn ? 1 : Math.min(1, fadeAge * 1000 / FADE_MS);

  if (revealing) {
    // Same speed and the same easing as the ripple that started it, so the
    // front stays under the crest the whole way instead of drifting ahead.
    revealAge += dt;
    revealR += ringSpeed * REVEAL_SPEED * glide(revealAge) * dt;
    if (revealR >= revealMax + ringWidth) { revealing = false; revealDone = true; }
  }

  // Caching the settled grid before the front has cleared would bake a
  // half-lit field into the base bitmap.
  if (fade >= 1 && revealDone && !baseValid && !buildingBase) scheduleBaseCanvas();
  dirty = rippleCount > 0 || fade < 1 || revealing;

  if (baseValid) {
    // Destination given in CSS px: the context scale maps it back to the
    // bitmap's real size, so the cached layer lands 1:1 rather than doubled.
    ctx.drawImage(baseCanvas, 0, 0, cssW, cssH);
    if (rippleCount > 0) {
      computeBoosts();
      visitedBuf.fill(0, 0, cols * rows);
      triN = cirN = sqrN = 0;
      ctx.fillStyle = colBg;
      ctx.beginPath();
      for (let ri = 0; ri < rippleCount; ri++) {
        const rb = ri * RIPPLE_STRIDE;
        const rx = rippleBuf[rb], ry = rippleBuf[rb + 1];
        const inner2 = rippleBuf[rb + 5], outer2 = rippleBuf[rb + 6];
        const mnC = rippleBuf[rb + 7] | 0, mxC = rippleBuf[rb + 8] | 0,
              mnR = rippleBuf[rb + 9] | 0, mxR = rippleBuf[rb + 10] | 0;
        for (let row = mnR; row <= mxR; row++) {
          const rowBase = row * cols, dy = cachedCY[rowBase] - ry, dy2 = dy * dy;
          if (dy2 >= outer2) continue;
          const outerDx = Math.sqrt(outer2 - dy2);
          const cL = Math.max(mnC, Math.floor((rx - outerDx - half + offsetX) / cell));
          const cR = Math.min(mxC, Math.ceil((rx + outerDx - half + offsetX) / cell));
          if (dy2 >= inner2) {
            for (let col = cL; col <= cR; col++) stamp(rowBase + col);
          } else {
            const innerDx = Math.sqrt(inner2 - dy2);
            const iL = Math.floor((rx - innerDx - half + offsetX) / cell);
            const iR = Math.ceil((rx + innerDx - half + offsetX) / cell);
            for (let col = cL, e = Math.min(iL, cR); col <= e; col++) stamp(rowBase + col);
            for (let col = Math.max(iR, cL); col <= cR; col++) stamp(rowBase + col);
          }
        }
      }
      ctx.fill();
      drawPasses(ctx);
    }
  } else {
    ctx.fillStyle = colBg;
    ctx.fillRect(0, 0, cssW, cssH);
    triN = cirN = sqrN = 0;
    if (rippleCount > 0) computeBoosts();
    collectCells(fade, rippleCount > 0);
    drawPasses(ctx);
  }

  if (postReadyAfterRender) { postReadyAfterRender = false; self.postMessage({ type: 'ready' }); }
}
