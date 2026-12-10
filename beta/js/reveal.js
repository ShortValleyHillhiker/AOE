/* reveal.js - when things arrive, and in what order.

   Three kinds of reveal, named by data-reveal:

     block    a piece of text with a heading, a lede, copy, a way on. The
              block is the one thing observed, and everything visible inside
              it is put on one timeline: nothing in a block is left standing
              while the rest of it arrives.
     fade-up  one thing on its own - a picture, a card, the scroll cue.
     rise     one action on its own - a button with nothing around it.

   Inside a block each direct child is a part, and its role decides how it
   arrives (data-reveal-part sets it; otherwise it is read off the element):

     words    a heading, split into words that rise one after the next
     text     anything else, fading up as one piece
     action   a button or a link standing alone, rising like a word
     group    not a part itself: its own children are parts, in order
     none     left out of the timeline and shown as it is

   A block with no child elements is its own single part, so a lone heading
   can be a block. data-reveal-part on the block itself sets the role its
   children default to.

   The timeline: parts start one --reveal-step apart; a heading's words are
   --reveal-word apart, squeezed so the whole heading never takes longer than
   --reveal-word-span to start, and the next part starts one step after the
   last word does. Each piece gets its start as --reveal-at; reveal.css adds
   the block's --reveal-delay to it. */

const QUEUE_GAP = 120; // between blocks released together
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

// ─── timing tokens ──────────────────────────────────────────────────────────

const DEFAULTS = { step: 100, word: 50, span: 600 };

const readMs = (style, name, fallback) => {
	const raw = style.getPropertyValue(name).trim();
	const value = parseFloat(raw);
	if (!Number.isFinite(value)) return fallback;
	return raw.endsWith("ms") ? value : raw.endsWith("s") ? value * 1000 : value;
};

// ─── building a block's timeline ────────────────────────────────────────────

const SPACE = /[ \t\n\r\f]+/;
const HIDDEN =
	"position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;" +
	"overflow:hidden;clip-path:inset(50%);white-space:nowrap;";
const ACTIONS = "a, button, .button";

// a paragraph that is only a link or a button is an action, not copy
const isAction = (el) => {
	if (el.matches(ACTIONS)) return true;
	const only = el.childElementCount === 1 && el.firstElementChild;
	return !!only && only.matches(ACTIONS) && el.textContent.trim() === only.textContent.trim();
};

const roleOf = (el, fallback) => {
	if (el.dataset.revealPart) return el.dataset.revealPart;
	if (fallback) return fallback;
	if (/^H[1-6]$/.test(el.tagName)) return "words";
	if (isAction(el)) return "action";
	return "text";
};

// plain text only; a heading carrying markup arrives as one piece instead
const splitWords = (el) => {
	if (el.childElementCount) return null;
	const words = el.textContent.split(SPACE).filter(Boolean);
	if (!words.length) return null;
	const label = document.createElement("span");
	label.style.cssText = HIDDEN;
	label.textContent = words.join(" ");
	const spans = words.map((word) => {
		const span = document.createElement("span");
		span.setAttribute("aria-hidden", "true");
		span.textContent = word;
		return span;
	});
	el.replaceChildren(...spans.flatMap((span, i) => (i ? [" ", span] : [span])), label);
	return spans;
};

const place = (el, motion, at) => {
	el.dataset.piece = motion;
	el.style.setProperty("--reveal-at", `${Math.round(at)}ms`);
};

const buildBlock = (block) => {
	const style = getComputedStyle(block);
	const step = readMs(style, "--reveal-step", DEFAULTS.step);
	const word = readMs(style, "--reveal-word", DEFAULTS.word);
	const span = readMs(style, "--reveal-word-span", DEFAULTS.span);

	let t = 0;

	const visit = (el, fallback) => {
		// another reveal inside this one keeps its own trigger and timing
		if (el !== block && el.hasAttribute("data-reveal")) return;
		const role = roleOf(el, fallback);
		if (role === "none") return;
		if (role === "group") {
			[...el.children].forEach((child) => visit(child));
			return;
		}
		if (role === "words") {
			const words = splitWords(el);
			if (words) {
				const gap = words.length > 1 ? Math.min(word, span / (words.length - 1)) : 0;
				words.forEach((w, i) => place(w, "rise", t + i * gap));
				t += (words.length - 1) * gap + step;
				return;
			}
		}
		place(el, role === "action" ? "rise" : "fade", t);
		t += step;
	};

	const own = block.dataset.revealPart === "group" ? undefined : block.dataset.revealPart;
	if (!block.childElementCount) visit(block, own);
	else [...block.children].forEach((child) => visit(child, own));
	block.setAttribute("data-reveal-ready", "");
};

// ─── release: a queue so blocks arriving together still take turns ─────────

const triggers = new Map(); // trigger element -> reveals it releases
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
		const wait = reduceMotion.matches ? 0 : lastReveal + QUEUE_GAP - performance.now();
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
	const px = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--reveal-offset"));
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

// at the foot of the page nothing more will cross the line: release the rest
const pageEnd = document.createElement("div");
pageEnd.setAttribute("aria-hidden", "true");
document.body.append(pageEnd);
new IntersectionObserver(([entry]) => {
	if (!entry.isIntersecting) return;
	revealTriggers([...triggers.keys()].filter((t) => t.getBoundingClientRect().top < innerHeight));
}).observe(pageEnd);

// anything already scrolled past on load is simply there
const skipPassed = () => {
	triggers.forEach((els, trigger) => {
		if (trigger.getBoundingClientRect().bottom > 0) return;
		release(trigger);
		els.forEach((el) => el.removeAttribute("data-reveal"));
	});
};

// ─── wiring ─────────────────────────────────────────────────────────────────

// header blocks are built too, but nav.js releases them when a panel opens
document.querySelectorAll('[data-reveal="block"]').forEach(buildBlock);

document.querySelectorAll("[data-reveal]:not(header *)").forEach((el) => {
	const selector = el.dataset.revealTrigger;
	const trigger = (selector && (el.closest(selector) || document.querySelector(selector))) || el;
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
