// First-run, Wisp-mode suggestions, mobile dialog, light mobile chat.
import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
import { FIXTURE_SCRIPT } from "./fixture.mjs";
import { clickDest } from "./nav-helpers.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelirUi (the fixture handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const OUT = process.env.OUT || "test/shots";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
// first run, unseeded
for (const [n, o] of [
	["desktop", { viewport: { width: 1280, height: 800 } }],
	["mobile", devices["iPhone 13"]],
]) {
	const c = await b.newContext(o);
	const p = await c.newPage();
	await p.goto(debugUrl(URL));
	await p.waitForSelector("#settings[open]");
	await p.waitForTimeout(500);
	await p.screenshot({ path: `${OUT}/first-${n}.png` });
	await c.close();
}
// wisp mode empty state (desktop)
process.env.NET = "fetch";
{
	const c = await newSeededContext(b, { viewport: { width: 1280, height: 800 } });
	const p = await c.newPage();
	await p.goto(debugUrl(URL));
	await p.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
	await p.waitForTimeout(600);
	await p.screenshot({ path: `${OUT}/wisp-desktop-empty.png` });
	await c.close();
}
process.env.NET = "fetch";
// mobile light chat + settings
{
	const c = await newSeededContext(b, { ...devices["iPhone 13"], colorScheme: "light" });
	const p = await c.newPage();
	await p.goto(debugUrl(URL));
	await p.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
	await p.waitForTimeout(500);
	await p.screenshot({ path: `${OUT}/light-mobile-empty.png` });
	await p.evaluate(FIXTURE_SCRIPT);
	await p.waitForTimeout(400);
	await p.evaluate(() => {
		const m = document.querySelector("#main");
		m.scrollTop = 0;
		document.querySelectorAll(".call")[0].classList.add("open");
	});
	await p.waitForTimeout(500);
	await p.screenshot({ path: `${OUT}/light-mobile-chat.png` });
	await clickDest(p, "settings-btn");
	await p.waitForTimeout(400);
	await p.screenshot({ path: `${OUT}/light-mobile-settings.png` });
	await c.close();
}
await b.close();
