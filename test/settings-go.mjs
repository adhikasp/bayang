import { chromium, devices } from "playwright-core";
const U = process.env.APP_URL || "http://127.0.0.1:8791/";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ ...devices["Pixel 7"] });
await c.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-v1-x", net: "fetch" }));
});
const p = await c.newPage();
await p.goto(U);
await p.waitForSelector("#settings-btn:not([disabled])", { timeout: 60000 }).catch(() => {});
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 120000 });
await p.click("#settings-btn");
await p.waitForTimeout(400);
const st = () =>
	p.evaluate(() => ({
		goDisabled: document.querySelector('input[value="opencode-go"]').disabled,
		fetchDisabled: document.querySelector("input[name=net][value=fetch]").disabled,
		goField: !document.querySelector("#go-field").classList.contains("hidden"),
	}));
console.log("direct net:", JSON.stringify(await st()));
await p.evaluate(() => document.querySelector("#opt-go").scrollIntoView({ block: "center" }));
await p.screenshot({ path: "test/shots/go-locked.png" });
await p.click("#go-to-net");
await p.waitForTimeout(200);
await p.click("input[name=net][value=custom]", { force: true });
await p.fill("#set-wisp", "ws://127.0.0.1:5001");
await p.click("#set-nav [data-tab=model]");
await p.waitForTimeout(200);
console.log("wisp net:", JSON.stringify(await st()));
await p.click("#opt-go");
await p.waitForTimeout(200);
console.log("go chosen:", JSON.stringify(await st()));
await p.evaluate(() => document.querySelector("#opt-go").scrollIntoView({ block: "start" }));
await p.screenshot({ path: "test/shots/go-chosen.png" });
await p.click("#set-nav [data-tab=network]");
await p.waitForTimeout(150);
console.log("direct locked while go:", await p.evaluate(() => document.querySelector("input[name=net][value=fetch]").disabled));
await b.close();
