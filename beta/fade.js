const observer = new IntersectionObserver((entries) => {
	entries.forEach((entry) => {
		entry.target.classList.toggle("fade-in", entry.isIntersecting);
	});
});

document.querySelectorAll(".fade").forEach((el) => observer.observe(el));
