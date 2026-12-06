import { newSeededContext } from "./seed.mjs";
import { chromium, devices } from "playwright-core";
const EXE = process.env.CHROME_PATH || chromium.executablePath();
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");


const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });

async function probe(label, opts) {
	const ctx = await newSeededContext(browser, { ...opts });
	const page = await ctx.newPage();
	await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	await page.waitForSelector("#boot .card", { timeout: 20000 });
	const boot = await page.evaluate(() => {
		const c = document.querySelector("#boot .card").getBoundingClientRect();
		return { vw: innerWidth, vh: innerHeight, l: Math.round(c.left), r: Math.round(c.right), t: Math.round(c.top), b: Math.round(c.bottom) };
	});
	await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 240000 });
	const m = await page.evaluate(() => {
		const f = document.querySelector("footer").getBoundingClientRect();
		const t = document.querySelector("#prompt").getBoundingClientRect();
		const s = document.querySelector("#send").getBoundingClientRect();
		const h = document.querySelector("header").getBoundingClientRect();
		return {
			vw: innerWidth,
			vh: innerHeight,
			docScrollW: document.documentElement.scrollWidth,
			bodyScrollH: document.body.scrollHeight,
			header: [Math.round(h.top), Math.round(h.bottom)],
			footer: [Math.round(f.top), Math.round(f.bottom), Math.round(f.width)],
			textarea: [Math.round(t.left), Math.round(t.right), Math.round(t.height)],
			send: [Math.round(s.left), Math.round(s.right), Math.round(s.bottom)],
		};
	});
	await page.fill("#prompt", "x".repeat(600).replace(/(.{80})/g, "$1\n"));
	await page.evaluate(() => document.querySelector("#prompt").dispatchEvent(new Event("input")));
	const grown = await page.evaluate(() => {
		const t = document.querySelector("#prompt").getBoundingClientRect();
		const f = document.querySelector("footer").getBoundingClientRect();
		return { textareaH: Math.round(t.height), footerTop: Math.round(f.top), vh: innerHeight };
	});
	console.log(label, JSON.stringify({ boot, m, grown }));
	if (process.env.SHOT) await page.screenshot({ path: `/tmp/mobile-${label}.png` });
	return { ctx, page };
}

const a = await probe("iphone13", { ...devices["iPhone 13"] });
const b = await probe("narrow320", { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const c = await probe("pixel7", { ...devices["Pixel 7"] });
await browser.close();
