// End-to-end: drive the built static site in headless Chromium.
//   APP_URL=http://127.0.0.1:8791/ NET=fetch|custom [WISP=wss://…] node test/e2e.mjs
// The OpenRouter key comes from OPENROUTER_API_KEY or ./.env (never printed).
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const NET = process.env.NET || "fetch";
const PROMPT = process.env.PROMPT || "Run `uname -m` and `git --version` with bash and tell me both results in one line.";
const EXE = process.env.CHROME_PATH || chromium.executablePath();
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
if (!key) throw new Error("no OPENROUTER_API_KEY");

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext();
await ctx.addInitScript(
	([k, net, wisp]) => {
		if (!localStorage.getItem("bayang.settings")) {
			localStorage.setItem("bayang.settings", JSON.stringify({ key: k, net, wisp, model: "stealth/tinsel-alpha" }));
		}
	},
	[key, NET, process.env.WISP || ""],
);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
page.on("console", (m) => {
	if (m.type() === "error") errs.push("console: " + m.text().slice(0, 200));
});

const t0 = Date.now();
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
const iso = await page.evaluate(() => ({
	isolated: crossOriginIsolated,
	status: document.querySelector("#status").textContent,
	boot: document.querySelector("#bootlog")?.innerText.slice(-600),
}));
console.log("BOOT", ((Date.now() - t0) / 1000).toFixed(1) + "s", JSON.stringify(iso));
if (iso.status.match(/error|fail|key/i)) {
	console.log(errs.join("\n"));
	await browser.close();
	process.exit(2);
}

await page.fill("#prompt", PROMPT);
const t1 = Date.now();
await page.click("#send");
await page.waitForFunction(() => window.__kelir && window.__kelir.busy === true, { timeout: 15000 }).catch(() => {});
await page.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
console.log("TURN", ((Date.now() - t1) / 1000).toFixed(1) + "s");
console.log("TRANSCRIPT\n" + (await page.innerText("#log")).slice(0, 1500));
console.log("STATUS", await page.textContent("#status"));
if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
if (errs.length) console.log("ERRORS\n" + errs.slice(0, 8).join("\n"));
await browser.close();
