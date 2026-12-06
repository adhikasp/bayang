import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
import { clickDest } from "./nav-helpers.mjs";
process.env.NET = "fetch";
const U = process.env.APP_URL || "http://127.0.0.1:8791/";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await newSeededContext(b, { ...devices["Pixel 7"], colorScheme: "dark" });
const p = await c.newPage();
await p.goto(U);
await p.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
await clickDest(p, "settings-btn");
await p.waitForTimeout(500);
await p.evaluate(() => document.querySelector("#key-field").scrollIntoView());
await p.waitForTimeout(300);
await p.screenshot({ path: "test/shots/key-connected.png" });
console.log(
	"connected view:",
	await p.evaluate(() => [
		!document.querySelector("#or-connected").classList.contains("hidden"),
		document.querySelector("#or-setup").classList.contains("hidden"),
	]),
);
await p.click("#or-disconnect");
await p.waitForTimeout(300);
await p.evaluate(() => document.querySelector("#key-field").scrollIntoView());
await p.screenshot({ path: "test/shots/key-disconnected.png" });
await b.close();
