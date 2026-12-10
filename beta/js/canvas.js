/**
 * canvas.js — the main-thread half of the dot grid. The worker draws.
 *
 * Ported from handmade/js/main.js with everything that was not the canvas
 * left behind: no header release, no panels, no word splitting, no viewport
 * px tokens (the intro is sticky and in the flow here, so lvh is stable and
 * nothing needs measuring), no Lenis.
 *
 * Nothing here hardcodes a colour. The field's background is read off the
 * canvas element's own computed background, the glyph ink off --process_key,
 * and the CMY fills straight off the palette's --process_* tokens (see
 * tokens.css). Change a token and the field follows on the next load.
 *
 * These are the palette's own names, not a --canvas_* set of its own: the
 * canvas tokens held nothing but copies of these, so the only thing a second
 * set bought was two places to change one colour.
 *
 * All four are pinned values rather than scheme roles, which is the point:
 * the field is magenta in both schemes, so its dots stay K. Reading
 * --color_ink here would draw white dots on magenta the moment the user is
 * in dark mode, and the worker caches the colour at startup, so it would
 * not even be a flicker - it would be the whole field.
 *
 * CSP-safe: no inline script, no innerHTML, styles only via the CSSOM.
 */

const root = document.documentElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* 12fps is deliberate: the low rate posterizes the ripple so glyphs snap
   between sizes instead of gliding. That is the texture. Leave it. */
const FRAME_S = 1 / 12;

/* Real device pixels, capped at 2: a 3x phone gains nothing visible and
   pays 2.25x the fill cost. */
const dpr = () => Math.min(devicePixelRatio || 1, 2);
const RESIZE_DEBOUNCE = 100;

/* Heartbeat, in seconds: a loud beat, a soft one close behind, then a rest. */
const BEAT_GAP = 0.26, BEAT_REST = 1.9, BEAT_JITTER = 0.7, BEAT_SOFT = 0.42, BEAT_DRIFT = 0.04;

const SPAWN_DIST2 = 14 * 14;
const CLICK_DELAY = 120;

/* What still counts as a tap rather than the start of a scroll: how far the
   finger may travel, and how long it may stay down. Both are deliberately
   loose - a finger is not a mouse, and a ripple that does not appear is a
   worse failure here than one that appears a frame late. */
const TAP_SLOP2 = 12 * 12;
const TAP_TIME = 500;

/* Cell size scales proportionally with the canvas element itself so tile
   density remains consistent across viewports. */
function layoutFor(w, h) {
  const t = Math.max(0, Math.min(1, (w - 480) / (1024 - 480)));
  const base = Math.round(12 + t * 4);
  const budget = Math.ceil(Math.sqrt((w * h) / 9000));
  const cell = Math.max(base, budget);
  return { cell, cols: Math.ceil(w / cell), rows: Math.ceil(h / cell) };
}

/* Canvas colours, as #rrggbb. Read from real colour properties (the canvas's
   own background and a probe's `color`), whose computed value is always
   plain rgb(). Raw custom-property strings such as "rgb(255 221 0)" are not
   safe: Safari's worker canvases parse only a subset of CSS colour syntax
   and silently keep their default instead. */
function toHex(css, fallback) {
  const n = css.match(/[\d.]+/g);
  if (!n || n.length < 3) return fallback;
  // rgb(0-255) normally; color(srgb 0-1) for some computed values.
  const scale = css.startsWith('color(') ? 255 : 1;
  return '#' + n.slice(0, 3)
    .map((v) => Math.round(+v * scale).toString(16).padStart(2, '0')).join('');
}

// A colour token resolved to its computed rgb() through a throwaway element.
function tokenColor(name, fallback) {
  if (!getComputedStyle(root).getPropertyValue(name).trim()) return fallback;
  const probe = document.createElement('i');
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const css = getComputedStyle(probe).color;
  probe.remove();
  return toHex(css, fallback);
}

