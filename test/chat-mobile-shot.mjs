import { chromium, devices } from "playwright-core";
import { newSeededContext } from "./seed.mjs";
import { FIXTURE_SCRIPT } from "./fixture.mjs";
process.env.NET = "fetch";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await newSeededContext(b, { ...devices["Pixel 7"] });
const p = await c.newPage();
await p.goto(process.env.APP_URL || "http://127.0.0.1:8791/");
await p.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });
await p.evaluate(FIXTURE_SCRIPT);
await p.waitForTimeout(1200);
await p.evaluate(() => {
	document.querySelector("#main").scrollTop = 0;
});
await p.waitForTimeout(400);
await p.screenshot({ path: "test/shots/chat-mobile.png" });
await b.close();
