// Below-the-fold welcome art: a looping mini bayang chat (the same message and
// tool-call styles as the real one), and an IntersectionObserver that starts the
// CSS animations only while on screen.
const PROMPT = "Which sites dominate Hacker News today? Chart it as an app.";
const STEPS = [
	{ call: "python3 hn.py", fail: "ModuleNotFoundError: No module named 'requests'" },
	{ call: "pip install --user requests" },
	{ call: "python3 hn.py" },
	{ call: "write ~/apps/hn-domains/index.html" },
	{ say: "Saved the app. Open it from Apps." },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ICON = (name, cls) => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export function startWelcomeDemo(root) {
	const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const log = root.querySelector("#demo-chat");
	const input = root.querySelector("#demo-input");
	const placeholder = input.textContent;
	let alive = true;

	const add = (html, cls) => {
		const d = document.createElement("div");
		d.className = cls;
		d.innerHTML = html;
		log.appendChild(d);
		return d;
	};
	const user = () => add(`<div class="body"></div>`, "msg user");
	const agent = (text) => add(`<div class="who">bayang</div><div class="body"><p></p></div>`, "msg agent");
	const call = (title) => {
		const el = add(
			`<div class="head"><span class="ico">${ICON("check", "ok")}${ICON("x", "bad")}</span><span class="title"></span><span class="state"></span></div>` +
				`<div class="out-wrap"><div class="out"><div class="out-in"><pre class="output"></pre></div></div></div>`,
			"call running flow-call",
		);
		el.querySelector(".title").textContent = title;
		el.querySelector(".state").textContent = "running";
		return el;
	};

	async function loop() {
		while (alive) {
			log.textContent = "";
			input.className = "cm-input typing";
			input.textContent = "";
			if (reduced) input.textContent = PROMPT;
			else {
				for (const ch of PROMPT) {
					input.textContent += ch;
					await sleep(26 + Math.random() * 28);
					if (!alive) return;
				}
				await sleep(350);
			}
			input.className = "cm-input";
			input.textContent = placeholder;
			user().querySelector(".body").textContent = PROMPT;
			for (const step of STEPS) {
				if (!alive) return;
				if (step.say !== undefined) {
					agent().querySelector("p").textContent = step.say;
					await sleep(reduced ? 0 : 500);
					continue;
				}
				const el = call(step.call);
				if (!reduced) await sleep(900);
				el.classList.remove("running");
				if (step.fail) {
					el.classList.add("failed", "open");
					el.querySelector("pre.output").textContent = step.fail;
					el.querySelector(".state").textContent = "exit 1";
				} else el.querySelector(".state").textContent = "ok";
				if (!reduced) await sleep(step.fail ? 1500 : 450);
			}
			if (reduced) return;
			await sleep(4200);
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
