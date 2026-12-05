// The page: boot unkernel (Linux in wasm) from our baked image (bash, git, curl
// and kelir are already in it), then run `kelir run --json` inside the VM for
// every message and stream its event log into the chat. Nothing of the agent
// runs outside the page, and there is no server: this is all static files. The
// OpenRouter key and the network choice live in the browser (settings dialog).
import { createKernel, NetStack } from "./vm/web.mjs";
import { fetchBackend } from "./net-fetch.mjs";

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
let cfg = null; // { key, net, wisp, defaultModel, models }
let busy = false;
let running = null; // the live Subprocess
let currentCallEls = new Map(); // call id -> element
let booted = false;

const EMPTY = "/home/user";
// One-time carry-over from the pre-rename "unkernel-kelir.*" keys.
for (const k of ["settings", "disk"]) {
	const o = localStorage.getItem(`unkernel-kelir.${k}`);
	if (o !== null && localStorage.getItem(`bayang.${k}`) === null) localStorage.setItem(`bayang.${k}`, o);
}
const GEN_KEY = "bayang.disk";
function diskGen() {
	return Number(localStorage.getItem(GEN_KEY) || "1") || 1;
}
const CONFIG_TOML = `# kelir inside unkernel: one provider, OpenRouter.
provider = "openrouter"
`;

// ---- settings (browser-side only) ----------------------------------------
const SETTINGS_KEY = "bayang.settings";
const DEFAULT_MODEL = "stealth/tinsel-alpha";
// Guest-visible plain-HTTP host -> the https origin the page's fetch() replays it against.
const FETCH_HOSTS = { "openrouter.ai": "https://openrouter.ai" };
const FETCH_BASE_URL = "http://openrouter.ai/api/v1";
// The third network mode: a Wisp server the person runs on the machine they are
// sitting at. Loopback only (Chrome refuses any other private address from a
// public page anyway). Plain ws:// is fine from an https page, because an
// allowed local-network request is exempt from the mixed-content check.
const LOCAL_WISP = "ws://127.0.0.1:5001";
const WISP_CMD = "npx -y @mercuryworkshop/wisp-js@0.5.4 -L NONE";
const LOOPBACK = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\]|0\.0\.0\.0)$/i;
function wispHost(url) {
	try {
		const u = new URL(String(url).trim());
		return u.hostname.replace(/^\[|\]$/g, "");
	} catch {
		return "";
	}
}
const isLocalWisp = (url) => LOOPBACK.test(wispHost(url));

function loadSettings() {
	let s = {};
	try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}"); } catch {}
	return { key: s.key || "", net: s.net === "local" || s.net === "custom" ? s.net : "fetch", wisp: s.wisp || "", model: s.model || "" };
}
function saveSettings(patch) {
	localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...loadSettings(), ...patch }));
}
document.body.dataset.net = loadSettings().net;
function wispUrlFor(s) {
	if (s.net === "local") return LOCAL_WISP;
	if (s.net === "custom") return s.wisp.trim();
	return "";
}

