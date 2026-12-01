const observer = new IntersectionObserver((entries) => {
	let i = 0;
	entries.forEach((entry) => {
		if (entry.isIntersecting) entry.target.style.setProperty("--i", i++);
		entry.target.classList.toggle("fade-in", entry.isIntersecting);
	});
}, { rootMargin: "0px 0px -150px 0px" });

document.querySelectorAll(".fade").forEach((el) => observer.observe(el));
