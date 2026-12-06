// Offline driver for the bridge (#5): window.bayang inside a real page, backed
// by test/apps-mock.mjs instead of the guest, so every call shape is assertable
// with no key and no boot cost.
//   APP_URL=http://127.0.0.1:8791/ node test/apps-bridge.mjs
import { chromium } from "playwright-core";
import { installAppsStub } from "./apps-mock.mjs";
import { dogfoodTree } from "./apps-dogfood-apps.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

const APPS = {
	...dogfoodTree(),
	"/home/user/apps/data/notes.txt": "hello from notes",
	"/home/user/apps/data/index.html": `<!doctype html><title>Data</title><div class="app-data"><pre id="d-out">…</pre></div>
<script type="module">
  const r = await window.bayang.read("notes.txt");
  document.getElementById("d-out").textContent = "read:" + r;
  window.bayang.onCleanup(() => { window.__dataCleaned = (window.__dataCleaned || 0) + 1; });
</script>`,
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
	if (!localStorage.getItem("bayang.machines")) {
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
	}
});
await ctx.addInitScript(installAppsStub, APPS);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await page.evaluate(() => {
	window.__appsStub(window.__kelir.kernel);
	// Count the flushes a write asks for; the real kernel.sync would write to the disk.
	window.__syncs = 0;
	window.__kelir.kernel.sync = async () => {
		window.__syncs++;
	};
});

const openApp = async (slug) => {
	// The header button toggles: only click it when the view is closed.
	if (await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden"))) await page.click("#apps-btn");
	await page.waitForSelector(`.app-card[data-slug='${slug}']`, { state: "visible", timeout: 30000 });
	await page.click(`.app-card[data-slug='${slug}']`);
};
const logLines = () => page.evaluate(() => [...document.querySelectorAll("#app-log .app-log-line")].map((l) => l.textContent.replace(/\s+/g, " ").trim()));

// --- 1. system-info: bayang.run round-trips, and the log records it --------
await openApp("system-info");
await page.waitForFunction(() => document.querySelector("#app-si-out")?.textContent.includes("exit 0"), { timeout: 30000 });
const si = await page.evaluate(() => document.querySelector("#app-si-out").textContent);
check("run(): stdout comes back to the app", si.includes("Linux bayang aarch64"), JSON.stringify(si));
check("run(): the exit code comes back too", /exit 0\s*$/.test(si));
const log1 = await logLines();
check(
	"the viewer log has one line per call, with the command",
	log1.length === 1 && log1[0].includes("uname -a") && log1[0].includes("exit 0"),
	JSON.stringify(log1),
);
check("window.bayang exists while an app is open", await page.evaluate(() => typeof window.bayang?.run === "function"));
check(
	"the env an app's call gets carries HOME and no key",
	await page.evaluate(() => {
		const e = window.__execLog.filter((x) => x.args?.[1]?.includes("uname -a")).pop();
		return e && e.env.HOME === "/home/user" && !("OPENROUTER_API_KEY" in e.env) && !("PATH" in e.env) && Object.keys(e.env).length === 1;
	}),
	JSON.stringify(await page.evaluate(() => window.__execLog.filter((x) => x.args?.[1]?.includes("uname -a")).pop()?.env)),
);

// the button's listener works, and is not a duplicate
await page.click("#app-si-again");
await page.waitForFunction(() => Number(document.querySelector("#app-si-out").dataset.calls) === 2, { timeout: 20000 });
check("the app's own click listener ran a second call", (await logLines()).length === 2);

// --- close: bridge gone, cleanup ran, styles gone -------------------------
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");
check("closing removes window.bayang", await page.evaluate(() => typeof window.bayang === "undefined"));
check("closing runs the app's bayang.onCleanup callbacks", await page.evaluate(() => window.__siCleaned === 1));
check("closing leaves no tagged style behind", await page.evaluate(() => document.querySelectorAll("head style[data-bayang-app]").length === 0));

// --- 2. file-browser: list() + read(), relative path resolves to the app ---
await openApp("file-browser");
await page.waitForFunction(() => document.querySelector("#app-files-list")?.dataset.count, { timeout: 30000 });
check("list() returns the app's own directory", await page.evaluate(() => Number(document.querySelector("#app-files-list").dataset.count) >= 1));
await page.click("#app-files-list li:first-child button");
await page.waitForFunction(() => !!document.querySelector("#app-files-body")?.dataset.showing, { timeout: 20000 });
check(
	"read() with a relative name reads a file next to index.html",
	await page.evaluate(
		() => document.querySelector("#app-files-body").textContent.includes('"name"') || document.querySelector("#app-files-body").textContent.length > 20,
	),
);
check("every call is in the log, including the list and the read", (await logLines()).length >= 2, JSON.stringify(await logLines()));
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");

// --- 3. python-data: write() then exec() python3, SVG from JSON -----------
await openApp("python-data");
await page.waitForFunction(() => document.querySelector("#app-pd-chart svg"), { timeout: 30000 });
const pd = await page.evaluate(() => ({
	json: document.querySelector("#app-pd-json").textContent.trim(),
	rects: document.querySelectorAll("#app-pd-chart svg rect").length,
	texts: [...document.querySelectorAll("#app-pd-chart svg text")].map((t) => t.textContent),
	wrote: (window.__writes || []).map((w) => w.path),
	data: JSON.parse(document.querySelector("#app-pd-json").textContent),
}));
check("exec('python3', ['tool.py']) returns JSON on stdout", !!pd.data.used && pd.data.used > 0, pd.json);
check("the app drew an inline SVG chart from it", pd.rects >= 4 && pd.texts.length === 3, JSON.stringify({ rects: pd.rects, texts: pd.texts }));
check("write() put tool.py in the app's own directory", pd.wrote.includes("/home/user/apps/python-data/tool.py"), JSON.stringify(pd.wrote));
// The flush is debounced (300 ms, shared with turn ends), so give it a moment.
await page.waitForFunction(() => window.__syncs >= 1, { timeout: 15000 }).catch(() => {});
check(
	"write() asked for a disk flush (the coalesced sync, 300 ms debounce)",
	(await page.evaluate(() => window.__syncs)) >= 1,
	`syncs=${await page.evaluate(() => window.__syncs)}`,
);
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");
check("the python app's cleanup ran", await page.evaluate(() => window.__pdCleaned === 1));

// --- read() of a file in the app dir via a helper app ---------------------
await openApp("data");
await page.waitForFunction(() => document.querySelector("#d-out")?.textContent.startsWith("read:"), { timeout: 30000 });
check(
	"read('notes.txt') resolves against the open app's dir",
	(await page.evaluate(() => document.querySelector("#d-out").textContent)) === "read:hello from notes",
);
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");
check("that app's cleanup ran too", await page.evaluate(() => window.__dataCleaned === 1));

// --- reload-in-place: the old bridge is disposed, the app starts fresh ------
await openApp("system-info");
await page.waitForFunction(() => document.querySelector("#app-si-out")?.textContent.includes("exit 0"), { timeout: 30000 });
const beforeReload = await page.evaluate(() => ({ cleaned: window.__siCleaned || 0, bridge: window.__bridgeMark }));
await page.evaluate(() => {
	// Mark the live bridge object so a later check can tell it was replaced.
	window.__bridgeMark = window.bayang;
	window.bayang.__mark = "old";
});
await page.click("#app-refresh");
await page.waitForFunction(() => window.bayang && window.bayang.__mark !== "old", { timeout: 30000 });
// Reload is a fresh mount: the app's own module runs again from the top.
await page.waitForFunction(() => Number(document.querySelector("#app-si-out")?.dataset.calls) === 1, { timeout: 30000 });
const afterReload = await page.evaluate(() => ({ cleaned: window.__siCleaned || 0, calls: Number(document.querySelector("#app-si-out").dataset.calls) || 0 }));
check("Reload gives the app a fresh bridge object", afterReload.cleaned === beforeReload.cleaned + 1, JSON.stringify({ beforeReload, afterReload }));
check("Reload re-runs the app from scratch (its state is not carried over)", afterReload.calls === 1, JSON.stringify(afterReload));
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)", { state: "visible" });

