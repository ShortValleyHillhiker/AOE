const observer = new IntersectionObserver((entries) => {
	let i = 0;
	entries.forEach((entry) => {
		if (entry.isIntersecting) entry.target.style.setProperty("--i", i++);
		entry.target.classList.toggle("fade-in", entry.isIntersecting);
	});
});

document.querySelectorAll(".fade").forEach((el) => observer.observe(el));
