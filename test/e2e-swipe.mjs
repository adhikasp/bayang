// Swipe: right on the chat opens the drawer, left on it closes it.
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-swipe.mjs   (needs a touch context; CDP touch events)
import fs from "node:fs";
import { chromium } from "playwright-core";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const SHOTS = process.env.SHOTS || "test/shots";
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
const browser = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await ctx.addInitScript((k) => {
	localStorage.setItem("bayang.settings", JSON.stringify({ key: k || "sk-or-v1-dummy", net: "fetch", wisp: "", model: "stealth/tinsel-alpha" }));
	localStorage.setItem(
		"bayang.convos",
		JSON.stringify({
			active: "c-1",
			list: [
				{ id: "c-1", title: "First chat", used: true, updated: Date.now() },
				{ id: "c-2", title: "Second chat", used: true, updated: Date.now() - 3600e3 },
			],
		}),
	);
}, key);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(e.message));
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
const cdp = await ctx.newCDPSession(page);
const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
async function swipe(x0, y0, x1, y1, steps = 12) {
	await touch("touchStart", x0, y0);
	for (let i = 1; i <= steps; i++) await touch("touchMove", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
	await touch("touchEnd");
}
const isOpen = () => page.evaluate(() => document.body.classList.contains("drawer-open"));
const vis = () => page.evaluate(() => getComputedStyle(document.querySelector("#drawer")).visibility);
let fails = 0;
const check = (n, ok, i = "") => {
	console.log(ok ? "PASS" : "FAIL", n, i);
	if (!ok) fails++;
};

check("starts closed", (await isOpen()) === false);
// 1. swipe from mid-screen rightwards -> open
await swipe(60, 400, 260, 400);
await page.waitForTimeout(450);
check("swipe right opens drawer", (await isOpen()) && (await vis()) === "visible");
await page.screenshot({ path: `${SHOTS}/sw-open.png` });
// 2. left on drawer -> close
await swipe(240, 500, 40, 500);
await page.waitForTimeout(450);
check("swipe left closes drawer", (await isOpen()) === false, "vis=" + (await vis()));
// 3. short swipe right does not open
await swipe(60, 400, 100, 400);
await page.waitForTimeout(450);
check("short swipe right (>33%) stays closed", (await isOpen()) === false);
// 4. vertical swipe does not open
await swipe(60, 600, 60, 300);
await page.waitForTimeout(400);
check("vertical drag leaves it closed", (await isOpen()) === false);
// 5. reopen, then swipe over the convo list
await swipe(60, 400, 260, 400);
await page.waitForTimeout(450);
check("reopen", await isOpen());
await swipe(240, 300, 40, 300);
await page.waitForTimeout(450);
check("close from the list area", (await isOpen()) === false);
// 6. header button still works and drawer + still creates a chat
await page.click("#menu-btn");
await page.waitForTimeout(450);
check("menu button opens", await isOpen());
await page.click("#new-chat");
await page.waitForTimeout(400);
const convos = await page.evaluate(() => JSON.parse(localStorage.getItem("bayang.convos.default")));
check("drawer + new chat works", convos.list.length >= 2 && (await isOpen()) === false, "n=" + convos.list.length);
console.log("pageerrors:", errs.length, errs.slice(0, 3).join(" | "));
await page.screenshot({ path: `${SHOTS}/sw-final.png` });
await browser.close();
process.exit(fails ? 1 : 0);
