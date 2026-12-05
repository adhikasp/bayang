// The page: boot unkernel (Linux in wasm), install kelir into the guest once,
// then run `kelir run --json` inside the VM for every message and stream its
// event log into the chat. Nothing of the agent runs outside the page; the
// only server pieces are static files, the config hand-off and the Wisp proxy.
import { createKernel } from "/sdk/web.mjs";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
const statusEl = $("status");
const bootEl = $("boot");
const bootLogEl = $("bootlog");
const promptEl = $("prompt");
const sendEl = $("send");
const stopEl = $("stop");
const modelEl = $("model");
const resetEl = $("reset");

let kernel = null;
let cfg = null;
let busy = false;
let running = null; // the live Subprocess
let currentCallEls = new Map(); // call id -> element
let booted = false;

const EMPTY = "/home/user";
const GEN_KEY = "unkernel-kelir.disk";
function diskGen() {
	return Number(localStorage.getItem(GEN_KEY) || "1") || 1;
}
const MARK = "/home/user/.kelir-ready";
const CONFIG_TOML = `# kelir inside unkernel: one provider, free OpenRouter models.
provider = "openrouter"
`;

function bootLog(line, isErr = false) {
	const d = document.createElement("div");
	if (isErr) d.className = "err";
	d.textContent = line;
	bootLogEl.appendChild(d);
	bootLogEl.scrollTop = bootLogEl.scrollHeight;
}

let statusState = { text: "", short: "", cls: "" };
function paintStatus() {
	const narrow = window.matchMedia("(max-width: 640px)").matches;
	statusEl.textContent = (narrow && statusState.short) || statusState.text;
	statusEl.title = statusState.text;
}
function setStatus(text, cls = "", short = "") {
	statusState = { text, short, cls };
	statusEl.className = cls;
	paintStatus();
}
window.addEventListener("resize", paintStatus);

function atBottom() {
	const m = $("main");
	return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}

// Mobile browsers: dvh alone still lets the composer drift above the on-screen
// keyboard on iOS, so track the visual viewport directly.
function syncViewport() {
	const vv = window.visualViewport;
	const h = vv ? vv.height : window.innerHeight;
	if (!h) return;
	document.documentElement.style.setProperty("--app-h", h + "px");
	// iOS scrolls the layout viewport to reveal a focused field; undo it so the
	// header and composer stay pinned to the visible area.
	if (vv && vv.offsetTop > 0) window.scrollTo(0, 0);
}
if (window.visualViewport) {
	window.visualViewport.addEventListener("resize", syncViewport);
	window.visualViewport.addEventListener("scroll", syncViewport);
}
window.addEventListener("resize", syncViewport);
window.addEventListener("orientationchange", () => setTimeout(syncViewport, 120));
syncViewport();
function scrollDown(force = false) {
	const m = $("main");
	if (force || atBottom()) m.scrollTop = m.scrollHeight;
}

// ---- markdown ------------------------------------------------------------
// Small, safe subset rendered for the agent: fenced code (with a copy button
// and a language label), headings, bullet/numbered lists, blockquotes, rules,
// tables, bold/italic/strikethrough, inline code and http(s) links. HTML is
// escaped first, so nothing the model prints can become markup.
function esc(s) {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inline(s) {
	// s is already escaped; protect code spans while the other rules run.
	const codes = [];
	s = s.replace(/`([^`]+)`/g, (_, c) => {
		codes.push(c);
		return `\u0000${codes.length - 1}\u0000`;
	});
	s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
	s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
	return s;
}

function codeBlock(body, lang) {
	const label = lang ? `<span>${esc(lang)}</span>` : "<span></span>";
	return `<div class="code"><div class="code-head">${label}<button class="copy" type="button" data-code="${esc(body)}">copy</button></div><pre>${esc(body)}</pre></div>`;
}

function renderMarkdown(text) {
	text = String(text || "").replace(/\r\n/g, "\n");
	const out = [];
	const fences = text.split(/^```/m);
	for (let i = 0; i < fences.length; i++) {
		if (i % 2 === 1) {
			// opening fence: first line may be a language tag
			const nl = fences[i].indexOf("\n");
			const tag = (nl >= 0 ? fences[i].slice(0, nl) : fences[i]).trim();
			const body = nl >= 0 ? fences[i].slice(nl + 1) : "";
			out.push(codeBlock(body.replace(/\n$/, ""), tag));
			continue;
		}
		out.push(renderProse(fences[i]));
	}
	return out.join("");
}

