// Below-the-fold welcome art: a looping typewriter terminal, and a one-shot
// IntersectionObserver that starts the CSS animations only while on screen.
const SCRIPT = [
	["you", "Which sites dominate Hacker News today? Chart it as an app."],
	["cmd", "python3 hn.py"],
	["err", "ModuleNotFoundError: No module named 'requests'"],
	["note", "missing package, installing it myself"],
	["cmd", "pip install --user requests"],
	["out", "Successfully installed requests"],
	["cmd", "python3 hn.py"],
	["out", "github.com 9 · arxiv.org 6 · nytimes.com 4 · youtu.be 3"],
	["cmd", "cat > ~/apps/hn-domains/index.html"],
	["ok", "\u2713 Saved the app: open it from Apps"],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startWelcomeDemo(root) {
	const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const term = root.querySelector("#demo-term");
	let alive = true;
	const line = (cls) => {
		const d = document.createElement("div");
		d.className = cls;
		term.appendChild(d);
		return d;
	};
	async function loop() {
		while (alive) {
			term.textContent = "";
			for (const [cls, text] of SCRIPT) {
				const el = line(cls);
				if (reduced) {
					el.textContent = text;
					continue;
				}
				const typed = cls === "you" || cls === "cmd";
				if (typed) {
					const cur = document.createElement("span");
					cur.className = "cur";
					el.append(cur);
					for (const ch of text) {
						cur.before(ch);
						await sleep(28 + Math.random() * 30);
						if (!alive) return;
					}
					cur.remove();
					await sleep(350);
				} else {
					el.textContent = text;
					await sleep(450);
				}
				if (!alive) return;
			}
			if (reduced) return;
			await sleep(3200);
		}
	}
	const io = new IntersectionObserver(
		(entries) => {
			for (const e of entries) e.target.classList.toggle("in", e.isIntersecting);
		},
		{ threshold: 0.25 },
	);
	for (const el of root.querySelectorAll(".fx")) io.observe(el);
	loop();
	return () => {
		alive = false;
		io.disconnect();
	};
}
