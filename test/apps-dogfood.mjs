// Real-guest dogfood for #5: seeds the three apps into a fresh guest's disk
// through the page's own exec, opens each in the Apps view, and asserts what
// the app itself rendered — no stub anywhere, so this is the end-to-end proof
// that HTML kelir wrote can call this machine.
//   APP_URL=http://127.0.0.1:8791/ node test/apps-dogfood.mjs
import { chromium } from "playwright-core";
import { DOGFOOD } from "./apps-dogfood-apps.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter", net: "fetch" }));
	if (!localStorage.getItem("bayang.machines")) {
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
	}
});
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });

// Seed: the three apps, written exactly as kelir would (mkdir + cat via exec).
const seeded = await page.evaluate(async (apps) => {
	const k = window.__kelir.kernel;
	const env = { HOME: "/home/user" };
	const w = async (path, text) => {
		const r = await k.exec("sh", ["-lc", 'mkdir -p "${p%/*}"; cat > "$p"'], { env: { ...env, p: path }, input: text, timeout: 60000 });
		return r.exitCode;
	};
	const out = {};
	for (const [slug, html] of Object.entries(apps)) {
		out[slug] = [await w(`/home/user/apps/${slug}/index.html`, html), await w(`/home/user/apps/${slug}/manifest.json`, JSON.stringify({ name: slug }))];
	}
	return out;
}, DOGFOOD);
check(
	"seeded three apps into the guest disk",
	Object.values(seeded).every((c) => c.every((x) => x === 0)),
	JSON.stringify(seeded),
);

