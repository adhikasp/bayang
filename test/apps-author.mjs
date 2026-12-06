// Real guest, real model: ask kelir for an app, then run what it wrote through
// the Apps view and check it reached the guest over `window.bayang`. This is the
// #6 acceptance test — the page and the guest docs are the only things the agent
// is given, so a green run means the convention is teachable from them alone.
//   APP_URL=http://127.0.0.1:8791/ node test/apps-author.mjs ['prompt']
// Spends one real turn (needs OPENROUTER_API_KEY or ./.env). SHOT=<dir> saves
// the app view.
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const PROMPT =
	process.argv[2] ||
	"Make me an app that shows how much of /home/user is used and how much is free, as a bar, with the numbers in text. Tell me its name when you are done.";
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
if (!key) throw new Error("no OPENROUTER_API_KEY");

let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(
	([k]) => {
		if (!localStorage.getItem("bayang.settings"))
			localStorage.setItem("bayang.settings", JSON.stringify({ key: k, provider: "openrouter", net: "fetch", model: "stealth/tinsel-alpha" }));
		if (!localStorage.getItem("bayang.machines")) {
			localStorage.setItem(
				"bayang.machines",
				JSON.stringify([
					{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
				]),
			);
		}
	},
	[key],
);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });

const t0 = Date.now();
await page.fill("#prompt", PROMPT);
await page.click("#send");
// Poll the page's own busy flag: a turn can start and end between two
// waitForFunction polls, so the loop requires a quiet period as well.
let sawBusy = false;
for (let i = 0; i < 400; i++) {
	await page.waitForTimeout(1000);
	const busy = await page.evaluate(() => window.__kelir.busy);
	if (busy) sawBusy = true;
	else if (sawBusy && i > 2) break;
	if (!sawBusy && i > 60) break;
}
if (!sawBusy) console.log("NOTE: the turn finished faster than the first poll");
console.log("TURN", ((Date.now() - t0) / 1000).toFixed(1) + "s");
console.log("ANSWER\n" + (await page.innerText("#log")).slice(-1200));

// What it wrote, read through the page's own exec (the guest disk, not the DOM).
const wrote = await page.evaluate(async () => {
	const r = await window.__kelir.kernel.exec(
		"sh",
		["-lc", 'for d in /home/user/apps/*/; do [ -f "$d/index.html" ] && printf "%s\\t%s\\n" "${d%/}" "$(wc -c < "$d/index.html" | tr -d " ")"; done'],
		{ env: { HOME: "/home/user" } },
	);
	return String(r.stdout ?? "");
});
console.log("DISK\n" + wrote.trim());
const rows = wrote
	.trim()
	.split("\n")
	.filter(Boolean)
	.map((l) => l.split("\t"));
check("kelir wrote an app directory with an index.html", rows.length === 1, JSON.stringify(rows));
if (rows.length !== 1) {
	console.log("ERRORS\n" + errs.join("\n"));
	await browser.close();
	process.exit(1);
}
const [dir, bytes] = rows[0];
const slug = dir.split("/").pop();
check("the file is a real page, not a stub", Number(bytes) > 400, bytes + " bytes");

// Open it through the Apps UI and see what the app itself renders.
if (await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden"))) await page.click("#apps-btn");
await page.waitForSelector(`.app-card[data-slug='${slug}']`, { state: "visible", timeout: 60000 });
await page.click(`.app-card[data-slug='${slug}']`);
await page.waitForFunction(() => document.querySelector("#app-log .app-log-line") || document.querySelector("#app-root")?.children.length, { timeout: 120000 });
await page.waitForTimeout(4000);
const shown = await page.evaluate(() => ({
	html: document.querySelector("#app-root")?.innerText?.slice(0, 600) || "",
	log: [...document.querySelectorAll("#app-log .app-log-line")].map((l) => l.textContent.replace(/\s+/g, " ").trim()),
	styles: document.querySelectorAll("style[data-bayang-app]").length,
}));
console.log("APP\n" + shown.html);
console.log("LOG\n" + shown.log.join("\n"));
check("the app rendered markup into the page", shown.html.trim().length > 20, JSON.stringify(shown.html.slice(0, 120)));
check("it called the guest through the bridge", shown.log.length >= 1, JSON.stringify(shown.log));
check("every bridge call succeeded", shown.log.length >= 1 && shown.log.every((l) => / exit 0 · /.test(l)), JSON.stringify(shown.log));
check("its CSS is scoped, not loose", shown.styles === 1, String(shown.styles));
if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/apps-author-${slug}.png` });
await browser.close();
console.log(fails ? `\n${fails} check(s) failed` : `\nall authoring checks passed (app: ${slug})`);
process.exit(fails ? 1 : 0);
