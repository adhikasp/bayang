// Settings page: every category, desktop dark + mobile light.
import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
import { clickDest } from "./nav-helpers.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const OUT = process.env.OUT || "test/shots";
process.env.NET = "fetch";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
for (const [n, o] of [
	["desktop", { viewport: { width: 1280, height: 800 } }],
	["mobile", { ...devices["iPhone 13"], colorScheme: "light" }],
]) {
	const c = await newSeededContext(b, o);
	const p = await c.newPage();
	await p.goto(URL);
	await p.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
	await clickDest(p, "settings-btn");
	await p.waitForTimeout(400);
	for (const t of ["model", "network", "machine", "env", "about"]) {
		await p.click(`#set-nav [data-tab=${t}]`);
		await p.waitForTimeout(250);
		await p.screenshot({ path: `${OUT}/settings-${n}-${t}.png` });
	}
	await p.click("#set-back");
	await p.waitForTimeout(300);
	console.log(
		n,
		"back to chat:",
		await p.evaluate(() => !document.body.classList.contains("view-settings") && !!document.querySelector("#prompt").offsetParent),
	);
	await c.close();
}
await b.close();