function renderProse(src) {
	const lines = src.split("\n");
	const html = [];
	let list = null; // { tag, items: [] }
	let para = [];
	let quote = [];
	const flushPara = () => {
		if (para.length) {
			html.push(`<p>${para.map(inline).join("<br>")}</p>`);
			para = [];
		}
	};
	const flushQuote = () => {
		if (quote.length) {
			html.push(`<blockquote>${quote.map(inline).join("<br>")}</blockquote>`);
			quote = [];
		}
	};
	const flushList = () => {
		if (list) {
			html.push(`<${list.tag}>${list.items.map((it) => `<li>${inline(it)}</li>`).join("")}</${list.tag}>`);
			list = null;
		}
	};
	const flushAll = () => { flushPara(); flushQuote(); flushList(); };

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\s+$/, "");
		if (!line.trim()) {
			flushAll();
			continue;
		}
		let m;
		if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
			flushAll();
			const n = m[1].length;
			html.push(`<h${n}>${inline(m[2])}</h${n}>`);
			continue;
		}
		if (/^\s{0,3}([-*_])\1{2,}\s*$/.test(line)) {
			flushAll();
			html.push("<hr>");
			continue;
		}
		if ((m = line.match(/^\s{0,3}>\s?(.*)$/))) {
			flushPara(); flushList();
			quote.push(m[1]);
			continue;
		}
		flushQuote();
		if ((m = line.match(/^\s*([-*+])\s+(.*)$/)) || (m = line.match(/^\s*(\d{1,3})[.)]\s+(.*)$/))) {
			flushPara();
			const ordered = /^\d/.test(m[1]);
			const tag = ordered ? "ol" : "ul";
			if (!list || list.tag !== tag) {
				flushList();
				list = { tag, items: [] };
			}
			list.items.push(m[2]);
			continue;
		}
		// table: a pipe row directly above a separator row
		if (line.includes("|") && /^\s*\|?[\s:|-]{3,}\|?\s*$/.test(lines[i + 1] || "")) {
			flushAll();
			const cells = (l) => l.replace(/^\s*\||\|\s*$/g, "").split("|").map((c) => c.trim());
			const head = cells(line);
			const rows = [];
			let j = i + 2;
			while (j < lines.length && lines[j].includes("|") && lines[j].trim()) {
				rows.push(cells(lines[j]));
				j++;
			}
			html.push(
				`<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
					.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
					.join("")}</tbody></table></div>`,
			);
			i = j - 1;
			continue;
		}
		flushList();
		para.push(line);
	}
	flushAll();
	return html.join("");
}

// ---- chat rendering ------------------------------------------------------
let turnFlow = null; // the per-turn container that keeps text and calls in order

function clearEmpty() {
	const e = $("empty");
	if (e) e.remove();
}

function flow() {
	if (!turnFlow) {
		turnFlow = document.createElement("div");
		turnFlow.className = "flow";
		logEl.appendChild(turnFlow);
	}
	return turnFlow;
}

function addMessage(role, text, opts = {}) {
	clearEmpty();
	const wrap = document.createElement("div");
	wrap.className = `msg ${role}`;
	const body = document.createElement("div");
	body.className = "body";
	if (role === "agent") {
		body.innerHTML = renderMarkdown(text);
		body._raw = String(text);
	} else {
		body.textContent = text;
	}
	// Only the first agent bubble of a turn carries the speaker label.
	if (!opts.unlabeled) {
		const who = document.createElement("div");
		who.className = "who";
		who.textContent = role === "user" ? "you" : "kelir";
		wrap.appendChild(who);
	}
	wrap.appendChild(body);
	// the user's own message sits outside the turn flow; the agent's text goes in it
	if (role === "user") logEl.appendChild(wrap);
	else flow().appendChild(wrap);
	scrollDown(role === "user");
	return body;
}

function callTitle(info) {
	const input = info?.input || {};
	const name = info?.name || "bash";
	const human = input.description || (name === "bash" ? "" : input.path || "");
	if (human) return human;
	if (name === "bash") {
		const cmd = String(input.command || "").split("\n")[0].trim();
		return cmd ? cmd.slice(0, 120) : "bash";
	}
	return name;
}

