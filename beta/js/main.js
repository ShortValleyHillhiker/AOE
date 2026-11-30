/* ==========================================================================
   Configuration & Constants
   ========================================================================== */

const root = document.documentElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* 12fps is deliberate: low rate posterizes the ripple so glyphs snap between sizes. */
const FRAME_S = 1 / 12;
const RESIZE_DEBOUNCE = 300;

/* Heartbeat timing (seconds): loud beat, soft echo close behind, then rest. */
const BEAT_GAP = 0.26;
const BEAT_REST = 1.9;
const BEAT_JITTER = 0.7;
const BEAT_SOFT = 0.42;
const BEAT_DRIFT = 0.04;

/* Mirrors the worker's fixed buffers; exceeding MAX_CELLS silently drops dots. */
const MAX_CELLS = 320 * 220;
const SPAWN_DIST2 = 14 * 14;
const CLICK_DELAY = 120;

/* Cap DPR at 2: 3x gains nothing visible at 2.25x fill cost. */
const getDpr = () => Math.min(devicePixelRatio || 1, 2);

/* ==========================================================================
   Color & Grid Layout Helpers
   ========================================================================== */

function layoutFor(w, h) {
  const t = Math.max(0, Math.min(1, (innerWidth - 480) / (1024 - 480)));
  const base = Math.round(12 + t * 4);
  const budget = Math.ceil(Math.sqrt((innerWidth * innerHeight) / 8400));
  const fits = Math.ceil(Math.sqrt((w * h) / (MAX_CELLS * 0.95)));
  const cell = Math.max(base, budget, fits);

  return {
    cell,
    cols: Math.ceil(w / cell),
    rows: Math.ceil(h / cell),
  };
}

/* Safari worker canvases only parse hex/basic CSS colors reliably. */
function toHex(css, fallback) {
  const nums = css.match(/[\d.]+/g);
  if (!nums || nums.length < 3) return fallback;

  const scale = css.startsWith('color(') ? 255 : 1; // color(srgb 0-1) vs rgb(0-255)
  return (
    '#' +
    nums
      .slice(0, 3)
      .map((v) => Math.round(+v * scale).toString(16).padStart(2, '0'))
      .join('')
  );
}

function tokenColor(name, fallback) {
  const probe = document.createElement('i');
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const css = getComputedStyle(probe).color;
  probe.remove();

  return toHex(css, fallback);
}

function canvasColors(canvas) {
  const rootStyles = getComputedStyle(root);
  const dotTokens = ['--canvas-dot', '--canvas-dot-2', '--canvas-dot-3'].filter(
    (name, i) => i === 0 || rootStyles.getPropertyValue(name).trim()
  );

  return {
    bg: toHex(getComputedStyle(canvas).backgroundColor, '#ff5e00'),
    dots: dotTokens.map((name) => tokenColor(name, '#161513')),
  };
}

/* ==========================================================================
   Intro Dot-Grid Canvas (OffscreenCanvas + Web Worker)
   ========================================================================== */

