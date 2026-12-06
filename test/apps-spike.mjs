// Spike for the Apps feature (issue #2): the numbers the design rests on, in a
// real guest, re-runnable.
//   APP_URL=http://127.0.0.1:8791/ node test/apps-spike.mjs
// Boots the served build (needs vendor/image.erofs), then measures:
//   1. exec() round-trip on the page thread: idle, and with the guest's one
//      vCPU saturated by a sibling process — plus the main thread's frame lag.
//   2. which exec() options actually bound a call (timeout vs AbortSignal),
//      whether cwd works, and how a maxBuffer overflow surfaces.
//   3. the apps scan command: output format, odd names, cost at 60 apps.
//   4. direct-load ordering of classic and module scripts, style tagging and
//      teardown, at 1280 and 320/390/412 px.
// Prints one JSON object; exits non-zero if a verdict line fails.
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const EXE = process.env.CHROME_PATH || chromium.executablePath();

// The scan command under test — the one src/apps/model.ts parses and
// src/app.mjs runs. Two passes: dirs with an index.html, then loose files.
export const SCAN_CMD = [
	'd=$BAYANG_APPS',
	'[ -d "$d" ] || exit 0',
	'for e in "$d"/* "$d"/.[!.]*; do',
	'  [ -e "$e" ] || [ -L "$e" ] || continue',
	'  i=$e/index.html',
	'  { [ -f "$i" ] || [ -L "$i" ]; } || continue',
	'  n=${e##*/}',
	'  s=0; [ -f "$i" ] && s=$(wc -c < "$i" 2>/dev/null | tr -d \' \')',
	'  m=$(date -r "$i" +%s 2>/dev/null || echo 0)',
	'  printf \'a\\t%s\\t%s\\t%s\\n\' "$n" "${s:-0}" "${m:-0}"',
	'done',
	'for e in "$d"/* "$d"/.[!.]*; do',
	'  [ -e "$e" ] && [ ! -d "$e" ] || continue',
	'  printf \'x\\t%s\\n\' "${e##*/}"',
	'done',
	'exit 0',
].join("\n");

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const results = { exec: {}, loader: {} };
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}