// --- 4. failures surface readably, and the viewer never hangs -------------
const ERRORS_APP = `<!doctype html><title>Errors</title><div class="app-errors"><pre id="e-out">…</pre></div>
<script type="module">
  const out = document.getElementById("e-out");
  const line = (k, v) => { out.textContent += k + ": " + v + "\\n"; out.dataset[k] = v; };
  try { await window.bayang.run("BAYANG_HANG", { timeout: 700 }); line("timeout", "no error (BAD)"); }
  catch (e) { line("timeout", e.message); }
  try { await window.bayang.run("BAYANG_SPEW"); line("cap", "no error (BAD)"); }
  catch (e) { line("cap", e.message); }
  try { await window.bayang.read("../../etc/passwd"); line("escape", "no error (BAD)"); }
  catch (e) { line("escape", e.message); }
  try { await window.bayang.read("missing.txt"); line("missing", "no error (BAD)"); }
  catch (e) { line("missing", e.message); }
  const after = await window.bayang.run("echo still usable");
  line("after", after.stdout.trim());
</script>`;

await page.evaluate((html) => {
	window.__tree["/home/user/apps/errors/index.html"] = html;
}, ERRORS_APP);
await page.click("#apps-reload");
await openApp("errors");
await page.waitForFunction(() => document.querySelector("#e-out")?.dataset.after, { timeout: 40000 });
const eo = await page.evaluate(() => ({ ...document.querySelector("#e-out").dataset }));
check(
	"a timeout rejects with a readable message naming the deadline",
	/(timed out after \d+ (ms|s))/.test(eo.timeout) && /killed/.test(eo.timeout),
	eo.timeout,
);
check("an over-cap call rejects with a readable message", /more than .* of output/.test(eo.cap), eo.cap);
check("a path outside home is refused, not executed", /outside your home directory/.test(eo.escape), eo.escape);
check("a missing file says so (exit 3 mapped to a message)", /no such file/.test(eo.missing), eo.missing);
check("the bridge is still usable after both failures", eo.after === "still usable", eo.after);
check("the failures are in the log marked as errors", (await page.evaluate(() => [...document.querySelectorAll("#app-log .app-log-line.err")].length)) === 3);
check("the viewer is not stuck on a spinner", await page.evaluate(() => !document.querySelector("#app-root .app-loading")));
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)", { state: "visible" });

// --- config-change closes the app under it: bridge must not survive -------
check("no bridge without an open app", await page.evaluate(() => typeof window.bayang === "undefined"));

console.log(errs.length ? `console errors: ${errs.slice(0, 4).join(" | ")}` : "no page errors");
console.log(fails ? `${fails} FAILED` : "all bridge checks passed");
await browser.close();
process.exit(fails ? 1 : 0);
