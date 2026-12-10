// media.js - the case flow's moving figures (video.html, vimeo.html) get a
// pause button, and start paused when reduced motion is asked for.
// Vimeo is driven through its postMessage API and reports back its state.

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const VIMEO = "https://player.vimeo.com";

document.querySelectorAll("[data-media]").forEach((fig) => {
	const btn = fig.querySelector(".media-toggle");
	const video = fig.querySelector("video");
	const frame = fig.querySelector("iframe");
	if (!btn || (!video && !frame)) return;

	let playing = false;
	const show = (on) => {
		playing = on;
		btn.textContent = on ? "Pausa" : "Spela";
		btn.setAttribute("aria-label", `${on ? "Pausa" : "Spela"} video`);
	};

	if (video) {
		video.removeAttribute("controls");
		video.addEventListener("play", () => show(true));
		video.addEventListener("pause", () => show(false));
		btn.addEventListener("click", () => (video.paused ? video.play() : video.pause()));
		show(false);
		if (!still) video.play().catch(() => {});
	} else {
		const send = (method, value) =>
			frame.contentWindow?.postMessage(JSON.stringify({ method, value }), VIMEO);
		// the label follows the player's own play/pause events, not our clicks
		show(false);
		addEventListener("message", (event) => {
			if (event.origin !== VIMEO || event.source !== frame.contentWindow) return;
			let data;
			try {
				data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
			} catch {
				return;
			}
			if (data?.event === "ready") {
				send("addEventListener", "play");
				send("addEventListener", "pause");
				// background mode autoplays; stop it when asked to keep still
				if (still) send("pause");
			}
			if (data?.event === "play") show(true);
			if (data?.event === "pause") show(false);
		});
		btn.addEventListener("click", () => send(playing ? "pause" : "play"));
	}
	btn.hidden = false;
});
