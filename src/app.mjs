// The page: boot unkernel (Linux in wasm) from our baked image (bash, git, curl,
// python3 and kelir, plus kelir's base prompt, are already in it), then run
// `kelir run --json` inside the VM for
// every message and stream its event log into the chat. Nothing of the agent
// runs outside the page, and there is no server: this is all static files. The
// OpenRouter key (or the choice of the on-device model) and the network choice
// live in the browser (settings dialog).
import { loadVm } from "./kernel/vm.ts";
import { MAX_GUEST_IMAGE_BYTES, embedInfo, esc, renderMarkdown, upgradeCode, upgradeImages } from "./chat/markdown.ts";
import { initialState, isBlobRef, parseLine, reduce, splitLines } from "./chat/events.ts";
import { icon } from "./ui/icon.ts";
import { navMarkup } from "./ui/nav.ts";

// The kernel SDK is loaded at runtime (dist/vm/, verbatim: see kernel/vm.ts).
let createKernel, NetStack, resetDataDisk;
async function vmReady() {
	if (createKernel) return;
	({ createKernel, NetStack, resetDataDisk } = await loadVm());
}
import { fetchBackend } from "./net-fetch.mjs";
import { startWelcomeDemo } from "./ui/welcome-demo.mjs";
import { ENV_MAX, envKeyFor, envMap, loadEnv, nameProblem, saveEnv } from "./machines/env.ts";
import { APPS_DIR, APP_HTML_MAX, SCAN_CMD, agoText, appDir, appManifestPath, infoFromTitle, parseScan, sanitizeManifest, sizeText, titleOf, validSlug } from "./apps/model.ts";
import { mountApp, mountRegistry, planApp, removeAllApps } from "./apps/loader.ts";
import { INLINE_ATTR, PENDING_STATE, SLOT_ATTR, STATE_ATTR, embedRoom, failureHtml, frameHtml, noticeHtml, planEmbeds } from "./apps/embed.ts";
import { MAX_BUFFER_DEFAULT, createBridge } from "./apps/bridge.ts";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
const statusEl = $("status");
const bootEl = $("boot");
const bootLogEl = $("bootlog");
const promptEl = $("prompt");
const sendEl = $("send");
const stopEl = $("stop");
const modelEl = $("model");
// >= 761px (the settings breakpoint) the conversation list is a persistent
// sidebar; below it, a slide-over drawer. See setDrawer near paintConvos.
const desktopMq = window.matchMedia("(min-width: 761px)");
const isDesktop = () => desktopMq.matches;
const SIDEBAR_KEY = "bayang.sidebar";

let kernel = null;
let cfg = null; // { key, net, wisp, defaultModel, models }
let booted = false;
// Live kelir turns, one per conversation: convoId -> turn. A turn is one
// `kelir run --json --name <convoId>` spawn; several can run at once in the
// one guest kernel (each spawn is its own vsock session, and kelir locks
// per session, not per machine). Sending to a convo whose turn is live is
// steering (`kelir ctl <id> say`), not a second spawn. `busy` mirrors
// turns.size > 0 for the debug/test handles; most guards now ask about the
// specific convo (turns.has(id)) or about any turn (turns.size).
const turns = new Map();
const attnConvos = new Map(); // convoId -> its turn failed, for turns that finished while away (done-unread)
let busy = false;
function syncBusy() {
	busy = turns.size > 0;
	if (busy) wakeStart();
	else wakeStop();
	paintComposer();
}
// Turn-end durability, coalesced: several turns ending together share one
// guest sync (a sync flushes the whole data disk), and one turn ending does
// not stall the next to come.
let syncTimer = null;
function scheduleSync() {
	if (!kernel) return;
	clearTimeout(syncTimer);
	syncTimer = setTimeout(async () => {
		syncTimer = null;
		try {
			await kernel?.sync({ timeout: 15000 });
		} catch {}
	}, 300);
}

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
const GO_DEFAULT_MODEL = "deepseek-v4.1-flash";
const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"; // answers CORS *, no key needed
// Guest-visible plain-HTTP host -> the https origin the page's fetch() replays it against.
// "free.bayang" is the keyless free-trial provider: a server-side relay holds the key and serves free models only.
// Always the public origin, so a dev copy shares the same trial.
const FREE_ORIGIN = globalThis.__bayangFreeOrigin || "https://bayang.adhikasp.id/free";
const FETCH_HOSTS = { "openrouter.ai": "https://openrouter.ai", "free.bayang": FREE_ORIGIN };
const FREE_BASE_URL = "http://free.bayang/v1";
const FREE_DEFAULT_MODEL = "stealth/tinsel-alpha";
const FREE_EXTRA = ["openrouter/free", "stealth/tinsel-alpha"]; // zero-priced ids the relay also takes (no :free suffix)
// kelir only knows its own providers: a free-trial chat is an "openrouter" session to it, with another base URL and key.
const kelirProvider = (p) => (p === "free" ? "openrouter" : p);
const FETCH_BASE_URL = "http://openrouter.ai/api/v1";
// The on-device model (wllama in this tab) lives in its own module, loaded only when chosen.
const GUEST_MIB_LOCAL = 768; // leave room in the tab for the model's own memory
let localLlm = null;
const loadLocalLlm = () => (localLlm ||= import("./local-llm.mjs"));
const sourceOf = () => settingsEl.querySelector('input[name="src"]:checked')?.value || "openrouter";

// ---- machines ---------------------------------------------------------------
// Named machines: separate disks, RAM/CPUs and provider/network per machine.
// Credentials (key, goAuth) stay global in bayang.settings and are shared by
// every machine — a machine record never carries them. Migration: with no
// bayang.machines, one "default" machine reuses the existing disk generation
// (bayang.disk + kwdata-g<N>) and the old bayang.convos index, seeded from the
// legacy settings, so an existing visitor boots into exactly today's disk and
// sees no picker. New machines get the disk kwdata-<machineId>.
const MACHINES_KEY = "bayang.machines";
const ACTIVE_MACHINE_KEY = "bayang.activeMachine";
const MEM_MIN = 512,
	MEM_MAX = 3072,
	MEM_STEP = 256;
const clampMem = (v) => {
	const n = Math.round((Number(v) || 2048) / MEM_STEP) * MEM_STEP;
	return Math.min(MEM_MAX, Math.max(MEM_MIN, n));
};
const clampCpus = (v) => Math.min(4, Math.max(1, Math.round(Number(v) || 1)));

function storedSettingsRaw() {
	try {
		return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {};
	} catch {
		return {};
	}
}
function sanitizeMachine(m) {
	const o = m || {};
	return {
		id: String(o.id || "default"),
		name:
			String(o.name || "Machine")
				.trim()
				.slice(0, 40) || "Machine",
		memMiB: clampMem(o.memMiB),
		cpus: clampCpus(o.cpus),
		provider: ["openrouter", "opencode-go", "local", "free"].includes(o.provider) ? o.provider : "openrouter",
		model: String(o.model || ""),
		net: o.net === "custom" ? "custom" : "fetch",
		wisp: String(o.wisp || ""),
		createdAt: Number(o.createdAt) || Date.now(),
		lastUsed: Number(o.lastUsed) || 0,
	};
}
let machines = [];
let activeMachineId = null;
function persistMachines() {
	localStorage.setItem(MACHINES_KEY, JSON.stringify(machines));
	if (activeMachineId) localStorage.setItem(ACTIVE_MACHINE_KEY, activeMachineId);
}
const machineById = (id) => machines.find((m) => m.id === id) || null;
const activeMachine = () => machineById(activeMachineId) || machines[0] || null;
function updateMachine(id, patch) {
	const m = machineById(id);
	if (!m) return null;
	const { id: _ignored, ...rest } = patch || {};
	Object.assign(m, sanitizeMachine({ ...m, ...rest }));
	persistMachines();
	return m;
}
function migrateLegacyConvos() {
	const legacy = localStorage.getItem("bayang.convos");
	if (legacy === null) return;
	if (localStorage.getItem("bayang.convos.default") === null) localStorage.setItem("bayang.convos.default", legacy);
	localStorage.removeItem("bayang.convos");
}
function loadMachines() {
	let list = null;
	try {
		const p = JSON.parse(localStorage.getItem(MACHINES_KEY) || "null");
		if (Array.isArray(p)) list = p;
	} catch {}
	if (list && list.length) {
		const seen = new Set();
		machines = list
			.map((m) => sanitizeMachine(m))
			.filter((m) => {
				if (seen.has(m.id)) return false;
				seen.add(m.id);
				return true;
			});
		if (!machines.length) list = null;
	}
	if (!list || !machines.length) {
		// First run of the multi-machine page: adopt the single legacy machine.
		const s = storedSettingsRaw();
		const provider = s.provider === "local" || s.provider === "free" ? s.provider : s.provider === "opencode-go" && s.net === "custom" ? "opencode-go" : "openrouter";
		machines = [
			sanitizeMachine({
				id: "default",
				name: "Default",
				memMiB: 2048,
				cpus: 1,
				provider,
				model: s.model || "",
				net: provider !== "local" && provider !== "free" && s.net === "custom" ? "custom" : "fetch",
				wisp: s.wisp || "",
				createdAt: Date.now(),
				lastUsed: Date.now(),
			}),
		];
		activeMachineId = "default";
		// Only credentials stay in bayang.settings from now on.
		const creds = {};
		if (s.key) creds.key = s.key;
		if (s.goAuth) creds.goAuth = s.goAuth;
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(creds));
	}
	migrateLegacyConvos();
	if (!machines.some((m) => m.id === activeMachineId)) {
		const stored = localStorage.getItem(ACTIVE_MACHINE_KEY);
		activeMachineId = machines.some((m) => m.id === stored) ? stored : (machines.find((m) => m.id === "default") || machines[0]).id;
	}
	persistMachines();
}
loadMachines();
function newMachineId() {
	return "m-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
// The default machine keeps the pre-machines disk name (kwdata-g<gen>, bumped
// by Reset disk); every other machine's disk is kwdata-<machineId>.
function diskNameFor(m) {
	return m.id === "default" ? `kwdata-g${diskGen()}` : `kwdata-${m.id}`;
}
function effectiveMemMiB(m) {
	return m.provider === "local" ? Math.min(m.memMiB, GUEST_MIB_LOCAL) : m.memMiB;
}
// Extra CPUs need a worker (Custom Wisp) and cross-origin isolation; in
// Direct/fetch mode the kernel runs on this thread, so clamp to 1.
function effectiveCpus(m) {
	return m.net === "custom" && m.provider !== "local" ? m.cpus : 1;
}
const providerLabel = (p) => (p === "local" ? "On-device" : p === "free" ? "Free trial" : p === "opencode-go" ? "OpenCode Go" : "OpenRouter");
const netLabel = (m) => (m.provider === "local" ? "on-device" : m.provider === "free" ? "Direct" : m.net === "custom" ? "Custom Wisp" : "Direct");
function clampNotes(m) {
	if (!m) return "";
	const notes = [];
	if (m.provider === "local") notes.push(`The on-device provider caps guest RAM at ${GUEST_MIB_LOCAL} MiB (set ${m.memMiB} MiB).`);
	if (m.cpus > 1 && effectiveCpus(m) === 1)
		notes.push(`CPUs are clamped to 1 in Direct mode: extra CPUs need Custom Wisp (worker mode + cross-origin isolation).`);
	return notes.join(" ");
}
// One tab per machine: a Web Lock held for this tab's lifetime is the
// authority; a heartbeat in localStorage (every ~15 s, cleared on unload)
// only tells other tabs and the picker "in use" — stale after 60 s.
const lockKeyFor = (id) => `bayang.lock.${id}`;
let heldLockFor = null;
let lockRelease = null;
let heartbeatTimer = null;
const machineInUse = (id) => {
	const t = Number(localStorage.getItem(lockKeyFor(id)) || 0);
	return !!t && Date.now() - t < 60000;
};
function beat(id) {
	try {
		localStorage.setItem(lockKeyFor(id), String(Date.now()));
	} catch {}
}
function startHeartbeat(id) {
	stopHeartbeat(false);
	heldLockFor = id;
	beat(id);
	heartbeatTimer = setInterval(() => beat(id), 15000);
}
function stopHeartbeat(clear = true) {
	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = null;
	}
	if (clear && heldLockFor) {
		try {
			localStorage.removeItem(lockKeyFor(heldLockFor));
		} catch {}
		heldLockFor = null;
	}
}
window.addEventListener("pagehide", () => {
	if (heldLockFor) {
		try {
			localStorage.removeItem(lockKeyFor(heldLockFor));
		} catch {}
	}
});
function acquireMachineLock(id) {
	if (heldLockFor === id) return Promise.resolve(true);
	if (!navigator.locks) return Promise.resolve(true); // heartbeat is the fallback signal
	return new Promise((resolve) => {
		let settled = false;
		const held = new Promise((res) => {
			lockRelease = res;
		});
		const done = (ok) => {
			if (!settled) {
				settled = true;
				if (ok) heldLockFor = id;
				resolve(ok);
			}
		};
		navigator.locks
			.request(`bayang-machine-${id}`, { mode: "exclusive", ifAvailable: true }, async (lock) => {
				if (!lock) return done(false);
				done(true);
				await held; // released when this tab closes or reloads
			})
			.catch(() => done(!machineInUse(id)));
	});
}
async function removeMachineDisks(m) {
	await vmReady();
	// Forget the disk in both backends; only the backend matching the
	// machine's network mode is allowed to fail the operation.
	const primary = m.net === "custom" && m.provider !== "local" ? "opfs" : "idb";
	let ok = true;
	for (const backend of ["idb", "opfs"]) {
		try {
			await resetDataDisk({ name: diskNameFor(m), backend });
		} catch {
			if (backend === primary) ok = false;
		}
	}
	return ok;
}

// A Wisp server on this machine: loopback only (the browser refuses to reach
// any other private address from a public page anyway). Plain ws:// is fine
// here because Chrome exempts an allowed local-network request from the
// mixed-content check.
const LOOPBACK = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\]|0\.0\.0\.0)$/i;
function wispHost(url) {
	try {
		const u = new URL(String(url).trim());
		return { host: u.hostname.replace(/^\[|\]$/g, ""), path: u.pathname || "/", ws: u.protocol === "ws:" };
	} catch {
		return null;
	}
}
const isLocalWisp = (url) => {
	const h = wispHost(url);
	return !!h && LOOPBACK.test(h.host);
};
const LOCAL_WISP = "ws://127.0.0.1:5001";
const WISP_CMD = "npx -y @mercuryworkshop/wisp-js@0.5.4 -L NONE";

// Effective settings for the active machine: credentials are global
// (bayang.settings), provider/model/network come from its machine record.
function loadSettings() {
	const s = storedSettingsRaw();
	const m = activeMachine() || { provider: "openrouter", net: "fetch", wisp: "", model: "" };
	// OpenCode Go has no CORS on its chat path, so it only exists behind a Wisp proxy.
	const provider = m.provider === "local" || m.provider === "free" ? m.provider : m.provider === "opencode-go" && m.net === "custom" ? "opencode-go" : "openrouter";
	return {
		key: s.key || "",
		goAuth: s.goAuth && s.goAuth.access ? s.goAuth : null, // { access, refresh, expires } from the sign-in
		provider,
		net: provider !== "local" && provider !== "free" && m.net === "custom" ? "custom" : "fetch",
		wisp: m.wisp || "",
		model: m.model || "",
	};
}
// ---- OpenRouter connect (OAuth PKCE) -------------------------------------
// One click instead of "mint a key, copy it, paste it". The page is a public
// static site, so there is no server and no client secret: PKCE carries the
// proof instead. The verifier never leaves this tab (sessionStorage, like any
// OAuth client does), the code comes back in the URL, and the exchange is one
// CORS-open POST straight to OpenRouter. OpenRouter's docs warn against keeping
// a key in localStorage; bayang has no server to keep it on, so the settings
// copy stays — the OAuth flow's gains are a click, a labelled key, and a hard
// cap and expiry that a hand-pasted key usually lacks.
const OR = {
	auth: "https://openrouter.ai/auth",
	exchange: "https://openrouter.ai/api/v1/auth/keys",
	keyInfo: "https://openrouter.ai/api/v1/key",
	// Prefilled on OpenRouter's consent form. Free models cost nothing, so the
	// cap only bounds what a leaked key could spend on paid models, and the
	// expiry makes a leaked one die on its own. Both stay editable by the person.
	//
	// The cap is 0.01, not 0: OpenRouter documents `limit` as "a positive amount",
	// and an invalid value silently falls back to the form's default — *no cap*.
	// One cent is the cheapest way to say "this key cannot spend".
	keyLabel: "bayang",
	limit: "0.01",
	expiration: "7-days",
	verifierKey: "bayang.oauth.verifier",
	stateKey: "bayang.oauth.state",
	// A test points these at a local mock by setting globalThis.__bayangEndpoints
	// before this module runs; in production it is unset.
	...(globalThis.__bayangEndpoints || {}),
};

function b64url(bytes) {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkceChallenge(verifier) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return b64url(new Uint8Array(digest));
}

/** Start the flow: remember verifier + state for this tab, then leave the page. */
async function connectStart({ headless = false } = {}) {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
	sessionStorage.setItem(OR.verifierKey, verifier);
	sessionStorage.setItem(OR.stateKey, state);
	const q = new URLSearchParams({
		code_challenge: await pkceChallenge(verifier),
		code_challenge_method: "S256",
		key_label: OR.keyLabel,
		limit: OR.limit,
		expiration: OR.expiration,
	});
	if (headless) {
		// No callback_url: OpenRouter shows the code instead of redirecting, so a
		// browser that cannot reach this origin (or a copy served from a host that
		// strips the query) still works. `state` is not returned in this mode.
		window.open(OR.auth + "?" + q, "_blank", "noopener");
		$("or-paste-row").classList.remove("hidden");
		$("or-paste").focus();
		return;
	}
	q.set("callback_url", location.origin + location.pathname);
	q.set("state", state);
	// Let the guest's page cache reach the data disk before this tab navigates.
	try {
		await kernel?.sync?.({ timeout: 5000 });
	} catch {}
	location.assign(OR.auth + "?" + q);
}

/** Exchange a code for a key. Returns the key or throws a sentence. */
async function exchangeCode(code) {
	const verifier = sessionStorage.getItem(OR.verifierKey);
	if (!verifier) throw new Error("This tab has no code verifier any more: start the connect again.");
	let res;
	try {
		res = await fetch(OR.exchange, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
		});
	} catch (e) {
		throw new Error("Could not reach OpenRouter: " + (e.message || e));
	}
	const body = await res.json().catch(() => ({}));
	if (!res.ok || !body.key) {
		const why = body?.error?.message || `HTTP ${res.status}`;
		// 400 is the documented "wrong challenge method" answer; a 403 is a bad or
		// expired code. Both mean one thing here: start over.
		throw new Error(`${why}. Start the connect again (codes last 10 minutes).`);
	}
	sessionStorage.removeItem(OR.verifierKey);
	sessionStorage.removeItem(OR.stateKey);
	return body.key;
}