function initDotGrid(canvas) {
  if (
    !canvas ||
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function' ||
    typeof canvas.transferControlToOffscreen !== 'function'
  ) {
    return null;
  }

  let w = canvas.offsetWidth;
  let h = canvas.offsetHeight;
  let ratio = getDpr();
  if (!w || !h) return null;

  const worker = new Worker(new URL('./dotgrid.worker.js', import.meta.url));
  const post = (msg, transfer = []) => worker.postMessage(msg, transfer);

  const offscreen = canvas.transferControlToOffscreen();
  post(
    {
      type: 'init',
      canvas: offscreen,
      width: w,
      height: h,
      dpr: ratio,
      colors: canvasColors(canvas),
      ...layoutFor(w, h),
    },
    [offscreen]
  );

  /* Source: remote image with fallback to procedural field */
  const variant = canvas.dataset.variant || 'drift';
  const sendFieldFallback = () => post({ type: 'field', variant });

  if (canvas.dataset.image) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () =>
      createImageBitmap(img).then(
        (bitmap) => post({ type: 'image', bitmap }, [bitmap]),
        sendFieldFallback
      );
    img.onerror = sendFieldFallback;
    img.src = canvas.dataset.image;
  } else {
    sendFieldFallback();
  }

  /* Heartbeat scheduler (runs on frame time) */
  const autoRipple = !reduceMotion;
  const queue = [];
  let ready = false;
  let clock = 0;
  let nextBeat = 0;

  const scheduleNextBeat = () => {
    nextBeat = clock + BEAT_GAP + BEAT_REST + Math.random() * BEAT_JITTER;
  };

  function beat(dt) {
    if (!ready || !autoRipple) return;
    clock += dt;

    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].at > clock) continue;
      const { x, y, scale } = queue.splice(i, 1)[0];
      post({ type: 'ripple', x, y, scale });
    }

    if (clock < nextBeat) return;

    const x = Math.random() * w;
    const y = Math.random() * h;
    queue.push(
      { at: clock, x, y, scale: 1 },
      {
        at: clock + BEAT_GAP,
        x: x + (Math.random() - 0.5) * w * BEAT_DRIFT,
        y: y + (Math.random() - 0.5) * h * BEAT_DRIFT,
        scale: BEAT_SOFT,
      }
    );
    scheduleNextBeat();
  }

  worker.addEventListener('message', (e) => {
    if (e.data.type !== 'ready' || ready) return;
    ready = true;
    canvas.dataset.ready = '';

    post({ type: 'reveal', x: w / 2, y: h / 2 });
    if (autoRipple) {
      queue.push({ at: clock + BEAT_GAP, x: w / 2, y: h / 2, scale: BEAT_SOFT });
      scheduleNextBeat();
    }
  });

  /* Frame loop (active only while visible on screen and tab is foregrounded) */
  let raf = 0;
  let last = 0;
  let acc = 0;
  let onScreen = false;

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

  function syncLoop() {
    const shouldRun = onScreen && !document.hidden;
    if (shouldRun && !raf) {
      last = 0;
      raf = requestAnimationFrame(frame);
    } else if (!shouldRun && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  let purgeTimer = 0;
  new IntersectionObserver(
    ([entry]) => {
      onScreen = entry.isIntersecting;
      clearTimeout(purgeTimer);
      if (!onScreen) {
        purgeTimer = setTimeout(() => post({ type: 'purge' }), 2000);
      }
      syncLoop();
    },
    { rootMargin: '200px' }
  ).observe(canvas);

  document.addEventListener('visibilitychange', syncLoop);

  /* Resize observer (fires only when dimensions or DPR actually change) */
  let resizeTimer = 0;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const nw = canvas.offsetWidth;
      const nh = canvas.offsetHeight;
      const nr = getDpr();
      if (!nw || !nh || (nw === w && nh === h && nr === ratio)) return;

      w = nw;
      h = nh;
      ratio = nr;
      post({ type: 'resize', width: w, height: h, dpr: ratio, ...layoutFor(w, h) });
    }, RESIZE_DEBOUNCE);
  }).observe(canvas);

  /* Pointer interaction (press and drag only; caches bounding rect per gesture) */
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let lastTs = -Infinity;
  let rect = null;

  const getCoords = (e) => {
    rect ??= canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  const invalidateRect = () => {
    rect = null;
  };
  addEventListener('scroll', invalidateRect, { passive: true });
  addEventListener('resize', invalidateRect);

  const spawnRipple = (x, y, now) => {
    lastTs = now;
    lastX = x;
    lastY = y;
    post({ type: 'ripple', x, y });
  };

  const stopDrag = () => {
    dragging = false;
  };

  canvas.addEventListener('pointerdown', (e) => {
    const [x, y] = getCoords(e);
    const now = performance.now();
    dragging = true;

    if (now - lastTs < CLICK_DELAY) {
      lastX = x;
      lastY = y;
      return;
    }
    spawnRipple(x, y, now);
  });

  canvas.addEventListener('pointermove', (e) => {
    const now = performance.now();
    if (!dragging || now - lastTs < CLICK_DELAY) return;

    const [x, y] = getCoords(e);
    const dx = x - lastX;
    const dy = y - lastY;
    if (dx * dx + dy * dy >= SPAWN_DIST2) {
      spawnRipple(x, y, now);
    }
  });

  for (const evt of ['pointerup', 'pointercancel', 'pointerleave']) {
    canvas.addEventListener(evt, stopDrag);
  }

  return worker;
}

/* ==========================================================================
   Scroll Reveals & Word Splitting
   ========================================================================== */

function splitWords(el) {
  const frag = document.createDocumentFragment();
  el.textContent
    .trim()
    .split(/\s+/)
    .forEach((word, i) => {
      if (i) frag.append(' ');
      const span = document.createElement('span');
      span.className = 'word';
      span.textContent = word;
      span.style.setProperty('--i', i);
      frag.append(span);
    });
  el.replaceChildren(frag);
}

/* Wait one rAF for style resolution so scroll-driven animations exist on getAnimations(). */
function cueWords() {
  requestAnimationFrame(() => {
    for (const el of document.querySelectorAll('[data-split-words]')) {
      const cue = el.getAnimations().find((a) => a.animationName === 'words-cue');
      cue?.finished.then(
        () => el.classList.add('is-in'),
        () => {}
      );
    }
  });
}

function initReveal() {
  const els = document.querySelectorAll('[data-reveal]');
  if (!els.length) return;

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-in');
        io.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -12% 0px' }
  );

  const siblingCounts = new Map();
  for (const el of els) {
    const index = siblingCounts.get(el.parentElement) ?? 0;
    siblingCounts.set(el.parentElement, index + 1);
    el.style.setProperty('--i', index);
    el.classList.add('reveal');
    io.observe(el);
  }
}

/* ==========================================================================
   Mobile Navigation
   ========================================================================== */

function initNav() {
  const toggle = document.querySelector('.nav-hamburger');
  const nav = document.querySelector('header nav');
  if (!toggle || !nav) return;

  const setOpen = (open) => {
    root.toggleAttribute('data-nav', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close' : 'Menu');
  };

  toggle.addEventListener('click', () => setOpen(!root.hasAttribute('data-nav')));
  nav.addEventListener('click', (e) => {
    if (e.target.closest('a')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && root.hasAttribute('data-nav')) {
      setOpen(false);
      toggle.focus();
    }
  });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

initDotGrid(document.querySelector('canvas.field'));
document.querySelectorAll('[data-split-words]').forEach(splitWords);
cueWords();
initReveal();
initNav();

/* Load Lenis smooth scrolling only for fine pointers when motion is allowed. */
if (matchMedia('(pointer: fine)').matches && !reduceMotion) {
  import('./smooth.js').catch(() => {});
}