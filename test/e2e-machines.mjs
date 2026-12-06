// Machines: two named machines — separate disks, per-machine RAM/CPUs,
// the one-tab lock, the picker, and delete.
//   APP_URL=http://127.0.0.1:8791/ [WISP=wss://…] node test/e2e-machines.mjs
// (key from OPENROUTER_API_KEY or ./.env, never printed; file/memory/CPU
// checks run through the guest kernel directly, no agent turns)
import fs from "node:fs";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const WISP = process.env.WISP || "wss://wisp.nase-herring.ts.net/";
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
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addInitScript((k) => {
	if (!localStorage.getItem("bayang.settings")) {
		localStorage.setItem("bayang.settings", JSON.stringify({ key: k, net: "fetch", wisp: "", model: "stealth/tinsel-alpha" }));
	}
}, key);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

async function waitUntil(p, fn, label = "", timeout = 240000) {
	const t0 = Date.now();
	for (;;) {
		try {
			if (await p.evaluate(fn)) return;
		} catch {}
		if (Date.now() - t0 > timeout) throw new Error("timeout waiting for " + label);
		await p.waitForTimeout(800);
	}
}
const waitReady = (p, label = "") =>
	waitUntil(p, () => ["ok", "err"].includes(document.querySelector("#status")?.className) && !!window.__kelir, "ready " + label);
const pickerVisible = (p) => waitUntil(p, () => !document.querySelector("#picker")?.classList.contains("hidden"), "picker", 120000);
const guest = (p, cmd) =>
	p.evaluate(async (c) => {
		const r = await window.__kelir.kernel.exec("sh", ["-lc", c], { timeout: 60000 });
		return ((r.stdout || "") + (r.stderr ? "\n" + r.stderr : "")).trim();
	}, cmd);
const guestSync = (p) =>
	p.evaluate(async () => {
		try {
			await window.__kelir.kernel.sync({ timeout: 15000 });
		} catch {}
	});
async function memKb(p) {
	const out = await guest(p, "awk '/MemTotal/{print $2}' /proc/meminfo");
	return Number(String(out).split("\n")[0]);
}
const memOk = (kb, mib) => kb > mib * 1024 * 0.9 && kb <= mib * 1024;
const openMachineTab = async (p) => {
	await p.click("#settings-btn");
	await p.locator('#set-nav [data-tab="machine"]').click();
	await p.waitForSelector("#panel-machine:not(.hidden)");
};

// 1. Default machine boots straight in (no picker), 2048 MiB / 1 CPU in Direct mode.
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await waitReady(page, "default");
check(
	"default boots straight in, no picker",
	await page.evaluate(() => document.querySelector("#picker").classList.contains("hidden") && window.__kelir.activeMachine().id === "default"),
);
const aMem = await memKb(page);
check("default RAM ~2048 MiB", memOk(aMem, 2048), `MemTotal=${aMem}kB`);
check("default CPUs = 1 (Direct clamp)", (await guest(page, "nproc")) === "1");
await guest(page, "echo A-MARKER > ~/machine-a.txt");
await guestSync(page);
check("A file written", (await guest(page, "cat ~/machine-a.txt")) === "A-MARKER");

// 2. Create machine B (1024 MiB, 2 CPUs) from Settings → Machine; it boots switched-in.
await openMachineTab(page);
check("settings lists Default", /Default/.test(await page.innerText("#machine-list")));
await page.fill("#machine-name", "TestB");
await page.selectOption("#machine-mem", "1024");
await page.selectOption("#machine-cpus", "2");
await page.click("#machine-new");
await waitUntil(
	page,
	() => window.__kelir?.activeMachine?.().name === "TestB" && document.querySelector("#status")?.className === "ok",
	"B booted after create",
);
const bInfo = await page.evaluate(() => window.__kelir.activeMachine());
check("switched to B", bInfo.name === "TestB" && bInfo.memMiB === 1024 && bInfo.cpus === 2, JSON.stringify(bInfo));
check("B does not see A's file", (await guest(page, "test -f ~/machine-a.txt && echo yes || echo no")) === "no");
const bMem = await memKb(page);
check("B RAM ~1024 MiB", memOk(bMem, 1024), `MemTotal=${bMem}kB`);
check("B CPUs clamped to 1 in Direct mode", (await guest(page, "nproc")) === "1");
await openMachineTab(page);
check("clamp reason shown in Machine tab", /clamped to 1/.test(await page.innerText("#machine-note")), await page.innerText("#machine-note"));
await page.click("#set-cancel");
await guest(page, "echo B-MARKER > ~/machine-b.txt");
await guestSync(page);
const bId = bInfo.id;

