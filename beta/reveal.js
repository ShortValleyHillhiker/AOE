// Generic scroll reveal: marks [data-reveal] elements with .is-visible once
// they are 150px inside the viewport. The animation itself lives in CSS,
// keyed by the attribute value (e.g. data-reveal="fade-up").
//
// data-reveal-trigger="<selector>" makes an element wait for another element
// (its closest matching ancestor, otherwise the first match on the page) to
// reach the middle of the screen instead. Use it for fixed or sticky content,
// which the observer otherwise sees as always visible. A sentinel element
// placed in the layout lets CSS decide exactly when that happens.

const triggers = new Map(); // trigger element -> elements it reveals

const onIntersect = (entries, obs) => {
	entries.forEach((entry) => {
		if (!entry.isIntersecting) return;
		triggers.get(entry.target).forEach((el) => el.classList.add("is-visible"));
		obs.unobserve(entry.target);
	});
};

const observer = new IntersectionObserver(onIntersect, { rootMargin: "0px 0px -150px 0px" });
const centerObserver = new IntersectionObserver(onIntersect, { rootMargin: "0px 0px -50% 0px" });

// Elements already scrolled past (e.g. after reloading further down the page)
// are shown as-is: dropping data-reveal removes their hidden state and
// transition, so they don't fade in when scrolling back up.
const skipPassed = () => {
	triggers.forEach((els, trigger) => {
		if (trigger.getBoundingClientRect().bottom > 0) return;
		els.forEach((el) => el.removeAttribute("data-reveal"));
		observer.unobserve(trigger);
		centerObserver.unobserve(trigger);
		triggers.delete(trigger);
	});
};

// Split rise-words text into one span per word. The full text stays on
// aria-label so screen readers read the sentence, not single words.
document.querySelectorAll('[data-reveal="rise-words"]').forEach((el) => {
	if (el.children.length) return;
	const words = el.textContent.trim().split(/\s+/);
	el.setAttribute("aria-label", words.join(" "));
	el.innerHTML = words.map((word) => `<span aria-hidden="true">${word}</span>`).join(" ");
});

// Index children of stagger variants only, so they can use var(--i) for delays.
document
	.querySelectorAll('[data-reveal="stagger"], [data-reveal="rise-stagger"], [data-reveal="rise-words"]')
	.forEach((el) => {
		[...el.children].forEach((child, i) => child.style.setProperty("--i", i));
	});

document.querySelectorAll("[data-reveal]").forEach((el) => {
	const selector = el.dataset.revealTrigger;
	const trigger = (selector && (el.closest(selector) || document.querySelector(selector))) || el;
	if (!triggers.has(trigger)) {
		triggers.set(trigger, []);
		(trigger === el ? observer : centerObserver).observe(trigger);
	}
	triggers.get(trigger).push(el);
});

// The browser restores the scroll position around page load, so check then.
skipPassed();
window.addEventListener("load", skipPassed, { once: true });
window.addEventListener("scroll", skipPassed, { once: true });
