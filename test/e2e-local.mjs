// End-to-end for the on-device model: a first-time visitor picks "On-device", the
// weights are downloaded from Hugging Face and cached, one agent turn runs, and a
// reload boots from the cache without downloading again.
//   APP_URL=http://127.0.0.1:8792/ node test/e2e-local.mjs        (serve dist/ with test/serve-coi.py)
// The browser profile lives in PROFILE (default: a fresh temp dir) so the cache survives the reload.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8792/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const EXE = process.env.CHROME_PATH || "/opt/google/chrome/chrome";
const PROMPT = process.env.PROMPT || "Run `uname -m` with bash and tell me the result in one short line.";
const profile = process.env.PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), "bayang-local-"));
const SHOT = process.env.SHOT || "";

// Resident memory of the whole browser we launched: the main process plus every descendant
// (renderers do not carry --user-data-dir, so match by process tree, not by flag).
const rssMB = () => {
	try {
		const rows = execSync("ps -eo pid=,ppid=,rss=,args=")
			.toString()
			.split("\n")
			.map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
			.filter(Boolean)
			.map((m) => ({ pid: +m[1], ppid: +m[2], rss: +m[3], args: m[4] }));
		const root = rows.find((r) => r.args.includes(`--user-data-dir=${profile}`) && !r.args.includes("--type="));
		if (!root) return -1;
		const kids = new Map();
		for (const r of rows) (kids.get(r.ppid) || kids.set(r.ppid, []).get(r.ppid)).push(r);
		let total = 0;
		const walk = (r) => {
			total += r.rss;
			for (const c of kids.get(r.pid) || []) walk(c);
		};
		walk(root);
		return Math.round(total / 1024);
	} catch {
		return -1;
	}
};

const ctx = await chromium.launchPersistentContext(profile, {
	executablePath: EXE,
	headless: true,
	args: ["--no-sandbox", ...(process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(" ") : [])],
	viewport: { width: 1100, height: 800 },
});
const page = ctx.pages()[0] || (await ctx.newPage());
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
page.on("console", (m) => {
	if (m.text().startsWith("[local-llm]") || (process.env.NETLOG && m.text().startsWith("[net]"))) console.log("  ", m.text().slice(0, 300));
	if (m.type() === "error") errs.push("console: " + m.text().slice(0, 240));
});
const hf = [];
page.on("requestfinished", (r) => {
	if (/huggingface\.co|hf\.co/.test(r.url())) hf.push(r.url().slice(0, 90));
});

const boot = async (label) => {
	const t0 = Date.now();
	await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	return { t0, label };
};

// 1. first visit: the welcome dialog offers both sources
const b = await boot("first visit");
if (process.env.SKIP_WELCOME) {
	console.log("SKIP_WELCOME: reusing a profile with settings and a cached model");
} else {
	await page.waitForSelector("#settings[open]", { timeout: 60000 });
	const welcome = await page.evaluate(() => ({
		title: document.querySelector("#dlg-title")?.textContent,
		sources: [...document.querySelectorAll('input[name="src"]')].map((r) => r.value),
		keyVisible: !document.querySelector("#key-field").classList.contains("hidden"),
	}));
	console.log("WELCOME", JSON.stringify(welcome));
	if (SHOT) await page.screenshot({ path: SHOT.replace(/(\.\w+)?$/, "-welcome$1") });
	await page.check('input[name="src"][value="local"]');
	await page.waitForSelector("#local-field:not(.hidden)");
	console.log("LOCAL STATE", await page.textContent("#local-state"));
	if (SHOT) await page.screenshot({ path: SHOT.replace(/(\.\w+)?$/, "-local$1") });
	await page.click("#set-save"); // reloads into the on-device boot
	await page.waitForLoadState("domcontentloaded");
}

// 2. download + load + boot
const t1 = Date.now();
let lastLine = "";
const poll = setInterval(async () => {
	try {
		const l = await page.evaluate(() => [...document.querySelectorAll("#bootlog div")].map((d) => d.textContent).slice(-1)[0] || "");
		if (l !== lastLine && /Downloading/.test(l) && /[05]0%/.test(l)) console.log("  ..", l);
		lastLine = l;
	} catch {}
}, 2000);
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), null, { timeout: 1200000 });
clearInterval(poll);
const boot1 = await page.evaluate(() => ({
	status: document.querySelector("#status").textContent,
	isolated: crossOriginIsolated,
	log: [...document.querySelectorAll("#bootlog div")].map((d) => d.textContent),
}));
console.log("BOOT1", ((Date.now() - t1) / 1000).toFixed(0) + "s", JSON.stringify({ status: boot1.status, isolated: boot1.isolated }));
console.log(boot1.log.map((l) => "   " + l).join("\n"));
console.log("HF requests:", hf.length, hf.slice(0, 2).join(" | "));
if (boot1.status !== "ready") {
	console.log(errs.join("\n"));
	await ctx.close();
	process.exit(2);
}
console.log("RSS after boot (whole browser profile):", rssMB(), "MB");

// 3. one agent turn
await page.fill("#prompt", PROMPT);
const t2 = Date.now();
await page.click("#send");
await page.waitForFunction(() => window.__kelir && window.__kelir.busy === true, null, { timeout: 15000 }).catch(() => {});
await page.waitForFunction(() => !window.__kelir.busy, null, { timeout: 600000 });
console.log("TURN", ((Date.now() - t2) / 1000).toFixed(0) + "s", "RSS:", rssMB(), "MB");
console.log("TRANSCRIPT\n" + (await page.innerText("#log")).slice(0, 1200));
console.log("STATUS", await page.textContent("#status"));
if (SHOT) await page.screenshot({ path: SHOT });

// 4. reload: must come from the cache
hf.length = 0;
const t3 = Date.now();
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), null, { timeout: 600000 });
const boot2 = await page.evaluate(() => ({
	status: document.querySelector("#status").textContent,
	last: [...document.querySelectorAll("#bootlog div")].map((d) => d.textContent).filter((l) => /model/i.test(l)),
}));
console.log("RELOAD", ((Date.now() - t3) / 1000).toFixed(0) + "s", JSON.stringify(boot2), "HF requests after reload:", hf.length);
if (errs.length) console.log("ERRORS\n" + errs.slice(0, 8).join("\n"));
await ctx.close();
if (!process.env.PROFILE) fs.rmSync(profile, { recursive: true, force: true });
