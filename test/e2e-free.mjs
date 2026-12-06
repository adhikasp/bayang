// End-to-end for the keyless free trial: a first-time visitor clicks "Try it now", the page boots with
// provider "free", one real agent turn goes guest -> page fetch -> /free relay -> OpenRouter and comes back.
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-free.mjs
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const PROMPT = process.env.PROMPT || "Run `uname -m` with bash and tell me the result in one short line.";
const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/opt/google/chrome/chrome", headless: true, args: ["--no-sandbox"] });
const page = await (await b.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(e.message));
const relay = [];
page.on("response", (r) => /\/free\//.test(r.url()) && relay.push(`${r.status()} ${r.url()}`));
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
await page.goto(URL + "?debug", { waitUntil: "domcontentloaded" });
await page.waitForSelector("#wel-try", { state: "visible", timeout: 60000 });
ok(true, "welcome offers the no-sign-in button");
await page.click("#wel-try");
await page.waitForLoadState("domcontentloaded");
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), null, { timeout: 300000 });
ok((await page.textContent("#status")) === "ready", "boots as ready");
const st = await page.evaluate(() => JSON.parse(localStorage.getItem("bayang.machines"))[0]);
ok(st.provider === "free" && st.net === "fetch", "machine is provider free over fetch", JSON.stringify(st));
const models = await page.$$eval("#model option", (o) => o.map((x) => x.value));
ok(models.length > 0 && models.every((m) => m.endsWith(":free") || ["openrouter/free", "stealth/tinsel-alpha"].includes(m)), `model list is only free ids (${models.length})`, models.join(","));
await page.fill("#prompt", PROMPT);
await page.click("#send");
await page.waitForFunction(() => window.__kelir && window.__kelir.busy === true, null, { timeout: 15000 }).catch(() => {});
await page.waitForFunction(() => !window.__kelir.busy, null, { timeout: 300000 });
const log = await page.innerText("#log");
console.log(log.slice(0, 600));
ok(relay.some((r) => r.startsWith("200 ")), "the relay answered 200", relay.join(" | "));
ok(/aarch64|arm64/i.test(log), "agent ran the command and reported it");
if (errs.length) console.log("ERRORS", errs.slice(0, 5));
await b.close();
process.exit(bad ? 1 : 0);