// ---- 1 + 2: exec semantics, in one guest -------------------------------
{
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	await ctx.addInitScript(() => {
		if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-spike", net: "fetch" }));
	});
	const page = await ctx.newPage();
	await page.goto(URL + "?debug", { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
	await page.waitForFunction(() => document.body.classList.contains("ready"), { timeout: 240000 });

	results.exec = await page.evaluate(async (SCAN_CMD) => {
		const k = window.__kelir.kernel;
		const q = (a, f) => {
			const s = [...a].sort((x, y) => x - y);
			return s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))] : null;
		};
		const exec = (cmd, o = {}) => k.exec("sh", ["-lc", cmd], { ...o, env: { HOME: "/home/user", ...o.env }, timeout: 60000, maxBuffer: 2 << 20 });
		const bench = async (n, cmd = "echo hi", o) => {
			const t = [];
			for (let i = 0; i < n; i++) {
				const t0 = performance.now();
				await exec(cmd, o);
				t.push(Math.round(performance.now() - t0));
			}
			return { n, min: Math.min(...t), med: q(t, 0.5), p90: q(t, 0.9), max: Math.max(...t) };
		};
		const lags = [];
		let last = performance.now();
		let on = true;
		const tick = () => {
			const t = performance.now();
			lags.push(+(t - last - 16).toFixed(1));
			last = t;
			if (on) requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
		const frameStop = () => {
			on = false;
			const l = [...lags];
			return { frames: l.length, lagMed: q(l, 0.5), lagMax: l.length ? Math.max(...l) : null };
		};

		const r = {};
		r.echoIdle = await bench(20);
		r.echoIdleFrames = frameStop();
		r.python3 = await bench(5, "python3 -c 'print(1)'");

		// The guest has one vCPU: saturate it, then measure the same calls.
		lags.length = 0;
		last = performance.now();
		on = true;
		requestAnimationFrame(tick);
		const burn = k.exec("sh", ["-lc", "python3 -c \"import hashlib,time;t=time.time();h=hashlib.sha256();x=b'a'*1000000\nwhile time.time()-t<20: h.update(x)\""], {
			env: { HOME: "/home/user" },
			timeout: 60000,
		});
		await new Promise((s) => setTimeout(s, 700));
		r.echoUnderLoad = await bench(20);
		r.python3UnderLoad = await bench(3, "python3 -c 'print(1)'");
		r.echoUnderLoadFrames = frameStop();
		await burn.catch(() => {});
		r.echoAfter = await bench(10);

		// a live turn does not starve an app RPC: the same echo while a turn runs
		// is covered by test/apps.mjs; here only the guest-side cost matters.

		// timeout option: does it bound a running process?
		const t0 = performance.now();
		const slow = await k.exec("sh", ["-lc", "sleep 1.5; echo done"], { env: { HOME: "/home/user" }, timeout: 300 });
		r.timeoutOption = { ms: Math.round(performance.now() - t0), exitCode: slow.exitCode, out: slow.stdout.trim() };

		// AbortSignal: does it, and does the program die?
		const t1 = performance.now();
		try {
			await k.exec("sh", ["-lc", "sleep 5; echo never"], { env: { HOME: "/home/user" }, timeout: 10000, signal: AbortSignal.timeout(600) });
			r.abortSignal = { aborted: false };
		} catch (e) {
			r.abortSignal = { aborted: true, ms: Math.round(performance.now() - t1), code: e.code, message: String(e.message).slice(0, 80) };
		}
		await new Promise((s) => setTimeout(s, 300));
		const ps = await exec("ps | grep -c '[s]leep 5' || true");
		// The shell the SDK spawned got SIGKILL. A child it forked is a separate
		// process: whether it dies with its parent is the caveat the docs carry.
		r.abortKilledShell = ps.stderr.trim() === "";
		r.abortOrphans = ps.stdout.trim();
		await exec("pkill -f 'sleep 5' || true");

		// maxBuffer overflow
		try {
			await k.exec("sh", ["-lc", "head -c 1200000 /dev/zero | tr '\\0' a"], { env: { HOME: "/home/user" }, maxBuffer: 512 * 1024, timeout: 60000 });
			r.overCap = { threw: false };
		} catch (e) {
			r.overCap = { threw: true, code: e.code, message: String(e.message).slice(0, 80) };
		}

		// cwd option + explicit env only
		await exec("mkdir -p /home/user/apps/spike-cwd");
		const cw = await k.exec("sh", ["-lc", 'echo "$PWD|${OPENROUTER_API_KEY:-none}"'], { cwd: "/home/user/apps/spike-cwd", env: { HOME: "/home/user" } });
		r.cwd = cw.stdout.trim();

		// non-zero exit resolves
		const nz = await k.exec("sh", ["-lc", "echo out; echo err >&2; exit 7"], { env: { HOME: "/home/user" } });
		r.nonZero = { exitCode: nz.exitCode, out: nz.stdout.trim(), err: nz.stderr.trim() };

		// stdin write of 1 MiB
		const t2 = performance.now();
		const w = await k.exec("sh", ["-lc", 'mkdir -p "${BAYANG_PATH%/*}"; cat > "$BAYANG_PATH"; wc -c < "$BAYANG_PATH"'], {
			env: { HOME: "/home/user", BAYANG_PATH: "/home/user/apps/spike-cwd/big.txt" },
			input: new TextEncoder().encode("z".repeat(1 << 20)),
		});
		r.write1MiB = { ms: Math.round(performance.now() - t2), bytes: w.stdout.trim() };

		// the scan command, on a directory with awkward names
		await exec('rm -rf "$HOME"/apps; mkdir -p "$HOME"/apps');
		for (const n of ["demo", "with space", ".hidden", "UPPER", "9lives", "-dash"]) await exec(`mkdir -p "$HOME/apps/${n}"; printf '<h1>${n}</h1>' > "$HOME/apps/${n}/index.html"`);
		await exec("mkdir -p \"$HOME\"/apps/emptydir \"$HOME\"/apps/noindex; printf x > \"$HOME\"/apps/noindex/other.txt; ln -s /etc/hostname \"$HOME\"/apps/loose-file");
		const s0 = performance.now();
		const scan = await exec(SCAN_CMD, { env: { BAYANG_APPS: "/home/user/apps" } });
		r.scan = { ms: Math.round(performance.now() - s0), exitCode: scan.exitCode, stderr: scan.stderr.trim(), out: scan.stdout };
		for (let i = 1; i <= 60; i++) await exec(`mkdir -p "$HOME/apps/app${i}"; printf x > "$HOME/apps/app${i}/index.html"`);
		const s1 = performance.now();
		const scan60 = await exec(SCAN_CMD, { env: { BAYANG_APPS: "/home/user/apps" } });
		r.scan60 = { ms: Math.round(performance.now() - s1), lines: scan60.stdout.trim().split("\n").length };
		r.scanNoDir = (await exec(SCAN_CMD, { env: { BAYANG_APPS: "/home/user/apps-nope" } })).exitCode;
		return r;
	}, SCAN_CMD);
	// ---- 1b: the same echo while a real kelir turn runs (needs a key) -------
	if (key) {
		await page.evaluate(([k]) => localStorage.setItem("bayang.settings", JSON.stringify({ key: k, net: "fetch", model: "stealth/tinsel-alpha" })), [key]);
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
		await page.fill("#prompt", "With bash, run `python3 -c \"import hashlib,time;t=time.time();h=hashlib.sha256();x=b'a'*1000000\\nwhile time.time()-t<15: h.update(x)\\nprint(h.hexdigest()[:8])\"` and report only the hash it prints.");
		await page.click("#send");
		const started = await page
			.waitForFunction(() => window.__kelir.busy === true, { timeout: 30000 })
			.then(() => true)
			.catch(() => false);
		if (started) {
			await page.waitForTimeout(4000); // past the model's first step, into the bash call
			results.exec.duringTurn = await page.evaluate(async () => {
				const k = window.__kelir.kernel;
				const t = [];
				for (let i = 0; i < 20; i++) {
					const t0 = performance.now();
					await k.exec("sh", ["-lc", "echo hi"], { env: { HOME: "/home/user" }, timeout: 60000, maxBuffer: 2 << 20 });
					t.push(Math.round(performance.now() - t0));
				}
				t.sort((a, b) => a - b);
				return { n: 20, med: t[9], p90: t[17], max: t[19], busy: window.__kelir.busy };
			});
			console.log("during-turn measured; waiting for the turn to end…");
			await page.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 }).catch(() => {});
		}
	}
	await ctx.close();
}