function addCall(info) {
	clearEmpty();
	const el = document.createElement("div");
	el.className = "call running";
	const head = document.createElement("button");
	head.type = "button";
	head.className = "head";
	const chev = document.createElement("span");
	chev.className = "chev";
	chev.textContent = "▶";
	const title = document.createElement("span");
	title.className = "title";
	title.textContent = callTitle(info);
	const state = document.createElement("span");
	state.className = "state";
	setCallState(state, "running");
	head.append(chev, title, state);
	head.addEventListener("click", () => el.classList.toggle("open"));
	const out = document.createElement("div");
	out.className = "out";
	const cmd = document.createElement("pre");
	cmd.className = "cmd";
	cmd.textContent = info?.input?.command ? String(info.input.command) : "";
	const output = document.createElement("pre");
	output.className = "output";
	out.append(cmd, output);
	el.append(head, out);
	el._name = info?.name || "bash";
	el._title = title;
	el._state = state;
	el._output = output;
	flow().appendChild(el);
	scrollDown();
	return el;
}

function setCallState(stateEl, kind, extra) {
	stateEl.textContent = kind === "running" ? "running" : kind === "failed" ? `exit ${extra}` : (extra ?? "ok");
}

function updateCall(el, info) {
	if (!el || !info) return;
	const t = callTitle(info);
	if (t) el._title.textContent = t;
	const cmd = info.input?.command ? String(info.input.command) : "";
	if (cmd) el.querySelector("pre.cmd").textContent = cmd;
}

function settleCall(el, ev) {
	if (!el) return;
	el.classList.remove("running");
	const failed = ev.exit_code !== undefined && ev.exit_code !== 0;
	if (failed) el.classList.add("failed");
	setCallState(el._state, failed ? "failed" : "ok", failed ? ev.exit_code : "ok");
	const result = String(ev.result ?? "");
	const shown = result.length > 8000 ? result.slice(0, 8000) + "\n… (truncated)" : result;
	el._output.textContent = shown;
	scrollDown();
}

function addNote(text, cls = "") {
	clearEmpty();
	const el = document.createElement("div");
	el.className = "turn-note " + cls;
	el.textContent = text;
	flow().appendChild(el);
	scrollDown();
	return el;
}

// copy buttons, one delegated listener
document.addEventListener("click", (e) => {
	const b = e.target.closest?.(".code-head .copy");
	if (!b) return;
	e.preventDefault();
	const code = b.getAttribute("data-code") || "";
	navigator.clipboard?.writeText(code).then(
		() => { b.textContent = "copied"; setTimeout(() => (b.textContent = "copy"), 1200); },
		() => { b.textContent = "copy failed"; },
	);
});

// ---- guest helpers -------------------------------------------------------
async function sh(cmd, opts = {}) {
	const argv = ["-lc", cmd];
	const res = await kernel.exec("sh", argv, { timeout: 300000, ...opts });
	const out = (res.stdout || "") + (res.stderr ? "\n" + res.stderr : "");
	return { out: out.trim(), code: res.exitCode };
}

async function exists(path) {
	const r = await sh(`test -f ${path} && echo yes || echo no`);
	return r.out.includes("yes");
}

async function setupGuest() {
	const ready = await exists(MARK);
	if (ready) {
		bootLog("guest already provisioned (kelir installed)");
		return;
	}
	bootLog("installing bash, git, curl into the guest…");
	const apk = await sh("sudo apk add --no-cache bash git curl 2>&1 | tail -2");
	bootLog(apk.out.split("\n").slice(-1)[0] || "apk done");
	bootLog("copying the kelir binary into ~/.local/bin…");
	const cp = await sh("mkdir -p ~/.local/bin ~/.config/kelir && cp /opt/kelir/kelir ~/.local/bin/kelir && chmod +x ~/.local/bin/kelir && echo copied");
	if (!cp.out.includes("copied")) throw new Error("could not install kelir: " + cp.out);
	await sh(`cat > ~/.config/kelir/config.toml <<'EOF'\n${CONFIG_TOML}EOF`);
	const ver = await sh("kelir --version");
	bootLog("kelir ready: " + ver.out);
	await sh(`touch ${MARK}`);
}

