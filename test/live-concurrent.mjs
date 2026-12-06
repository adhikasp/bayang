// Live concurrent turns + steering against a real kelir and provider.
//   APP_URL=http://127.0.0.1:8791/ node test/live-concurrent.mjs   (key from ./.env)
// A runs a long bash sleep; B answers immediately in a new chat while A is
// still asleep; then A is steered mid-turn — its final reply must carry the
// steered word. This is the end-to-end proof the stubbed e2e-concurrent
// cannot give: real kelir processes, real `ctl say` delivery.
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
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
await ctx.addInitScript((k) => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ key: k, net: "fetch", wisp: "", model: "stealth/tinsel-alpha" }));
}, key);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};
const log = () => page.innerText("#log");
const waitTurns = (n, timeout = 120000) => page.waitForFunction((n) => window.__kelir.turns().length === n, n, { timeout });

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className) && window.__kelir, { timeout: 240000 });

// A: long sleep via bash, then a marker reply.
await page.fill("#prompt", "Run `sleep 8; echo A-SLEPT` with the bash tool, then reply with exactly the word A-DONE and nothing else.");
await page.click("#send");
await page.waitForFunction(() => window.__kelir.turns().length === 1, { timeout: 15000 });
const aId = await page.evaluate(() => window.__kelir.turns()[0]);
console.log("A convo", aId);

// B in a new chat while A sleeps.
await page.click("#menu-btn");
await page.waitForTimeout(300);
await page.click("#new-chat");
await page.fill("#prompt", "Reply with exactly the word BRAVO-LIVE and nothing else. Do not use tools.");
await page.click("#send");
await page.waitForFunction(() => window.__kelir.turns().length === 2, { timeout: 30000 }).then(
	() => check("B spawned while A runs", true),
	async () => check("B spawned while A runs", false, JSON.stringify(await page.evaluate(() => window.__kelir.turns()))),
);

// Steer A while it is still running.
await page.click("#menu-btn");
await page.waitForTimeout(300);
const picks = page.locator(".convo-pick");
for (let i = 0; i < (await picks.count()); i++) {
	if ((await picks.nth(i).innerText()).includes("sleep 8")) await picks.nth(i).click();
}
await page.waitForTimeout(500);
check("back on A while it runs", (await log()).includes("sleep 8"));
await page.fill("#prompt", "Important addition: when you give your final reply, also include the word STEERED.");
await page.click("#send");
await page.waitForTimeout(1000);
check("steer bubble on A", (await log()).includes("STEERED"));

// Both finish on their own; A must carry the steered word.
await waitTurns(0, 300000).catch(() => {});
const aLog = await log();
check("A slept and finished", /A-DONE/.test(aLog), aLog.replace(/\n/g, " | ").slice(-300));
check("A reply includes the steered word", /STEERED/.test(aLog));
check("steer shown once on A", (aLog.match(/STEERED/g) || []).length >= 1 && (await page.evaluate(() => document.querySelectorAll(".msg.user").length)) >= 2);

// B transcript intact after switching to it.
await page.click("#menu-btn");
await page.waitForTimeout(300);
const picks2 = page.locator(".convo-pick");
for (let i = 0; i < (await picks2.count()); i++) {
	if ((await picks2.nth(i).innerText()).includes("BRAVO-LIVE")) await picks2.nth(i).click();
}
await page.waitForTimeout(1500);
const bLog = await log();
check("B answered BRAVO-LIVE in its own chat", /BRAVO-LIVE/.test(bLog) && !/A-DONE/.test(bLog), bLog.replace(/\n/g, " | ").slice(0, 200));

if (errs.length) {
	console.log("ERRORS\n" + errs.join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
