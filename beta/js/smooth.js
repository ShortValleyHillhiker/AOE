/* smooth.js — Lenis 1.3.27, vendored and pinned in js/vendor.
   Loaded by main.js only with a fine pointer and motion allowed: touch
   keeps the platform's own momentum. */

import Lenis from './vendor/lenis.mjs';

const lenis = new Lenis({
  autoRaf: true,
  lerp: 0.05,          // Lower than 0.1 default for a silkier, longer glide (try 0.05–0.08)
  wheelMultiplier: 2 // Optional: slightly tames scroll speed so the glide feels controlled
});

/* An open nav locks the page (:root[data-nav] { overflow: hidden }). Lenis
   scrolls the document itself and ignores that, so hold it while it's open. */
const root = document.documentElement;
const syncLock = () => (root.hasAttribute('data-nav') ? lenis.stop() : lenis.start());
new MutationObserver(syncLock).observe(root, { attributeFilter: ['data-nav'] });
syncLock();

export default lenis;