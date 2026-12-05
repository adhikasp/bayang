// Wiring check for the OpenCode Go provider with a bogus key: the guest must
// reach opencode.ai through the Wisp and come back with an auth error.
import { chromium } from "playwright-core";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
await c.addInitScript(() => { if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ provider: "opencode-go", goKey: "oc_sk_bogus", net: "custom", wisp: "ws://127.0.0.1:5001" })); });
const p = await c.newPage();
await p.goto(process.env.APP_URL || "http://127.0.0.1:8791/");
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
console.log("models in picker:", await p.evaluate(() => [...document.querySelectorAll("#model option")].length), "selected:", await p.evaluate(() => document.querySelector("#model").value));
await p.fill("#prompt", "say hi"); await p.click("#send");
await p.waitForFunction(() => window.__kelir && !window.__kelir.busy, { timeout: 120000 });
console.log((await p.innerText("#log")).slice(0, 600));
await b.close();
