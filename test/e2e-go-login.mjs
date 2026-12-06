// OpenCode device sign-in plumbing without approving anything: with Go chosen
// and no credential, boot must ask opencode.ai (curl in the guest, through the
// Wisp) for a device code and show it, with a link that carries the code.
import { chromium, devices } from "playwright-core";
const U = process.env.APP_URL || "http://127.0.0.1:8791/";
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ ...devices["Pixel 7"] });
await c.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ provider: "opencode-go", net: "custom", wisp: "ws://127.0.0.1:5001" }));
});
const p = await c.newPage();
await p.goto(U);
await p.waitForSelector("#go-device:not(.hidden)", { timeout: 240000 });
const code = await p.textContent("#go-code");
const href = await p.getAttribute("#go-open", "href");
ok(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), "a device code is shown", code);
ok(href.startsWith("https://opencode.ai/console/device") && href.includes(code), "the link opens the console approval page with that code", href);
await p.screenshot({ path: "test/shots/go-device.png" });
await p.waitForTimeout(8000);
ok(await p.isVisible("#go-device"), "still waiting after a poll (authorization_pending is not an error)");
await p.click("#go-cancel");
await p.waitForSelector("#settings[open] #go-status:not(.hidden)", { timeout: 30000 });
ok(/cancelled/i.test(await p.textContent("#go-status")), "cancel returns to Settings with a message", await p.textContent("#go-status"));
await b.close();
process.exit(bad ? 1 : 0);