// ---- one turn ------------------------------------------------------------
async function runTurn(text) {
	if (busy) return;
	busy = true;
	sendEl.disabled = true;
	promptEl.disabled = true;
	stopEl.classList.remove("hidden");
	clearEmpty();
	addMessage("user", text);
	turnFlow = null; // a fresh ordered container for this turn's agent output
	setStatus("thinking…", "");
	currentCallEls = new Map();

	const model = modelEl.value || cfg.defaultModel;
	let agentBody = null; // the text element of the current step
	let spokeInTurn = false; // the turn's first agent bubble carries the label
	let failed = false;

	const env = {
		OPENROUTER_API_KEY: cfg.key,
		HOME: EMPTY,
	};

	try {
		const proc = await kernel.spawn(
			"kelir",
			["run", "--json", "--name", "browser", "--provider", "openrouter", "--model", model, text],
			{ pty: false, env, cwd: EMPTY, timeout: 60000 },
		);
		running = proc;

		const decoder = new TextDecoder();
		let buf = "";
		const handleLine = (line) => {
			line = line.trim();
			if (!line) return;
			let ev;
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			switch (ev.type) {
				case "session_started":
					setStatus(`session ${String(ev.id).slice(-6)} · ${ev.model}`, "ok", `session ${String(ev.id).slice(-6)}`);
					break;
				case "assistant": {
					// One bubble per step, in order: earlier steps' text stays above
					// the tool calls they produced, then the next step writes below them.
					if (ev.text) {
						agentBody = addMessage("agent", ev.text, { unlabeled: spokeInTurn });
						spokeInTurn = true;
					} else {
						agentBody = null;
					}
					for (const tc of ev.tool_calls || []) {
						const input = tc.args || (() => {
							try { return JSON.parse(tc.function?.arguments || "{}"); } catch { return {}; }
						})();
						const el = addCall({ name: tc.name || tc.function?.name, input });
						currentCallEls.set(tc.id, el);
					}
					break;
				}
				case "call_started": {
					if (ev.kind !== "tool" && ev.kind !== "mcp") break;
					const existing = currentCallEls.get(ev.id);
					if (existing) {
						updateCall(existing, ev.info);
						break;
					}
					const el = addCall(ev.info || {});
					currentCallEls.set(ev.id, el);
					break;
				}
				case "call_settled": {
					if (ev.kind && ev.kind !== "tool" && ev.kind !== "mcp") break;
					settleCall(currentCallEls.get(ev.id), ev);
					break;
				}
				case "error":
					addNote(`error: ${ev.message}${ev.status ? ` (${ev.status})` : ""}`, "err");
					failed = true;
					break;
				case "turn_ended": {
					const final = ev.final_text || "";
					// `final_text` repeats the last step's text, which is already its own bubble.
					if (final && (agentBody?._raw || "").trim() !== final.trim()) {
						addMessage("agent", final, { unlabeled: spokeInTurn });
						spokeInTurn = true;
					}
					if (ev.outcome !== "done") {
						addNote(`turn ${ev.outcome}${ev.reason ? ` (${ev.reason})` : ""}`, ev.outcome === "paused" ? "" : "err");
					}
					break;
				}
				case "result": {
					if (ev.error) addNote("kelir: " + ev.error, "err");
					break;
				}
				default:
					break;
			}
		};

		const pump = async (stream) => {
			const reader = stream.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				let i;
				while ((i = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					handleLine(line);
				}
			}
			if (buf.trim()) handleLine(buf);
		};

		proc.stderr.pipeTo(new WritableStream({ write(b) {
			const s = decoder.decode(b, { stream: true });
			if (s.trim()) addNote(s.trim().slice(0, 500), "err");
		} })).catch(() => {});
		await pump(proc.stdout).catch(() => {});
		await proc.ended.catch(() => {});
	} catch (err) {
		failed = true;
		addNote("run failed: " + (err && err.message ? err.message : String(err)), "err");
	} finally {
		// The guest's writes are in its page cache: make the data disk durable
		// before the next turn (or a reload) can lose them.
		try {
			await kernel.sync({ timeout: 15000 });
		} catch {}
		running = null;
		busy = false;
		sendEl.disabled = false;
		promptEl.disabled = false;
		stopEl.classList.add("hidden");
		setStatus(failed ? "last turn failed" : "ready", failed ? "err" : "ok");
		if (!window.matchMedia("(pointer: coarse)").matches) promptEl.focus();
	}
}

