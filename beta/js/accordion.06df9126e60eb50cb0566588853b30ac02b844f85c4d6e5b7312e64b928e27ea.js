// accordion.js - accordion.html rows: the h3's button shows and hides the
// copy after it. Shut copy is hidden="until-found", so find-in-page opens it.

document.querySelectorAll(".accordion_summary").forEach((btn) => {
	const copy = document.getElementById(btn.getAttribute("aria-controls"));
	if (!copy) return;

	const set = (open) => {
		btn.setAttribute("aria-expanded", String(open));
		if (open) copy.removeAttribute("hidden");
		else copy.setAttribute("hidden", "until-found");
	};

	set(false);
	btn.closest(".accordion")?.classList.add("is-ready");
	btn.addEventListener("click", () => set(btn.getAttribute("aria-expanded") !== "true"));
	copy.addEventListener("beforematch", () => set(true));
});
