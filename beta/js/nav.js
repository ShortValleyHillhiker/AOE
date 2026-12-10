const root = document.documentElement;

// state classes live on <html> so CSS can reach every layer from the top
const PANELS = {
	nav: { cls: "is-nav-open", el: document.querySelector("#site-nav") },
	contact: { cls: "is-contact-open", el: document.querySelector("#site-contact") },
};
const MOBILE = matchMedia("(width <= 48em)");

const anyOpen = () => Object.values(PANELS).some((panel) => root.classList.contains(panel.cls));

// captured once so the closed-state label survives the swaps
const TOGGLES = [...document.querySelectorAll("[data-panel-toggle]")].map((btn) => ({
	btn,
	name: btn.dataset.panelToggle,
	shut: btn.getAttribute("aria-label"),
	open: btn.dataset.labelOpen,
}));

let lastToggle = null;

const ms = (name, fallback) => {
	const raw = getComputedStyle(root).getPropertyValue(name).trim();
	const value = parseFloat(raw);
	if (!Number.isFinite(value)) return fallback;
	return raw.endsWith("ms") ? value : value * 1000;
};

// a panel's contents are reveal blocks like any other, released on open
// rather than on scroll - reveal.js has already built their timelines
const reveal = (panel, open) => {
	// the attribute may sit on the panel itself or on something inside it
	const els = panel.el
		? [panel.el, ...panel.el.querySelectorAll("[data-reveal]")].filter((el) =>
				el.hasAttribute("data-reveal")
			)
		: [];
	if (open) {
		els.forEach((el) => el.classList.add("is-visible"));
		return;
	}
	// hold them until the panel itself has faded, then reset so they replay
	setTimeout(() => {
		if (root.classList.contains(panel.cls)) return;
		els.forEach((el) => el.classList.remove("is-visible"));
	}, ms("--overlay_dur", 320));
};

const sync = () => {
	const overlayUp = anyOpen();
	TOGGLES.forEach(({ btn, name, shut, open }) => {
		const on = root.classList.contains(PANELS[name].cls);
		btn.setAttribute("aria-expanded", String(on));
		// the toggle carrying an open label is the overlay's close control, so
		// it answers to whatever is up rather than only to its own panel
		if (open) btn.setAttribute("aria-label", overlayUp ? open : shut);
	});
};

// one panel at a time: opening one closes the other
const setPanel = (name, open) => {
	// on mobile the menu shows the contact details at its foot as well
	const shown = !open ? [] : name === "nav" && MOBILE.matches ? [name, "contact"] : [name];
	Object.entries(PANELS).forEach(([key, panel]) => {
		root.classList.toggle(panel.cls, open && key === name);
		reveal(panel, shown.includes(key));
	});
	sync();
};

const close = () => setPanel(null, false);

document.addEventListener("click", (event) => {
	const btn = event.target.closest("[data-panel-toggle]");
	if (btn) {
		const name = btn.dataset.panelToggle;
		lastToggle = btn;
		// while a panel is up, the close control shuts the overlay instead of
		// swapping one panel for another - it is a cross, so it should close
		if (btn.dataset.labelOpen && anyOpen()) close();
		else setPanel(name, !root.classList.contains(PANELS[name].cls));
		return;
	}
	if (event.target.closest("[data-overlay-close]") || event.target.closest(".overlay a")) close();
});

// escape closes and hands focus back to the control that opened it
document.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") return;
	const wasOpen = anyOpen();
	close();
	if (wasOpen) lastToggle?.focus();
});

// the nav returns to the header row on desktop, so drop the panel state with it
MOBILE.addEventListener("change", close);


// ─── the scroll cue ───────────────────────────────────────────────────────
// The cue has done its job the moment the page moves, and that comes down to a
// class on <html> - the motion is CSS, and all that is wanted from here is
// when. .intro-sentinel is a line 25px down the page, so the whole test is
// whether it can still be seen.
//
// Watched rather than listened for, the way every other position on this site
// is: a scroll handler would be running on the thread already carrying the
// canvas, and the question is not really about the scroll position anyway - it
// is "is this on screen", which is the one question an observer answers for
// free.
const sentinel = document.querySelector(".intro-sentinel");

if (sentinel) {
	new IntersectionObserver(([entry]) =>
		root.classList.toggle("is-scrolled", !entry.isIntersecting),
	).observe(sentinel);
}

sync();
