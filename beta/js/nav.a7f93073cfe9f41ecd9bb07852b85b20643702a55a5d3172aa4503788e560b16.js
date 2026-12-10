const root = document.documentElement;

// The story is in the page after its toggle, for source order and no-JS.
// Up in the header's overlay it stacks over the page and shares the close.
const storyEl = document.querySelector("#case-story");
if (storyEl) document.querySelector("header .overlay")?.append(storyEl);

// nav.js - the overlay panels (menu, contact, a case's story) and the
// scroll cue. State classes live on <html>.
const PANELS = {
	nav: { cls: "is-nav-open", el: document.querySelector("#site-nav") },
	contact: { cls: "is-contact-open", el: document.querySelector("#site-contact") },
	story: { cls: "is-story-open", el: document.querySelector("#case-story") },
};
const MOBILE = matchMedia("(width <= 48em)");
// what a panel covers: inert while one is up, so focus and screen readers
// stay in the header with the panel and its close control
const BEHIND = document.querySelectorAll(".sheet, .cta");

const anyOpen = () => Object.values(PANELS).some((panel) => root.classList.contains(panel.cls));

const TOGGLES = [...document.querySelectorAll("[data-panel-toggle]")].map((btn) => ({
	btn,
	name: btn.dataset.panelToggle,
	shut: btn.getAttribute("aria-label"),
	open: btn.dataset.labelOpen,
	controls: btn.getAttribute("aria-controls"),
}));

let lastToggle = null;

const ms = (name, fallback) => {
	const raw = getComputedStyle(root).getPropertyValue(name).trim();
	const value = parseFloat(raw);
	if (!Number.isFinite(value)) return fallback;
	return raw.endsWith("ms") ? value : value * 1000;
};

// panel contents are reveal blocks, released on open instead of scroll
const reveal = (panel, open) => {
	const els = panel.el
		? [panel.el, ...panel.el.querySelectorAll("[data-reveal]")].filter((el) =>
				el.hasAttribute("data-reveal")
			)
		: [];
	if (open) {
		els.forEach((el) => {
			window.revealHue?.(el);
			el.classList.add("is-visible");
		});
		return;
	}
	// reset after the panel has faded so they replay next time
	setTimeout(() => {
		if (root.classList.contains(panel.cls)) return;
		els.forEach((el) => el.classList.remove("is-visible"));
	}, ms("--overlay_dur", 320));
};

const sync = () => {
	const up = Object.values(PANELS).find((panel) => root.classList.contains(panel.cls));
	TOGGLES.forEach(({ btn, name, shut, open, controls }) => {
		const on = root.classList.contains(PANELS[name].cls);
		if (!open) {
			btn.setAttribute("aria-expanded", String(on));
			return;
		}
		// the toggle with an open label is the overlay's close control: while
		// any panel is up it names and points at that panel
		btn.setAttribute("aria-label", up ? open : shut);
		btn.setAttribute("aria-expanded", String(!!up));
		btn.setAttribute("aria-controls", up?.el?.id || controls);
	});
	BEHIND.forEach((el) => (el.inert = !!up));
};

const setPanel = (name, open) => {
	// on mobile the menu shows the contact details at its foot
	const shown = !open ? [] : name === "nav" && MOBILE.matches ? [name, "contact"] : [name];
	Object.entries(PANELS).forEach(([key, panel]) => {
		root.classList.toggle(panel.cls, open && key === name);
		reveal(panel, shown.includes(key));
	});
	sync();
	// contact and story take focus: what opened them is now inert or hidden.
	// The menu keeps it on its toggle, which stays as the close control.
	if (open && name !== "nav") {
		PANELS[name].el.scrollTop = 0;
		PANELS[name].el.focus({ preventScroll: true });
	}
};

const close = () => setPanel(null, false);

document.addEventListener("click", (event) => {
	const btn = event.target.closest("[data-panel-toggle]");
	if (btn) {
		const name = btn.dataset.panelToggle;
		lastToggle = btn;
		// while a panel is up, the toggle closes instead of swapping panels
		if (btn.dataset.labelOpen && anyOpen()) close();
		else setPanel(name, !root.classList.contains(PANELS[name].cls));
		return;
	}
	if (event.target.closest("[data-overlay-close]") || event.target.closest(".overlay a")) close();
});

document.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") return;
	const wasOpen = anyOpen();
	close();
	if (wasOpen) lastToggle?.focus({ preventScroll: true });
});

MOBILE.addEventListener("change", close);

// scroll cue: is-scrolled once .intro-sentinel (25px down) leaves the screen
const sentinel = document.querySelector(".intro-sentinel");

if (sentinel) {
	new IntersectionObserver(([entry]) =>
		root.classList.toggle("is-scrolled", !entry.isIntersecting),
	).observe(sentinel);
}

sync();
