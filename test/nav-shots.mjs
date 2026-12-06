// Sidebar screenshots: chat, Apps list, an open app, Settings — desktop and
// phone widths. Offline (the apps stub answers the guest), no model turn.
//   APP_URL=http://127.0.0.1:8791/ OUT=/tmp/shots node test/nav-shots.mjs
import fs from "node:fs";
import { chromium, devices } from "playwright-core";
import { installAppsStub } from "./apps-mock.mjs";
import { dogfoodTree } from "./apps-dogfood-apps.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const OUT = process.env.OUT || "/tmp/nav-shots";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
fs.mkdirSync(OUT, { recursive: true });

const seed = () => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
	if (!localStorage.getItem("bayang.machines")) {
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
	}
	localStorage.setItem("bayang.sidebar", "open");
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const targets = [
	["desktop", { viewport: { width: 1280, height: 820 } }],
	["w412", { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
	["w390", { ...devices["iPhone 13"] }],
	["w320", { viewport: { width: 320, height: 660 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
];

for (const [name, opts] of targets) {
	const ctx = await browser.newContext(opts);
	await ctx.addInitScript(seed);
	await ctx.addInitScript(installAppsStub, dogfoodTree());
	const page = await ctx.newPage();
	const errs = [];
	page.on("pageerror", (e) => errs.push(e.message));
	await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => window.__kelir && document.querySelector("#status")?.className === "ok", { timeout: 240000 });
	await page.evaluate(() => window.__appsStub(window.__kelir.kernel));
	await page.waitForTimeout(500);
	const shot = (label) => page.screenshot({ path: `${OUT}/${name}-${label}.png` });

	// A transcript, so the chat view shows the sidebar in context.
	await page.evaluate(() => {
		window.__kelirUi.addMessage("user", "What machine am I running on?");
		window.__kelirUi.addMessage("agent", "You are on **aarch64** Linux inside this tab, with 2 GiB of RAM.");
	});
	await page.waitForTimeout(300);
	if (name !== "desktop") await page.click("#menu-btn");
	await page.waitForTimeout(450);
	await shot("1-chat");

	// Apps list: reach the destination the way a person does — the sidebar.
	const drawerOpen = async () => page.evaluate(() => document.body.classList.contains("drawer-open"));
	if (name !== "desktop" && !(await drawerOpen())) {
		await page.click("#menu-btn");
		await page.waitForTimeout(450);
	}
	await page.click("#apps-btn");
	await page.waitForFunction(() => document.querySelectorAll(".app-card").length >= 1, { timeout: 30000 });
	await page.waitForTimeout(500);
	await shot("2-apps");
	const afterApps = await page.evaluate(() => ({
		drawer: getComputedStyle(document.querySelector("#drawer")).display,
		w: document.querySelector("#drawer").getBoundingClientRect().width,
	}));
	console.log(name, "apps view drawer:", JSON.stringify(afterApps));

	// An open app.
	await page.click(".app-card");
	await page.waitForTimeout(1200);
	await shot("3-app");

	// Settings, from the sidebar footer.
	if (name !== "desktop" && !(await drawerOpen())) {
		await page.click("#menu-btn");
		await page.waitForTimeout(450);
	}
	await page.click("#settings-btn");
	await page.waitForTimeout(700);
	await shot("4-settings");
	const afterSettings = await page.evaluate(() => ({
		drawer: getComputedStyle(document.querySelector("#drawer")).display,
		w: Math.round(document.querySelector("#drawer").getBoundingClientRect().width),
		menu: getComputedStyle(document.querySelector("#menu-btn")).display,
		overflow: document.documentElement.scrollWidth - innerWidth,
	}));
	console.log(name, "settings view:", JSON.stringify(afterSettings));
	if (errs.length) console.log(name, "PAGE ERRORS", errs.slice(0, 3));
	await ctx.close();
}
await browser.close();
console.log("shots →", OUT);
