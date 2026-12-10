/**
 * dotgrid.worker.js — CMY square grid + black glyph renderer, off the main thread.
 *
 * Every cell of the grid is filled edge-to-edge with one of three CMY inks
 * (Cyan, Magenta, or Yellow) selected via 4x4 ordered Bayer dithering.
 * Luminance controls the resting radius and shape (triangle, hexagon/circle,
 * or square) of a centered black glyph. Travelling sinc ripples inflate shapes
 * on crests, pinch them down to a visible floor on troughs, and temporarily
 * shift tile CMY channels and glyph shapes along the wave front.
 */

'use strict';

let cell = 16, half = 8,
    minDotR = 0, maxDotR = 0, dipMinR = 0, crestMaxR = 0,
    ringWidth = 0, ringSpeed = 0, lutScale = 0, offsetX = 0, offsetY = 0;

/* Fallback background, black glyph ink, and [Cyan, Magenta, Yellow] square fills */
let colBg = '#161513',
    colShape = '#000000',
    colCmy = ['#00aeef', '#ec008c', '#fff200'];

const RING_BOOST = 1400, RING_FALLOFF = 0.95, RING_MIN_STR = 4,
      MAX_RIPPLES = 20, LUT_N = 64, SINC_SCALE = 8.5, NEG_BOOST = 4.5;

/* 4x4 ordered Bayer dithering matrix (normalized 0..1) for spatial CMY mixing */
const BAYER4 = new Float32Array([
   0 / 16,  8 / 16,  2 / 16, 10 / 16,
  12 / 16,  4 / 16, 14 / 16,  6 / 16,
   3 / 16, 11 / 16,  1 / 16,  9 / 16,
  15 / 16,  7 / 16, 13 / 16,  5 / 16,
]);

/* Exponential wave glide with a floor so waves always clear wide viewports */
const RING_GLIDE = 6.4, RING_GLIDE_MIN = 0.4;
const glide = (age) => Math.max(RING_GLIDE_MIN, Math.exp(-age / RING_GLIDE));

/* Precomputed sinc falloff LUT with boosted negative trough lobes */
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

const GLYPH = 3; // cx, cy, radius (all shapes are black)

/* Dynamic buffers — resized on demand to exact cols * rows so ultrawide/4K
   viewports never overflow fixed array bounds or waste memory. */
let bufCap = 0;
let triBuf = new Float32Array(0),
    cirBuf = new Float32Array(0),
    sqrBuf = new Float32Array(0),
    boostBuf = new Float32Array(0),
    visitedBuf = new Uint8Array(0);
let triN = 0, cirN = 0, sqrN = 0;

/* Batched square tile buffers: 2 floats (x, y) per cell, grouped by CMY channel (0..2) */
const tileBufs = [
  new Float32Array(0),
  new Float32Array(0),
  new Float32Array(0),
];
const tileCounts = [0, 0, 0];

function ensureBuffers(n) {
  if (n <= bufCap) return;
  bufCap = n;
  triBuf = new Float32Array(n * GLYPH);
  cirBuf = new Float32Array(n * GLYPH);
  sqrBuf = new Float32Array(n * GLYPH);
  boostBuf = new Float32Array(n);
  visitedBuf = new Uint8Array(n);
  tileBufs[0] = new Float32Array(n * 2);
  tileBufs[1] = new Float32Array(n * 2);
  tileBufs[2] = new Float32Array(n * 2);
}

const RIPPLE_STRIDE = 13;
const REVEAL_SPEED = 1.6;
const rippleBuf = new Float32Array(MAX_RIPPLES * RIPPLE_STRIDE);
let rippleCount = 0;

let canvas, ctx, cols = 0, rows = 0;
let dpr = 1, cssW = 0, cssH = 0;
let cachedLum = null, cachedShape = null, cachedCmy = null, cachedCX = null, cachedCY = null;
let currentImg = null, sourceMode = null, fieldVariant = 'drift';

let revealDone = false, revealing = false;
let revealX = 0, revealY = 0, revealR = 0, revealMax = 0, revealAge = 0;
let baseCanvas = null, baseValid = false, buildingBase = false,
    dirty = true, postReadyAfterRender = false;