// ---- send / stop ---------------------------------------------------------
function submit() {
	const text = promptEl.value.trim();
	if (!text || busy || !kernel) return;
	promptEl.value = "";
	promptEl.style.height = "auto";
	runTurn(text);
}

sendEl.addEventListener("click", submit);
promptEl.addEventListener("keydown", (e) => {
	if (e.key === "Enter" && !e.shiftKey) {
		e.preventDefault();
		submit();
	}
});
promptEl.addEventListener("input", () => {
	promptEl.style.height = "auto";
	promptEl.style.height = Math.min(promptEl.scrollHeight, window.innerHeight * 0.32) + "px";
});
// Keep the newest messages in view when the keyboard opens over a long log.
promptEl.addEventListener("focus", () => setTimeout(() => scrollDown(true), 260));
stopEl.addEventListener("click", () => {
	if (running) {
		addNote("stopping…");
		try {
			running.kill("SIGINT");
		} catch {}
	}
});
modelEl.addEventListener("change", () => {
	// model applies to the next turn; a session keeps its log
	addNote(`model → ${modelEl.value}`);
});

resetEl.addEventListener("click", async () => {
	if (!confirm("Wipe the guest disk (installed kelir, packages, sessions) and boot clean?")) return;
	// A new disk name is a new disk: the old one is left for the browser to collect.
	localStorage.setItem(GEN_KEY, String(diskGen() + 1));
	try {
		await kernel?.stop?.();
	} catch {}
	location.reload();
});

// ---- boot ----------------------------------------------------------------
async function main() {
	bootLog("fetching config…");
	let cfgRes;
	try {
		cfgRes = await fetch("/api/config").then((r) => r.json());
	} catch (e) {
		bootLog("config fetch failed: " + e.message, true);
		setStatus("config error", "err");
		return;
	}
	if (cfgRes.error) {
		bootLog(cfgRes.error, true);
		setStatus("no API key", "err");
		return;
	}
	cfg = cfgRes;
	modelEl.innerHTML = "";
	for (const m of cfg.models) {
		const o = document.createElement("option");
		o.value = m.id;
		o.textContent = m.name;
		modelEl.appendChild(o);
	}
	if (!cfg.models.length) {
		const o = document.createElement("option");
		o.value = cfg.defaultModel;
		o.textContent = cfg.defaultModel;
		modelEl.appendChild(o);
	}
	modelEl.value = cfg.defaultModel;

	bootLog("booting Linux (unkernel)…");
	const t0 = performance.now();
	const wispUrl = new URL("/wisp/", location.href).href.replace(/^http/, "ws");
	let kelirBytes;
	try {
		kelirBytes = new Uint8Array(await (await fetch("/assets/kelir")).arrayBuffer());
		bootLog(`kelir binary: ${(kelirBytes.length / 1e6).toFixed(1)} MB`);
	} catch (e) {
		bootLog("kelir download failed: " + e.message, true);
		setStatus("asset error", "err");
		return;
	}
	try {
		kernel = await createKernel({
			distro: "/assets/alpine.erofs",
			net: { kind: "net", backend: { kind: "wisp", servers: wispUrl } },
			disks: [{ kind: "data", template: "bundled", backend: "opfs", name: `kwdata-g${diskGen()}` }],
			worker: true,
			memoryMiB: 2048,
			mounts: { "/opt/kelir": { kelir: kelirBytes } },
			log: (m) => {
				const s = String(m);
				if (/error|fail/i.test(s)) bootLog(s, true);
			},
		});
	} catch (e) {
		bootLog("boot failed: " + (e && e.message ? e.message : e), true);
		setStatus("boot failed", "err");
		return;
	}
	bootLog(`kernel up in ${Math.round(performance.now() - t0)} ms`);

	bootLog("checking the guest…");
	try {
		await setupGuest();
	} catch (e) {
		bootLog("setup failed: " + (e && e.message ? e.message : e), true);
		setStatus("setup failed", "err");
		return;
	}

	booted = true;
	bootEl.classList.add("hidden");
	promptEl.disabled = false;
	sendEl.disabled = false;
	setStatus("ready", "ok");
	// Don't pop the on-screen keyboard on touch devices; the user taps the box.
	if (window.matchMedia("(hover: hover)").matches) promptEl.focus();
	window.__kelir = { kernel, runTurn, get busy() { return busy; } };
}

main();
