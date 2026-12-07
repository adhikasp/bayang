// Mid-turn and end-of-turn screenshots from a real agent turn.  APP_URL=… node test/live-shots.mjs
import fs from "node:fs";
import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const OUT = process.env.OUT || "test/shots";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
for (const [name, opts] of [
	["desktop", { viewport: { width: 1280, height: 800 } }],
	["mobile", devices["iPhone 13"]],
]) {
	const ctx = await newSeededContext(browser, { ...opts, colorScheme: process.env.SCHEME || "dark" });
	const page = await ctx.newPage();
	await page.goto(debugUrl(URL));
	await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
	// By label, not index: the starter list grows and reorders.
	await page.click('#suggest button:has(.s-t:text-is("Write and run a script"))');
	await page.waitForFunction(() => window.__kelir.busy, { timeout: 10000 });
	for (let i = 0; i < 40; i++) {
		if (await page.$(".call.running")) break;
		await page.waitForTimeout(150);
	}
	await page.screenshot({ path: `${OUT}/live-${name}-1running.png` });
	await page.waitForFunction(() => !window.__kelir.busy, { timeout: 240000 });
	await page.waitForTimeout(500);
	await page.screenshot({ path: `${OUT}/live-${name}-2done.png` });
	await ctx.close();
}
await browser.close();