const openApp = async (slug) => {
	if (await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden"))) await page.click("#apps-btn");
	await page.waitForSelector(`.app-card[data-slug='${slug}']`, { state: "visible", timeout: 60000 });
	await page.click(`.app-card[data-slug='${slug}']`);
};
const back = async () => {
	await page.click("#app-back");
	await page.waitForSelector(".apps-list-pane:not(.hidden)", { state: "visible" });
};

// --- 1. system-info: a shell command's output, through bayang.run ----------
await openApp("system-info");
await page.waitForFunction(() => document.querySelector("#app-si-out")?.textContent.includes("exit 0"), { timeout: 60000 });
const si = await page.evaluate(() => ({
	out: document.querySelector("#app-si-out").textContent,
	log: [...document.querySelectorAll("#app-log .app-log-line")].map((l) => l.textContent.replace(/\s+/g, " ").trim()),
}));
check(
	"system-info: uname and df came back from the real guest",
	si.out.includes("aarch64") && /\/home\/user|overlay|erofs/.test(si.out),
	JSON.stringify(si.out.slice(0, 160)),
);
check("system-info: the call is in the viewer log with a real duration", si.log.length === 1 && /exit \d+ · \d+ ms/.test(si.log[0]), JSON.stringify(si.log));
await page.click("#app-si-again");
await page.waitForFunction(() => Number(document.querySelector("#app-si-out")?.dataset.calls) === 2, { timeout: 30000 });
check(
	"system-info: a second call through the app's own listener",
	(await page.evaluate(() => document.querySelectorAll("#app-log .app-log-line").length)) === 2,
);
await back();
check("system-info: teardown ran its bayang.onCleanup", await page.evaluate(() => window.__siCleaned === 1));

// --- 2. file-browser: bayang.list() + bayang.read() ------------------------
await openApp("file-browser");
await page.waitForFunction(() => Number(document.querySelector("#app-files-list")?.dataset.count) > 0, { timeout: 60000 });
const fb = await page.evaluate(() => ({
	count: Number(document.querySelector("#app-files-list").dataset.count),
	names: [...document.querySelectorAll("#app-files-list button span:first-child")].map((s) => s.textContent),
}));
check("file-browser: list() read the app's own directory", fb.names.includes("index.html") && fb.names.includes("manifest.json"), JSON.stringify(fb.names));
await page.click("#app-files-list li:first-child button");
await page.waitForFunction(() => !!document.querySelector("#app-files-body")?.dataset.showing, { timeout: 30000 });
check(
	"file-browser: read() returned the file's real text",
	await page.evaluate(() => document.querySelector("#app-files-body").textContent.includes("<!doctype html")),
);
await back();
check("file-browser: cleanup ran", await page.evaluate(() => window.__filesCleaned === 1));

// --- 3. python-data: write(), python3, JSON -> inline SVG ------------------
await openApp("python-data");
await page.waitForFunction(() => !!document.querySelector("#app-pd-chart svg"), { timeout: 90000 });
const pd = await page.evaluate(() => {
	const svg = document.querySelector("#app-pd-chart svg");
	return {
		json: document.querySelector("#app-pd-json").textContent.trim(),
		rects: svg.querySelectorAll("rect").length,
		labels: [...svg.querySelectorAll("text")].map((t) => t.textContent),
		py: null,
	};
});
const parsed = (() => {
	try {
		return JSON.parse(pd.json);
	} catch {
		return null;
	}
})();
check("python-data: python3 printed JSON the app parsed", !!parsed && parsed.used > 0 && parsed.free >= 0, pd.json);
check("python-data: the app drew the SVG from it", pd.rects === 6 && pd.labels.length === 3 && pd.labels[2] === "/home/user", JSON.stringify(pd.labels));
const py = await page.evaluate(async () => {
	const r = await window.__kelir.kernel.exec("sh", ["-lc", 'wc -c < "$p"; head -1 "$p"'], {
		env: { HOME: "/home/user", p: "/home/user/apps/python-data/tool.py" },
	});
	return r.stdout;
});
check(
	"python-data: write() left tool.py beside index.html on the guest disk",
	/^[1-9]/.test(String(py).trim()) && String(py).includes("import json"),
	JSON.stringify(String(py).slice(0, 80)),
);
await back();
check("python-data: cleanup ran", await page.evaluate(() => window.__pdCleaned === 1));

check(
	"apps are on the data disk, so they survive a reload as files",
	await page.evaluate(async () => {
		const r = await window.__kelir.kernel.exec("sh", ["-lc", 'ls "$p" | tr "\\n" " "'], { env: { HOME: "/home/user", p: "/home/user/apps" } });
		return ["system-info", "file-browser", "python-data"].every((s) => String(r.stdout).includes(s));
	}),
);

// --- network: an app's calls inherit the machine's mode, as kelir's do ------
// In Direct (fetch) mode the guest speaks *plain* HTTP to openrouter.ai: the
// NetBackend parses that request and replays it. Anything else is unreachable,
// exactly as it is for the agent's own shell. This driver runs the default mode,
// so that is what it asserts; a Wisp machine gets the whole internet.
const net = await page.evaluate(async () => {
	const k = window.__kelir.kernel;
	const run = async (cmd) => {
		const r = await k.exec("sh", ["-lc", cmd], { env: { HOME: "/home/user" }, timeout: 30000 });
		return { code: r.exitCode, out: String(r.stdout).trim(), err: String(r.stderr).trim() };
	};
	return {
		http: await run("curl -sS -m 20 -o /dev/null -w '%{http_code}' http://openrouter.ai/api/v1/models"),
		https: await run("curl -sS -m 20 -o /dev/null -w '%{http_code}' https://openrouter.ai/api/v1/models"),
		elsewhere: await run("curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com"),
	};
});
check("network: an app reaches openrouter.ai over plain HTTP in Direct mode", net.http.code === 0 && net.http.out === "200", JSON.stringify(net.http));
check(
	"network: and nothing outside it, exactly like kelir's own shell (a Direct-mode limit, not an Apps one)",
	net.https.code !== 0 && net.elsewhere.code !== 0,
	JSON.stringify({ https: net.https, elsewhere: net.elsewhere }),
);

console.log(errs.length ? `console errors: ${errs.slice(0, 4).join(" | ")}` : "no page errors");
console.log(fails ? `${fails} FAILED` : "all dogfood checks passed (real guest)");
await browser.close();
process.exit(fails ? 1 : 0);