// ---- 3: direct-load ordering and teardown, every width ------------------
const HTML = `<!doctype html>
<html><head><title>Spike</title>
<style>.app-spike #out { color: rgb(1, 2, 3); } body { outline: 9px solid red; }</style>
</head><body>
<div id="out">pending</div>
<script>window.__order.push("classic-1");</script>
<script type="module">window.__order.push("module-1-start"); await new Promise(r => setTimeout(r, 40)); window.__order.push("module-1-end");</script>
<script>window.__order.push("classic-2");</script>
<script type="module">window.__order.push("module-2"); document.getElementById("out").textContent = "done";</script>
</body></html>`;

for (const [w, h, label] of [
	[1280, 900, "desktop"],
	[412, 915, "412"],
	[390, 844, "390"],
	[320, 568, "320"],
]) {
	const ctx = await browser.newContext({ viewport: { width: w, height: h } });
	await ctx.addInitScript(() => {
		if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-spike", net: "fetch" }));
	});
	const page = await ctx.newPage();
	await page.goto(URL + "?debug", { waitUntil: "domcontentloaded" });
	await page.waitForSelector("#boot", { timeout: 120000 });
	await page.waitForTimeout(1200);
	results.loader[label] = await page.evaluate(async (html) => {
		window.__order = [];
		const root = document.createElement("div");
		root.id = "app-root";
		document.body.append(root);
		const doc = new DOMParser().parseFromString(html, "text/html");
		const slug = "spike";
		// styles to <head>, tagged
		for (const s of doc.head.querySelectorAll("style")) {
			const n = s.cloneNode(true);
			n.setAttribute("data-bayang-app", slug);
			document.head.append(n);
		}
		// body children into the wrapper, scripts collected in document order
		const scripts = [...doc.body.querySelectorAll("script")];
		for (const s of scripts) s.remove();
		const wrap = document.createElement("div");
		wrap.className = `app-${slug}`;
		for (const c of doc.body.childNodes) wrap.append(document.importNode(c, true));
		root.append(wrap);
		// sequential: classic inline, module via a blob URL import
		for (const s of scripts) {
			if (s.type !== "module") {
				const n = document.createElement("script");
				for (const a of s.attributes) n.setAttribute(a.name, a.value);
				n.textContent = s.textContent;
				document.body.append(n);
			} else {
				const url = URL.createObjectURL(new Blob([s.textContent], { type: "text/javascript" }));
				try {
					await import(url);
				} finally {
					URL.revokeObjectURL(url);
				}
			}
		}
		const out = {
			order: [...window.__order],
			rendered: document.getElementById("out")?.textContent,
			scopedColor: getComputedStyle(document.getElementById("out")).color,
			bodyLeak: getComputedStyle(document.body).outlineStyle,
			tagged: document.head.querySelectorAll(`style[data-bayang-app="${slug}"]`).length,
			rootFits: root.getBoundingClientRect().width <= window.innerWidth,
		};
		// teardown
		for (const s of document.head.querySelectorAll(`style[data-bayang-app="${slug}"]`)) s.remove();
		root.replaceChildren();
		out.rootLeft = root.childNodes.length;
		out.stylesLeft = document.head.querySelectorAll("style[data-bayang-app]").length;
		out.bodyAfter = getComputedStyle(document.body).outlineStyle;
		return out;
	}, HTML);
	await ctx.close();
}