self.onmessage = function (e) {
  const d = e.data;
  if (d.type === 'init') {
    canvas = d.canvas;
    ctx = canvas.getContext('2d', { alpha: false });
    applyColors(d.colors); applyResize(d);
  }
  if (d.type === 'reveal') { startReveal(d.x, d.y); addRipple(d.x, d.y, 1, REVEAL_SPEED); dirty = true; }
  if (d.type === 'tick')   render(Math.min(d.dt, 0.15));
  if (d.type === 'resize') {
    applyResize(d);
    baseCanvas = null;
    baseValid = false;
    buildingBase = false;
    dirty = true;
    render(0); // Paint immediately so the resized bitmap is never blank
  }
  if (d.type === 'ripple') { addRipple(d.x, d.y, d.scale); dirty = true; }
  if (d.type === 'purge')  { rippleCount = 0; dirty = true; }
  if (d.type === 'image') {
    sourceMode = 'image'; currentImg = d.bitmap;
    cachePixels(); armReveal(); invalidateBase();
    render(0); // the first frame now, not on the first 12fps tick
  }
  if (d.type === 'field') {
    sourceMode = 'field'; currentImg = null; fieldVariant = d.variant || 'drift';
    buildField(); armReveal(); invalidateBase();
    render(0);
  }
};

function applyColors(c) {
  if (!c) return;
  if (c.bg) colBg = c.bg;
  if (c.shape) colShape = c.shape;
  if (Array.isArray(c.cmy) && c.cmy.length === 3) colCmy = c.cmy;
}

function invalidateBase() {
  baseCanvas = null; baseValid = false; buildingBase = false;
  dirty = true; postReadyAfterRender = true;
}

function armReveal() {
  revealDone = false; revealing = false; revealR = 0; revealAge = 0;
}

function startReveal(x, y) {
  if (revealDone) return;
  revealX = x; revealY = y;
  revealR = 0; revealAge = 0;
  revealing = true;
  revealMax = Math.max(
    Math.hypot(x, y), Math.hypot(cssW - x, y),
    Math.hypot(x, cssH - y), Math.hypot(cssW - x, cssH - y)
  );
}