const settingsEl = $("settings");
const netOf = () => settingsEl.querySelector('input[name="net"]:checked')?.value || "fetch";
// The local mode shows its one-line command; the custom mode shows its URL box.
function paintNet() {
	const net = netOf();
	$("set-wisp").disabled = net !== "custom";
	$("wisp-custom").classList.toggle("hidden", net !== "custom");
	$("wisp-help").classList.toggle("hidden", net !== "local");
}
function openSettings({ required = false } = {}) {
	const s = loadSettings();
	$("set-key").value = s.key;
	for (const r of settingsEl.querySelectorAll('input[name="net"]')) r.checked = r.value === s.net;
	$("set-wisp").value = s.wisp;
	paintNet();
	$("set-cancel").classList.toggle("hidden", required);
	resetEl.closest(".field").classList.toggle("hidden", required);
	$("dlg-title").textContent = required ? "Welcome to kelir" : "Settings";
	$("dlg-sub").textContent = required ? "Add an OpenRouter key to start your agent" : "Stored in this browser only";
	$("set-save").textContent = required ? "Start" : "Save & restart";
	settingsEl.dataset.required = required ? "1" : "";
	document.querySelector("#settings .err")?.remove();
	if (!settingsEl.open) settingsEl.showModal();
	setTimeout(() => $("set-key").focus(), 30);
}
for (const r of settingsEl.querySelectorAll('input[name="net"]')) {
	r.addEventListener("change", paintNet);
}
$("settings-btn").addEventListener("click", () => openSettings());
$("set-cancel").addEventListener("click", () => settingsEl.close());
settingsEl.addEventListener("cancel", (e) => { if (settingsEl.dataset.required) e.preventDefault(); });
$("settings-form").addEventListener("submit", (e) => {
	e.preventDefault();
	const key = $("set-key").value.trim();
	const net = netOf();
	const wisp = $("set-wisp").value.trim();
	const problem = !key ? "An OpenRouter API key is required."
		: net === "custom" && !/^wss?:\/\//i.test(wisp) ? "The Wisp URL must start with wss:// (or ws://)."
		: (net === "custom" && location.protocol === "https:" && /^ws:\/\//i.test(wisp) && !isLocalWisp(wisp)) ? "An https page can use a plain ws:// server only on this machine; anywhere else needs wss://."
		: "";
	if (problem) {
		document.querySelector("#settings .err")?.remove();
		const p = document.createElement("p");
		p.className = "err";
		p.textContent = problem;
		$("settings-form").querySelector(".actions").before(p);
		return;
	}
	saveSettings({ key, net, wisp: net === "custom" ? wisp : loadSettings().wisp });
	// The local mode needs a request raised from a click to raise the browser's
	// permission prompt at all: make it now, while this handler still owns the
	// gesture, then reload (the answer belongs to the origin and survives it).
	if (net === "local") askLocalNetwork();
	location.reload();
});

const icon = (name, cls = "") => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

let toastTimer = null;
function toast(msg) {
	const t = $("toast");
	t.textContent = msg;
	t.classList.add("show");
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => t.classList.remove("show"), 1600);
}

