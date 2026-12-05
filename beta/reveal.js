const STAGGER = 120;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

const triggers = new Map(); // trigger element -> elements it reveals
const centered = new Set(); // triggers that wait for the middle of the screen

const queue = [];
let timer = 0;
let lastReveal = -Infinity;

const flush = () => {
  timer = 0;
  while (queue.length) {
    const el = queue[0];
    if (!el.isConnected || !el.hasAttribute("data-reveal")) {
      queue.shift();
      continue;
    }
    const wait = reduceMotion.matches ? 0 : lastReveal + STAGGER - performance.now();
    if (wait > 0) {
      timer = setTimeout(flush, wait);
      return;
    }
    queue.shift();
    el.classList.add("is-visible");
    lastReveal = performance.now();
  }
};

const release = (trigger) => {
  const els = triggers.get(trigger);
  if (!els) return;
  triggers.delete(trigger);
  centered.delete(trigger);
  observer.unobserve(trigger);
  centerObserver.unobserve(trigger);
  return els;
};

const revealTriggers = (list) => {
  list.forEach((trigger) => {
    const els = release(trigger);
    if (els) queue.push(...els);
  });
  if (!timer) flush();
};

const onIntersect = (entries) =>
  revealTriggers(entries.filter((e) => e.isIntersecting).map((e) => e.target));

const readOffset = () => {
  const px = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--reveal-offset")
  );
  return Number.isFinite(px) ? px : 150;
};

let offset = readOffset();
const makeObserver = () =>
  new IntersectionObserver(onIntersect, { rootMargin: `0px 0px ${-offset}px 0px` });
let observer = makeObserver();
const centerObserver = new IntersectionObserver(onIntersect, {
  rootMargin: "0px 0px -50% 0px",
});

window.addEventListener(
  "resize",
  () => {
    const next = readOffset();
    if (next === offset) return;
    offset = next;
    observer.disconnect();
    observer = makeObserver();
    triggers.forEach((_, t) => centered.has(t) || observer.observe(t));
  },
  { passive: true }
);

const pageEnd = document.createElement("div");
pageEnd.setAttribute("aria-hidden", "true");
document.body.append(pageEnd);
new IntersectionObserver(([entry]) => {
  if (!entry.isIntersecting) return;
  revealTriggers(
    [...triggers.keys()].filter((t) => t.getBoundingClientRect().top < innerHeight)
  );
}).observe(pageEnd);

const skipPassed = () => {
  triggers.forEach((els, trigger) => {
    if (trigger.getBoundingClientRect().bottom > 0) return;
    release(trigger);
    els.forEach((el) => el.removeAttribute("data-reveal"));
  });
};

const SPACE = /[ \t\n\r\f]+/;
const HIDDEN =
  "position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;" +
  "overflow:hidden;clip-path:inset(50%);white-space:nowrap;";

document.querySelectorAll('[data-reveal="rise-words"]').forEach((el) => {
  if (el.childElementCount) return; // plain text only, and never split twice
  const words = el.textContent.split(SPACE).filter(Boolean);
  if (!words.length) return;
  const label = document.createElement("span");
  label.style.cssText = HIDDEN;
  label.textContent = words.join(" ");
  const parts = words.flatMap((word, i) => {
    const span = document.createElement("span");
    span.setAttribute("aria-hidden", "true");
    span.style.setProperty("--i", i);
    span.textContent = word;
    return i ? [" ", span] : [span];
  });
  el.replaceChildren(...parts, label);
});

document
  .querySelectorAll('[data-reveal="stagger"], [data-reveal="rise-stagger"]')
  .forEach((el) => {
    [...el.children].forEach((child, i) => child.style.setProperty("--i", i));
  });

// header reveals are driven by the overlay opening, not by scroll
document.querySelectorAll("[data-reveal]:not(header *)").forEach((el) => {
  const selector = el.dataset.revealTrigger;
  const trigger =
    (selector && (el.closest(selector) || document.querySelector(selector))) || el;
  if (!triggers.has(trigger)) {
    triggers.set(trigger, []);
    if (trigger === el) {
      observer.observe(trigger);
    } else {
      centered.add(trigger);
      centerObserver.observe(trigger);
    }
  }
  triggers.get(trigger).push(el);
});

skipPassed();
window.addEventListener("load", skipPassed, { once: true });
window.addEventListener("scroll", skipPassed, { once: true });