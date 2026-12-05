// OpenCode sign-in plumbing without a real account: UI paste -> pending code ->
// boot exchanges it as curl in the guest, through the Wisp, against opencode.ai.
// A bogus code must come back as OpenCode's own refusal, shown in Settings.
import { chromium, devices } from "playwright-core";
const U = process.env.APP_URL || "http://127.0.0.1:8791/";
let bad = 0; const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x)); if (!c) bad++; };
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ ...devices["Pixel 7"] });
await c.addInitScript(() => { if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-v1-x", net: "custom", wisp: "ws://127.0.0.1:5001" })); });
const p = await c.newPage();
const popups = []; c.on("page", (pg) => popups.push(pg));
await p.goto(U);
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await p.click("#settings-btn"); await p.click('input[value="opencode-go"]', { force: true });
ok(await p.isVisible("#go-connect"), "sign-in button shown without a credential");
await p.evaluate(() => { window.open = (u) => { window.__authUrl = u; return null; }; });
await p.click("#go-connect"); await p.waitForTimeout(300);
const url = new URL(await p.evaluate(() => window.__authUrl));
ok(url.origin + url.pathname === "https://opencode.ai/console/oauth/authorize", "opens the console authorize endpoint", url.href);
ok(url.searchParams.get("client_id") === "https://opencode.ai/oauth/opencode/client.json" && url.searchParams.get("code_challenge_method") === "S256" && /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(url.searchParams.get("redirect_uri")), "client, S256 challenge and loopback redirect");
await p.fill("#go-paste", "http://127.0.0.1:19284/callback?code=abc&state=WRONG"); await p.click("#go-paste-go");
ok(/another sign-in attempt/.test(await p.textContent("#go-status")), "a wrong state is rejected");
const state = url.searchParams.get("state");
await p.fill("#go-paste", `http://127.0.0.1:19284/callback?code=bogus&state=${state}`); await p.click("#go-paste-go");
ok(/Press Save/.test(await p.textContent("#go-status")) && await p.isVisible("#go-disconnect"), "a matching address is accepted, Disconnect shown");
await p.click("#set-save");
await p.waitForSelector("#settings[open] #go-status:not(.hidden)", { timeout: 240000 });
await p.waitForFunction(() => /refused|Could not reach/.test(document.querySelector("#go-status").textContent), { timeout: 240000 });
const t = await p.textContent("#go-status");
ok(/OpenCode refused the sign-in: .*(code|grant)/i.test(t), "guest curl reached opencode.ai through the Wisp and got its refusal", t);
console.log("status text:", t);
await b.close(); process.exit(bad ? 1 : 0);