function canvasColors(canvas) {
  return {
    bg: toHex(getComputedStyle(canvas).backgroundColor, '#161513'),
    shape: tokenColor('--process_key', '#1c1c1c'),
    cmy: [
      tokenColor('--process_cyan', '#00aeef'),
      tokenColor('--process_magenta', '#ec008c'),
      tokenColor('--process_yellow', '#fff200'),
    ],
  };
}

export function initDotGrid(canvas) {
  // OffscreenCanvas in a worker is the whole technique (Safari 16.4+).
  // Without it the canvas never reports ready, so the CSS leaves it at
  // opacity 0 and the flat --process_magenta behind it is what you see.
  if (
    !canvas ||
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function' ||
    typeof canvas.transferControlToOffscreen !== 'function'
  ) return null;

  let w = canvas.offsetWidth, h = canvas.offsetHeight, ratio = dpr();
  if (!w || !h) return null;

  const worker = new Worker(new URL('./dotgrid.worker.js', import.meta.url));
  const post = (msg, transfer) => worker.postMessage(msg, transfer || []);
  const offscreen = canvas.transferControlToOffscreen();
  post({
    type: 'init', canvas: offscreen, width: w, height: h, dpr: ratio,
    colors: canvasColors(canvas),
    ...layoutFor(w, h),
  }, [offscreen]);

  /* Source. data-image samples a bitmap and falls back to the procedural
     field if loading fails. The intro's comes from fieldImage in hugo.toml
     and head.html preloads it. The random picsum below is only for a
     canvas that names nothing - it is never cached, so it is the slow path. */
  const variant = canvas.dataset.variant || 'drift';
  const fallback = () => post({ type: 'field', variant });
  /* data-image="none" asks for the procedural field outright. A photo's
     luminance map is a picture, and on a panel a few hundred pixels across
     there is no room for one to read as anything but noise - the intro is
     a viewport tall and can carry it, a puff cannot. */
  const wantsImage = canvas.dataset.image !== 'none';
  const imageSrc =
    canvas.dataset.image ||
    `https://picsum.photos/1200/800?random=${Date.now()}`;

  if (!wantsImage) {
    fallback();
  } else {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // the worker reads pixels back
    img.onload = () =>
      createImageBitmap(img).then((bitmap) => post({ type: 'image', bitmap }, [bitmap]), fallback);
    img.onerror = fallback;
    img.src = imageSrc;
  }

  /* Heartbeat. Runs on frame time, so it stops whenever frames stop. */
  const autoRipple = !reduceMotion;
  let ready = false, clock = 0, nextBeat = 0, queue = [];

  function beat(dt) {
    if (!ready || !autoRipple) return;
    clock += dt;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].at > clock) continue;
      const { x, y, scale } = queue.splice(i, 1)[0];
      post({ type: 'ripple', x, y, scale });
    }
    if (clock < nextBeat) return;
    const x = Math.random() * w, y = Math.random() * h;
    queue.push({ at: clock, x, y, scale: 1 });
    queue.push({
      at: clock + BEAT_GAP,
      x: x + (Math.random() - 0.5) * w * BEAT_DRIFT,
      y: y + (Math.random() - 0.5) * h * BEAT_DRIFT,
      scale: BEAT_SOFT,
    });
    nextBeat = clock + BEAT_GAP + BEAT_REST + Math.random() * BEAT_JITTER;
  }

  worker.addEventListener('message', (e) => {
    if (e.data.type !== 'ready') return;
    canvas.dataset.ready = '';   // the CSS fades the canvas in on this
    if (ready) return;
    ready = true;
    /* The opening is the first heartbeat: the loud beat lights the grid.
       It plays on every load, the cover or not. The field always arrives
       a moment after the page - it waits on its picture and a worker - and
       lit all at once that moment reads as a flash; the ring makes the
       arrival the point rather than a lag. */
    post({ type: 'reveal', x: w / 2, y: h / 2 });
    if (autoRipple) {
      queue.push({ at: clock + BEAT_GAP, x: w / 2, y: h / 2, scale: BEAT_SOFT });
      nextBeat = clock + BEAT_GAP + BEAT_REST + Math.random() * BEAT_JITTER;
    }
  });

  /* Frame loop: runs only while the canvas is on screen and the tab visible.
     The worker gets elapsed time (dt), not timestamps: a worker's clock has
     a different origin from the page's. */
  let raf = 0, last = 0, acc = 0, onScreen = false;

  function frame(ts) {
    raf = requestAnimationFrame(frame);
    const dt = last ? Math.min((ts - last) / 1000, 0.1) : 0;
    last = ts;
    beat(dt);
    acc += dt;
    if (acc < FRAME_S) return;
    post({ type: 'tick', dt: acc });
    acc = 0;
  }

  function run() {
    const should = onScreen && !document.hidden;
    if (should && !raf) { last = 0; raf = requestAnimationFrame(frame); }
    else if (!should && raf) { cancelAnimationFrame(raf); raf = 0; }
  }

  let purge = 0;
  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    clearTimeout(purge);
    // Drop live ripples once offscreen so returning is cheap and calm.
    if (!onScreen) purge = setTimeout(() => post({ type: 'purge' }), 2000);
    run();
  }, { rootMargin: '200px' }).observe(canvas);
  document.addEventListener('visibilitychange', run);

  /* Resize: only when the size (or dpr) really changed. */
  let timer = 0;
  new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const nw = canvas.offsetWidth, nh = canvas.offsetHeight, nr = dpr();
      if (!nw || !nh || (nw === w && nh === h && nr === ratio)) return;
      w = nw; h = nh; ratio = nr;
      post({ type: 'resize', width: w, height: h, dpr: ratio, ...layoutFor(w, h) });
    }, RESIZE_DEBOUNCE);
  }).observe(canvas);

  /* Input. Press and drag only - hover would never let the field rest. */
  let dragging = false, lastX = 0, lastY = 0, lastTs = -Infinity;
  const taps = new Map();
  let rect = null;
  const at = (e) => {
    rect ??= canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };
  const dropRect = () => { rect = null; };
  addEventListener('scroll', dropRect, { passive: true });
  addEventListener('resize', dropRect);
  const spawn = (x, y, now) => { lastTs = now; lastX = x; lastY = y; post({ type: 'ripple', x, y }); };

  canvas.addEventListener('pointerdown', (e) => {
    const [x, y] = at(e), now = performance.now();
    if (e.pointerType === 'touch') { taps.set(e.pointerId, { x, y, t: now }); return; }
    dragging = true;
    if (now - lastTs < CLICK_DELAY) { lastX = x; lastY = y; return; }
    spawn(x, y, now);
  });

  canvas.addEventListener('pointermove', (e) => {
    const tap = taps.get(e.pointerId);
    if (tap) {
      const [x, y] = at(e), dx = x - tap.x, dy = y - tap.y;
      if (dx * dx + dy * dy > TAP_SLOP2) taps.delete(e.pointerId);
      return;
    }
    const now = performance.now();
    if (!dragging || now - lastTs < CLICK_DELAY) return;
    const [x, y] = at(e), dx = x - lastX, dy = y - lastY;
    if (dx * dx + dy * dy >= SPAWN_DIST2) spawn(x, y, now);
  });

  canvas.addEventListener('pointerup', (e) => {
    const tap = taps.get(e.pointerId);
    if (tap) {
      taps.delete(e.pointerId);
      const now = performance.now();
      if (now - tap.t <= TAP_TIME) spawn(tap.x, tap.y, now);
    }
    dragging = false;
  });

  const abandon = (e) => { taps.delete(e.pointerId); dragging = false; };
  canvas.addEventListener('pointercancel', abandon);
  canvas.addEventListener('pointerleave', abandon);

  return worker;
}

/* Every field on the page, not the intro's alone: the puff carries one too
   and the function was already written per canvas. Each gets its own worker,
   which is the honest cost - a worker owns the OffscreenCanvas it was handed
   and cannot be given a second. No page has more than one besides. */
document.querySelectorAll('canvas.field').forEach((c) => initDotGrid(c));