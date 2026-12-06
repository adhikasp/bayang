// First-run dialog, persistence across reload (direct mode, IndexedDB disk), and
// main-thread responsiveness while a turn runs.   APP_URL=… node test/e2e-extra.mjs
import fs from "node:fs";
import { chromium } from "playwright-core";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const key = process.env.OPENROUTER_API_KEY || /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext();
const page = await ctx.newPage();
const ok = (c, m) => {
	console.log((c ? "PASS " : "FAIL ") + m);
	if (!c) process.exitCode = 1;
};
const ready = () => page.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 120000 });

// a) first run: no key -> dialog
await page.goto(debugUrl(URL));
await page.waitForSelector("#settings[open]", { timeout: 30000 });
// The copy is "choose a model" (short "setup" under 640px); the title always
// holds the full sentence, so assert on what it says rather than one wording.
ok(/model|key|setup/i.test((await page.getAttribute("#status", "title")) || (await page.innerText("#status"))), "status asks for a key");
await page.keyboard.press("Escape");
ok(await page.evaluate(() => document.querySelector("#settings").hasAttribute("open")), "dialog is not dismissable without a key");
await page.fill("#set-key", "");
await page.click("#set-save");
ok(await page.evaluate(() => !!document.querySelector("#settings .err")), "empty key is rejected");
await page.fill("#set-key", key);
ok(await page.isChecked("input[name=net][value=fetch]"), "direct (fetch) is the default network");
await Promise.all([page.waitForNavigation(), page.click("#set-save")]);
await ready();
// Credentials are global (bayang.settings); provider/model/network live on the
// machine record since the settings rewrite, so read each from its owner.
const stored = await page.evaluate(() => ({
	creds: JSON.parse(localStorage.getItem("bayang.settings") || "{}"),
	machines: JSON.parse(localStorage.getItem("bayang.machines") || "[]"),
	active: localStorage.getItem("bayang.activeMachine"),
}));
const activeMachine = stored.machines.find((m) => m.id === stored.active) || {};
ok(stored.creds.key === key && activeMachine.net === "fetch", "key and network persisted in localStorage");

// b) turn + responsiveness
await page.evaluate(() => {
	window.__gaps = [];
	let last = performance.now();
	setInterval(() => {
		const n = performance.now();
		window.__gaps.push(n - last);
		last = n;
	}, 50);
});
await page.fill("#prompt", "Run `echo persisted-$((6*7)) > ~/marker.txt && cat ~/marker.txt` and tell me the output.");
await page.click("#send");
await page.waitForFunction(() => window.__kelir.busy === true, { timeout: 15000 }).catch(() => {});
await page.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
const gaps = await page.evaluate(() => window.__gaps);
const max = Math.max(...gaps);
console.log(
	`event-loop gaps during boot+turn: n=${gaps.length} max=${Math.round(max)}ms p95=${Math.round(gaps.sort((a, b) => a - b)[Math.floor(gaps.length * 0.95)])}ms`,
);
ok(/persisted-42/.test(await page.innerText("#log")), "agent ran the command in the guest");

// c) reload: the file is still there
await page.reload();
await ready();
const r = await page.evaluate(async () => (await window.__kelir.kernel.exec("sh", ["-c", "cat /home/user/marker.txt"])).stdout.trim());
ok(r === "persisted-42", "disk persisted across reload: " + JSON.stringify(r));

// d) hosts the guest may not reach fail cleanly
const g = await page.evaluate(async () => {
	const x = await window.__kelir.kernel.exec("sh", ["-c", "curl -sS -m 8 -o /dev/null -w '%{http_code}' https://example.com 2>&1; echo; echo exit=$?"], {
		timeout: 30000,
	});
	return x.stdout.trim();
});
console.log("unrouted host from the guest:", JSON.stringify(g));
await browser.close();