// 3. A second tab (same context) sees B in use, cannot boot it, but can boot A.
const page2 = await ctx.newPage();
await page2.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await pickerVisible(page2);
check("second tab gets the picker while B is booted", true);
const bRow2 = page2.locator(".machine-row", { hasText: "TestB" }).first();
check("B row shows in-use badge", /in use in another tab/i.test(await bRow2.innerText()));
await bRow2.locator('button[data-action="open"]').click();
await waitUntil(page2, () => /in use in another tab/.test(document.querySelector("#picker-msg")?.textContent || ""), "in-use refusal", 120000);
check("second tab is refused B with an in-use message", true, await page2.innerText("#picker-msg"));
check("second tab did not boot B", await page2.evaluate(() => !window.__kelir && document.querySelector("#picker").classList.contains("hidden") === false));
await page2.locator(".machine-row", { hasText: "Default" }).first().locator('button[data-action="open"]').click();
await waitReady(page2, "A in second tab");
check("second tab sees A's file on A", (await guest(page2, "cat ~/machine-a.txt")) === "A-MARKER");
await page2.close();

// 4. Reload with two machines → picker; open A, A's file is back, B's is absent.
await page.reload({ waitUntil: "domcontentloaded" });
await pickerVisible(page);
check("picker appears when two machines exist", /TestB/.test(await page.innerText("#picker-list")));
await page.screenshot({ path: `${SHOTS}/machines-picker-desktop.png` });
await page.locator(".machine-row", { hasText: "Default" }).first().locator('button[data-action="open"]').click();
await waitReady(page, "A after picker");
check("back on A", await page.evaluate(() => window.__kelir.activeMachine().id === "default"));
check("A file present again", (await guest(page, "cat ~/machine-a.txt")) === "A-MARKER");
check("B file absent on A", (await guest(page, "test -f ~/machine-b.txt && echo yes || echo no")) === "no");

// 5. Delete B from Settings → Machine; its disk and convos index are gone.
await openMachineTab(page);
const bRow = page.locator(".machine-row", { hasText: "TestB" }).first();
await bRow.locator('button[data-action="delete"]').click(); // arm
await bRow.locator('button[data-action="delete"]').click(); // confirm
await page.waitForTimeout(500);
check("B record deleted", await page.evaluate((id) => !JSON.parse(localStorage.getItem("bayang.machines")).some((m) => m.id === id), bId));
check("B convos index deleted", await page.evaluate((id) => localStorage.getItem(`bayang.convos.${id}`) === null, bId));
const diskGone = await page.evaluate(async (id) => {
	const vm = await import("./vm/web.mjs");
	const info = await vm.dataDiskInfo({ name: `kwdata-${id}`, backend: "idb" });
	return info.exists === false;
}, bId);
check("B IndexedDB disk deleted", diskGone);
await page.click("#set-cancel");

// 6. Wisp mode passes CPUs through: CPU selector 2 + 1024 MiB on A, Custom Wisp network.
await openMachineTab(page);
await page.locator(".machine-row.active .machine-cpu-sel").selectOption("2");
await page.locator(".machine-row.active .machine-mem-sel").selectOption("1024");
await page.locator('#set-nav [data-tab="network"]').click();
await page.locator('input[name="net"][value="custom"]').click();
await page.fill("#set-wisp", WISP);
await page.click("#set-save");
await waitUntil(
	page,
	() => window.__kelir?.activeMachine?.().net === "custom" && document.querySelector("#status")?.className === "ok",
	"A booted in Wisp mode",
);
check("Wisp guest CPUs = 2", (await guest(page, "nproc")) === "2");
const wMem = await memKb(page);
check("Wisp guest RAM ~1024 MiB", memOk(wMem, 1024), `MemTotal=${wMem}kB`);
await page.screenshot({ path: `${SHOTS}/machines-wisp.png` });

// 7. iPhone-width picker screenshot (preset two-machine storage).
const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await mob.addInitScript((k) => {
	localStorage.setItem("bayang.settings", JSON.stringify({ key: k, provider: "openrouter", net: "fetch", wisp: "", model: "stealth/tinsel-alpha" }));
	localStorage.setItem(
		"bayang.machines",
		JSON.stringify([
			{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 2 },
			{
				id: "m-test",
				name: "TestB",
				memMiB: 1024,
				cpus: 2,
				provider: "openrouter",
				model: "",
				net: "custom",
				wisp: "wss://example/",
				createdAt: 1,
				lastUsed: 1,
			},
		]),
	);
	localStorage.setItem("bayang.activeMachine", "default");
}, key);
const mpage = await mob.newPage();
await mpage.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await pickerVisible(mpage);
check("mobile picker shows both machines", /TestB/.test(await mpage.innerText("#picker-list")));
await mpage.screenshot({ path: `${SHOTS}/machines-picker-mobile.png` });
await mob.close();

if (errs.length) {
	console.log("ERRORS\n" + errs.slice(0, 8).join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
