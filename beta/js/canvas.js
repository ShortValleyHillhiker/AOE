/* canvas.js - main-thread half of the dot grid; dotgrid.worker.js draws.
   Colours are read from the --process_* tokens (pinned, not scheme roles:
   the field is magenta in both schemes). Every canvas.field gets a worker. */

const root = document.documentElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* 12fps on purpose: glyphs snap between sizes. That is the texture. */
const FRAME_S = 1 / 12;

/* capped at 2: more costs fill rate for nothing visible */
const dpr = () => Math.min(devicePixelRatio || 1, 2);
const RESIZE_DEBOUNCE = 100;

const BEAT_GAP = 0.26, BEAT_REST = 1.9, BEAT_JITTER = 0.7, BEAT_SOFT = 0.42, BEAT_DRIFT = 0.04;

const SPAWN_DIST2 = 14 * 14;
const CLICK_DELAY = 120;

/* tap vs scroll: deliberately loose */
const TAP_SLOP2 = 12 * 12;
const TAP_TIME = 500;

function layoutFor(w, h) {
  const t = Math.max(0, Math.min(1, (w - 480) / (1024 - 480)));
  const base = Math.round(12 + t * 4);
  const budget = Math.ceil(Math.sqrt((w * h) / 9000));
  const cell = Math.max(base, budget);
  return { cell, cols: Math.ceil(w / cell), rows: Math.ceil(h / cell) };
}

/* computed colours as #rrggbb: Safari's worker canvas only parses simple
   syntax */
function toHex(css, fallback) {
  const n = css.match(/[\d.]+/g);
  if (!n || n.length < 3) return fallback;
  const scale = css.startsWith('color(') ? 255 : 1;
  return '#' + n.slice(0, 3)
    .map((v) => Math.round(+v * scale).toString(16).padStart(2, '0')).join('');
}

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
  // without OffscreenCanvas it never reports ready and the flat magenta stays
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

  /* data-image is sampled as a luminance map (the intro's is fieldImage in
     hugo.toml, preloaded in head.html); "none" or a failed load falls back
     to the procedural field. The random picsum is uncached: the slow path. */
  const variant = canvas.dataset.variant || 'drift';
  const fallback = () => post({ type: 'field', variant });
  const wantsImage = canvas.dataset.image !== 'none';
  const imageSrc =
    canvas.dataset.image ||
    `https://picsum.photos/1200/800?random=${Date.now()}`;

  if (!wantsImage) {
    fallback();
  } else {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () =>
      createImageBitmap(img).then((bitmap) => post({ type: 'image', bitmap }, [bitmap]), fallback);
    img.onerror = fallback;
    img.src = imageSrc;
  }

  /* heartbeat: runs on frame time, so it stops when frames stop */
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
    canvas.dataset.ready = '';
    if (ready) return;
    ready = true;
    /* The reveal ring is the first heartbeat. It plays on every load: the
       field arrives a moment after the page, and lit all at once that reads
       as a flash. */
    post({ type: 'reveal', x: w / 2, y: h / 2 });
    if (autoRipple) {
      queue.push({ at: clock + BEAT_GAP, x: w / 2, y: h / 2, scale: BEAT_SOFT });
      nextBeat = clock + BEAT_GAP + BEAT_REST + Math.random() * BEAT_JITTER;
    }
  });

  /* Frame loop only while on screen and visible. The worker gets dt, not
     timestamps (different clock origin). */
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
    if (!onScreen) purge = setTimeout(() => post({ type: 'purge' }), 2000);
    run();
  }, { rootMargin: '200px' }).observe(canvas);
  document.addEventListener('visibilitychange', run);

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

  /* the light scheme has its own CMY values: repaint on a scheme change */
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    post({ type: 'colors', colors: canvasColors(canvas) });
  });

  /* input: press and drag only */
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

document.querySelectorAll('canvas.field').forEach((c) => initDotGrid(c));