function revealAt(idx) {
  if (revealDone) return 1;
  if (!revealing) return 0;
  const dx = cachedCX[idx] - revealX, dy = cachedCY[idx] - revealY;
  const t = (revealR - Math.sqrt(dx * dx + dy * dy)) / ringWidth;
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

function applyResize(d) {
  cell = d.cell; half = cell * 0.5; cols = d.cols; rows = d.rows;
  ensureBuffers(cols * rows);

  // Shape size bounds:
  // - Resting shapes sit between minDotR and maxDotR with generous square margin
  // - Wave troughs ("dips") pinch shapes below minDotR down to dipMinR (still visible)
  // - Wave crests expand shapes up to crestMaxR
  dipMinR   = cell * 0.065;
  minDotR   = cell * 0.15;
  maxDotR   = cell * 0.28;
  crestMaxR = cell * 0.44;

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

  if (revealing) {
    revealMax = Math.max(
      Math.hypot(revealX, revealY), Math.hypot(cssW - revealX, revealY),
      Math.hypot(revealX, cssH - revealY), Math.hypot(cssW - revealX, cssH - revealY)
    );
  }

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

/**
 * Assign one of the 3 pure CMY fills (0=Cyan, 1=Magenta, 2=Yellow) using
 * normalized subtractive channels + 4x4 ordered Bayer dithering so
 * neighboring tiles alternate dynamically across all 3 inks.
 */
function rgbToCmyDithered(r, g, b, col, row) {
  const dither = (BAYER4[((row & 3) << 2) | (col & 3)] - 0.5) * 0.55;

  let c = 1 - r / 255;
  let m = 1 - g / 255;
  let y = 1 - b / 255;

  // Normalize out the shared gray component so pure C, M, Y inks stay vivid
  const minCmy = Math.min(c, m, y);
  c = (c - minCmy) + dither;
  m = (m - minCmy) + dither * 0.85;
  y = (y - minCmy) + dither * 0.7;

  if (c >= m && c >= y) return 0;
  if (m >= c && m >= y) return 1;
  return 2;
}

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
  cachedCmy = new Uint8Array(n);
  for (let row = 0; row < rows; row++) {
    const rowBase = row * cols;
    for (let col = 0; col < cols; col++) {
      const i = rowBase + col;
      const p = i << 2;
      const r = raw[p], g = raw[p + 1], b = raw[p + 2];
      const lum = 0.21 * r + 0.72 * g + 0.07 * b;
      cachedLum[i] = lum;
      cachedShape[i] = bandShape(lum);
      cachedCmy[i] = rgbToCmyDithered(r, g, b, col, row);
    }
  }
}

function buildField() {
  if (!cols || !rows) return;
  const n = cols * rows;
  cachedLum = new Float32Array(n);
  cachedShape = new Uint8Array(n);
  cachedCmy = new Uint8Array(n);

  if (fieldVariant === 'uniform') {
    for (let i = 0; i < n; i++) {
      cachedLum[i] = 128;
      cachedShape[i] = (rand() * 3) | 0;
      cachedCmy[i] = (rand() * 3) | 0;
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

      const dither = BAYER4[((row & 3) << 2) | (col & 3)];
      const idx = rowBase + col;
      cachedLum[idx] = lum;
      cachedShape[idx] = bandShape(lum);
      cachedCmy[idx] = ((v * 2.4 + dither * 0.9) | 0) % 3;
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

function resetBatches() {
  triN = cirN = sqrN = 0;
  tileCounts[0] = tileCounts[1] = tileCounts[2] = 0;
}

/**
 * Compute shape radius from resting luminance + wave boost:
 * - At rest (boost === 0): maps [0..255] -> [minDotR..maxDotR]
 * - On crests (boost > 0): expands above resting size up to crestMaxR
 * - On dips   (boost < 0): compresses below minDotR down to dipMinR (still visible)
 */
function computeDotRadius(baseLum, boost, lit) {
  const restR = minDotR + (maxDotR - minDotR) * (baseLum * (1 / 255));
  let r;
  if (boost > 0) {
    const t = Math.min(1, boost * (1 / 190));
    r = restR + (crestMaxR - restR) * t;
  } else if (boost < 0) {
    const t = Math.min(1, -boost * (1 / 140));
    r = restR - (restR - dipMinR) * t;
  } else {
    r = restR;
  }
  return r * lit;
}

/**
 * Shift the tile's CMY channel along active wave crests and dips so the
 * ripple reads with vivid chromatic contrast as it travels across the grid.
 */
function waveCmy(baseCmy, boost) {
  if (boost > 32) return (baseCmy + 1) % 3;
  if (boost < -28) return (baseCmy + 2) % 3;
  return baseCmy;
}

/**
 * Mutate glyph shape deterministically along strong wave crests/dips.
 */
function waveShape(idx, baseShape, boost) {
  const mag = boost < 0 ? -boost : boost;
  if (mag > 45) {
    const shift = ((idx * 7 + (mag * 0.05 | 0)) % 2) + 1;
    return (baseShape + shift) % 3;
  }
  return baseShape;
}

function pushCell(idx, dotR, s, cmyIdx) {
  const cx = cachedCX[idx], cy = cachedCY[idx];

  const tBuf = tileBufs[cmyIdx];
  let tn = tileCounts[cmyIdx];
  tBuf[tn++] = cx - half;
  tBuf[tn++] = cy - half;
  tileCounts[cmyIdx] = tn;

  if (dotR < 0.25) return;
  if (s === 0)      { triBuf[triN++] = cx; triBuf[triN++] = cy; triBuf[triN++] = dotR; }
  else if (s === 1) { cirBuf[cirN++] = cx; cirBuf[cirN++] = cy; cirBuf[cirN++] = dotR; }
  else              { sqrBuf[sqrN++] = cx; sqrBuf[sqrN++] = cy; sqrBuf[sqrN++] = dotR; }
}

function collectCells(useBoosts) {
  for (let row = 0; row < rows; row++) {
    const rowBase = row * cols;
    for (let col = 0; col < cols; col++) {
      const idx = rowBase + col;
      const lit = revealAt(idx);
      if (lit === 0) continue;
      const boost = useBoosts ? boostBuf[idx] : 0;
      const dotR = computeDotRadius(cachedLum[idx], boost, lit);
      const s = waveShape(idx, cachedShape[idx], boost);
      const cmy = waveCmy(cachedCmy[idx], boost);
      pushCell(idx, dotR, s, cmy);
    }
  }
}

function stamp(idx) {
  if (visitedBuf[idx]) return;
  visitedBuf[idx] = 1;
  const boost = boostBuf[idx];
  if (!boost) return;

  const lit = revealAt(idx);
  if (lit === 0) {
    ctx.fillStyle = colBg;
    ctx.fillRect(cachedCX[idx] - half, cachedCY[idx] - half, cell, cell);
    return;
  }

  const dotR = computeDotRadius(cachedLum[idx], boost, lit);
  const s = waveShape(idx, cachedShape[idx], boost);
  const cmy = waveCmy(cachedCmy[idx], boost);
  pushCell(idx, dotR, s, cmy);
}

/* 3 CMY fill passes for the square grid + 3 black glyph passes = 6 fill() calls max */
function drawPasses(c) {
  for (let k = 0; k < 3; k++) {
    const count = tileCounts[k];
    if (!count) continue;
    const buf = tileBufs[k];
    c.fillStyle = colCmy[k];
    c.beginPath();
    for (let i = 0; i < count; i += 2) {
      c.rect(buf[i], buf[i + 1], cell, cell);
    }
    c.fill();
  }

  c.fillStyle = colShape;

  if (triN) {
    c.beginPath();
    for (let i = 0; i < triN; i += GLYPH) {
      const cx = triBuf[i], cy = triBuf[i + 1], r = triBuf[i + 2];
      c.moveTo(cx, cy - r);
      c.lineTo(cx + r * 0.866, cy + r * 0.5);
      c.lineTo(cx - r * 0.866, cy + r * 0.5);
      c.closePath();
    }
    c.fill();
  }

  if (cirN) {
    c.beginPath();
    for (let i = 0; i < cirN; i += GLYPH) {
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
  }

  if (sqrN) {
    c.beginPath();
    for (let i = 0; i < sqrN; i += GLYPH) {
      const cx = sqrBuf[i], cy = sqrBuf[i + 1], s = sqrBuf[i + 2] * 0.85;
      c.rect(cx - s, cy - s, s + s, s + s);
    }
    c.fill();
  }
}

function scheduleBaseCanvas() {
  if (buildingBase || baseValid) return;
  buildingBase = true;
  setTimeout(function () {
    if (!cachedLum) { buildingBase = false; return; }
    baseCanvas = new OffscreenCanvas(canvas.width, canvas.height);
    const bCtx = baseCanvas.getContext('2d', { alpha: false });
    bCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bCtx.fillStyle = colBg;
    bCtx.fillRect(0, 0, cssW, cssH);
    resetBatches();
    collectCells(false);
    drawPasses(bCtx);
    baseValid = true; buildingBase = false; dirty = true;
  }, 0);
}

function computeBoosts() {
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
    rippleBuf[wb + 11] = amp;
    rippleBuf[wb + 12] = spd;
    write++;
  }
  rippleCount = write;

  if (revealing) {
    revealAge += dt;
    revealR += ringSpeed * REVEAL_SPEED * glide(revealAge) * dt;
    if (revealR >= revealMax + ringWidth) { revealing = false; revealDone = true; }
  }

  if (revealDone && !baseValid && !buildingBase) scheduleBaseCanvas();
  dirty = rippleCount > 0 || revealing;

  if (baseValid) {
    ctx.drawImage(baseCanvas, 0, 0, cssW, cssH);
    if (rippleCount > 0) {
      computeBoosts();
      visitedBuf.fill(0, 0, cols * rows);
      resetBatches();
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
      drawPasses(ctx);
    }
  } else {
    ctx.fillStyle = colBg;
    ctx.fillRect(0, 0, cssW, cssH);
    resetBatches();
    if (rippleCount > 0) computeBoosts();
    collectCells(rippleCount > 0);
    drawPasses(ctx);
  }

  if (postReadyAfterRender) { postReadyAfterRender = false; self.postMessage({ type: 'ready' }); }
}