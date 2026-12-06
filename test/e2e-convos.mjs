// Conversations: two chats, switch, reload (replay), delete.
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-convos.mjs   (key from OPENROUTER_API_KEY or ./.env)
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const EXE = process.env.CHROME_PATH || chromium.executablePath();
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
if (!key) throw new Error("no OPENROUTER_API_KEY");
const SHOTS = process.env.SHOTS || "test/shots";
fs.mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true });
await ctx.addInitScript((k) => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ key: k, net: "fetch", wisp: "", model: "stealth/tinsel-alpha" }));
}, key);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};
const ready = () => page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className) && window.__kelir, { timeout: 240000 });
const turn = async (text) => {
	await page.fill("#prompt", text);
	await page.click("#send");
	await page.waitForFunction(() => window.__kelir.busy === true, { timeout: 15000 }).catch(() => {});
	await page.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
};
const log = () => page.innerText("#log");

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await ready();
await turn("Reply with exactly the word ALPHA and nothing else. Do not use tools.");
check("A answered", /ALPHA/i.test(await log()));
await page.click("#menu-btn");
await page.waitForTimeout(400);
await page.screenshot({ path: `${SHOTS}/convos-drawer.png` });
await page.click("#new-chat");
await page.waitForFunction(() => document.querySelector("#empty") && !/ALPHA/.test(document.querySelector("#log").innerText), { timeout: 5000 });
check("new chat empties the log", !/ALPHA/.test(await log()) && (await page.locator("#empty").count()) === 1);
await turn("Reply with exactly the word BRAVO and nothing else. Do not use tools.");
check("B answered", /BRAVO/i.test(await log()) && !/ALPHA/.test(await log()));
const st = await page.evaluate(() => JSON.parse(localStorage.getItem("bayang.convos.default")));
check("two convos listed", st.list.length === 2, JSON.stringify(st.list.map((c) => c.title)));

// switch back to A
await page.click("#menu-btn");
await page.locator(".convo-pick").nth(1).click();
await page.waitForTimeout(1500);
const a = await log();
check("switch replays A", /ALPHA/i.test(a) && !/BRAVO/.test(a), a.slice(0, 120).replace(/\n/g, " | "));
// does A remember? (separate kelir session each)
await turn("What single word did I ask you to reply with? Answer in one word.");
const a2 = await log();
check("A keeps its own context", /ALPHA/i.test(a2.split("\n").slice(-4).join(" ")), a2.slice(-120).replace(/\n/g, " | "));

// reload -> active convo replays
await page.reload({ waitUntil: "domcontentloaded" });
await ready();
await page.waitForTimeout(1500);
const r = await log();
check("reload replays active", /ALPHA/i.test(r) && !/BRAVO/.test(r));
await page.screenshot({ path: `${SHOTS}/convos-replay.png` });

// delete B
await page.click("#menu-btn");
await page.locator(".convo").nth(1).hover();
await page.locator(".convo-del").nth(1).click();
await page.waitForTimeout(1500);
const st2 = await page.evaluate(() => JSON.parse(localStorage.getItem("bayang.convos.default")));
check("B deleted", st2.list.length === 1);
if (errs.length) {
	console.log("ERRORS\n" + errs.join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