function bootLog(line, isErr = false) {
	const d = document.createElement("div");
	if (isErr) { d.className = "err"; bootEl.classList.add("failed"); }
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

function atBottom(slack = 120) {
	const m = $("main");
	return m.scrollHeight - m.scrollTop - m.clientHeight < slack;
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

// A deliberately small highlighter: comments, strings, numbers, keywords and
// shell variables, for the languages an agent actually prints in a terminal.
const KW = {
	sh: "if then else elif fi for while until do done case esac in function return export local readonly echo cd test exit set unset source alias trap shift break continue",
	py: "def class import from as return if elif else for while in not and or is None True False try except finally with lambda yield pass raise global nonlocal async await break continue print",
	js: "const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of null undefined true false this void",
	rs: "fn let mut pub struct enum impl trait use mod match if else for while loop return self Self true false const static ref move async await where as in unsafe",
	c: "int char long short unsigned signed float double void struct enum typedef static const extern return if else for while do switch case break continue sizeof NULL include define",
	go: "func package import var const type struct interface map chan return if else for range switch case break continue go defer select nil true false",
	conf: "true false null yes no on off",
};
const LANG = { sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh", dockerfile: "sh", python: "py", py: "py", javascript: "js", js: "js", mjs: "js", ts: "js", typescript: "js", jsx: "js", tsx: "js", json: "conf", jsonc: "conf", toml: "conf", yaml: "conf", yml: "conf", ini: "conf", rust: "rs", rs: "rs", c: "c", cpp: "c", "c++": "c", h: "c", java: "c", go: "go" };
const kwSets = Object.fromEntries(Object.entries(KW).map(([k, v]) => [k, new Set(v.split(" "))]));
const hlCache = {};
function hlRegex(kind) {
	if (hlCache[kind]) return hlCache[kind];
	const cmt = kind === "sh" || kind === "py" || kind === "conf" ? "(?<![\\w$\\{])#[^\\n]*" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
	const str = `"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\``;
	const vr = kind === "sh" ? "\\$\\{[^}\\n]*\\}|\\$[A-Za-z_]\\w*|\\$[0-9@#?!*$-]" : "(?!)";
	return (hlCache[kind] = new RegExp(`(${cmt})|(${str})|(${vr})|(\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_][\\w-]*)`, "g"));
}
function highlight(code, lang) {
	const kind = LANG[String(lang || "").toLowerCase()];
	if (!kind || code.length > 20000) return esc(code);
	const kws = kwSets[kind];
	const re = hlRegex(kind);
	re.lastIndex = 0;
	let out = "", last = 0, m;
	while ((m = re.exec(code))) {
		out += esc(code.slice(last, m.index));
		const t = m[0];
		const cls = m[1] ? "c" : m[2] ? "s" : m[3] ? "v" : m[4] ? "n" : kws.has(t) ? "k" : "";
		out += cls ? `<span class="tok-${cls}">${esc(t)}</span>` : esc(t);
		last = m.index + t.length;
		if (t.length === 0) re.lastIndex++;
	}
	return out + esc(code.slice(last));
}

function codeBlock(body, lang) {
	const label = `<span>${esc(lang || "text")}</span>`;
	return `<div class="code"><div class="code-head">${label}<button class="copy" type="button" data-code="${esc(body)}">${icon("copy")}<span>Copy</span></button></div><pre>${highlight(body, lang)}</pre></div>`;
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
	el.innerHTML =
		`<button type="button" class="head" aria-expanded="false"><span class="ico">${icon("check", "ok")}${icon("x", "bad")}</span>` +
		`<span class="title"></span><span class="state"></span>${icon("chev", "chev")}</button>` +
		`<div class="out-wrap"><div class="out"><div class="out-in"><pre class="cmd"></pre><pre class="output"></pre></div></div></div>`;
	const head = el.querySelector(".head");
	el._t0 = performance.now();
	el._title = el.querySelector(".title");
	el._state = el.querySelector(".state");
	el._output = el.querySelector("pre.output");
	el._name = info?.name || "bash";
	el._title.textContent = callTitle(info);
	setCallState(el._state, "running");
	el.querySelector("pre.cmd").textContent = info?.input?.command ? String(info.input.command) : "";
	head.addEventListener("click", () => {
		el.classList.toggle("open");
		head.setAttribute("aria-expanded", el.classList.contains("open"));
	});
	flow().appendChild(el);
	syncTyping();
	scrollDown();
	return el;
}

function setCallState(stateEl, kind, extra) {
	stateEl.textContent = kind === "running" ? "running" : (extra ?? "ok");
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
	const secs = (performance.now() - (el._t0 || performance.now())) / 1000;
	const took = secs >= 0.1 ? `${secs < 10 ? secs.toFixed(1) : Math.round(secs)}s` : "";
	setCallState(el._state, failed ? "failed" : "ok", failed ? `exit ${ev.exit_code}` + (took ? ` · ${took}` : "") : took || "ok");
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

// the three dots shown while the agent is working and no call is running
let typingEl = null;
function syncTyping() {
	const want = busy && !logEl.querySelector(".call.running");
	if (!want) {
		typingEl?.remove();
		typingEl = null;
		return;
	}
	if (!typingEl) {
		typingEl = document.createElement("div");
		typingEl.className = "typing";
		typingEl.setAttribute("aria-label", "thinking");
		typingEl.innerHTML = "<i></i><i></i><i></i>";
	}
	flow().appendChild(typingEl);
	scrollDown();
}

// copy buttons, one delegated listener (the chat's code blocks and the
// local-Wisp command card in Settings share it)
function copy(text, btn) {
	const label = btn?.querySelector("span");
	navigator.clipboard?.writeText(text).then(
		() => { if (label) { label.textContent = "Copied"; setTimeout(() => (label.textContent = "Copy"), 1400); } toast("Copied to clipboard"); },
		() => { if (label) { label.textContent = "Failed"; setTimeout(() => (label.textContent = "Copy"), 1400); } toast("Could not copy: select the line"); },
	);
}
document.addEventListener("click", (e) => {
	const b = e.target.closest?.(".copy[data-code]");
	if (!b) return;
	e.preventDefault();
	copy(b.getAttribute("data-code") || "", b);
});

// ---- local Wisp: Chrome's Local Network Access --------------------------
// A page on the public internet may not reach 127.0.0.1 until the person
// allows it (Chrome's "access other apps and services on this device"). The
// prompt is only answerable for a request raised from a user gesture, which a
// Wisp client that connects on its own from a timer never has. So: raise a
// socket inside each click that could plausibly be the yes (saving the mode, and
// the banner's Allow & retry), and check afterwards rather than before. Where
// the page is already trusted (served from the machine itself, the LAN or the
// tailnet), the socket just opens and there is no prompt at all.
const LOCAL_NETWORK_PERMISSION = "local-network-access";
// The URL a click must raise: this mode's own Wisp (the custom one may also be
// loopback, and that is gated exactly the same way).
function localWispUrl() {
	const s = loadSettings();
	return wispUrlFor(s) || LOCAL_WISP;
}
function askLocalNetwork(url = localWispUrl()) {
	try {
		const ws = new WebSocket(url);
		ws.binaryType = "arraybuffer";
		ws.onerror = () => {};
		setTimeout(() => { try { ws.close(); } catch {} }, 4000);
	} catch {}
}
async function localNetworkState() {
	try { return (await navigator.permissions.query({ name: LOCAL_NETWORK_PERMISSION })).state; } catch { return "unavailable"; }
}
// What actually happens to a socket to the local Wisp: a server that is not
// running refuses at once, and a request the browser is holding back for
// permission never settles. That difference is the only honest signal we have.
function wispReachable(ms = 4000, url = localWispUrl()) {
	return new Promise((res) => {
		let done = false;
		let timer;
		const ws = new WebSocket(url);
		ws.binaryType = "arraybuffer";
		const fin = (how) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			ws.onopen = ws.onerror = ws.onclose = null;
			try { ws.close(); } catch {}
			res(how);
		};
		ws.onopen = () => fin("open");
		ws.onerror = () => fin("error");
		ws.onclose = () => fin("error");
		timer = setTimeout(() => fin("held"), ms);
	});
}
// The banner under the header: only for a local Wisp that does not reach.
function showNetBanner(kind, url = localWispUrl()) {
	const el = $("net-banner");
	const cmd = $("net-banner-cmd");
	// The one-line command is only the answer for the standard port; a custom
	// URL is the person's own server and we say nothing about how to run it.
	cmd.classList.toggle("hidden", !(kind === "error" && url.replace(/\/+$/, "") === LOCAL_WISP));
	$("net-banner-text").textContent = kind === "held"
		? "Chrome is holding the connection to the Wisp on your machine until you allow local network access."
		: kind === "denied"
			? "Local network access is blocked for this site. Allow it from the icon beside the address bar, then reload."
			: `Nothing answered on ${url}. Is the Wisp command running there? (Firefox and Safari block this outright.)`;
	$("net-banner-go").classList.toggle("hidden", kind === "denied");
	el.dataset.kind = kind;
	el.classList.remove("hidden");
}
const hideNetBanner = () => $("net-banner").classList.add("hidden");
$("net-banner-x").addEventListener("click", hideNetBanner);
$("net-banner-go").addEventListener("click", async () => {
	// This click is the gesture: the browser only asks about a local-network
	// request raised inside one. Wait long enough for the person to answer.
	const go = $("net-banner-go");
	go.disabled = true;
	go.textContent = "Allow in Chrome…";
	const url = localWispUrl();
	const how = await wispReachable(12000, url);
	go.disabled = false;
	go.textContent = "Allow & retry";
	if (how === "open") { location.reload(); return; }
	showNetBanner(how, url);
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
	// bash, git, curl and kelir are baked into the image; only the per-user
	// config lives on the data disk.
	const ver = await sh("mkdir -p ~/.config/kelir && { [ -f ~/.config/kelir/config.toml ] || cat > ~/.config/kelir/config.toml <<'EOF'\n" + CONFIG_TOML + "EOF\n}; kelir --version");
	if (ver.code !== 0) throw new Error("kelir is not in the image: " + ver.out);
	const kelirVer = ver.out.split("\n").pop().trim();
	bootLog("Agent ready · " + kelirVer);
	try {
		const info = await sh("uname -sr; uname -m; awk '/MemTotal/{printf \"%.0f\", $2/1024}' /proc/meminfo; echo; nproc");
		const [kern, arch, mem, cpus] = info.out.split("\n");
		const chip = (b, t) => `<span><b>${esc(b)}</b> ${esc(t)}</span>`;
		const gb = Number(mem) >= 1000 ? `${(Number(mem) / 1024).toFixed(1).replace(/\.0$/, "")} GB` : `${mem} MB`;
		$("specs").innerHTML = [
			chip("kelir", kelirVer.replace(/^kelir\s*/, "")), chip(kern.split(" ")[0], kern.split(" ")[1] || ""),
			chip(arch, "wasm"), chip(gb, "RAM"), chip(cpus, Number(cpus) === 1 ? "CPU" : "CPUs"),
		].join("");
	} catch {}
}

// ---- one turn ------------------------------------------------------------
async function runTurn(text) {
	if (busy) return;
	busy = true;
	sendEl.disabled = true;
	promptEl.disabled = true;
	stopEl.classList.remove("hidden");
	document.body.classList.add("busy");
	clearEmpty();
	addMessage("user", text);
	turnFlow = null; // a fresh ordered container for this turn's agent output
	setStatus("thinking…", "");
	currentCallEls = new Map();
	syncTyping();

	const model = modelEl.value || cfg.defaultModel;
	saveSettings({ model });
	let agentBody = null; // the text element of the current step
	let spokeInTurn = false; // the turn's first agent bubble carries the label
	let failed = false;

	const env = {
		OPENROUTER_API_KEY: cfg.key,
		HOME: EMPTY,
		// Direct mode: plain HTTP to a routed host, replayed by the page's fetch().
		...(cfg.net === "fetch" ? { KELIR_BASE_URL: FETCH_BASE_URL } : {}),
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
					setStatus(`working · ${String(ev.model || "").split("/").pop()}`, "", "working");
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
					syncTyping();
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
		document.body.classList.remove("busy");
		syncTyping();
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
$("suggest").addEventListener("click", (e) => {
	const b = e.target.closest("button[data-prompt]");
	if (!b || busy || !kernel) return;
	promptEl.value = b.dataset.prompt;
	submit();
});
const toBottomEl = $("to-bottom");
$("main").addEventListener("scroll", () => toBottomEl.classList.toggle("show", !atBottom(220)), { passive: true });
toBottomEl.addEventListener("click", () => scrollDown(true));
$("set-eye").addEventListener("click", () => {
	const k = $("set-key");
	const show = k.type === "password";
	k.type = show ? "text" : "password";
	$("set-eye").querySelector("use").setAttribute("href", show ? "#i-eyeoff" : "#i-eye");
});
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

let resetArmed = null;
resetEl.addEventListener("click", async () => {
	// Two clicks instead of a browser confirm(): the first arms the button.
	if (!resetArmed) {
		resetEl.textContent = "Click again to wipe";
		resetEl.classList.add("armed");
		resetArmed = setTimeout(() => {
			resetEl.textContent = "Reset";
			resetEl.classList.remove("armed");
			resetArmed = null;
		}, 4000);
		return;
	}
	clearTimeout(resetArmed);
	// A new disk name is a new disk: the old one is left for the browser to collect.
	localStorage.setItem(GEN_KEY, String(diskGen() + 1));
	try {
		await kernel?.stop?.();
	} catch {}
	location.reload();
});

// ---- models: OpenRouter's public list, straight from the page ------------
async function freeModels() {
	const res = await fetch("https://openrouter.ai/api/v1/models", { cache: "no-cache" });
	if (!res.ok) throw new Error(`models: HTTP ${res.status}`);
	const body = await res.json();
	return (body.data || [])
		.filter((m) => m.pricing?.prompt === "0" && m.pricing?.completion === "0")
		.filter((m) => (m.supported_parameters || []).includes("tools"))
		.filter((m) => !/lyria|clip|tts|whisper|audio/i.test(m.id))
		.map((m) => ({ id: m.id, name: m.name || m.id }))
		.sort((a, b) => (a.id === DEFAULT_MODEL ? -1 : b.id === DEFAULT_MODEL ? 1 : a.id.localeCompare(b.id)));
}

// The kernel reads the guest image lazily with Range requests. Hosts that lack
// them (python -m http.server) get the whole file downloaded once, then served
// to the kernel from a blob: URL, which does support Range.
const IMAGE = "./assets/image.erofs";
async function imageSource() {
	try {
		const probe = await fetch(IMAGE, { headers: { Range: "bytes=0-0" } });
		await probe.body?.cancel();
		if (probe.status === 206) return IMAGE;
	} catch {}
	bootLog("Downloading the guest image (this host has no Range support)");
	const res = await fetch(IMAGE);
	if (!res.ok) throw new Error(`image: HTTP ${res.status}`);
	const total = Number(res.headers.get("content-length")) || 0;
	const reader = res.body.getReader();
	const parts = [];
	let got = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		parts.push(value);
		got += value.length;
	}
	if (total && got !== total) throw new Error(`image: got ${got} of ${total} bytes`);
	bootLog(`Guest image ready · ${(got / 1e6).toFixed(1)} MB`);
	return URL.createObjectURL(new Blob(parts));
}

// ---- boot ----------------------------------------------------------------
async function main() {
	const settings = loadSettings();
	if (!settings.key) {
		bootEl.classList.add("hidden");
		setStatus("needs an API key", "err", "needs key");
		openSettings({ required: true });
		return;
	}
	cfg = { ...settings, defaultModel: settings.model || DEFAULT_MODEL, models: [] };
	const wispUrl = wispUrlFor(settings);

	bootLog("Loading the model list");
	try {
		cfg.models = await freeModels();
	} catch (e) {
		bootLog("Model list unavailable (" + (e.message || e) + "), using the default");
	}
	modelEl.innerHTML = "";
	for (const m of cfg.models) {
		const o = document.createElement("option");
		o.value = m.id;
		o.textContent = m.name;
		modelEl.appendChild(o);
	}
	if (!cfg.models.some((m) => m.id === cfg.defaultModel)) {
		const o = document.createElement("option");
		o.value = cfg.defaultModel;
		o.textContent = cfg.defaultModel;
		modelEl.prepend(o);
	}
	modelEl.value = cfg.defaultModel;

	bootLog(`Starting the kernel · network: ${settings.net === "fetch" ? "direct (fetch)" : settings.net === "local" ? "Wisp on this machine" : wispUrl}`);
	const t0 = performance.now();
	let distro;
	try {
		distro = await imageSource();
	} catch (e) {
		bootLog("guest image failed: " + (e.message || e), true);
		setStatus("asset error", "err");
		return;
	}
	const common = {
		distro,
		memoryMiB: 2048,
		log: (m) => {
			const s = String(m);
			if (/error|fail/i.test(s)) bootLog(s, true);
		},
	};
	try {
		if (settings.net === "fetch") {
			// A custom NetBackend is an object, and a worker can only build specs, so
			// this mode runs the kernel on the page's thread (IndexedDB disk).
			const backend = fetchBackend({ hosts: FETCH_HOSTS, log: (m) => console.debug(m) });
			kernel = await createKernel({
				...common,
				net: new NetStack({ backend }),
				disks: [{ kind: "data", template: "bundled", backend: "idb", name: `kwdata-g${diskGen()}` }],
			});
		} else {
			kernel = await createKernel({
				...common,
				worker: true,
				net: { kind: "net", backend: { kind: "wisp", servers: wispUrl } },
				disks: [{ kind: "data", template: "bundled", backend: "opfs", name: `kwdata-g${diskGen()}` }],
			});
		}
	} catch (e) {
		bootLog("boot failed: " + (e && e.message ? e.message : e), true);
		setStatus("boot failed", "err");
		return;
	}
	bootLog(`Kernel up in ${Math.round(performance.now() - t0)} ms`);

	bootLog("Preparing the guest");
	try {
		await setupGuest();
	} catch (e) {
		bootLog("setup failed: " + (e && e.message ? e.message : e), true);
		setStatus("setup failed", "err");
		return;
	}

	booted = true;
	document.body.classList.add("ready");
	bootEl.classList.add("done");
	promptEl.disabled = false;
	sendEl.disabled = false;
	modelEl.disabled = false;
	setStatus("ready", "ok");
	// Don't pop the on-screen keyboard on touch devices; the user taps the box.
	if (window.matchMedia("(hover: hover)").matches) promptEl.focus();
	window.__kelir = { kernel, runTurn, cfg, get busy() { return busy; } };
	await checkLocalWisp(settings);
}

// A local Wisp on a public https page is the one mode that can boot into a
// guest with no network and no visible reason: the request waits for a
// permission Chrome will not ask for on its own. Look once the kernel is up and
// say which of the two it is; the banner's button supplies the click.
async function checkLocalWisp(settings) {
	// Only a Wisp on this machine can be blocked by the browser, and only from a
	// page that is not already trusted (see the note above askLocalNetwork).
	const url = wispUrlFor(settings);
	if (!isLocalWisp(url) || !window.isSecureContext) return;
	const how = await wispReachable(4000, url);
	if (how === "open") return;
	setStatus("no network", "err", "offline");
	showNetBanner(how === "held" && (await localNetworkState()) === "denied" ? "denied" : how, url);
}

// Render hooks for the UI tests and design review (no model needed).
window.__kelirUi = { addMessage, addCall, updateCall, settleCall, addNote, clearEmpty, flow, resetFlow: () => { turnFlow = null; } };

main();
