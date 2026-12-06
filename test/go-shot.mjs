import { chromium, devices } from "playwright-core";
import { clickDest } from "./nav-helpers.mjs";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ ...devices["Pixel 7"], colorScheme: "dark" });
await c.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-v1-x", net: "custom", wisp: "ws://127.0.0.1:5001" }));
});
const p = await c.newPage();
await p.goto(process.env.APP_URL || "http://127.0.0.1:8791/");
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await clickDest(p, "settings-btn");
await p.click("#opt-go");
await p.waitForTimeout(300);
await p.evaluate(() => document.querySelector("#go-field").scrollIntoView());
await p.screenshot({ path: "test/shots/go-signin.png" });
await b.close();
