// Design review screenshots.  APP_URL=… OUT=dir node test/shots.mjs [label]
import fs from "node:fs";
import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
import { FIXTURE_SCRIPT } from "./fixture.mjs";
import { clickDest } from "./nav-helpers.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const OUT = process.env.OUT || "test/shots";
const label = process.argv[2] || "shot";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const scheme = process.env.SCHEME || "dark";
const targets = [
	["desktop", { viewport: { width: 1440, height: 900 }, colorScheme: scheme }],
	["mobile", { ...devices["iPhone 13"], colorScheme: scheme }],
];
for (const [name, opts] of targets) {
	const ctx = await newSeededContext(browser, opts);
	const page = await ctx.newPage();
	await page.goto(debugUrl(URL));
	await page.waitForTimeout(350);
	await page.screenshot({ path: `${OUT}/${label}-${name}-1boot.png` });
	await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
	await page.waitForTimeout(600);
	await page.screenshot({ path: `${OUT}/${label}-${name}-2empty.png` });
	await page.evaluate(FIXTURE_SCRIPT);
	await page.waitForTimeout(500);
	await page.evaluate(() => {
		document.querySelector("#main").scrollTop = 0;
	});
	await page.waitForTimeout(250);
	await page.screenshot({ path: `${OUT}/${label}-${name}-3chat-top.png` });
	// open the failed call
	await page.evaluate(() => {
		document.querySelectorAll(".call")[1]?.classList.add("open");
		document.querySelectorAll(".call")[0]?.classList.add("open");
	});
	await page.waitForTimeout(250);
	await page.screenshot({ path: `${OUT}/${label}-${name}-4chat-open.png` });
	await page.evaluate(() => {
		const m = document.querySelector("#main");
		m.scrollTop = m.scrollHeight;
	});
	await page.waitForTimeout(350);
	await page.screenshot({ path: `${OUT}/${label}-${name}-5chat-end.png` });
	await clickDest(page, "settings-btn");
	await page.waitForTimeout(350);
	await page.screenshot({ path: `${OUT}/${label}-${name}-6settings.png` });
	await ctx.close();
}
await browser.close();
console.log("shots →", OUT);