/** What this key is allowed to do: a sentence for the settings dialog. */
async function describeKey(key) {
	let res;
	try {
		res = await fetch(OR.keyInfo, { headers: { authorization: `Bearer ${key}` } });
	} catch (e) {
		return { text: "Saved, but OpenRouter could not be reached to check it.", cls: "", user: null };
	}
	if (res.status === 401 || res.status === 403) {
		return { text: "OpenRouter rejected this key. Connect again or paste another.", cls: "bad", user: null };
	}
	const info = (await res.json().catch(() => ({})))?.data || {};
	const parts = [];
	if (info.limit !== null && info.limit !== undefined) {
		const left = Number(info.limit_remaining ?? info.limit ?? 0);
		parts.push(`$${left.toFixed(2)} of $${Number(info.limit).toFixed(2)} left`);
	}
	if (info.limit_reset) parts.push(`resets ${info.limit_reset}`);
	if (info.expires_at) parts.push(`expires ${String(info.expires_at).slice(0, 10)}`);
	const free = info.free_model_daily_requests;
	if (free && Number.isFinite(free.remaining)) parts.push(`${free.remaining} free requests left today`);
	if (info.is_free_tier === true) parts.push("account on the free tier");
	const text = parts.length ? "Key ready: " + parts.join(" · ") + "." : "Key ready.";
	return { text, cls: "ok", user: info.label || null };
}

function showOrStatus(text, cls = "") {
	const el = $("or-status");
	if (!text) {
		el.classList.add("hidden");
		el.textContent = "";
		return;
	}
	el.textContent = text;
	el.className = "or-status" + (cls ? " " + cls : "");
}

/** The ?code= branch. Runs before main(); on success it boots with the new key. */
async function finishConnect() {
	const url = new URL(location.href);
	const code = url.searchParams.get("code");
	const gotState = url.searchParams.get("state");
	const err = url.searchParams.get("error");
	url.searchParams.delete("code");
	url.searchParams.delete("state");
	url.searchParams.delete("error");
	url.searchParams.delete("error_description");
	// Strip the code from the address bar and this tab's history before anything
	// else: it is single-use, but it does not belong in a screenshot or a sync.
	history.replaceState(null, "", url.pathname + url.search + url.hash);
	if (!code && !err) return false;
	bootEl.classList.add("hidden");
	setStatus("connecting", "", "connect");
	try {
		if (err) throw new Error(`OpenRouter said: ${err}`);
		const want = sessionStorage.getItem(OR.stateKey);
		if (want && gotState && want !== gotState) {
			throw new Error("The callback does not belong to this tab's request. Start the connect again.");
		}
		const key = await exchangeCode(code);
		saveSettings({ provider: "openrouter", key });
		describeKey(key).then((k) => showOrStatus(k.text, k.cls));
		location.reload();
		return true;
	} catch (e) {
		openSettings({ required: !loadSettings().key });
		showOrStatus(e.message || String(e), "bad");
		return true;
	}
}

$("or-connect").addEventListener("click", () => {
	showOrStatus("");
	connectStart().catch((e) => showOrStatus("Could not start: " + (e.message || e), "bad"));
});
$("or-headless").addEventListener("click", () => {
	connectStart({ headless: true }).catch((e) => showOrStatus("Could not start: " + (e.message || e), "bad"));
});
$("or-paste-go").addEventListener("click", async () => {
	const code = $("or-paste").value.trim();
	if (!code) return showOrStatus("Paste the code OpenRouter showed you.", "bad");
	showOrStatus("Exchanging the code…");
	try {
		const key = await exchangeCode(code);
		saveSettings({ provider: "openrouter", key });
		describeKey(key).then((k) => showOrStatus(k.text, k.cls));
		location.reload();
	} catch (e) {
		showOrStatus(e.message || String(e), "bad");
	}
});

// ---- OpenCode sign-in (OAuth device flow) --------------------------------
// This is how opencode itself signs in (credential methodID "device"): ask the
// console for a short code, the person approves it on opencode.ai, and the app
// polls until a token comes back. No redirect and no loopback needed. The
// console's endpoints only answer CORS for opencode.ai, so every request here
// runs as `curl` in the guest, which reaches opencode.ai through the Wisp.
// Endpoints: https://opencode.ai/console/auth/device/{code,token}
const GOA = {
	origin: "https://opencode.ai",
	code: "https://opencode.ai/console/auth/device/code",
	token: "https://opencode.ai/console/auth/device/token",
	orgs: "https://opencode.ai/console/api/orgs",
	client: "https://opencode.ai/oauth/opencode/client.json",
	grant: "urn:ietf:params:oauth:grant-type:device_code",
};
let goForm = { auth: null }; // the form's view of the credential