await browser.close();

const ORDER = ["classic-1", "module-1-start", "module-1-end", "classic-2", "module-2"];
const fail = [];
const pass = (c, m) => {
	if (!c) fail.push(m);
};
pass(results.exec.echoIdle.med < 100, "idle exec median under 100 ms");
pass(results.exec.echoUnderLoad.med < 200, "loaded exec median under 200 ms");
if (results.exec.duringTurn) pass(results.exec.duringTurn.med < 200, "exec median under 200 ms during a live turn");
pass(results.exec.timeoutOption.ms > 1200 && results.exec.timeoutOption.exitCode === 0, "exec timeout option does not bound the process (documented)");
pass(results.exec.abortSignal.aborted === true && results.exec.abortSignal.code === "ABORTED", "AbortSignal aborts with ABORTED past the deadline");
pass(results.exec.overCap.threw && results.exec.overCap.code === "ENOBUFS", "over-cap throws ENOBUFS");
pass(results.exec.cwd === "/home/user/apps/spike-cwd|none", "cwd honoured, env is only HOME");
pass(results.exec.nonZero.exitCode === 7 && results.exec.nonZero.out === "out" && results.exec.nonZero.err === "err", "non-zero exit resolves");
pass(results.exec.write1MiB.bytes === String(1 << 20), "1 MiB stdin write lands");
pass(results.exec.scan.exitCode === 0 && results.exec.scan.out.includes("with space\t") && results.exec.scan.out.includes("a\t.hidden\t"), "scan finds spaced and dot names");
pass(results.exec.scan.out.includes("x\tloose-file"), "scan reports loose files");
pass(!results.exec.scan.out.includes("noindex"), "scan skips a dir without index.html");
pass(results.exec.scanNoDir === 0, "scan of a missing dir is exit 0");
for (const [label, r] of Object.entries(results.loader)) {
	pass(JSON.stringify(r.order) === JSON.stringify(ORDER), `${label}: document order held (${JSON.stringify(r.order)})`);
	pass(r.rendered === "done", `${label}: module script ran`);
	pass(r.scopedColor === "rgb(1, 2, 3)", `${label}: scoped style applies`);
	pass(r.bodyLeak === "solid", `${label}: an unscoped body{} rule leaks (expected, documented)`);
	pass(r.tagged === 1 && r.stylesLeft === 0, `${label}: styles tagged and removed`);
	pass(r.rootLeft === 0, `${label}: root emptied`);
	pass(r.rootFits, `${label}: app root fits the viewport`);
}

console.log(JSON.stringify(results, null, 1));
console.log(fail.length ? "FAIL\n" + fail.join("\n") : "ALL VERDICTS PASS");
process.exit(fail.length ? 1 : 0);