function goStatus(text, cls = "") {
	const el = $("go-status");
	if (!text) {
		el.classList.add("hidden");
		el.textContent = "";
		return;
	}
	el.textContent = text;
	el.className = "or-status" + (cls ? " " + cls : "");
}
function paintGo() {
	const has = !!goForm.auth;
	$("go-connected").classList.toggle("hidden", !has);
	$("go-setup").classList.toggle("hidden", has);
	if (has)
		goStatus(
			`Signed in with OpenCode${goForm.auth.orgName ? ` · ${goForm.auth.orgName}` : ""} · renews itself` +
				(goForm.auth.expires ? ` · current token until ${new Date(goForm.auth.expires).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""),
			"ok",
		);
	else goStatus("");
}
$("go-disconnect").addEventListener("click", () => {
	goForm = { auth: null };
	paintGo();
	toast("Signed out of this form. Save to apply.");
});

/** One form POST, run as curl in the guest. Returns { status, json }. */
async function goPost(url, fields) {
	const body = new URLSearchParams({ ...fields, client_id: GOA.client }).toString();
	const r = await sh(`curl -sS -m 40 -X POST "$GO_URL" -H 'content-type: application/x-www-form-urlencoded' --data "$GO_BODY" -w '\n@@%{http_code}'`, {
		env: { GO_URL: url, GO_BODY: body },
	});
	const m = /^([\s\S]*?)\n@@(\d+)/.exec(r.out);
	if (!m) throw new Error("Could not reach opencode.ai from the guest: " + r.out.slice(0, 160));
	let json = {};
	try {
		json = JSON.parse(m[1]);
	} catch {}
	return { status: Number(m[2]), json };
}
/** One authenticated GET, run as curl in the guest (the console answers no CORS). */
async function goGet(url, token) {
	const r = await sh(`curl -sS -m 40 "$GO_URL" -H "authorization: Bearer $GO_TOKEN" -w '\n@@%{http_code}'`, { env: { GO_URL: url, GO_TOKEN: token } });
	const m = /^([\s\S]*?)\n@@(\d+)/.exec(r.out);
	if (!m) throw new Error("Could not reach opencode.ai from the guest: " + r.out.slice(0, 160));
	let json = {};
	try {
		json = JSON.parse(m[1]);
	} catch {}
	return { status: Number(m[2]), json };
}
/**
 * Go inference refuses a token it cannot tie to a workspace (403 "Workspace selection
 * is required"), so the workspace id travels in `x-opencode-org-id`. opencode asks for the
 * sign-in with `supports_org_scope`, which puts `org_id` in the token; a token minted
 * without it (an older sign-in in this tab) gets its workspace from the Console's org list,
 * which is what opencode itself does after a device sign-in.
 */
async function goWorkspace(auth) {
	if (auth.orgID) return auth;
	const r = await goGet(GOA.orgs, auth.access);
	const list = Array.isArray(r.json) ? r.json : [];
	if (r.status !== 200 || !list.length)
		throw new Error("OpenCode named no workspace for this sign-in: " + (r.json.error_description || r.json.error || (r.json.message ?? `HTTP ${r.status}`)));
	const ordered = [...list].sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
	// opencode's own rule after a device sign-in: the first org by name.
	const org = ordered[0];
	return { ...auth, orgID: org.id, orgName: org.name };
}
// A refresh response may or may not carry `org_id`: keep the workspace already known for
// that org, and let goWorkspace() look it up when the token names none at all.
function goTokens(j, prev = {}) {
	const orgID = j.org_id || prev.orgID || "";
	return {
		access: j.access_token,
		refresh: j.refresh_token || prev.refresh || "",
		expires: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : 0,
		...(orgID ? { orgID } : {}),
		...(orgID && j.org_id === prev.orgID && prev.orgName ? { orgName: prev.orgName } : {}),
	};
}
/** Show a code, wait for the approval. Resolves with the tokens; throws a sentence. */
async function goSignIn() {
	// `supports_org_scope` is what opencode itself sends: the approval then picks a workspace and
	// the token carries `org_id`, which is what Go inference needs to route the request.
	const d = await goPost(GOA.code, { supports_org_scope: "true" });
	if (d.status !== 200 || !d.json.device_code)
		throw new Error("OpenCode did not give a sign-in code: " + (d.json.error_description || d.json.error || `HTTP ${d.status}`));
	const dc = d.json;
	const panel = $("go-device");
	$("go-code").textContent = dc.user_code;
	$("go-open").href = GOA.origin + (dc.verification_uri_complete || dc.verification_uri);
	$("go-wait").textContent = "Waiting for your approval…";
	panel.classList.remove("hidden");
	bootEl.classList.add("device");
	setStatus("approve sign-in", "", "approve");
	let cancelled = false;
	const cancel = () => {
		cancelled = true;
	};
	$("go-cancel").addEventListener("click", cancel, { once: true });
	const deadline = Date.now() + (Number(dc.expires_in) || 600) * 1000;
	let interval = Math.max(2, Number(dc.interval) || 5);
	try {
		while (!cancelled && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, interval * 1000));
			if (cancelled) break;
			const t = await goPost(GOA.token, { grant_type: GOA.grant, device_code: dc.device_code });
			if (t.status === 200 && t.json.access_token) return goWorkspace(goTokens(t.json, { orgID: t.json.org_id }));
			const err = t.json.error;
			if (err === "authorization_pending") continue;
			if (err === "slow_down") {
				interval += 5;
				continue;
			}
			if (err === "access_denied") throw new Error("The sign-in was denied on opencode.ai.");
			if (err === "expired_token") break;
			throw new Error("OpenCode refused the sign-in: " + (t.json.error_description || err || `HTTP ${t.status}`));
		}
		throw new Error(cancelled ? "Sign-in cancelled." : "The code expired before it was approved. Save again to get a new one.");
	} finally {
		panel.classList.add("hidden");
		bootEl.classList.remove("device");
	}
}
// kelir talks to Go inference with the token alone, and Go now refuses a request it
// cannot tie to a workspace (403 "Workspace selection is required"): the workspace
// rides in `x-opencode-org-id`, which kelir takes from a provider's `extra_headers`.
// It goes in the project layer (~/.kelir/config.toml, the session's cwd), which kelir
// merges over the machine config — nothing a person or an agent wrote is replaced.
const WORKSPACE_CONFIG = `${EMPTY}/.kelir/config.toml`;
let writtenWorkspace = ""; // the org the guest's config already names ('' when it must be written)
async function writeWorkspaceConfig(orgID) {
	if (!/^org_[A-Za-z0-9]+$/.test(orgID || "")) throw new Error("OpenCode returned an unexpected workspace id");
	if (writtenWorkspace === orgID && (await exists(WORKSPACE_CONFIG))) return;
	const toml = `# Written by bayang: the OpenCode workspace this tab signed in to.\n[providers.opencode-go]\nextra_headers = { "x-opencode-org-id" = "${orgID}" }\n`;
	const r = await sh(`mkdir -p ${EMPTY}/.kelir && cat > $GO_WORKSPACE_CONFIG <<'EOF'\n${toml}EOF`, { env: { GO_WORKSPACE_CONFIG: WORKSPACE_CONFIG } });
	if (r.code !== 0) throw new Error("could not write the workspace config: " + r.out);
	writtenWorkspace = orgID;
}
/** The key for this turn; refreshes a token that is close to its end.
 * Single-flight: with several turns live, two refreshes at once would spend
 * the same refresh token twice and the loser could be rotated out. */
let goKeyFlight = null;
async function goCurrentKey() {
	if (!cfg.goAuth) throw new Error("Not signed in to OpenCode. Open Settings and save to sign in.");
	if (cfg.goAuth.expires && cfg.goAuth.expires - Date.now() < 5 * 60 * 1000) {
		goKeyFlight ||= (async () => {
			const t = await goPost(GOA.token, { grant_type: "refresh_token", refresh_token: cfg.goAuth.refresh });
			if (t.status === 200 && t.json.access_token) {
				cfg.goAuth = await goWorkspace(goTokens(t.json, cfg.goAuth));
				saveSettings({ goAuth: cfg.goAuth });
			} else if (t.json.error === "invalid_grant") {
				saveSettings({ goAuth: null });
				throw new Error("Your OpenCode sign-in has expired. Open Settings and save to sign in again.");
			} else {
				throw new Error("Could not renew the OpenCode token: " + (t.json.error_description || t.json.error || `HTTP ${t.status}`));
			}
		})().finally(() => {
			goKeyFlight = null;
		});
		await goKeyFlight;
	}
	// A credential saved before the workspace was recorded (or by a sign-in that named none).
	if (!cfg.goAuth.orgID) {
		cfg.goAuth = await goWorkspace(cfg.goAuth);
		saveSettings({ goAuth: cfg.goAuth });
	}
	// Self-healing: a reset disk (or a sign-in from before this fix) has no config file.
	await writeWorkspaceConfig(cfg.goAuth.orgID);
	return cfg.goAuth.access;
}

// Split by owner: credentials stay global in bayang.settings and are never
// copied into a machine record; provider/model/network (and machine size)
// go to the active machine's record.
function saveSettings(patch = {}) {
	const has = (k) => Object.hasOwn(patch, k);
	if (has("key") || has("goAuth")) {
		const cur = storedSettingsRaw();
		const next = {};
		const key = has("key") ? patch.key : cur.key;
		if (key) next.key = key;
		const goAuth = has("goAuth") ? patch.goAuth : cur.goAuth;
		if (goAuth) next.goAuth = goAuth;
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
	}
	const machinePatch = {};
	for (const k of ["provider", "model", "net", "wisp", "memMiB", "cpus", "name"]) if (has(k)) machinePatch[k] = patch[k];
	if (Object.keys(machinePatch).length && activeMachine()) updateMachine(activeMachineId, machinePatch);
}
document.body.dataset.net = loadSettings().net;
function wispUrlFor(s) {
	if (s.net === "custom") return s.wisp.trim();
	return "";
}

const settingsEl = $("settings");
// The local-Wisp card shows one runnable line; the hint under it explains what
// the browser will ask for, and says so early if this browser cannot do it.
function paintWispHelp() {
	const on = settingsEl.querySelector('input[name="net"]:checked')?.value === "custom";
	$("wisp-help").classList.toggle("hidden", !on);
	$("wisp-local").classList.toggle("hidden", $("set-wisp").value.trim() === LOCAL_WISP);
}
async function paintLocalState() {
	let cached = false;
	try {
		cached = await (await loadLocalLlm()).isCached();
	} catch {}
	const size = "750 MB";
	$("local-state").textContent = cached ? `Downloaded (${size}), kept in this browser` : `Not downloaded yet (${size})`;
	$("local-tag").textContent = cached ? "ready" : "download";
	$("local-remove").classList.toggle("hidden", !cached);
}
// With a key saved there is nothing to connect: show its status and the two
// things you can do with it. Setup (connect / paste) only shows without a key
// or after "Replace key".
function paintKey(replacing = false) {
	const has = !!$("set-key").value.trim();
	$("or-connected").classList.toggle("hidden", !has || replacing);
	$("or-setup").classList.toggle("hidden", has && !replacing);
	$("or-keep").classList.toggle("hidden", !(has && replacing));
	if (!has) showOrStatus("");
}
$("or-replace").addEventListener("click", () => {
	showOrStatus("");
	paintKey(true);
});
$("or-keep").addEventListener("click", () => {
	paintKey(false);
	describeKey($("set-key").value.trim()).then((k) => showOrStatus(k.text, k.cls));
});
$("or-disconnect").addEventListener("click", () => {
	$("set-key").value = "";
	paintKey(false);
	toast("Key removed from this form. Save to apply.");
});
// OpenCode Go is selectable only while the network is a Wisp proxy, and the
// network cannot go back to Direct while Go is the provider.
function paintNetLock() {
	const wisp = settingsEl.querySelector('input[name="net"]:checked')?.value === "custom";
	const go = sourceOf() === "opencode-go";
	const goRadio = settingsEl.querySelector('input[name="src"][value="opencode-go"]');
	goRadio.disabled = !wisp;
	$("opt-go").classList.toggle("disabled", !wisp);
	$("go-tag").textContent = wisp ? "ready" : "needs Wisp";
	$("go-locked").classList.toggle("hidden", wisp);
	$("go-ready").classList.toggle("hidden", !wisp);
	settingsEl.querySelector('input[name="net"][value="fetch"]').disabled = go;
}
$("go-to-net").addEventListener("click", (e) => {
	e.preventDefault();
	showTab("network");
});
function paintSource() {
	const local = sourceOf() === "local";
	const go = sourceOf() === "opencode-go";
	const free = sourceOf() === "free";
	$("key-field").classList.toggle("hidden", local || go || free);
	$("go-field").classList.toggle("hidden", !go);
	$("net-field").classList.toggle("hidden", local || free);
	paintNetLock();
	$("net-local-note").classList.toggle("hidden", !local);
	$("local-field").classList.toggle("hidden", !local);
	if (local) paintLocalState();
}
for (const r of settingsEl.querySelectorAll('input[name="src"]')) r.addEventListener("change", paintSource);
$("local-remove").addEventListener("click", async () => {
	try {
		await (await loadLocalLlm()).removeCached();
	} catch (e) {
		toast("Could not remove: " + (e.message || e));
	}
	paintLocalState();
});
// Settings is a page of its own (not a modal): it takes the place of the
// transcript and the composer, with a category list beside it (tabs on phones).
const isSettingsOpen = () => settingsEl.hasAttribute("open");
function showTab(name) {
	for (const b of settingsEl.querySelectorAll("#set-nav button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
	for (const p of settingsEl.querySelectorAll(".set-panel")) p.classList.toggle("hidden", p.dataset.panel !== name);
	// About changes nothing, so there is nothing to save there — and offering
	// "Save & restart" on it would only reload the guest for nothing.
	settingsEl.querySelector(".actions")?.classList.toggle("hidden", name === "about");
	settingsEl.querySelector(".set-body").scrollTop = 0;
}
$("set-nav").addEventListener("click", (e) => {
	const b = e.target.closest("button[data-tab]");
	if (b) showTab(b.dataset.tab);
});
function closeSettings() {
	settingsEl.removeAttribute("open");
	settingsEl.classList.add("hidden");
	document.body.classList.remove("view-settings");
	$("set-back").classList.add("hidden");
	syncNav();
}
// First open: one decision, one big button. Everything else is behind "More options".
let stopWelcomeDemo = null;
function showWelcome() {
	if (!isDesktop()) setDrawer(false);
	stopWelcomeDemo ??= startWelcomeDemo($("welcome"));
	$("welcome").classList.remove("hidden");
	document.body.classList.add("view-welcome");
}
function hideWelcome() {
	stopWelcomeDemo?.();
	stopWelcomeDemo = null;
	$("welcome").classList.add("hidden");
	document.body.classList.remove("view-welcome");
}
$("wel-scroll").addEventListener("click", () => $("wel-rest").scrollIntoView({ behavior: "smooth" }));
for (const id of ["wel-start", "wel-start2"]) $(id).addEventListener("click", () => {
	connectStart().catch((e) => {
		hideWelcome();
		openSettings({ required: true });
		showOrStatus("Could not start: " + (e.message || e), "bad");
	});
});
for (const id of ["wel-try", "wel-try2"]) $(id).addEventListener("click", () => {
	saveSettings({ provider: "free", net: "fetch", model: "" });
	location.reload();
});
for (const id of ["wel-local", "wel-local2"]) $(id).addEventListener("click", () => {
	saveSettings({ provider: "local", net: "fetch", model: "" });
	location.reload();
});
$("wel-more").addEventListener("click", () => {
	hideWelcome();
	openSettings({ required: true });
});
function openSettings({ required = false, localNetwork = false } = {}) {
	closeOthers("settings-btn"); // it is a page over the chat: nothing else stays open under it
	if (!isDesktop()) setDrawer(false); // a phone shows one thing at a time: close the overlay
	const s = loadSettings();
	for (const r of settingsEl.querySelectorAll('input[name="src"]')) r.checked = r.value === s.provider;
	paintSource();
	$("set-key").value = s.key;
	goForm = { auth: s.goAuth };
	paintGo();
	for (const r of settingsEl.querySelectorAll('input[name="net"]')) r.checked = r.value === s.net;
	$("set-wisp").value = s.wisp;
	paintNetLock();
	// A saved key gets a live sentence (cap left, expiry, free requests today).
	if (s.provider === "openrouter" && s.key) {
		showOrStatus("Checking this key…");
		describeKey(s.key).then((k) => showOrStatus(k.text, k.cls));
	} else {
		showOrStatus("");
	}
	paintKey(false);
	$("set-wisp").disabled = s.net !== "custom";
	paintWispHelp();
	paintMachines();
	paintEnv();
	paintStorage();
	// A required first run and the local-network grant are both a dead end only
	// through the button: no Cancel, no disk reset, no Escape (see below).
	$("set-cancel").classList.toggle("hidden", required || localNetwork);
	$("set-nav").classList.toggle("hidden", required || localNetwork);
	showTab(localNetwork ? "network" : "model");
	$("dlg-title").textContent = localNetwork ? "One more click" : required ? "Welcome to bayang" : "Settings";
	$("dlg-sub").textContent = localNetwork
		? "Allow this page to reach the Wisp on your machine"
		: required
			? "Choose how your agent thinks"
			: "Stored in this browser only";
	$("set-save").textContent = localNetwork ? "Allow &amp; start" : required ? "Start" : "Save & restart";
	settingsEl.dataset.required = required ? "1" : "";
	settingsEl.dataset.localNetwork = localNetwork ? "1" : "";
	document.querySelector("#set-form-err")?.remove();
	settingsEl.setAttribute("open", "");
	settingsEl.classList.remove("hidden");
	document.body.classList.add("view-settings");
	$("set-back").classList.toggle("hidden", required || localNetwork);
	// No autofocus (it popped the keyboard on phones); only the one-click grant needs focus.
	if (localNetwork) setTimeout(() => $("set-save")?.focus(), 30);
	syncNav();
}
for (const r of settingsEl.querySelectorAll('input[name="net"]')) {
	r.addEventListener("change", () => {
		$("set-wisp").disabled = r.value !== "custom" || !r.checked;
		paintWispHelp();
		paintNetLock();
	});
}
$("set-wisp").addEventListener("input", paintWispHelp);
$("wisp-local").addEventListener("click", () => {
	$("set-wisp").value = LOCAL_WISP;
	settingsEl.querySelector('input[name="net"][value="custom"]').checked = true;
	$("set-wisp").disabled = false;
	paintWispHelp();
	paintNetLock();
	askLocalNetwork(LOCAL_WISP);
});
// Settings reached from the sidebar (as opposed to forced open by the boot):
// opening it is also a gesture, and the local Wisp pick made here can ask for
// the local-network permission now, so the reload it triggers finds it settled.
function openSettingsFromNav() {
	openSettings();
	if (settingsEl.querySelector('input[name="net"]:checked')?.value === "custom" && isLocalWisp($("set-wisp").value)) {
		askLocalNetwork($("set-wisp").value.trim());
	}
}
const leaveSettings = () => {
	if (isSettingsOpen() && !settingsEl.dataset.required && !settingsEl.dataset.localNetwork) closeSettings();
};
$("set-cancel").addEventListener("click", leaveSettings);
$("set-back").addEventListener("click", leaveSettings);
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape" && isSettingsOpen()) leaveSettings();
});
$("settings-form").addEventListener("submit", (e) => {
	e.preventDefault();
	const provider = sourceOf();
	const key = $("set-key").value.trim();
	const net = provider === "local" || provider === "free" ? "fetch" : provider === "opencode-go" ? "custom" : settingsEl.querySelector('input[name="net"]:checked')?.value || "fetch";
	const wisp = $("set-wisp").value.trim();
	const problem =
		provider === "openrouter" && !key
			? "An OpenRouter API key is required."
			: net === "custom" && !/^wss?:\/\//i.test(wisp)
				? "The Wisp URL must start with wss:// (or ws://)."
				: net === "custom" && location.protocol === "https:" && /^ws:\/\//i.test(wisp) && !isLocalWisp(wisp)
					? "An https page can use a plain ws:// server only on this machine (127.0.0.1 or localhost); any other host needs wss://."
					: "";
	if (problem) {
		document.querySelector("#set-form-err")?.remove();
		const p = document.createElement("p");
		p.className = "err";
		p.id = "set-form-err";
		p.textContent = problem;
		$("settings-form").querySelector(".actions").before(p);
		showTab(/Wisp|ws:/.test(problem) ? "network" : "model");
		return;
	}
	if (turns.size) {
		// Save & restart reloads the page, which would kill every running turn.
		document.querySelector("#set-form-err")?.remove();
		const p = document.createElement("p");
		p.className = "err";
		p.id = "set-form-err";
		p.textContent = "A turn is running — let it finish (or stop it) before saving; settings apply on restart.";
		$("settings-form").querySelector(".actions").before(p);
		return;
	}
	// Switching source drops the other source's saved model id.
	const switched = provider !== loadSettings().provider;
	saveSettings({ provider, key, goAuth: goForm.auth, net, wisp, ...(switched ? { model: "" } : {}) });
	// The dialog was opened only to get the local-network grant. *This* click is
	// the gesture Chrome answers, so the socket is raised here and the boot runs
	// straight away: a reload would throw the gesture away.
	if (settingsEl.dataset.localNetwork) {
		settingsEl.dataset.localNetwork = "";
		askLocalNetwork(wisp);
		closeSettings();
		boot(loadSettings());
		return;
	}
	location.reload();
});

// ---- machines UI: picker, Settings → Machine --------------------------------
// Switching is a full page reload: the kernel (worker or not), the persisted
// convos index and the form state are all module-level, so a reload is the
// simple correct path — sync + stop the old kernel here, and let the boot
// after the reload acquire the next machine's lock and open its disk. A
// one-shot sessionStorage flag tells that boot to skip the picker once.
const pickerEl = $("picker");
const pickerListEl = $("picker-list");
const pickerMsgEl = $("picker-msg");
function machineMeta(m) {
	const mem = effectiveMemMiB(m),
		cpus = effectiveCpus(m);
	const memTxt = mem === m.memMiB ? `${mem} MiB RAM` : `${mem} MiB RAM (set ${m.memMiB})`;
	const cpuTxt = cpus === m.cpus ? `${cpus} CPU${cpus === 1 ? "" : "s"}` : `${cpus} CPU (set ${m.cpus})`;
	return `${memTxt} · ${cpuTxt} · ${providerLabel(m.provider)} · ${netLabel(m)}`;
}
function machineOptions(selected, kind) {
	const vals = kind === "mem" ? Array.from({ length: (MEM_MAX - MEM_MIN) / MEM_STEP + 1 }, (_, i) => MEM_MIN + i * MEM_STEP) : [1, 2, 3, 4];
	return vals.map((v) => `<option value="${v}"${v === selected ? " selected" : ""}>${kind === "mem" ? v + " MiB" : v}</option>`).join("");
}
function machineRow(m, { picker = false } = {}) {
	const row = document.createElement("div");
	row.className = "machine-row" + (m.id === activeMachineId ? " active" : "");
	const main = document.createElement("div");
	main.className = "machine-main";
	const title = document.createElement("b");
	title.textContent = m.name;
	const badges = document.createElement("span");
	if (m.id === activeMachineId) {
		const b = document.createElement("span");
		b.className = "badge";
		b.textContent = booted ? "current" : "last used";
		badges.appendChild(b);
	}
	if (machineInUse(m.id) && m.id !== heldLockFor) {
		const b = document.createElement("span");
		b.className = "badge warn";
		b.textContent = "in use in another tab";
		badges.appendChild(b);
	}
	title.appendChild(badges);
	const meta = document.createElement("small");
	meta.textContent = machineMeta(m);
	main.append(title, meta);
	row.appendChild(main);
	if (!picker && m.id === activeMachineId) {
		const edit = document.createElement("div");
		edit.className = "machine-edit";
		edit.innerHTML = `<label>RAM<select class="machine-mem-sel" data-id="${m.id}" aria-label="RAM">${machineOptions(m.memMiB, "mem")}</select></label><label>CPUs<select class="machine-cpu-sel" data-id="${m.id}" aria-label="CPUs">${machineOptions(m.cpus, "cpus")}</select></label>`;
		row.appendChild(edit);
	}
	const btns = document.createElement("div");
	btns.className = "machine-row-btns";
	const mk = (action, text, cls = "", disabled = false) => {
		const b = document.createElement("button");
		b.type = "button";
		b.className = "btn small " + cls;
		b.dataset.action = action;
		b.dataset.id = m.id;
		b.textContent = text;
		b.disabled = disabled;
		return b;
	};
	if (picker) {
		btns.appendChild(mk("open", booted ? "Switch" : "Open"));
	} else if (m.id !== activeMachineId) {
		btns.appendChild(mk("switch", "Switch"));
	} else {
		const cur = mk("current", "Current", "", true);
		btns.appendChild(cur);
	}
	if (!picker) btns.appendChild(mk("reset", "Reset disk", "danger"));
	const del = mk("delete", "Delete", "danger", machines.length <= 1);
	if (machines.length <= 1) del.title = "Keep at least one machine";
	if (m.id === activeMachineId && booted) del.title = "Switch to another machine first, then delete this one";
	btns.appendChild(del);
	row.appendChild(btns);
	return row;
}
function paintMachines() {
	const list = $("machine-list");
	if (!list) return;
	list.replaceChildren(...machines.map((m) => machineRow(m)));
	const act = activeMachine();
	$("machine-note").textContent =
		clampNotes(act) || "RAM and CPU changes apply on the next restart. In Direct mode the guest always gets 1 CPU; extra CPUs need Custom Wisp.";
	// A new machine copies the current machine's provider/model/network.
	const base = act || {};
	$("machine-form-note").textContent = base.provider
		? `Copies this machine's ${providerLabel(base.provider)} / ${netLabel(base)} setup.${clampNotes(base) ? " " + clampNotes(base) : ""}`
		: "";
}
function paintPicker(msg = "") {
	pickerListEl.replaceChildren(...machines.map((m) => machineRow(m, { picker: true })));
	pickerMsgEl.textContent = msg;
	pickerMsgEl.classList.toggle("hidden", !msg);
}
function showPicker(msg = "") {
	bootEl.classList.add("hidden");
	bootEl.classList.remove("done");
	pickerEl.classList.remove("hidden");
	$("picker-close").classList.toggle("hidden", !booted);
	setStatus("choose a machine", "", "machine");
	paintPicker(msg);
	bootEl.scrollTop = 0;
}
function hidePicker() {
	pickerEl.classList.add("hidden");
	if (!booted) bootEl.classList.remove("hidden");
}
function shouldShowPicker() {
	return machines.length > 1 || machines.some((m) => machineInUse(m.id));
}
async function switchMachine(id) {
	const m = machineById(id);
	if (!m) return;
	if (turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	if (id === activeMachineId && booted) {
		hidePicker();
		closeSettings();
		return;
	}
	try {
		await kernel?.sync?.({ timeout: 15000 });
	} catch {}
	try {
		await kernel?.stop?.();
	} catch {}
	stopHeartbeat(true);
	activeMachineId = id;
	try {
		sessionStorage.setItem("bayang.bootMachine", id);
	} catch {}
	updateMachine(id, { lastUsed: Date.now() });
	persistMachines();
	location.reload();
}
function createMachine(opts = {}) {
	const base = activeMachine() || {};
	let name = String(opts.name || "")
		.trim()
		.slice(0, 40);
	if (!name) {
		let n = machines.length + 1;
		name = `Machine ${n}`;
		while (machines.some((m) => m.name === name)) {
			n++;
			name = `Machine ${n}`;
		}
	}
	const m = sanitizeMachine({
		id: newMachineId(),
		name,
		memMiB: opts.memMiB ?? base.memMiB,
		cpus: opts.cpus ?? base.cpus,
		provider: base.provider || "openrouter",
		model: base.model || "",
		net: base.net || "fetch",
		wisp: base.wisp || "",
		createdAt: Date.now(),
		lastUsed: 0,
	});
	machines.push(m);
	persistMachines();
	return m;
}
async function deleteMachine(id) {
	const m = machineById(id);
	if (!m) return false;
	if (machines.length <= 1) {
		toast("Keep at least one machine");
		return false;
	}
	if (id === activeMachineId && booted) {
		toast("Switch to another machine first, then delete this one");
		return false;
	}
	if (machineInUse(id) && id !== heldLockFor) {
		toast(`“${m.name}” is in use in another tab`);
		return false;
	}
	if (!(await removeMachineDisks(m))) {
		toast(`Could not delete the disk for “${m.name}” — it may be open in another tab`);
		return false;
	}
	localStorage.removeItem(envKeyFor(id));
	localStorage.removeItem(`bayang.convos.${id}`);
	if (id === "default") localStorage.removeItem("bayang.convos");
	localStorage.removeItem(lockKeyFor(id));
	machines = machines.filter((x) => x.id !== id);
	if (activeMachineId === id) activeMachineId = (machines.find((x) => x.id === "default") || machines[0]).id;
	persistMachines();
	return true;
}
async function resetMachineDisk(m) {
	if (!m) return;
	if (m.id !== activeMachineId && machineInUse(m.id)) {
		toast(`“${m.name}” is in use in another tab`);
		return;
	}
	localStorage.removeItem(`bayang.convos.${m.id}`);
	if (m.id === "default") localStorage.removeItem("bayang.convos");
	if (m.id !== activeMachineId) {
		if (!(await removeMachineDisks(m))) {
			toast(`Could not reset the disk for “${m.name}”`);
			return;
		}
		toast(`Disk reset for ${m.name}`);
		paintMachines();
		return;
	}
	// The running machine: a new disk name (default) or a forgotten disk
	// (others) is a new disk; stop the kernel first, then reload into it.
	if (turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	if (m.id === "default") localStorage.setItem(GEN_KEY, String(diskGen() + 1));
	try {
		await kernel?.sync?.({ timeout: 15000 });
	} catch {}
	try {
		await kernel?.stop?.();
	} catch {}
	if (m.id !== "default") await removeMachineDisks(m);
	location.reload();
}
function armDelete(btn, label) {
	if (btn.dataset.armed) return true;
	btn.dataset.armed = "1";
	btn.textContent = "Click again to delete";
	btn.classList.add("armed");
	setTimeout(() => {
		if (btn.isConnected) {
			delete btn.dataset.armed;
			btn.textContent = label;
			btn.classList.remove("armed");
		}
	}, 4000);
	return false;
}
async function machineAction(action, id, btn) {
	const m = machineById(id);
	if (!m) return;
	if (action === "open" || action === "switch") {
		await switchMachine(id);
		return;
	}
	if (action === "reset") {
		if (btn && !btn.dataset.armed) {
			btn.dataset.armed = "1";
			const old = btn.textContent;
			btn.textContent = "Click again";
			btn.classList.add("armed");
			setTimeout(() => {
				if (btn.isConnected) {
					delete btn.dataset.armed;
					btn.textContent = old;
					btn.classList.remove("armed");
				}
			}, 4000);
			return;
		}
		await resetMachineDisk(m);
		return;
	}
	if (action === "delete") {
		if (btn && !armDelete(btn, "Delete")) return;
		if (await deleteMachine(id)) {
			toast(`Deleted ${m.name}`);
			if (!pickerEl.classList.contains("hidden")) paintPicker(`Deleted “${m.name}”.`);
			else paintMachines();
		}
	}
}
$("machine-list").addEventListener("click", (e) => {
	const b = e.target.closest("button[data-action]");
	if (b) machineAction(b.dataset.action, b.dataset.id, b);
});
$("machine-list").addEventListener("change", (e) => {
	const sel = e.target.closest("select[data-id]");
	if (!sel) return;
	if (sel.classList.contains("machine-mem-sel")) updateMachine(sel.dataset.id, { memMiB: Number(sel.value) });
	else updateMachine(sel.dataset.id, { cpus: Number(sel.value) });
	toast("Applies on the next restart");
	paintMachines();
});
pickerListEl.addEventListener("click", (e) => {
	const b = e.target.closest("button[data-action]");
	if (b) machineAction(b.dataset.action, b.dataset.id, b);
});
$("machine-switch").addEventListener("click", () => showPicker());
$("picker-close").addEventListener("click", () => {
	hidePicker();
	paintPicker();
});
$("picker-new").addEventListener("click", () => {
	if (turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	switchMachine(createMachine().id);
});
$("machine-new").addEventListener("click", () => {
	if (turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	const m = createMachine({ name: $("machine-name").value, memMiB: Number($("machine-mem").value), cpus: Number($("machine-cpus").value) });
	$("machine-name").value = "";
	switchMachine(m.id);
});
$("machine-mem").innerHTML = machineOptions(2048, "mem");
$("machine-cpus").innerHTML = machineOptions(1, "cpus");

// ---- Settings → Environment ----------------------------------------------
// Per-machine variables for the agent's shell. They live in
// bayang.env.<machineId> (never in the machine record, never in the export),
// and every turn hands them to the `kelir run` spawn, so a change applies to
// the next message without a restart. Rows are saved as they are edited.
let envRows = loadEnv(localStorage, activeMachineId);
function envError(msg = "") {
	const el = $("env-err");
	el.textContent = msg;
	el.classList.toggle("hidden", !msg);
}
function persistEnv() {
	envRows = saveEnv(localStorage, activeMachineId, envRows);
	paintEnv();
}
function envRow(r, i) {
	const row = document.createElement("div");
	row.className = "env-row";
	row.dataset.i = String(i);
	const name = document.createElement("input");
	name.type = "text";
	name.className = "env-name";
	name.value = r.name;
	name.spellcheck = false;
	name.autocapitalize = "off";
	name.autocomplete = "off";
	name.setAttribute("aria-label", "Variable name");
	const value = document.createElement("div");
	value.className = "key-row";
	const val = document.createElement("input");
	val.type = "password";
	val.className = "env-value";
	val.value = r.value;
	val.spellcheck = false;
	val.autocapitalize = "off";
	val.autocomplete = "off";
	val.setAttribute("aria-label", `Value of ${r.name}`);
	const eye = document.createElement("button");
	eye.type = "button";
	eye.className = "icon-btn env-eye";
	eye.title = "Show or hide the value";
	eye.setAttribute("aria-label", "Show or hide the value");
	eye.innerHTML = icon("eye");
	value.append(val, eye);
	if (nameProblem(r.name)) row.classList.add("bad");
	const del = document.createElement("button");
	del.type = "button";
	del.className = "btn small danger env-del";
	del.textContent = "Remove";
	del.title = `Remove ${r.name}`;
	row.append(name, value, del);
	return row;
}
function paintEnv() {
	const list = $("env-list");
	list.replaceChildren(...envRows.map((r, i) => envRow(r, i)));
	$("env-empty").classList.toggle("hidden", envRows.length > 0);
	$("env-add").disabled = envRows.length >= ENV_MAX;
	$("env-name").disabled = envRows.length >= ENV_MAX;
	$("env-value").disabled = envRows.length >= ENV_MAX;
	const m = activeMachine();
	$("env-machine-note").innerHTML = `<small>These belong to <b>${esc(m?.name || "this machine")}</b>. Switching machine shows that machine's list.</small>`;
}
$("env-list").addEventListener("input", (e) => {
	const row = e.target.closest(".env-row");
	if (!row) return;
	const i = Number(row.dataset.i);
	const r = envRows[i];
	if (!r) return;
	const name = row.querySelector(".env-name");
	const val = row.querySelector(".env-value");
	// Edit the draft only: an invalid name must not wipe the stored row, and a
	// half-typed name ("GITH") would otherwise be saved and rejected silently.
	if (name && name === e.target) r.name = name.value;
	if (val && val === e.target) r.value = val.value;
	row.classList.toggle("bad", !!nameProblem(r.name));
});
$("env-list").addEventListener("change", (e) => {
	const row = e.target.closest(".env-row");
	if (!row) return;
	const i = Number(row.dataset.i);
	const r = envRows[i];
	if (!r) return;
	const problem = nameProblem(r.name);
	if (problem) {
		envError(problem);
		return;
	}
	envError("");
	persistEnv();
	toast(`${r.name.trim()} saved — applies to the next message`);
});
$("env-list").addEventListener("click", (e) => {
	const row = e.target.closest(".env-row");
	if (!row) return;
	if (e.target.closest(".env-eye")) {
		const val = row.querySelector(".env-value");
		const show = val.type === "password";
		val.type = show ? "text" : "password";
		row.querySelector(".env-eye use").setAttribute("href", show ? "#i-eyeoff" : "#i-eye");
		return;
	}
	if (!e.target.closest(".env-del")) return;
	const i = Number(row.dataset.i);
	const gone = envRows[i];
	envRows = envRows.filter((_, x) => x !== i);
	persistEnv();
	if (gone) toast(`${gone.name} removed`);
});
function addEnvRow() {
	const name = $("env-name").value.trim();
	const value = $("env-value").value;
	if (!name) {
		envError("Give the variable a name.");
		$("env-name").focus();
		return;
	}
	const problem = nameProblem(name);
	if (problem) {
		envError(problem);
		return;
	}
	if (envRows.some((r) => r.name === name)) {
		envError(`${name} is already in the list: edit its value instead.`);
		return;
	}
	if (envRows.length >= ENV_MAX) {
		envError(`A machine can have at most ${ENV_MAX} variables.`);
		return;
	}
	envError("");
	envRows = [...envRows, { name, value }];
	$("env-name").value = "";
	$("env-value").value = "";
	persistEnv();
	toast(`${name} added — applies to the next message`);
	$("env-name").focus();
}
$("env-add").addEventListener("click", addEnvRow);
$("env-name").addEventListener("keydown", (e) => {
	if (e.key === "Enter") {
		e.preventDefault();
		$("env-value").focus();
	}
});
$("env-value").addEventListener("keydown", (e) => {
	if (e.key === "Enter") {
		e.preventDefault();
		addEnvRow();
	}
});
$("env-eye").addEventListener("click", () => {
	const v = $("env-value");
	const show = v.type === "password";
	v.type = show ? "text" : "password";
	$("env-eye").querySelector("use").setAttribute("href", show ? "#i-eyeoff" : "#i-eye");
});
/** The active machine's variables, read fresh: a turn must not use a stale list. */
const activeEnv = () => envMap(loadEnv(localStorage, activeMachineId));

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
	if (isErr) {
		d.className = "err";
		bootEl.classList.add("failed");
	}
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

// ---- chat rendering ------------------------------------------------------
// One DOM view per conversation, all inside #log, only the active one shown.
// A turn renders into its own convo's view whether or not it is on screen, so
// switching chats never disturbs a running turn (and switching back needs no
// replay-while-running dance). A finished convo's view is dropped when you
// switch away from it — the next visit replays its events.jsonl, as before —
// which bounds the retained DOM to the active convo plus any still running.
// `embeds` is the apps mounted in this view's bubbles (src/apps/embed.ts): they
// are torn down with the view, because a mount is a running script.
// `embedsReserved` counts the slots a mount pass has claimed but not yet filled,
// so two passes in one tick cannot both spend the same last slot (see
// upgradeEmbeds).
const emptyNode = $("empty");
const views = new Map(); // convoId -> {id, el, flowEl, callEls, typingEl, replayed, embeds}
function viewFor(id) {
	let v = views.get(id);
	if (v) return v;
	const el = document.createElement("div");
	el.className = "convo-view";
	el.hidden = id !== convos.active;
	v = { id, el, flowEl: null, callEls: new Map(), typingEl: null, replayed: false, embeds: new Map(), embedsReserved: 0 };
	views.set(id, v);
	logEl.appendChild(el);
	return v;
}
function activeView() {
	return viewFor(convos.active);
}
function dropView(id) {
	const v = views.get(id);
	if (!v || turns.has(id)) return; // a running turn keeps its view, hidden or not
	clearEmbeds(v);
	v.el.remove();
	views.delete(id);
}
function clearEmpty() {
	emptyNode.remove();
}
function resetView(view) {
	clearEmbeds(view);
	view.el.replaceChildren();
	view.flowEl = null;
	view.callEls = new Map();
	syncTyping(view);
}
function flowFor(view) {
	if (!view.flowEl) {
		view.flowEl = document.createElement("div");
		view.flowEl.className = "flow";
		view.el.appendChild(view.flowEl);
	}
	return view.flowEl;
}
function flow() {
	return flowFor(activeView());
}
const viewIsActive = (view) => view.id === convos.active;

function addMessage(role, text, opts = {}) {
	const view = opts.view || activeView();
	clearEmpty();
	const wrap = document.createElement("div");
	wrap.className = `msg ${role}`;
	const body = document.createElement("div");
	body.className = "body";
	if (role === "agent") {
		body.innerHTML = renderMarkdown(text);
		// Code blocks start as escaped text and gain their colours when the grammar
		// module arrives; the message never waits for it. Local markdown images
		// likewise start as captions and gain their bytes from the guest. An app
		// embed is not upgraded here: it runs a script, so it is left to the mount
		// pass below, once the bubble is in the document.
		upgradeCode(body);
		upgradeImages(body, { loadGuestImage, cacheKey: activeMachineId || "" });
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
	if (role === "user") view.el.appendChild(wrap);
	else flowFor(view).appendChild(wrap);
	if (viewIsActive(view)) scrollDown(role === "user");
	// Mounted last, and only now that the bubble is in the document: a mount reads
	// its app from the guest (an await), and a frame whose element is not yet
	// attached has nowhere to put the result. An inline app renders with no await
	// at all and would be dropped by the same check.
	//
	// There is no "wait for the turn" flag here: a bubble's text is always a whole
	// step's, and a fence that is still open (the shape a streamed reply has) is
	// rendered as code by markdown.ts, so it produces no marker to mount.
	if (role === "agent") upgradeEmbeds(body, view);
	return body;
}

function callTitle(info) {
	const input = info?.input || {};
	const name = info?.name || "bash";
	const human = input.description || (name === "bash" ? "" : input.path || "");
	if (human) return human;
	if (name === "bash") {
		const cmd = String(input.command || "")
			.split("\n")[0]
			.trim();
		return cmd ? cmd.slice(0, 120) : "bash";
	}
	return name;
}

function addCall(info, view = activeView()) {
	clearEmpty();
	const el = document.createElement("div");
	el.className = "call running";
	el.innerHTML =
		`<button type="button" class="head" aria-expanded="false"><span class="ico">${icon("check", "ok")}${icon("x", "bad")}</span>` +
		`<span class="title"></span><span class="state"></span>${icon("chev", "chev")}</button>` +
		`<div class="out-wrap"><div class="out"><div class="out-in"><pre class="cmd"></pre><pre class="output"></pre></div></div></div>`;
	const head = el.querySelector(".head");
	el._view = view;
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
	flowFor(view).appendChild(el);
	syncTyping(view);
	if (viewIsActive(view)) scrollDown();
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
	setCallState(el._state, failed ? "failed" : "ok", failed ? `exit ${ev.exit_code}` : "ok");
	const result = String(ev.result ?? "");
	const shown = result.length > 8000 ? result.slice(0, 8000) + "\n… (truncated)" : result;
	el._output.textContent = shown;
	if (el._view && viewIsActive(el._view)) scrollDown();
	if (el._view) syncTyping(el._view);
}

function addNote(text, cls = "", view = activeView()) {
	clearEmpty();
	const el = document.createElement("div");
	el.className = "turn-note " + cls;
	el.textContent = text;
	flowFor(view).appendChild(el);
	if (viewIsActive(view)) scrollDown();
	return el;
}

// the three dots shown while the agent is working and no call is running
function syncTyping(view) {
	if (!view) return;
	const want = turns.has(view.id) && !view.el.querySelector(".call.running");
	if (!want) {
		view.typingEl?.remove();
		view.typingEl = null;
		return;
	}
	if (!view.typingEl) {
		view.typingEl = document.createElement("div");
		view.typingEl.className = "typing";
		view.typingEl.setAttribute("aria-label", "thinking");
		view.typingEl.innerHTML = "<i></i><i></i><i></i>";
	}
	flowFor(view).appendChild(view.typingEl);
	if (viewIsActive(view)) scrollDown();
}

// copy buttons, one delegated listener
function copy(text, btn) {
	const label = btn?.querySelector("span");
	navigator.clipboard?.writeText(text).then(
		() => {
			if (label) {
				label.textContent = "Copied";
				setTimeout(() => (label.textContent = "Copy"), 1400);
			}
			toast("Copied to clipboard");
		},
		() => {
			if (label) {
				label.textContent = "Copy";
			}
			toast("Could not copy: select the line");
		},
	);
}
document.addEventListener("click", (e) => {
	const b = e.target.closest?.(".copy[data-code]");
	if (!b) return;
	e.preventDefault();
	copy(b.getAttribute("data-code") || "", b);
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

// One guest-local markdown image (`![shot](uploads/shot.png)`) -> its bytes,
// for upgradeImages in markdown.ts. Reads as the guest user, through maxBuffer
// like the home export below; the caller sniffs the bytes before they may
// become a blob: URL, so a renamed text file can never pose as a picture.
// 3 = no such file, 4 = over the cap (checked in the guest, before any byte
// crosses); other failures resolve null too, past the caption.
async function loadGuestImage(path) {
	if (!kernel) return null;
	const bytes = await kernel.exec("sh", ["-lc", LOAD_GUEST_IMAGE_CMD], {
		env: { HOME: EMPTY, BAYANG_IMG: String(path || "") },
		encoding: "buffer",
		maxBuffer: MAX_GUEST_IMAGE_BYTES + 65536,
		timeout: 60000,
	});
	if (bytes.exitCode === 3 || bytes.exitCode === 4) return null;
	if (bytes.exitCode !== 0 || !bytes.stdout || !bytes.stdout.length) return null;
	const out = bytes.stdout instanceof Uint8Array ? bytes.stdout : new Uint8Array(bytes.stdout);
	return out.length > MAX_GUEST_IMAGE_BYTES ? null : out;
}

const LOAD_GUEST_IMAGE_CMD = [
	"f=$BAYANG_IMG",
	"case $f in /*) ;; *) f=$HOME/$f ;; esac",
	"[ -f \"$f\" ] || exit 3",
	`sz=$(wc -c < "$f" | tr -d ' ')`,
	`[ "$sz" -le ${MAX_GUEST_IMAGE_BYTES} ] || exit 4`,
	'cat "$f"',
].join("; ");

async function setupGuest() {
	// bash, git, curl, python3 and kelir are baked into the image; only the
	// per-user config lives on the data disk.
	// The image also carries kelir's base prompt (its own prompt.md plus the
	// guest's runtime facts) at ~/.config/kelir/prompt.md. The baked copy carries
	// a "bayang-prompt N" marker: a disk whose prompt lacks the current N (none
	// at all, or an older image's) gets the baked one, the old file kept as
	// prompt.md.bak. A prompt with the marker is the agent's own and is left alone.
	const ver = await sh(
		"mkdir -p ~/.config/kelir && { [ -f ~/.config/kelir/config.toml ] || cat > ~/.config/kelir/config.toml <<'EOF'\n" +
			CONFIG_TOML +
			"EOF\n}; P=~/.config/kelir/prompt.md; grep -q 'bayang-prompt 4' $P 2>/dev/null || { [ -f $P ] && cp $P $P.bak; cp /etc/skel/.config/kelir/prompt.md $P 2>/dev/null; }; kelir --version",
	);
	if (ver.code !== 0) throw new Error("kelir is not in the image: " + ver.out);
	const kelirVer = ver.out.split("\n").pop().trim();
	bootLog("Agent ready · " + kelirVer);
}

// ---- apps: pages kelir wrote, loaded into this page ---------------------
// An app is ~/apps/<slug>/index.html on the machine's disk: one file, all
// inline. bayang scans for them when the view opens, reads the one that was
// picked, and transplants it into #app-root (no iframe, no server). The bridge
// that hands it `window.bayang` is installed by the open path too — before any
// app script runs.
const appsEl = $("apps");
const appRootEl = $("app-root");
const appsListEl = $("apps-list");
const appsPaneEl = appsEl.querySelector(".apps-list-pane");
const appViewEl = $("apps-view");
const isAppsOpen = () => appsEl.classList.contains("open");
let appsState = { apps: [], strays: [], busy: false, error: "" };
// The app in #app-root: { slug, mounted, info } — one at a time, by design.
let openAppState = null;

/** Read a file from an app's directory, guarded inside the guest. */
const LOAD_APP_FILE_CMD = ['f=$BAYANG_PATH', '[ -f "$f" ] || exit 3', 'sz=$(wc -c < "$f" | tr -d \' \')', '[ "$sz" -le "$BAYANG_MAX" ] || exit 4', 'cat "$f"'].join("; ");

/**
 * Text of one file in an app's dir. The size guard runs in the guest (3 =
 * missing, 4 = over cap) as loadGuestImage does, so no bytes cross before the
 * guest has said they are small enough. `optional` maps a missing file to null.
 */
async function readAppFile(slug, name, cap, { optional = false } = {}) {
	const path = `${appDir(slug)}/${name}`;
	const r = await kernel.exec("sh", ["-lc", LOAD_APP_FILE_CMD], {
		env: { HOME: EMPTY, BAYANG_PATH: path, BAYANG_MAX: String(cap) },
		timeout: 60000,
		maxBuffer: cap + 65536,
	});
	if (r.exitCode === 3) {
		if (optional) return null;
		throw new Error(`${path} is gone`);
	}
	if (r.exitCode === 4) throw new Error(`${path} is over ${sizeText(cap)}`);
	if (r.exitCode !== 0) throw new Error(`${path}: ${(r.stderr || "").trim() || `exit ${r.exitCode}`}`);
	return typeof r.stdout === "string" ? r.stdout : new TextDecoder().decode(r.stdout ?? new Uint8Array());
}

/** The scan, plus each app's manifest and <title>, for a real name. */
async function readApps() {
	const scan = await kernel.exec("sh", ["-lc", SCAN_CMD], { env: { HOME: EMPTY, BAYANG_APPS: APPS_DIR }, timeout: 60000, maxBuffer: 1 << 20 });
	const { apps, strays } = parseScan(scan.stdout);
	const described = await Promise.all(
		apps.map(async (a) => {
			try {
				const html = await readAppFile(a.slug, "index.html", APP_HTML_MAX);
				const info = infoFromTitle(a.slug, titleOf(html), a.size, a.mtime);
				const man = await readAppFile(a.slug, "manifest.json", 64 * 1024, { optional: true });
				if (man) {
					try {
						Object.assign(info, sanitizeManifest(JSON.parse(man), a.slug, titleOf(html)));
					} catch {
						/* a broken manifest is not an error: the title already named it */
					}
				}
				return info;
			} catch {
				return infoFromTitle(a.slug, "", a.size, a.mtime);
			}
		}),
	);
	return { apps: described, strays };
}

function appCard(info) {
	const meta = [sizeText(info.size), agoText(info.mtime)].filter(Boolean).join(" · ");
	return `<button type="button" class="app-card" role="listitem" data-slug="${esc(info.slug)}">
		<span class="app-card-name">${esc(info.name)}</span>
		<span class="app-card-desc">${esc(info.description || `~/apps/${info.slug}`)}</span>
		<span class="app-card-meta">${esc(meta)}</span>
	</button>`;
}

function paintApps() {
	const { apps, strays, busy, error } = appsState;
	appsListEl.innerHTML = apps.map(appCard).join("");
	appsListEl.classList.toggle("hidden", apps.length === 0);
	const straysEl = $("apps-strays");
	straysEl.classList.toggle("hidden", strays.length === 0);
	straysEl.innerHTML = strays.length
		? `<p>Not an app — a file, not a folder with an <code>index.html</code>: ${strays.map((s) => `<code>${esc(s.name)}</code>`).join(", ")}</p>`
		: "";
	const errEl = $("apps-error");
	errEl.textContent = error;
	errEl.classList.toggle("hidden", !error);
	$("apps-empty").classList.toggle("hidden", apps.length > 0 || busy || !!error);
	$("apps-reload").disabled = busy;
	$("apps-sub").textContent = error
		? "This machine's ~/apps could not be read"
		: apps.length === 1
			? "1 app on this machine"
			: apps.length > 1
				? `${apps.length} apps on this machine`
				: "Pages kelir wrote for this machine";
}

/** Rescan and repaint: on open, on Refresh, and on Back from an app. */
async function refreshApps() {
	if (!booted || !kernel) return;
	appsState = { ...appsState, busy: true, error: "" };
	paintApps();
	try {
		const { apps, strays } = await readApps();
		appsState = { apps, strays, busy: false, error: "" };
	} catch (e) {
		appsState = { ...appsState, busy: false, error: "Could not read ~/apps: " + (e.message || e) };
	}
	paintApps();
}

function openApps() {
	if (!booted) return;
	if (isSettingsOpen()) closeSettings();
	if (!isDesktop()) setDrawer(false);
	showAppsList();
	document.body.classList.add("view-apps");
	appsEl.classList.add("open");
	appsEl.classList.remove("hidden");
	syncNav();
	refreshApps();
}

function closeApps() {
	closeApp();
	appsEl.classList.remove("open");
	appsEl.classList.add("hidden");
	document.body.classList.remove("view-apps");
	syncNav();
}

function showAppsList() {
	appViewEl.classList.add("hidden");
	appsPaneEl.classList.remove("hidden");
}

/** Open one app: read its HTML, install window.bayang, then run its scripts. */
async function openApp(slug) {
	const clean = validSlug(slug);
	if (!clean || !booted) return;
	closeApp();
	const info = appsState.apps.find((a) => a.slug === clean) || infoFromTitle(clean, "", 0, 0);
	$("app-title").textContent = info.name;
	$("app-slug").textContent = `~/apps/${clean}`;
	$("app-log").replaceChildren();
	appViewEl.classList.remove("hidden");
	appsPaneEl.classList.add("hidden");
	appRootEl.innerHTML = '<p class="app-loading">Reading the app…</p>';
	let html;
	try {
		html = await readAppFile(clean, "index.html", APP_HTML_MAX);
	} catch (e) {
		appRootEl.innerHTML = `<div class="app-fail"><p>Could not open <code>~/apps/${esc(clean)}</code>.</p><p>${esc(e.message || String(e))}</p><button type="button" class="btn" data-app-back>Back to apps</button></div>`;
		return;
	}
	// window.bayang is bound to this app before any of its scripts run, and
	// removed when the app is closed (see installBridge in the bridge issue).
	appRootEl.replaceChildren();
	installBridge(clean);
	const mounted = mountApp(planApp(html, clean), { slug: clean, root: appRootEl, head: document.head });
	openAppState = { slug: clean, mounted, info };
	mounted.ready.then(() => {
		const f = mounted.failed;
		if (!f) return;
		const p = document.createElement("p");
		p.className = "app-fail-line";
		p.textContent = `The app's ${f.kind} script failed: ${f.message}`;
		appRootEl.append(p);
	});
}

// window.bayang, the page's global bridge. There is one window and there can be
// several live apps — the viewer's and up to EMBED_MAX apps mounted in a chat —
// so every mount gets its OWN bridge as a lexical binding (loader.ts: a classic
// script is called with `bayang` as its parameter, a module gets it as an
// import). This global is the fallback for the two things a binding cannot
// reach: `window.bayang` spelled out, and a callback that runs after the mount
// was torn down. It answers with the viewer's bridge while the viewer has an
// app open, and with the first live mount's otherwise — never with a disposed
// one, because a disposed bridge rejects every call. See image/docs/apps.md for
// what an app may and may not rely on.
let viewerBridge = null;
/** An app's own `window.bayang = …` still wins, as it did before; a mount resets it. */
let bayangOverride = null;
function installBridge(slug) {
	uninstallBridge();
	const log = $("app-log");
	viewerBridge = createBridge({
		exec: (file, args, opts) => kernel.exec(file, args, opts),
		appDir: appDir(slug),
		// A write is only real once the data disk is flushed: same coalesced
		// sync a turn end uses, so an app's state survives the tab closing.
		onWrite: () => scheduleSync(),
		onCall: (c) => {
			const line = document.createElement("div");
			line.className = "app-log-line" + (c.ok ? "" : " err");
			const cmd = document.createElement("span");
			cmd.className = "app-log-cmd";
			cmd.textContent = c.label;
			line.append(cmd, `  ${c.code === null ? "error" : `exit ${c.code}`} · ${c.ms} ms`);
			log.append(line);
			while (log.childElementCount > 60) log.firstElementChild.remove();
			log.scrollTop = log.scrollHeight;
		},
	});
	syncBayangGlobal();
}

function uninstallBridge() {
	if (!viewerBridge) return;
	try {
		viewerBridge.dispose(); // runs the app's onCleanup callbacks, in reverse
	} catch (e) {
		console.warn("app cleanup failed", e);
	}
	viewerBridge = null;
	syncBayangGlobal();
}

/** The bridge `window.bayang` should answer with right now, or null. */
function currentBridge() {
	if (bayangOverride) return bayangOverride;
	if (viewerBridge) return viewerBridge;
	for (const b of mountRegistry().values()) return b;
	return null;
}

/** Re-point the global at the live bridge (see the comment above installBridge). */
function syncBayangGlobal() {
	bayangOverride = null;
	if (!currentBridge()) {
		try {
			delete window.bayang;
		} catch {
			window.bayang = undefined;
		}
		return;
	}
	if (!Object.getOwnPropertyDescriptor(window, "bayang")?.get) {
		Object.defineProperty(window, "bayang", {
			configurable: true,
			enumerable: true,
			get: () => currentBridge(),
			set: (v) => {
				bayangOverride = v;
			},
		});
	}
}

/** Leave the viewer: tear the app down, then rescan (the list may have moved). */
function closeApp() {
	const state = openAppState;
	openAppState = null;
	uninstallBridge();
	try {
		state?.mounted?.destroy?.();
	} catch (e) {
		console.warn("app teardown failed", e);
	}
	removeAllApps(document, appRootEl);
	appRootEl.replaceChildren();
	$("app-log").replaceChildren();
	showAppsList();
}

// ---- apps embedded in a message -----------------------------------------
// A reply can say `![](app:system-info)`, ```app <slug>``` or ```html-app …```;
// markdown.ts turns each into an inert marker (src/apps/embed.ts) and this is
// the pass that makes it a live app, right there in the bubble — the same
// loader, the same bridge, no iframe and no server, exactly like the Apps view.
//
// What it takes to be correct here, and why each piece exists:
//   - it runs when the message's DOM exists (addMessage, and only for a bubble
//     whose text is complete), never per streamed token;
//   - one marker mounts once: data-app-state is claimed before the first await,
//     and a re-render builds fresh markers anyway;
//   - the mounts belong to the conversation view (view.embeds), so a view reset,
//     a dropped view, a deleted chat or a machine switch tears them down with
//     their cleanups and their style tags;
//   - each mount gets its own bridge (loader.ts `binding`), and the global
//     follows the live mounts (see syncBayangGlobal);
//   - the cap is per view (EMBED_MAX), and everything over it, broken or failed
//     gets a visible line or box in place — never a blank.

/** Mount the markers in one just-rendered message body. */
async function upgradeEmbeds(root, view) {
	if (!kernel || !booted || !view) return;
	const plan = planEmbeds(root, {
		limit: embedRoom(view.embeds?.size ?? 0, view.embedsReserved ?? 0),
		inlineHtml: (el) => embedInfo(el)?.html ?? null,
	});
	for (const { el, reason } of plan.bad) {
		el.setAttribute(STATE_ATTR, "bad");
		el.innerHTML = noticeHtml({ reason });
	}
	for (const { el, reason } of plan.overflow) {
		const slug = el.getAttribute(SLOT_ATTR) || "";
		el.setAttribute(STATE_ATTR, "overflow");
		el.innerHTML = noticeHtml({ reason, slug: validSlug(slug) ? slug : "", what: el.hasAttribute(INLINE_ATTR) ? "inline app" : `~/apps/${slug}` });
	}
	// The slots are claimed NOW, before the first await, not as each mount
	// finishes: a mount reads its app from the guest, so two bodies mounting in
	// the same tick (two steps of one turn, a replay racing a live bubble) would
	// otherwise both read a full cap and start twice as many apps as allowed.
	view.embedsReserved = (view.embedsReserved ?? 0) + plan.live.length;
	for (const task of plan.live) {
		task.el.setAttribute(STATE_ATTR, "loading");
		try {
			await mountEmbed(task, view);
		} finally {
			view.embedsReserved = Math.max(0, (view.embedsReserved ?? 0) - 1);
		}
	}
}

/** One marker: read the app (or take the fence body), then mount it in a frame. */
async function mountEmbed(task, view) {
	const inline = task.kind === "inline";
	const name0 = inline ? "Inline app" : task.slug;
	task.el.innerHTML = frameHtml({ slug: task.slug, name: name0, inline });
	const body = task.el.querySelector(".md-app-body");
	task.el.setAttribute(STATE_ATTR, "mounted");
	let html = task.html;
	let info = null;
	if (!inline) {
		try {
			html = await readAppFile(task.slug, "index.html", APP_HTML_MAX);
			info = infoFromTitle(task.slug, titleOf(html), 0, 0);
			const man = await readAppFile(task.slug, "manifest.json", 64 * 1024, { optional: true }).catch(() => null);
			if (man) {
				try {
					Object.assign(info, sanitizeManifest(JSON.parse(man), task.slug, titleOf(html)));
				} catch {
					/* a broken manifest is not an error: the title named it */
				}
			}
		} catch (e) {
			failEmbed(task, { what: `~/apps/${task.slug}`, message: e?.message || String(e), slug: task.slug });
			return;
		}
	}
	if (!body?.isConnected) return; // the view went away while we read the app
	// The frame's header gains the app's real name (and the app's own <title> is
	// not transplanted — planApp keeps only <body>).
	if (info) task.el.querySelector(".md-app-name").textContent = info.name;
	const mountId = `${view.id}#${task.id}-${++embedSeq}`;
	let bridge;
	try {
		bridge = createBridge({
			exec: (file, args, opts) => kernel.exec(file, args, opts),
			// An app embedded from a reply is not on the disk; the guest home is
			// what a person's own shell starts in, so relative paths still mean
			// what they look like.
			appDir: inline ? "/home/user" : appDir(task.slug),
			onWrite: () => scheduleSync(),
		});
	} catch (e) {
		failEmbed(task, { what: inline ? "inline app" : `~/apps/${task.slug}`, message: e?.message || String(e), slug: inline ? "" : task.slug });
		return;
	}
	const mounted = mountApp(planApp(html, inline ? `embed-${embedSeq}` : task.slug), {
		slug: inline ? `embed-${embedSeq}` : task.slug,
		root: body,
		head: document.head,
		binding: bridge,
		mountId,
	});
	syncBayangGlobal();
	view.embeds.set(mountId, { bridge, mounted, el: task.el });
	mounted.ready.then(() => {
		if (!view.embeds.has(mountId)) return; // torn down before its scripts settled
		const f = mounted.failed;
		if (!f) return;
		const p = document.createElement("p");
		p.className = "md-app-fail-line";
		p.textContent = `The app's ${f.kind} script failed: ${f.message}`;
		body.append(p);
	});
}

let embedSeq = 0;

/** Replace a marker with the failure box: the app never loaded, and says why. */
function failEmbed(task, { what, message, slug }) {
	task.el.setAttribute(STATE_ATTR, "failed");
	task.el.innerHTML = failureHtml({ slug, what, message });
}

/**
 * Tear down every embed a conversation view holds: the app's cleanups in
 * reverse, its tagged styles and wrapper, and its bridge.
 *
 * A view that is hidden but kept — a running turn's, which must keep its
 * transcript — is a view whose apps would otherwise still be live: a timer
 * still firing, a shell still running, a listener still attached, in a
 * conversation nobody is looking at. So the markup left behind is the marker
 * with its frame still drawn but its body emptied: coming back to the view
 * replays it (or re-renders the step), which mounts the app freshly.
 */
function clearEmbeds(view) {
	if (!view?.embeds?.size) return;
	for (const [id, e] of [...view.embeds]) {
		view.embeds.delete(id);
		try {
			e.bridge?.dispose?.(); // the app's onCleanup callbacks, in reverse
		} catch (err) {
			console.warn("embedded app cleanup failed", err);
		}
		try {
			e.mounted?.destroy?.(); // tagged styles, the wrapper, the registry entry
		} catch (err) {
			console.warn("embedded app teardown failed", err);
		}
		// The marker keeps its frame, so the bubble does not reflow under a person
		// who is reading it; only the body goes, and the state says so.
		const el = e.el;
		if (!el?.isConnected) continue;
		const body = el.querySelector(".md-app-body");
		if (body) body.replaceChildren();
		el.setAttribute(STATE_ATTR, "unmounted");
	}
	syncBayangGlobal();
}

/**
 * Mount whatever a view's frames left unmounted: the other half of
 * clearEmbeds. Called when a kept view becomes visible again (a switch back to a
 * running turn) and after a replay, so an app never comes back as an empty
 * frame. Each frame is reset to a fresh marker first, so the mount is a normal
 * one — same nonce rules, same cap, same failure box.
 */
function remountEmbeds(view) {
	if (!kernel || !booted || !view) return;
	const stale = view.el.querySelectorAll(`[${SLOT_ATTR}][${STATE_ATTR}="unmounted"]`);
	for (const el of stale) {
		el.setAttribute(STATE_ATTR, PENDING_STATE);
		const body = el.querySelector(".md-app-body");
		if (body) body.replaceChildren();
	}
	if (stale.length) upgradeEmbeds(view.el, view);
}

// The nav buttons come from the registry (see NAV below): no per-feature
// listener here, and closing an app returns to the conversation list as before.
$("apps-reload").addEventListener("click", () => refreshApps());
$("app-back").addEventListener("click", () => {
	closeApp();
	refreshApps();
});
$("app-refresh").addEventListener("click", () => {
	if (openAppState) openApp(openAppState.slug);
});
appsListEl.addEventListener("click", (e) => {
	const card = e.target.closest(".app-card");
	if (card?.dataset.slug) openApp(card.dataset.slug);
});
appsEl.addEventListener("click", (e) => {
	if (!e.target.closest("[data-app-back]")) return;
	closeApp();
	refreshApps();
});
// A transcript's "Open in Apps" (the embed frame's header, an over-cap line, a
// failure box): the same entry point, so an app that is embedded can also be
// had full screen. The button carries the slug; nothing else is trusted.
document.addEventListener("click", (e) => {
	const b = e.target.closest?.("[data-app-open]");
	if (!b || b.disabled) return;
	const slug = validSlug(b.getAttribute("data-app-open"));
	if (!slug || !booted) return;
	e.preventDefault();
	if (!isAppsOpen()) openApps();
	openApp(slug);
});
document.addEventListener("keydown", (e) => {
	if (e.key !== "Escape" || !isAppsOpen()) return;
	if (openAppState) {
		closeApp();
		refreshApps();
	} else closeApps();
});

// ---- the sidebar's destinations -----------------------------------------
// The sidebar is the home of every feature entry point: New chat, then this
// registry, then the conversations. A destination is one entry — id (its DOM
// id and key), label/icon (what the button says), and the handlers that open,
// close and report it. `navMarkup` (src/ui/nav.ts) renders the buttons; this
// file is the only place that knows what they do, because opening a view is
// the page's job. Adding a feature is one entry here and nothing else: no
// markup in index.html, no bespoke CSS, no header button.
//
// Invariants the paint below keeps, whatever is in the list:
//   - at most one destination is open (opening one closes the others),
//     except Settings, which the first run and the local-network grant force
//     open and which no other entry may close while it is required;
//   - the active one is highlighted (aria-current) and reports expanded;
//   - `needsBoot` entries are disabled until the guest is up;
//   - every entry can be closed by clicking it again.
const NAV = [
	{
		id: "apps-btn",
		label: "Apps",
		icon: "apps",
		title: "Apps: pages kelir wrote for this machine",
		controls: "apps",
		needsBoot: true,
		isOpen: () => isAppsOpen(),
		open: () => openApps(),
		close: () => closeApps(),
	},
	{
		id: "settings-btn",
		label: "Settings",
		icon: "sliders",
		title: "Settings: API key and network",
		controls: "settings",
		section: "footer",
		isOpen: () => isSettingsOpen(),
		open: openSettingsFromNav,
		close: () => leaveSettings(),
		// Settings is the one destination the page can force open (no key yet,
		// local network unasked). While it is, it is not a thing to close.
		closable: () => !settingsEl.dataset.required && !settingsEl.dataset.localNetwork,
	},
];
const navMainEl = $("nav-main");
const navFootEl = $("nav-foot");
const destById = (id) => NAV.find((d) => d.id === id);

/** The destination the drawer should highlight: the one open, if any. */
const activeDest = () => NAV.find((d) => d.isOpen()) || null;

/** Repaint every nav button's live state from the destinations themselves. */
function syncNav() {
	const active = activeDest();
	for (const d of NAV) {
		const el = $(d.id);
		if (!el) continue;
		const open = active?.id === d.id;
		el.classList.toggle("active", open);
		if (open) el.setAttribute("aria-current", "page");
		else el.removeAttribute("aria-current");
		if (el.hasAttribute("aria-controls")) el.setAttribute("aria-expanded", String(open));
		if (d.needsBoot) el.disabled = !booted;
	}
}

/** Close every destination except `keepId` (they are pages, not tabs).
 *  Returns whether the one to keep may open at all: a destination that refuses
 *  to close (the forced Settings) wins over a newcomer. */
function closeOthers(keepId) {
	for (const d of NAV) {
		if (d.id === keepId || !d.isOpen()) continue;
		if (d.closable && !d.closable()) return false;
		d.close();
	}
	return true;
}

/** Close whatever destination is open, unless it refuses (a forced Settings).
 *  Returns whether one was, so callers can tell "closed it" from "none open". */
function closeDest() {
	const open = activeDest();
	if (!open) return false;
	if (open.closable && !open.closable()) return false;
	open.close();
	syncNav();
	return true;
}

/** Open one destination, closing the others first. */
function openDest(id) {
	const d = destById(id);
	if (!d || d.isOpen()) return; // an open one is a toggle (see toggleDest)
	if (closeOthers(d.id)) d.open();
}

/** A nav click: open it, or close it when it is already the open one. */
function toggleDest(id) {
	const d = destById(id);
	if (!d) return;
	if (d.isOpen()) {
		closeDest();
		return;
	}
	openDest(id);
}

// Render from the registry once; the buttons never change identity afterwards,
// so paint only has to touch their state.
function paintNav() {
	navMainEl.innerHTML = navMarkup(NAV, "main");
	navFootEl.innerHTML = navMarkup(NAV, "footer");
	// One delegated listener for the whole drawer nav, so a new entry needs no
	// listener of its own.
	const onClick = (e) => {
		const b = e.target.closest("button[data-dest]");
		if (b && !b.disabled) toggleDest(b.dataset.dest);
	};
	navMainEl.addEventListener("click", onClick);
	navFootEl.addEventListener("click", onClick);
	syncNav();
}

// ---- event log -> chat (live turn and replay share one reducer) -----------
// What an event *means* lives in chat/events.ts (pure, unit-tested); this only
// writes the actions into the DOM, in order.
function createRenderer({ live = true, turn = null, view = null } = {}) {
	const v = view || (turn ? turn.view : activeView());
	let state = initialState();
	const r = {
		get failed() {
			return state.failed;
		},
		set failed(v) {
			state = { ...state, failed: v };
		},
		handle,
	};
	async function handle(line) {
		const ev = parseLine(line);
		if (!ev) return;
		// A text field over kelir's 10 KB payload limit arrives as a blob ref,
		// not the text: read the blob back from the guest first (in event
		// order, so a turn_ended final_text still dedupes against the step
		// that printed it). Inline events resolve nothing and cost no exec.
		await resolveEventBlobs(ev, turn ? turn.id : v.id);
		const out = reduce(state, ev, { live });
		state = out.state;
		for (const a of out.actions) applyAction(a);
	}
	function applyAction(a) {
		switch (a.kind) {
			case "user":
				addMessage("user", a.text, { view: v });
				v.flowEl = null;
				v.callEls = new Map();
				break;
			case "status":
				// The header status describes the convo on screen, never a background turn.
				if (!turn || turn.id === convos.active) setStatus(`working · ${a.model}`, "", "working");
				break;
			case "pin": {
				const cur = convoById(turn ? turn.id : convos.active);
				if (!cur) break;
				const provider = a.provider || (turn ? turn.provider : cfg.provider);
				if (cur.model !== a.model || cur.provider !== provider) {
					cur.model = a.model;
					cur.provider = provider;
					saveConvos();
				}
				break;
			}
			case "agent":
				addMessage("agent", a.text, { unlabeled: a.unlabeled, view: v });
				break;
			case "call":
				v.callEls.set(a.id, addCall(a.info, v));
				break;
			case "call-info": {
				const existing = v.callEls.get(a.id);
				if (existing) updateCall(existing, a.info);
				else v.callEls.set(a.id, addCall(a.info, v));
				break;
			}
			case "call-settled":
				settleCall(v.callEls.get(a.id), { exit_code: a.exitCode, result: a.result });
				break;
			case "note":
				addNote(a.text, a.cls, v);
				break;
		}
	}
	return r;
}

// ---- one turn ------------------------------------------------------------
// One live kelir spawn per conversation (the `turns` map). Turns for
// different convos run at once in the one guest kernel; sending to a convo
// whose turn is live steers it (`kelir ctl <id> say`) instead of spawning a
// second kelir for the same session (kelir itself refuses that: per-session
// lock). The composer, status line and stop button all describe the ACTIVE
// convo's turn; background turns paint into their own hidden views.
function paintComposer() {
	const running = turns.has(convos.active);
	document.body.classList.toggle("busy", running);
	stopEl.classList.toggle("hidden", !running);
	promptEl.placeholder = running ? "Steer the agent. Enter sends to the running turn…" : "Ask bayang to do something…";
}
function paintStatusForActive() {
	const turn = turns.get(convos.active);
	if (turn) setStatus(turn.live ? `working · ${String(turn.model || "").split("/").pop() || ""}` : "thinking…", "", "working");
	else setStatus("ready", "ok");
}
function finishTurn(turn) {
	if (turns.get(turn.id) !== turn) return;
	turns.delete(turn.id);
	turn.failed = !!turn.renderer?.failed;
	if (turn.queued.length) {
		addNote(`steering message${turn.queued.length > 1 ? "s" : ""} not sent — the turn ended first`, "err", turn.view);
		if (turn.id === convos.active && !promptEl.value.trim()) promptEl.value = turn.queued.join("\n");
		turn.queued.length = 0;
	}
	syncBusy();
	paintConvos();
	syncTyping(turn.view);
	if (turn.id === convos.active) {
		setStatus(turn.failed ? turn.failStatus || "last turn failed" : "ready", turn.failed ? "err" : "ok");
		if (!window.matchMedia("(pointer: coarse)").matches) promptEl.focus();
	} else {
		attnConvos.set(turn.id, turn.failed);
		paintConvos();
	}
	if (document.hidden) {
		setBadge(unread + 1);
		notifyTurn(!turn.failed, turn);
	}
	scheduleSync();
}
/** Steer a live kelir: `kelir ctl <session> say <text>` lands at the next step
 * boundary (or starts the next turn if this one just ended). The session id
 * is resolved from the convo's name file in the same guest exec. */
async function ctlSay(convoId, text) {
	try {
		const r = await sh(`s=$(sed -n 's/.*"session":"\\([^"]*\\)".*/\\1/p' "$HOME/.local/state/kelir/names/${convoId}"); [ -n "$s" ] && kelir ctl "$s" say "$BAYANG_STEER"`, {
			env: { BAYANG_STEER: text },
			timeout: 30000,
		});
		return r.code === 0 ? { ok: true, err: "" } : { ok: false, err: r.out.trim().split("\n").filter(Boolean).pop() || "kelir ctl failed" };
	} catch (e) {
		return { ok: false, err: (e && e.message) || String(e) };
	}
}
function flushSteers(turn) {
	if (!turn.queued.length) return;
	const texts = turn.queued.splice(0);
	(async () => {
		for (const text of texts) {
			const r = await ctlSay(turn.id, text);
			if (!r.ok && turns.get(turn.id) === turn) addNote(`steer failed: ${r.err}`, "err", turn.view);
		}
	})();
}
async function steerConvo(convoId, text) {
	const turn = turns.get(convoId);
	if (!turn) return;
	touchConvo(text, convoId);
	// A fresh flow after the bubble, so the agent's next messages land below it
	// (the current flow sits above). Running calls keep their elements/map.
	turn.view.flowEl = null;
	addMessage("user", text, { view: turn.view });
	if (!turn.proc || !turn.live) {
		turn.queued.push(text); // kelir not answering yet; flushed on its first event
		return;
	}
	const r = await ctlSay(convoId, text);
	if (r.ok) return;
	if (turns.get(convoId) === turn) {
		addNote(`could not steer kelir: ${r.err} — message not delivered`, "err", turn.view);
		if (convoId === convos.active && !promptEl.value.trim()) promptEl.value = text;
	} else {
		// The turn ended under us (its process is gone, so ctl found no session):
		// the text becomes a fresh turn, its bubble already drawn above.
		await runTurn(text, convoId, { echo: false });
	}
}
async function runTurn(text, convoId = convos.active, opts = {}) {
	if (turns.has(convoId)) return steerConvo(convoId, text);
	// Registered before the first await (reading the chat's session log): a
	// second send to this convo during it steers, never spawns twice.
	const turn = {
		id: convoId,
		proc: null,
		live: false,
		queued: [],
		failed: false,
		failStatus: "",
		model: "",
		provider: kelirProvider(cfg.provider),
		view: viewFor(convoId),
		renderer: null,
		done: null,
	};
	turn.view.replayed = true; // its content is built live from here on
	turns.set(convoId, turn);
	syncBusy();
	paintConvos();
	turn.done = (async () => {
		const renderer = createRenderer({ turn });
		turn.renderer = renderer;
		try {
			// A chat belongs to the provider and model its kelir session was created with:
			// kelir takes both from the session log and ignores --provider/--model on a
			// resume. So once the machine has moved on, this chat is continued as a new
			// one (a new session) and the old transcript stays in the drawer. Continuing
			// in place would keep calling the provider the session began with — with an
			// empty key when that was OpenRouter and the page is now on OpenCode Go.
			const model = convoId === convos.active ? modelEl.value || cfg.defaultModel : cfg.defaultModel;
			turn.model = model;
			const convo = convoById(convoId);
			const pin = convo && convo.used && convo.provider ? { provider: convo.provider, model: convo.model } : null;
			// A chat from before the pair was recorded: its session log is the only place
			// that says which provider it ran on. A guest that cannot answer must not stop
			// the turn: kelir resumes the same session it would have anyway.
			let known = pin;
			if (!known && convo && convo.used) {
				try {
					known = await sessionPin(convo.id);
				} catch {}
			}
			if (known && (known.provider !== kelirProvider(cfg.provider) || (known.model && known.model !== model))) {
				convo.provider = known.provider;
				if (known.model) convo.model = known.model;
				const fresh = { id: newConvoId(), title: "", used: false, updated: Date.now(), provider: kelirProvider(cfg.provider), model };
				convos.list.unshift(fresh);
				turns.delete(turn.id);
				turn.id = fresh.id;
				turn.view = viewFor(fresh.id);
				turn.view.replayed = true;
				turns.set(turn.id, turn);
				if (convoId === convos.active) convos.active = fresh.id;
				saveConvos();
				paintComposer();
				toast(`New chat: this machine is on ${providerLabel(cfg.provider)} now, the old one was ${providerLabel(known.provider)}`);
			}
			paintConvos();
			clearEmpty();
			touchConvo(text, turn.id);
			if (opts.echo !== false) addMessage("user", text, { view: turn.view });
			turn.view.flowEl = null; // a fresh ordered container for this turn's agent output
			turn.view.callEls = new Map();
			if (turn.id === convos.active) setStatus("thinking…", "");
			syncTyping(turn.view);

			if (cfg.provider !== "local") saveSettings({ model });
			// Remember what this session is being written with; step_started corrects it
			// to what the request really used.
			const c = convoById(turn.id);
			if (c) {
				c.provider = kelirProvider(cfg.provider);
				c.model = model;
				saveConvos();
			}

			let goKey = "";
			if (cfg.provider === "opencode-go") {
				try {
					goKey = await goCurrentKey();
				} catch (e) {
					addMessage("agent", "⚠ " + (e.message || e), { view: turn.view });
					renderer.failed = true;
					turn.failStatus = "sign in again";
					return;
				}
			}
			const env =
				cfg.provider === "local"
					? // On-device: kelir talks to the in-page model through the routed host local.llm.
						{ OPENROUTER_API_KEY: "local", HOME: EMPTY, KELIR_BASE_URL: (await loadLocalLlm()).LOCAL_BASE_URL }
					: cfg.provider === "free"
						? // Free trial: the placeholder key is swapped for the server's on the way out.
							{ OPENROUTER_API_KEY: "free-trial", HOME: EMPTY, KELIR_BASE_URL: FREE_BASE_URL }
						: {
							...(cfg.provider === "opencode-go" ? { KELIR_GO_API_KEY: goKey } : { OPENROUTER_API_KEY: cfg.key }),
							HOME: EMPTY,
							// Direct mode: plain HTTP to a routed host, replayed by the page's fetch().
							...(cfg.net === "fetch" ? { KELIR_BASE_URL: FETCH_BASE_URL } : {}),
						};
			// The person's own variables (Settings → Environment) apply to the whole
			// process, so both the agent and the bash calls it makes read them. They go
			// last: a reserved name is refused when it is saved, so this cannot shadow
			// the key or KELIR_BASE_URL above.
			Object.assign(env, activeEnv());

			const proc = await kernel.spawn(
				"kelir",
				[
					"run",
					"--json",
					"--name",
					turn.id,
					"--provider",
					cfg.provider === "opencode-go" ? "opencode-go" : "openrouter",
					"--model",
					model,
					...(cfg.provider === "local" ? ["--max-steps", "12"] : []),
					text,
				],
				{ pty: false, env, cwd: EMPTY, timeout: cfg.provider === "local" ? 900000 : 60000 },
			);
			turn.proc = proc;

			const decoder = new TextDecoder();
			let buf = "";
			const reached = () => {
				if (!turn.live) {
					turn.live = true;
					flushSteers(turn);
					if (turn.id === convos.active) paintStatusForActive();
				}
			};
			const pump = async (stream) => {
				const reader = stream.getReader();
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					const r = splitLines(buf, decoder.decode(value, { stream: true }));
					buf = r.rest;
					for (const line of r.lines) {
						reached();
						await renderer.handle(line);
						syncTyping(turn.view);
					}
				}
				if (buf.trim()) {
					reached();
					await renderer.handle(buf);
				}
			};

			proc.stderr
				.pipeTo(
					new WritableStream({
						write(b) {
							const s = decoder.decode(b, { stream: true });
							if (s.trim()) addNote(s.trim().slice(0, 500), "err", turn.view);
						},
					}),
				)
				.catch(() => {});
			await pump(proc.stdout).catch(() => {});
			await proc.ended.catch(() => {});
		} catch (err) {
			renderer.failed = true;
			addNote("run failed: " + (err && err.message ? err.message : String(err)), "err", turn.view);
		} finally {
			finishTurn(turn);
		}
	})();
	return turn.done;
}

// ---- send / stop ---------------------------------------------------------
function submit() {
	const text = promptEl.value.trim();
	if (!text || !kernel) return;
	// Both are asked from this click (the gesture browsers want), once.
	askNotify();
	autoPersist();
	promptEl.value = "";
	promptEl.style.height = "auto";
	// A live turn in this convo is steered, not queued behind a fresh spawn.
	if (turns.has(convos.active)) steerConvo(convos.active, text);
	else runTurn(text);
}

sendEl.addEventListener("click", submit);
$("suggest").addEventListener("click", (e) => {
	const b = e.target.closest("button[data-prompt]");
	if (!b || !kernel) return;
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
	$("set-eye")
		.querySelector("use")
		.setAttribute("href", show ? "#i-eyeoff" : "#i-eye");
});
promptEl.addEventListener("keydown", (e) => {
	if (e.key === "Enter" && !e.shiftKey) {
		e.preventDefault();
		submit();
	}
});
// ---- a live app must not eat the chat box's keystrokes ---------------------
// An app (embedded in a reply or open in the Apps view) loads straight into this
// page, so its `keydown` handlers on document/window see every key typed
// anywhere, and a game that cancels them (arrows, WASD, space, or everything)
// leaves the composer unable to type; one that keeps calling canvas.focus()
// takes the caret away outright. Two guards, both about *page* controls only:
//   1. keys typed into a page-owned field stop at <body>, below document and
//      window where apps listen; Escape still passes (it closes views).
//   2. an element inside an app that takes focus with no gesture inside the app
//      (a pointer press or key press on it) hands focus back to the page field
//      that had it.
// Not covered: a capture-phase listener on window that cancels keys (it runs
// before the target; nothing in the page can undo a preventDefault).
const inAppEl = (el) => !!el?.closest?.(".md-app-body, #app-root");
const isPageField = (el) => !!el?.matches?.("textarea, input, select, [contenteditable]") && !inAppEl(el);
for (const type of ["keydown", "keypress", "keyup"]) {
	document.body.addEventListener(type, (e) => {
		if (e.key !== "Escape" && isPageField(e.target)) e.stopPropagation();
	});
}
let appIntentAt = 0;
let lastField = null;
const markIntent = (e) => {
	// a press inside the app is intent to give it focus; a press on a page field is
	// intent to take it back, so an app's earlier click no longer licenses a grab
	appIntentAt = inAppEl(e.target) ? performance.now() : 0;
};
document.addEventListener("pointerdown", markIntent, true);
document.addEventListener("keydown", markIntent, true);
document.addEventListener("focusin", (e) => {
	if (isPageField(e.target)) {
		lastField = e.target;
		return;
	}
	if (inAppEl(e.target) && performance.now() - appIntentAt > 800 && lastField?.isConnected && !lastField.disabled && !lastField.closest("[hidden], .hidden")) {
		lastField.focus({ preventScroll: true });
	}
});

promptEl.addEventListener("input", () => {
	promptEl.style.height = "auto";
	promptEl.style.height = Math.min(promptEl.scrollHeight, window.innerHeight * 0.32) + "px";
});
// Keep the newest messages in view when the keyboard opens over a long log.
promptEl.addEventListener("focus", () => setTimeout(() => scrollDown(true), 260));
stopEl.addEventListener("click", () => {
	const turn = turns.get(convos.active);
	if (turn?.proc) {
		addNote("stopping…", "", turn.view);
		try {
			turn.proc.kill("SIGINT");
		} catch {}
	}
});
modelEl.addEventListener("change", () => {
	// model applies to the next turn; a session keeps its log
	addNote(`model → ${modelEl.value}`);
});

// Reset disk lives in Settings → Machine (per machine): see resetMachineDisk.

// ---- conversations ---------------------------------------------------------
// Each conversation is one named kelir session in the guest (`kelir run --name
// <id>`), so its log lives on the data disk with everything else. The list
// (id, title, last used) is only an index kept in this browser. Switching
// clears the transcript and replays the session's events.jsonl through the
// same renderer a live turn uses.
// The conversation index is per machine: bayang.convos.<machineId> (the old
// bayang.convos key migrated into "default" in loadMachines).
const convosKeyFor = (id) => `bayang.convos.${id || "default"}`;
const STATE_DIR = "$HOME/.local/state/kelir";
const SESSION_OF = `sed -n 's/.*"session":"\\([^"]*\\)".*/\\1/p'`;
function loadConvos() {
	try {
		const c = JSON.parse(localStorage.getItem(convosKeyFor(activeMachineId)) || "null");
		if (c && Array.isArray(c.list) && c.list.some((x) => x.id === c.active)) return c;
	} catch {}
	// First run, or an upgrade from the single "browser" session.
	return { active: "browser", list: [{ id: "browser", title: "", used: true, updated: Date.now() }] };
}
let convos = loadConvos();
// A chat carries the provider and model its kelir session was created with: kelir
// keeps both from the log and ignores --provider/--model on a resume, so that
// pair is what the next turn has to compare against.
const saveConvos = () => localStorage.setItem(convosKeyFor(activeMachineId), JSON.stringify(convos));
const convoById = (id) => convos.list.find((x) => x.id === id);
const convoTitle = (c) => c.title || "New chat";
function newConvoId() {
	return "c-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}
// Called when a message is sent: the first one names the conversation.
function touchConvo(text, id = convos.active) {
	const c = convoById(id);
	if (!c) return;
	if (!c.title) c.title = text.replace(/\s+/g, " ").trim().slice(0, 60);
	if (!c.provider && cfg) {
		c.provider = kelirProvider(cfg.provider);
		c.model = modelEl.value || cfg.defaultModel;
	}
	c.used = true;
	c.updated = Date.now();
	convos.list.sort((a, b) => b.updated - a.updated);
	saveConvos();
	paintConvos();
}

const convoListEl = $("convo-list");
function paintConvos() {
	convoListEl.replaceChildren();
	for (const c of convos.list) {
		const running = turns.has(c.id);
		const attn = attnConvos.has(c.id);
		const failed = attnConvos.get(c.id) === true;
		const row = document.createElement("div");
		row.className = "convo" + (c.id === convos.active ? " active" : "") + (running ? " running" : "") + (attn ? " attn" : "");
		const pick = document.createElement("button");
		pick.type = "button";
		pick.className = "convo-pick";
		pick.dataset.id = c.id;
		const t = document.createElement("span");
		t.className = "convo-title";
		t.textContent = convoTitle(c);
		pick.append(t);
		if (running || attn) {
			const dot = document.createElement("span");
			dot.className = running ? "convo-run" : "convo-run convo-attn" + (failed ? " failed" : "");
			dot.setAttribute("aria-label", running ? "running" : failed ? "finished unread, failed" : "finished unread");
			pick.append(dot);
		}
		const when = document.createElement("span");
		when.className = "convo-when";
		when.textContent = running ? "working" : attn ? (failed ? "failed" : "done") : c.used ? ago(c.updated) : "";
		pick.append(when);
		const del = document.createElement("button");
		del.type = "button";
		del.className = "icon-btn danger convo-del";
		del.dataset.id = c.id;
		del.title = running ? "Stop its turn before deleting" : "Delete conversation";
		del.setAttribute("aria-label", "Delete conversation");
		del.disabled = running;
		del.innerHTML = icon("x");
		row.append(pick, del);
		convoListEl.appendChild(row);
	}
	paintMenuBadge();
}
function ago(ts) {
	const m = Math.max(0, Math.round((Date.now() - ts) / 60000));
	if (m < 1) return "now";
	if (m < 60) return m + "m";
	if (m < 1440) return Math.round(m / 60) + "h";
	return Math.round(m / 1440) + "d";
}
// The conversation list has two lives. On desktop (>= 761px, the settings
// breakpoint) it is a sidebar in the layout shell: open by default, and ☰
// collapses it to 0px (body.side-closed, persisted in bayang.sidebar — the
// inline script in index.html applies it before first paint). On a phone it
// is the slide-over drawer it always was: body.drawer-open, scrim, swipe.
// setDrawer/isDrawerOpen speak both, so callers only branch where the
// behaviour really differs (switching chats, Escape, swipe).
function paintMenuBadge() {
	const badge = $("menu-badge");
	if (!badge) return;
	const n = attnConvos.size + [...turns.keys()].filter((id) => id !== convos.active).length;
	const show = isDesktop() && document.body.classList.contains("side-closed") && n > 0;
	badge.textContent = n > 9 ? "9+" : String(n);
	badge.classList.toggle("hidden", !show);
	$("menu-btn").title = n > 0 ? `Conversations (${n} running or unread)` : "Conversations";
}
const isDrawerOpen = () => (isDesktop() ? !document.body.classList.contains("side-closed") : document.body.classList.contains("drawer-open"));
function syncDrawerChrome() {
	$("menu-btn").setAttribute("aria-expanded", String(isDrawerOpen()));
	const drawer = $("drawer");
	if (drawer) drawer.inert = isDesktop() && document.body.classList.contains("side-closed");
	paintMenuBadge();
}
function setDrawer(open) {
	if (isDesktop()) {
		document.body.classList.toggle("side-closed", !open);
		document.body.classList.remove("drawer-open");
		try {
			localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
		} catch {}
	} else {
		document.body.classList.toggle("drawer-open", open);
	}
	syncDrawerChrome();
	if (open) paintConvos();
}
syncDrawerChrome();
paintNav();

// Kelir spills any Payload over 10 KB to `<session>/blobs/<seq>-<field>` in
// the guest and puts a {spilled, path, bytes, preview} ref in the event
// instead (assistant/user text, final_text, call results, tool args). Reading
// those back is the only way the page sees the whole text — the preview is
// 1 KB. Resolution is best-effort: a blob that cannot be read leaves the ref
// in place and the reducer shows its preview rather than "[object Object]".
const BLOB_PATH_RE = /^blobs\/[A-Za-z0-9._-]+$/;
async function readGuestBlob(convoId, refPath) {
	if (!kernel || !convoId || !BLOB_PATH_RE.test(refPath) || refPath.includes("..")) return null;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const res = await kernel.exec(
				"sh",
				[
					"-lc",
					`n="${STATE_DIR}/names/$BAYANG_CONVO"; s=$(${SESSION_OF} "$n" 2>/dev/null); [ -n "$s" ] || exit 3; f="${STATE_DIR}/sessions/$s/$BAYANG_BLOB"; [ -f "$f" ] || exit 4; cat "$f"`,
				],
				{ env: { BAYANG_CONVO: String(convoId), BAYANG_BLOB: refPath }, timeout: 60000, maxBuffer: 64 * 1024 * 1024 },
			);
			if (res.exitCode === 0) {
				const out = res.stdout;
				if (typeof out === "string") return out;
				if (out instanceof Uint8Array) return new TextDecoder().decode(out);
				return out == null ? null : String(out);
			}
		} catch {}
		if (attempt === 0) await new Promise((r) => setTimeout(r, 150)); // the writer may not have flushed yet
	}
	return null;
}
async function resolveEventBlobs(ev, convoId) {
	if (!ev || typeof ev !== "object" || !kernel || !convoId) return;
	const targets = [];
	const add = (obj, key, parseJson = false) => {
		if (obj && isBlobRef(obj[key])) targets.push({ obj, key, ref: obj[key], parseJson });
	};
	if (ev.type === "user" || ev.type === "assistant") add(ev, "text");
	if (ev.type === "assistant" && Array.isArray(ev.tool_calls)) for (const tc of ev.tool_calls) add(tc, "args", true);
	if (ev.type === "call_started") {
		add(ev.info, "input", true);
		add(ev.info, "cmd");
	}
	if (ev.type === "call_settled") add(ev, "result");
	if (ev.type === "turn_ended") add(ev, "final_text");
	if (!targets.length) return;
	await Promise.all(
		targets.map(async (t) => {
			const raw = await readGuestBlob(convoId, t.ref.path);
			if (raw === null) return;
			if (t.parseJson) {
				try {
					t.obj[t.key] = JSON.parse(raw);
					return;
				} catch {}
			}
			t.obj[t.key] = raw;
		}),
	);
}

// Read a conversation's log back out of the guest and draw it.
/** The provider and model a chat's kelir session really used, from its event log
 * (the last request the log recorded: a model verb can swap both mid-session).
 * `null` when the chat has no session yet. This is what a resume would use, so
 * it is what the next turn has to compare against. */
async function sessionPin(id) {
	const r = await sh(`n="${STATE_DIR}/names/${id}"; [ -f "$n" ] || exit 3; s=$(${SESSION_OF} "$n"); cat "${STATE_DIR}/sessions/$s/events.jsonl" 2>/dev/null`);
	if (r.code !== 0 || !r.out) return null;
	let pin = null;
	for (const line of r.out.split("\n")) {
		let ev;
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if ((ev.type === "session_started" || ev.type === "step_started") && ev.provider) pin = { provider: ev.provider, model: ev.model || pin?.model || "" };
	}
	return pin;
}

async function replayConvo(id, view = viewFor(id)) {
	resetView(view);
	const c = convoById(id);
	if (!c || !c.used) return;
	let r;
	try {
		r = await sh(`n="${STATE_DIR}/names/${id}"; [ -f "$n" ] || exit 3; s=$(${SESSION_OF} "$n"); cat "${STATE_DIR}/sessions/$s/events.jsonl" 2>/dev/null`);
	} catch (e) {
		addNote("could not load this conversation: " + (e.message || e), "err", view);
		return;
	}
	if (r.code !== 0 || !r.out) return;
	for (const line of r.out.split("\n")) {
		let ev;
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if ((ev.type === "session_started" || ev.type === "step_started") && ev.provider) {
			c.provider = ev.provider;
			if (ev.model) c.model = ev.model;
		}
	}
	saveConvos();
	// The composer follows this chat's own model, so the next turn asks for it
	// instead of the model list's default (which would look like a model change).
	if (cfg && c.provider === kelirProvider(cfg.provider) && c.model && modelEl.value !== c.model && [...modelEl.options].some((o) => o.value === c.model)) {
		modelEl.value = c.model;
		cfg.defaultModel = c.model;
	}
	const renderer = createRenderer({ live: false, view });
	for (const line of r.out.split("\n")) await renderer.handle(line);
	view.flowEl = null;
	scrollDown(true);
}

/** Make one convo's view the visible one: replay it if this session has not
 * built it yet (a running turn's view is already built and kept up to date
 * while hidden, so switching to it is just unhiding). */
async function showConvo(id) {
	for (const v of views.values()) v.el.hidden = v.id !== id;
	const view = viewFor(id);
	view.el.hidden = false;
	if (!view.replayed) {
		await replayConvo(id, view);
		view.replayed = true;
	} else {
		// A view that was kept while hidden (a running turn) had its apps torn
		// down on the way out; bring them back now that somebody is looking.
		remountEmbeds(view);
	}
	if (!view.el.children.length) view.el.appendChild(emptyNode);
	if (id === convos.active) attnConvos.delete(id);
}

// A conversation nobody wrote in leaves no session behind: don't list it.
function dropIfUnused(id) {
	const c = convoById(id);
	if (c && !c.used) {
		convos.list = convos.list.filter((x) => x !== c);
		dropView(id);
	}
}
async function switchConvo(id) {
	if (!kernel) return;
	if (id === convos.active) {
		closeDest(); // picking the chat you are already on still leaves a destination view
		if (!isDesktop()) setDrawer(false);
		return;
	}
	closeDest(); // a destination is a page over the chat: picking a chat leaves it
	if (!isDesktop()) setDrawer(false); // on desktop the sidebar stays put
	const oldId = convos.active;
	dropIfUnused(oldId);
	convos.active = id;
	saveConvos();
	await transitioned(async () => {
		await showConvo(id);
		paintConvos();
		paintComposer();
		paintStatusForActive();
	});
	// A view that is finished goes away entirely; a running turn's is kept, so
	// its transcript keeps streaming into it — but its APPS are torn down: they
	// belong to a conversation nobody is looking at.
	clearEmbeds(views.get(oldId));
	dropView(oldId); // finished views are rebuilt by replay next visit; running ones stay
	if (!window.matchMedia("(pointer: coarse)").matches) promptEl.focus();
}
async function newConvo() {
	if (!kernel) return;
	closeDest(); // New chat also leaves a destination view
	if (!isDesktop()) setDrawer(false); // on desktop the sidebar stays put
	const cur = convoById(convos.active);
	if (cur && !cur.used) {
		promptEl.focus();
		return;
	} // already on a blank one
	const oldId = convos.active;
	const c = { id: newConvoId(), title: "", used: false, updated: Date.now() };
	convos.list.unshift(c);
	convos.active = c.id;
	saveConvos();
	await transitioned(async () => {
		await showConvo(c.id);
		paintConvos();
		paintComposer();
		paintStatusForActive();
	});
	clearEmbeds(views.get(oldId));
	dropView(oldId);
	if (!window.matchMedia("(pointer: coarse)").matches) promptEl.focus();
}
async function deleteConvo(id) {
	if (!kernel) return;
	const c = convoById(id);
	if (!c) return;
	if (turns.has(id)) {
		toast("That conversation is running — stop its turn first");
		return;
	}
	if (c.used) {
		try {
			await sh(`n="${STATE_DIR}/names/${id}"; s=$(${SESSION_OF} "$n" 2>/dev/null); [ -n "$s" ] && rm -rf "${STATE_DIR}/sessions/$s"; rm -f "$n"`);
			await kernel.sync({ timeout: 15000 });
		} catch {}
	}
	convos.list = convos.list.filter((x) => x !== c);
	if (!convos.list.length) convos.list.push({ id: newConvoId(), title: "", used: false, updated: Date.now() });
	const v = views.get(id);
	if (v) {
		clearEmbeds(v);
		v.el.remove();
		views.delete(id);
	}
	attnConvos.delete(id);
	if (id === convos.active) {
		convos.active = convos.list[0].id;
		await showConvo(convos.active);
		paintComposer();
		paintStatusForActive();
	}
	saveConvos();
	paintConvos();
}

$("menu-btn").addEventListener("click", () => setDrawer(!isDrawerOpen()));
$("drawer-scrim").addEventListener("click", () => setDrawer(false));
$("new-chat").addEventListener("click", newConvo);
convoListEl.addEventListener("click", (e) => {
	const del = e.target.closest(".convo-del");
	if (del) {
		deleteConvo(del.dataset.id);
		return;
	}
	const pick = e.target.closest(".convo-pick");
	if (pick) switchConvo(pick.dataset.id);
});
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape" && !isDesktop() && isDrawerOpen()) setDrawer(false);
});

// Swipe: right on the chat opens the drawer, left on the drawer closes it. Plain
// touch handling; a swipe that starts inside the Android system edge (the back
// gesture) never reaches the page, so the gesture area is the screen body.
const drawerEl = $("drawer");
const scrimEl = $("drawer-scrim");
const noSwipe = ".code, .tbl, .call .out, textarea, input, select";
const drawerW = () => drawerEl.getBoundingClientRect().width || Math.min(300, innerWidth * 0.86);
let drag = null; // { id, x0, y0, dx, mode, wasOpen }
function swipeStart(e) {
	if (isDesktop()) return; // the sidebar is layout there, not a drawer to swipe
	if (e.touches.length !== 1) {
		drag = null;
		return;
	}
	const t = e.touches[0];
	const wasOpen = isDrawerOpen();
	const el = document.elementFromPoint(t.clientX, t.clientY) || e.target;
	if (wasOpen ? !el.closest("#drawer") : el.closest(noSwipe) || el.closest("#drawer")) return;
	drag = { id: t.identifier, x0: t.clientX, y0: t.clientY, dx: 0, mode: "", wasOpen };
}
function swipeMove(e) {
	if (!drag) return;
	const t = Array.from(e.touches).find((x) => x.identifier === drag.id);
	if (!t) {
		drag = null;
		return;
	}
	const dx = t.clientX - drag.x0;
	const dy = t.clientY - drag.y0;
	const w = drawerW();
	if (!drag.mode) {
		if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
			drag = null;
			return;
		} // vertical: scroll
		if (Math.abs(dx) < 16) return;
		if (drag.wasOpen ? dx > 0 : dx < 0) {
			drag = null;
			return;
		} // wrong way
		drag.mode = drag.wasOpen ? "close" : "open";
		drawerEl.style.transition = "none";
		drawerEl.style.visibility = "visible";
		scrimEl.style.transition = "none";
		scrimEl.style.pointerEvents = "none";
	}
	e.preventDefault();
	drag.dx = dx;
	const p = drag.mode === "open" ? Math.min(1, Math.max(0, dx / w)) : Math.min(1, Math.max(0, 1 + dx / w));
	drawerEl.style.transform = p >= 1 ? "none" : `translateX(${(p - 1) * 100}%)`;
	scrimEl.style.opacity = String(p);
}
function swipeEnd() {
	if (!drag) return;
	const { mode, dx, wasOpen } = drag;
	drag = null;
	if (!mode) return;
	const open = (mode === "open" ? dx : dx + drawerW()) / drawerW() > (mode === "open" ? 0.33 : 0.67);
	const settle = () => {
		drawerEl.style.transition = drawerEl.style.transform = drawerEl.style.visibility = "";
		scrimEl.style.transition = scrimEl.style.opacity = scrimEl.style.pointerEvents = "";
	};
	drawerEl.style.transition = "";
	scrimEl.style.transition = "";
	drawerEl.style.transform = open ? "none" : "translateX(-102%)";
	scrimEl.style.opacity = "";
	scrimEl.style.pointerEvents = "";
	drawerEl.addEventListener("transitionend", settle, { once: true });
	setTimeout(settle, 400); // transitionend does not fire when the value does not change
	setDrawer(open);
}
document.addEventListener("touchstart", swipeStart, { passive: true });
document.addEventListener("touchmove", swipeMove, { passive: false });
document.addEventListener("touchend", swipeEnd);
document.addEventListener("touchcancel", swipeEnd);

// Crossing the breakpoint mid-session (window resized, tablet rotated): drop
// any swipe inline styles and the phone-only open state, then let the CSS
// media query and the persisted side-closed class settle each form.
desktopMq.addEventListener("change", () => {
	drag = null;
	drawerEl.style.transition = drawerEl.style.transform = drawerEl.style.visibility = "";
	scrimEl.style.transition = scrimEl.style.opacity = scrimEl.style.pointerEvents = "";
	if (isDesktop()) document.body.classList.remove("drawer-open");
	syncDrawerChrome();
	if (isDrawerOpen()) paintConvos();
});

// ---- models: OpenRouter's public list, straight from the page ------------
async function freeModels({ onlyFreeIds = false } = {}) {
	const res = await fetch("https://openrouter.ai/api/v1/models", { cache: "no-cache" });
	if (!res.ok) throw new Error(`models: HTTP ${res.status}`);
	const body = await res.json();
	return (body.data || [])
		.filter((m) => m.pricing?.prompt === "0" && m.pricing?.completion === "0")
		.filter((m) => (m.supported_parameters || []).includes("tools"))
		.filter((m) => !/lyria|clip|tts|whisper|audio/i.test(m.id))
		// The trial backend refuses anything but ids ending in :free (zero-priced stealth models included).
		.filter((m) => !onlyFreeIds || m.id.endsWith(":free") || FREE_EXTRA.includes(m.id))
		.map((m) => ({ id: m.id, name: m.name || m.id }))
		.sort((a, b) => (a.id === DEFAULT_MODEL ? -1 : b.id === DEFAULT_MODEL ? 1 : a.id.localeCompare(b.id)));
}

async function goModels() {
	const res = await fetch(GO_MODELS_URL, { cache: "no-cache" });
	if (!res.ok) throw new Error(`models: HTTP ${res.status}`);
	const body = await res.json();
	return (body.data || [])
		.filter((m) => (m.type || "chat") === "chat" && m.capabilities?.tools?.supported !== false)
		.map((m) => ({ id: m.id, name: m.name || m.id }))
		.sort((a, b) => (a.id === GO_DEFAULT_MODEL ? -1 : b.id === GO_DEFAULT_MODEL ? 1 : a.name.localeCompare(b.name)));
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

// ---- PWA: install, share target, wake lock, notifications, badges ----------
// The page installs as an app and can receive a share on Android (manifest
// share_target → sw.js → IndexedDB → a draft here after boot). A long turn keeps
// the screen awake; a turn that finishes while the tab is hidden pings you and
// puts a count on the icon. Every piece is optional and fails quietly: without
// a service worker or the API, the page works exactly as before.
const SHARE_DB = "bayang-share";
const SHARE_STORE = "drafts";

function shareDb() {
	return new Promise((resolve, reject) => {
		const r = indexedDB.open(SHARE_DB, 1);
		r.onupgradeneeded = () => {
			if (!r.result.objectStoreNames.contains(SHARE_STORE)) r.result.createObjectStore(SHARE_STORE, { keyPath: "id" });
		};
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
}

async function shareTake(id) {
	try {
		const db = await shareDb();
		const draft = await new Promise((resolve, reject) => {
			const tx = db.transaction(SHARE_STORE, "readwrite");
			const st = tx.objectStore(SHARE_STORE);
			const g = st.get(id);
			g.onsuccess = () => {
				const v = g.result;
				st.delete(id);
				resolve(v || null);
			};
			g.onerror = () => reject(g.error);
		});
		db.close();
		return draft || null;
	} catch {
		return null;
	}
}

/** A share that came in while the app was closed becomes the next message. */
async function consumeShareDraft() {
	const url = new URL(location.href);
	const id = url.searchParams.get("share");
	if (!id) return;
	url.searchParams.delete("share");
	history.replaceState(null, "", url.pathname + url.search + url.hash);
	const draft = await shareTake(id);
	if (!draft) {
		toast("That share is gone — share it again");
		return;
	}
	const lines = [draft.title, draft.text, draft.url].map((s) => String(s || "").trim()).filter(Boolean);
	let text = lines.join("\n");
	for (const f of draft.files || []) {
		const blob = f?.blob || f;
		if (!blob || typeof blob.arrayBuffer !== "function") continue;
		try {
			const path = await putGuestFile(f.name, new Uint8Array(await blob.arrayBuffer()));
			text += (text ? "\n" : "") + `[attached: ${path}]`;
		} catch (e) {
			toast("Could not save the shared file: " + (e.message || e));
		}
	}
	if (!text) return;
	promptEl.value = text;
	promptEl.dispatchEvent(new Event("input"));
	promptEl.focus();
	toast("Shared into bayang");
}

// ---- files into the guest --------------------------------------------------
// `kernel.exec` takes stdin bytes, so a paste, a drop or a share can land in
// the guest's home without any host file system. Names get four hex characters
// so two pasted screenshots do not overwrite each other.
async function putGuestFile(name, bytes) {
	if (!kernel) throw new Error("the machine is not running yet");
	const clean =
		String(name || "file")
			.replace(/[^\w.\- ]+/g, "_")
			.replace(/^\.+/, "")
			.trim()
			.slice(0, 80) || "file";
	const ext = (clean.match(/\.[A-Za-z0-9]{1,8}$/) || [""])[0];
	const base = ext ? clean.slice(0, -ext.length) : clean;
	const unique = `${base}-${crypto.randomUUID().slice(0, 4)}${ext}`;
	const r = await kernel.exec("sh", ["-lc", 'mkdir -p "$HOME/uploads" && cat > "$HOME/uploads/$BAYANG_FILE"'], {
		input: bytes,
		env: { HOME: EMPTY, BAYANG_FILE: unique },
		timeout: 180000,
		maxBuffer: 1 << 20,
	});
	if (r.exitCode !== 0)
		throw new Error(
			String(r.stderr || "could not write the file")
				.trim()
				.slice(0, 160),
		);
	return `${EMPTY}/uploads/${unique}`;
}

async function attachFiles(list) {
	const files = Array.from(list || []).filter((f) => f && f.size);
	if (!files.length) return;
	if (!kernel) {
		toast("Wait for the machine to be ready");
		return;
	}
	let added = 0;
	for (const f of files) {
		if (f.size > 25 * 1024 * 1024) {
			toast(`${f.name || "That file"} is over 25 MB`);
			continue;
		}
		try {
			const path = await putGuestFile(f.name, new Uint8Array(await f.arrayBuffer()));
			promptEl.value = (promptEl.value.trimEnd() ? promptEl.value.trimEnd() + "\n" : "") + `[attached: ${path}]`;
			added++;
		} catch (e) {
			toast("Could not attach " + (f.name || "the file") + ": " + (e.message || e));
		}
	}
	if (added) {
		promptEl.dispatchEvent(new Event("input"));
		toast(`${added} file${added === 1 ? "" : "s"} saved in the machine`);
		promptEl.focus();
	}
}

// ---- wake lock -------------------------------------------------------------
// A turn can take a minute (on-device prefill), longer than a phone's screen
// timeout. The lock is released at the end and re-taken when the tab returns.
let wakeLock = null;
let wakeWanted = false;
async function wakeAcquire() {
	if (!wakeWanted || wakeLock || !navigator.wakeLock) return;
	try {
		wakeLock = await navigator.wakeLock.request("screen");
		wakeLock.addEventListener("release", () => {
			wakeLock = null;
		});
	} catch {}
}
function wakeStart() {
	wakeWanted = true;
	wakeAcquire();
}
function wakeStop() {
	wakeWanted = false;
	try {
		wakeLock?.release?.();
	} catch {}
	wakeLock = null;
}

// ---- notifications and the app badge ---------------------------------------
let unread = 0;
function setBadge(n) {
	unread = Math.max(0, n | 0);
	try {
		if (unread) navigator.setAppBadge?.(unread);
		else navigator.clearAppBadge?.();
	} catch {}
}
function clearBadge() {
	if (unread) setBadge(0);
}
async function askNotify() {
	if (!("Notification" in window) || Notification.permission !== "default" || !window.isSecureContext) return;
	try {
		await Notification.requestPermission();
	} catch {}
}
async function notifyTurn(ok, turn = null) {
	if (!("Notification" in window) || Notification.permission !== "granted") return;
	const c = convoById(turn ? turn.id : convos.active);
	const body = (ok ? "Turn finished" : "Turn failed") + (c?.title ? " · " + c.title : "");
	try {
		const reg = await navigator.serviceWorker?.ready;
		if (reg?.showNotification) {
			await reg.showNotification("bayang", {
				body,
				tag: "bayang-turn",
				icon: "./icons/icon-192.png",
				badge: "./icons/icon-192.png",
				data: { url: "./" },
			});
			return;
		}
	} catch {}
	try {
		new Notification("bayang", { body, tag: "bayang-turn" });
	} catch {}
}
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible") return;
	clearBadge();
	wakeAcquire();
});

// ---- storage: durable disks, use, export/import ----------------------------
const fmtBytes = (n) => {
	if (n == null || !Number.isFinite(Number(n))) return "?";
	const u = ["B", "KB", "MB", "GB", "TB"];
	let v = Number(n),
		i = 0;
	while (v >= 1024 && i < u.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v >= 10 || i < 2 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};
async function paintStorage() {
	const line = $("storage-line"),
		note = $("storage-note"),
		btn = $("storage-persist");
	if (!line) return;
	let est = null,
		persisted = false;
	try {
		est = await navigator.storage?.estimate?.();
	} catch {}
	try {
		persisted = !!(await navigator.storage?.persisted?.());
	} catch {}
	line.textContent = est?.usage != null ? `${fmtBytes(est.usage)} of ${fmtBytes(est.quota)} used` : "Storage usage is not available in this browser";
	if (persisted) {
		btn.classList.add("hidden");
		note.textContent = "This browser will keep bayang's data: disks and chat indexes are exempt from eviction under storage pressure.";
	} else {
		btn.classList.remove("hidden");
		note.textContent = "Without this, the browser can evict a machine's disk (and its chats) when the device runs low on space.";
	}
}
async function keepStorage() {
	let ok = false;
	try {
		ok = await navigator.storage?.persist?.();
	} catch {}
	toast(ok ? "This browser will keep your machines" : "The browser did not grant it — it may still keep them, but can evict them");
	paintStorage();
}
let persistTried = false;
function autoPersist() {
	if (persistTried) return;
	persistTried = true;
	try {
		navigator.storage?.persist?.().catch(() => {});
	} catch {}
}
function downloadBlob(blob, filename) {
	const a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function exportHome() {
	if (!kernel || turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	try {
		await kernel.sync({ timeout: 15000 }).catch(() => {});
		const r = await kernel.exec("sh", ["-lc", "cd /home/user && tar czf - . 2>/dev/null"], {
			encoding: "buffer",
			maxBuffer: 256 * 1024 * 1024,
			timeout: 180000,
		});
		if (r.exitCode !== 0 || !r.stdout || !r.stdout.length) throw new Error("tar produced nothing");
		const m = activeMachine();
		const slug =
			String(m?.name || "machine")
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "machine";
		const now = new Date();
		const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		downloadBlob(new Blob([r.stdout], { type: "application/gzip" }), `bayang-${slug}-home-${day}.tar.gz`);
		toast(`Exported ${fmtBytes(r.stdout.length)}`);
	} catch (e) {
		toast("Export failed: " + (e.message || e));
	}
}
async function importHome(file) {
	if (!kernel || turns.size) {
		toast("Wait for the running turns to finish");
		return;
	}
	if (!file) return;
	if (file.size > 32 * 1024 * 1024) {
		toast("Over 32 MB: import is meant for a home export");
		return;
	}
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (bytes.length < 20 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
		toast("That is not a .tar.gz from bayang");
		return;
	}
	if (!confirm(`Import this archive into “${activeMachine()?.name || "this machine"}”? Files with the same names are overwritten.`)) return;
	try {
		const w = await kernel.exec("sh", ["-lc", "cat > /tmp/bayang-home.tar.gz"], { input: bytes, timeout: 180000 });
		if (w.exitCode !== 0) throw new Error("could not upload the archive");
		const x = await kernel.exec("sh", ["-lc", "mkdir -p /home/user && tar xzf /tmp/bayang-home.tar.gz -C /home/user && rm -f /tmp/bayang-home.tar.gz"], {
			timeout: 180000,
		});
		if (x.exitCode !== 0)
			throw new Error(
				String(x.stderr || "tar failed")
					.trim()
					.slice(0, 160),
			);
		await kernel.sync({ timeout: 15000 }).catch(() => {});
		toast("Home imported — reloading");
		setTimeout(() => location.reload(), 600);
	} catch (e) {
		toast("Import failed: " + (e.message || e));
	}
}

// ---- dictation (Web Speech) ------------------------------------------------
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer = null;
let listening = false;
function voiceStop() {
	listening = false;
	try {
		recognizer?.stop();
	} catch {}
	$("mic")?.classList.remove("rec");
	$("mic")?.setAttribute("aria-pressed", "false");
}
function makeRecognizer() {
	const r = new SpeechRec();
	r.lang = navigator.language || "en-US";
	r.interimResults = false;
	r.continuous = true;
	r.onresult = (ev) => {
		let said = "";
		for (let i = ev.resultIndex; i < ev.results.length; i++) if (ev.results[i].isFinal) said += ev.results[i][0].transcript;
		said = said.trim();
		if (!said) return;
		promptEl.value = (promptEl.value.trimEnd() ? promptEl.value.trimEnd() + " " : "") + said;
		promptEl.dispatchEvent(new Event("input"));
	};
	r.onerror = (ev) => {
		if (ev.error === "no-speech" || ev.error === "aborted") return;
		toast("Dictation: " + ev.error);
		voiceStop();
	};
	r.onend = () => {
		if (listening) {
			try {
				r.start();
			} catch {}
			return;
		}
		$("mic")?.classList.remove("rec");
		$("mic")?.setAttribute("aria-pressed", "false");
	};
	return r;
}
function voiceToggle() {
	if (!SpeechRec || !kernel) return;
	if (listening) {
		voiceStop();
		return;
	}
	listening = true;
	recognizer ||= makeRecognizer();
	try {
		recognizer.start();
		$("mic").classList.add("rec");
		$("mic").setAttribute("aria-pressed", "true");
	} catch (e) {
		listening = false;
		toast("Dictation could not start: " + (e.message || e));
	}
}

// ---- view transitions ------------------------------------------------------
// A conversation switch used to blank the transcript and repaint; the browser
// can cross-fade the two states instead. Skipped for reduced motion, and only
// where the API exists.
let transitions = 0;
async function transitioned(fn) {
	if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return fn();
	transitions++;
	try {
		const t = document.startViewTransition(fn);
		await t.finished;
	} catch {
		// the callback already ran; a rejected animation is cosmetic
	}
}

// ---- wiring ----------------------------------------------------------------
if (SpeechRec) $("mic")?.classList.remove("hidden");
$("mic")?.addEventListener("click", voiceToggle);
promptEl.addEventListener("paste", (e) => {
	const files = Array.from(e.clipboardData?.files || []);
	if (!files.length) return;
	e.preventDefault();
	attachFiles(files);
});
const dropBox = document.querySelector(".box");
if (dropBox) {
	dropBox.addEventListener("dragover", (e) => {
		if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
		e.preventDefault();
		dropBox.classList.add("dropping");
	});
	dropBox.addEventListener("dragleave", (e) => {
		if (e.relatedTarget && dropBox.contains(e.relatedTarget)) return;
		dropBox.classList.remove("dropping");
	});
	dropBox.addEventListener("drop", (e) => {
		dropBox.classList.remove("dropping");
		const files = e.dataTransfer?.files;
		if (!files?.length) return;
		e.preventDefault();
		attachFiles(files);
	});
}
$("storage-persist")?.addEventListener("click", keepStorage);
$("home-export")?.addEventListener("click", exportHome);
$("home-import")?.addEventListener("click", () => $("home-import-file")?.click());
$("home-import-file")?.addEventListener("change", async (e) => {
	const f = e.target.files?.[0];
	e.target.value = "";
	await importHome(f);
});

// The test and design-review hooks. They are the same functions the UI calls,
// including ones that delete a machine's disk, so they are NOT in the production
// page by default: ?debug (or the dev server, or __kelirDebug before boot) turns
// them on. test/*.mjs and tests/*.spec.ts pass ?debug.
const DEBUG = (() => {
	try {
		if (globalThis.__kelirDebug) return true;
		if (new URL(location.href).searchParams.has("debug")) return true;
		return !!import.meta.env?.DEV;
	} catch { return false; }
})();
// For the tests PWA/design-review used to reach into the page for these; they can
// delete a machine's disk and switch machines, so they are off unless ?debug.
if (DEBUG) window.__kelirPwa = {
	putGuestFile,
	attachFiles,
	exportHome,
	importHome,
	paintStorage,
	keepStorage,
	consumeShareDraft,
	notifyTurn,
	transitioned,
	state: () => ({ wakeWanted, wakeHeld: !!wakeLock, listening, unread, transitions }),
};

// ---- boot ----------------------------------------------------------------
async function main() {
	await vmReady();
	// A deliberate switch sets a one-shot boot flag: skip the picker this once
	// (the picker would otherwise win again merely because machines.length > 1).
	let bootRequested = false;
	try {
		const req = sessionStorage.getItem("bayang.bootMachine");
		if (req) {
			sessionStorage.removeItem("bayang.bootMachine");
			if (machineById(req)) {
				bootRequested = true;
				if (req !== activeMachineId) {
					activeMachineId = req;
					persistMachines();
					convos = loadConvos();
				}
			}
		}
	} catch {}
	const settings = loadSettings();
	if (settings.provider === "openrouter" && !settings.key) {
		bootEl.classList.add("hidden");
		setStatus("choose a model", "err", "setup");
		showWelcome();
		return;
	}
	if (!bootRequested && shouldShowPicker()) {
		showPicker();
		return;
	}
	boot(settings);
}

// A local Wisp reached from an https page is a "local network request", and
// Chrome's Local Network Access permission gates it. The prompt can only be
// answered for a request made from a user gesture, which a wisp client that
// connects on its own never has: the boot then ends with the guest offline and
// the permission still unasked. So the page checks *after* the kernel is up
// whether the guest really has a network; if the permission has not been granted
// yet, it asks for the one click that can grant it, and retries the boot's own
// connection in place (no reload, which would waste the gesture).
const LOCAL_NETWORK_PERMISSION = "local-network-access";

// Chrome's prompt is raised by a real request, and needs the click. Opening this
// socket inside the handler is what asks for the permission.
function askLocalNetwork(url) {
	try {
		const ws = new WebSocket(url);
		ws.binaryType = "arraybuffer";
		ws.onerror = () => {};
		setTimeout(() => {
			try {
				ws.close();
			} catch {}
		}, 3000);
	} catch {}
}

async function localNetworkState() {
	try {
		return (await navigator.permissions.query({ name: LOCAL_NETWORK_PERMISSION })).state;
	} catch {
		return "unavailable";
	}
}

async function boot(settings) {
	const local = settings.provider === "local";
	let localMod = null;
	const go = settings.provider === "opencode-go";
	const free = settings.provider === "free";
	cfg = { ...settings, defaultModel: settings.model || (go ? GO_DEFAULT_MODEL : free ? FREE_DEFAULT_MODEL : DEFAULT_MODEL), models: [] };	const machine = activeMachine();
	if (machine) {
		if (!(await acquireMachineLock(machine.id))) {
			showPicker(`“${machine.name}” is in use in another tab. Open another machine or create a new one.`);
			return;
		}
		startHeartbeat(machine.id);
		updateMachine(machine.id, { lastUsed: Date.now() });
		cfg.machine = machine;
	}
	const wispUrl = wispUrlFor(settings);

	if (local) {
		localMod = await loadLocalLlm();
		cfg.defaultModel = localMod.LOCAL_MODEL.id;
		cfg.models = [{ id: localMod.LOCAL_MODEL.id, name: localMod.LOCAL_MODEL.name }];
		const line = document.createElement("div");
		bootLogEl.appendChild(line);
		line.textContent = "Loading the on-device model";
		const t = performance.now();
		try {
			await localMod.ensureLoaded((p) => {
				if (p.phase === "download") {
					const pct = p.total ? Math.floor((100 * p.loaded) / p.total) : 0;
					line.textContent = `Downloading the on-device model · ${pct}% (${(p.loaded / 1e6).toFixed(0)} of ${(p.total / 1e6).toFixed(0)} MB, one time)`;
					setStatus(`downloading model ${pct}%`, "", `model ${pct}%`);
				} else {
					line.textContent = "Loading the on-device model into memory";
					setStatus("loading model…", "", "loading");
				}
				bootLogEl.scrollTop = bootLogEl.scrollHeight;
			});
			line.textContent = `On-device model ready in ${Math.round((performance.now() - t) / 1000)} s`;
		} catch (e) {
			line.className = "err";
			bootEl.classList.add("failed");
			line.textContent = "On-device model failed: " + (e && e.message ? e.message : e);
			setStatus("model failed", "err");
			return;
		}
	} else {
		bootLog("Loading the model list");
		try {
			cfg.models = go ? await goModels() : await freeModels({ onlyFreeIds: free });
		} catch (e) {
			bootLog("Model list unavailable (" + (e.message || e) + "), using the default");
		}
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
	// The model this chat last ran, when this provider still offers it: kelir keeps
	// the log's model, so showing the list's default would restart the chat.
	const pins = convoById(convos.active);
	if (pins && pins.provider === kelirProvider(settings.provider) && pins.model && cfg.models.some((m) => m.id === pins.model)) cfg.defaultModel = pins.model;
	modelEl.value = cfg.defaultModel;

	bootLog(`Starting the kernel · network: ${free ? "free trial (bayang relay)" : local ? "on-device model only" : settings.net === "fetch" ? "direct (fetch)" : wispUrl}`);
	if (machine)
		bootLog(
			`Machine ${machine.name} · ${effectiveMemMiB(machine)} MiB RAM · ${effectiveCpus(machine)} CPU${effectiveCpus(machine) === 1 ? "" : "s"} · ${providerLabel(settings.provider)} · disk ${diskNameFor(machine)}`,
		);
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
		memoryMiB: machine ? effectiveMemMiB(machine) : local ? GUEST_MIB_LOCAL : 2048,
		cpus: machine ? effectiveCpus(machine) : 1,
		log: (m) => {
			const s = String(m);
			if (/error|fail/i.test(s)) bootLog(s, true);
		},
	};
	try {
		if (settings.net === "fetch") {
			// A custom NetBackend is an object, and a worker can only build specs, so
			// this mode runs the kernel on the page's thread (IndexedDB disk).
			const backend = local
				? fetchBackend({ hosts: { [localMod.LOCAL_HOST]: `https://${localMod.LOCAL_HOST}` }, fetch: localMod.createLocalFetch(), log: (m) => console.debug(m) })
				: fetchBackend({ hosts: FETCH_HOSTS, log: (m) => console.debug(m) });
			kernel = await createKernel({
				...common,
				net: new NetStack({ backend }),
				disks: [{ kind: "data", template: "bundled", backend: "idb", name: diskNameFor(machine) }],
			});
		} else {
			kernel = await createKernel({
				...common,
				worker: true,
				net: { kind: "net", backend: { kind: "wisp", servers: wispUrl } },
				disks: [{ kind: "data", template: "bundled", backend: "opfs", name: diskNameFor(machine) }],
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

	if (settings.provider === "opencode-go" && settings.goAuth) {
		// The workspace header lives in the guest's config, so it must be there before any
		// turn — including one a saved chat resumes.
		try {
			await goCurrentKey();
		} catch (e) {
			bootLog("OpenCode sign-in: " + (e.message || e), true);
		}
	}
	if (settings.provider === "opencode-go" && !settings.goAuth) {
		bootLog("Signing in to OpenCode");
		try {
			cfg.goAuth = await goSignIn();
			saveSettings({ goAuth: cfg.goAuth });
			await writeWorkspaceConfig(cfg.goAuth.orgID);
		} catch (e) {
			bootEl.classList.add("hidden");
			setStatus("sign in failed", "err", "setup");
			openSettings();
			goStatus(e.message || String(e), "bad");
			return;
		}
	}
	booted = true;
	document.body.classList.add("ready");
	bootEl.classList.add("done");
	promptEl.disabled = false;
	sendEl.disabled = false;
	modelEl.disabled = false;
	setStatus("ready", "ok");
	syncNav(); // the disabled-until-booted destinations wake up here
	// Don't pop the on-screen keyboard on touch devices; the user taps the box.
	if (window.matchMedia("(hover: hover)").matches) promptEl.focus();
	if (DEBUG) window.__kelir = {
		kernel,
		runTurn,
		cfg,
		get busy() {
			return busy;
		},
		turns: () => [...turns.keys()],
		steer: steerConvo,
		get convos() {
			return convos;
		},
		newConvo,
		switchConvo,
		deleteConvo,
		machines: () => machines.map((m) => ({ ...m })),
		activeMachine: () => ({ ...activeMachine() }),
		switchMachine,
		createMachine,
		deleteMachine,
		resetMachineDisk,
		machineInUse,
	};
	await showConvo(convos.active);
	paintConvos();
	paintComposer();
	await consumeShareDraft();
	await ensureGuestNetwork(settings);
}

// The boot for a local Wisp may have ended with the guest offline because the
// browser never asked for local network access: that request only becomes
// answerable from a click (see the note above main). Check the guest rather than
// the socket: a Wisp server that is not running at all looks the same over the
// wire, but it is the person's own problem and does not deserve a permission
// dialog. A host under TEST-NET-2 is always routable in unkernel, so a connect()
// to one only ever fails when the browser blocked it.
const NET_PROBE_HOST = "198.51.100.1";
async function guestNetworkBackend() {
	if (!kernel?.vsock) return null;
	try {
		const link = await kernel.vsock.connect?.({ host: NET_PROBE_HOST, port: 80 });
		link?.close?.();
		return null;
	} catch (e) {
		return String(e?.message || e);
	}
}
function localWispOnPublicPage(settings) {
	return settings.net === "custom" && isLocalWisp(settings.wisp) && window.isSecureContext && location.protocol === "https:";
}
async function ensureGuestNetwork(settings) {
	if (!localWispOnPublicPage(settings) || !kernel) return;
	if ((await localNetworkState()) === "granted") return;
	if (!(await guestNetworkBackend())) return; // the browser let it through already
	setStatus("allow local network", "err", "allow local net");
	openSettings({ localNetwork: true });
}

if (DEBUG) window.__kelirUi = {
	addMessage,
	addCall,
	updateCall,
	settleCall,
	addNote,
	clearEmpty,
	flow,
	resetFlow: () => {
		activeView().flowEl = null;
	},
	// The embed pass (src/apps/embed.ts): a driver can render a reply, wait for
	// the mounts and read what they did, without a turn.
	upgradeEmbeds,
	// The two halves of the keep-hidden-view case: a running turn's view is not
	// replayed on return, so a driver (and a bug report) needs both by name.
	clearEmbeds: (view) => clearEmbeds(view ?? activeView()),
	remountEmbeds: (view) => remountEmbeds(view ?? activeView()),
	viewFor,
	embeds: () => activeView().embeds,
	switchConvo,
	newConvo,
	setView: (id) => viewFor(id),
};

// A returning ?code= (or ?error=) is finished before anything boots: on success
// the key is saved and the page reloads clean; on failure the dialog shows why.
finishConnect().then((handled) => {
	if (!handled) main();
});
if (DEBUG) window.__kelirOauth = { pkceChallenge, connectStart, exchangeCode, describeKey, finishConnect, OR };
