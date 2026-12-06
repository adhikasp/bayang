// Concurrent conversations: two kelir turns at once in one machine, free
// switching from the drawer, and steering a live turn (`kelir ctl say`).
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-concurrent.mjs
// The guest kernel is real (it boots), but kelir spawns are stubbed with
// controllable streams and `kelir ctl` steers are recorded, so the test is
// deterministic and needs no provider key. Kernel-level parallelism itself
// (two real kelir processes in one guest) is proven separately by driving
// the page's kernel directly; here we prove bayang's page logic around it.
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const EXE = process.env.CHROME_PATH || chromium.executablePath();

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 780 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
});
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className) && window.__kelir, { timeout: 240000 });

// Stub kelir spawns (held open until the test emits/finishes) and record ctl steers.
await page.evaluate(() => {
	const k = window.__kelir.kernel;
	window.__fake = { procs: [], ctls: [] };
	const enc = new TextEncoder();
	k.spawn = async (prog, args, opts = {}) => {
		const ctl = { name: args[args.indexOf("--name") + 1], args, env: opts.env || {}, seq: 0, killed: null };
		let resolveEnded;
		const ended = new Promise((r) => (resolveEnded = r));
		const stdout = new ReadableStream({
			start(c) {
				ctl._c = c;
			},
		});
		const stderr = new ReadableStream({
			start(c) {
				c.close();
			},
		});
		ctl.emit = (ev) => ctl._c.enqueue(enc.encode(JSON.stringify({ seq: ++ctl.seq, ...ev }) + "\n"));
		ctl.finish = () => {
			try {
				ctl._c.close();
			} catch {}
			resolveEnded({ code: 0 });
		};
		ctl.proc = {
			stdout,
			stderr,
			ended,
			kill(sig) {
				ctl.killed = sig;
				ctl.finish();
			},
		};
		window.__fake.procs.push(ctl);
		return ctl.proc;
	};
	const origExec = k.exec.bind(k);
	k.exec = async (file, args, opts = {}) => {
		const cmd = String((args && args[1]) || "");
		if (cmd.includes("kelir ctl")) {
			window.__fake.ctls.push({ cmd, steer: (opts.env || {}).BAYANG_STEER || "" });
			return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
		}
		return origExec(file, args, opts);
	};
});

const log = () => page.innerText("#log");
const turns = () => page.evaluate(() => window.__kelir.turns());
const started = (type, extra = {}) => ({ type, ...extra });
const emit = (i, ev) => page.evaluate(([i, ev]) => window.__fake.procs[i].emit(ev), [i, ev]);
const finish = (i) => page.evaluate((i) => window.__fake.procs[i].finish(), i);
const send = async (text) => {
	await page.fill("#prompt", text);
	await page.click("#send");
};

// --- turn A starts and stays open -------------------------------------------
await send("Task A please");
await page.waitForFunction(() => window.__fake.procs.length === 1, { timeout: 15000 });
await emit(0, started("session_started", { provider: "openrouter", model: "stealth/tinsel-alpha" }));
await emit(0, started("assistant", { text: "A working", tool_calls: [] }));
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("A working"), { timeout: 5000 });
check("A turn live", (await turns()).length === 1);

// --- new chat while A runs; turn B starts in parallel ------------------------
await page.click("#menu-btn");
await page.waitForTimeout(300);
await page.click("#new-chat");
await page.waitForTimeout(500);
check("switching away hides A", !(await log()).includes("A working"));
await send("Task B please");
await page.waitForFunction(() => window.__fake.procs.length === 2, { timeout: 15000 });
check("B spawned while A still running", (await turns()).length === 2, JSON.stringify(await turns()));
check("two distinct convo names", await page.evaluate(() => window.__fake.procs[0].name !== window.__fake.procs[1].name));
await emit(1, started("session_started", { provider: "openrouter", model: "stealth/tinsel-alpha" }));
await emit(1, started("assistant", { text: "B working", tool_calls: [] }));
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("B working"), { timeout: 5000 });
check("B view shows B only", (await log()).includes("B working") && !(await log()).includes("A working"));

// drawer shows both running, delete disabled for running rows
await page.click("#menu-btn");
await page.waitForTimeout(300);
check("drawer marks both running", (await page.locator(".convo.running").count()) === 2);
check("running rows cannot be deleted", await page.evaluate(() => [...document.querySelectorAll(".convo-del")].every((b) => b.disabled)));

// --- switch back to A freely (its turn never paused) -------------------------
await page.locator(".convo-pick").nth(1).click(); // list is [B, A] by recency
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("A working"), { timeout: 5000 });
check("switch back shows A live", (await log()).includes("A working") && !(await log()).includes("B working"));
check("composer offers steering", /Steer/.test(await page.getAttribute("#prompt", "placeholder")));

// --- steer A mid-turn ---------------------------------------------------------
await send("extra info for A");
await page.waitForFunction(() => window.__fake.ctls.some((c) => c.steer === "extra info for A"), { timeout: 5000 });
check("steer went to kelir ctl say", true);
check("no second spawn for the steer", await page.evaluate(() => window.__fake.procs.length === 2));
await emit(0, started("user", { text: "extra info for A" })); // kelir logs it too; live view must not duplicate
await emit(0, started("assistant", { text: "A after steer", tool_calls: [] }));
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("A after steer"), { timeout: 5000 });
const aLog = await log();
check("steer bubble shown once", (aLog.match(/extra info for A/g) || []).length === 1, aLog.replace(/\n/g, " | ").slice(0, 200));
check("steer bubble precedes the reply to it", aLog.indexOf("extra info for A") < aLog.indexOf("A after steer"));

// --- finish B in the background: A unaffected, B marked attn ------------------
await emit(1, started("assistant", { text: "B done text", tool_calls: [] }));
await emit(1, started("turn_ended", { outcome: "done", final_text: "B done text" }));
await finish(1);
await page.waitForFunction(() => window.__kelir.turns().length === 1, { timeout: 5000 });
check("A still running after B finished", (await log()).includes("A after steer"));
await page.click("#menu-btn");
await page.waitForTimeout(300);
check("B row marked attn", await page.evaluate(() => {
	const rows = [...document.querySelectorAll(".convo")];
	return rows.some((r) => r.className.includes("attn") && r.innerText.includes("B"));
}));
await page.locator(".convo-pick").nth(1).click(); // back to A (still active; just closes drawer->switch no-op path)
await page.waitForTimeout(300);

// --- finish A ------------------------------------------------------------------
await emit(0, started("turn_ended", { outcome: "done", final_text: "A after steer" }));
await finish(0);
await page.waitForFunction(() => !window.__kelir.busy && window.__kelir.turns().length === 0, { timeout: 5000 });
check("all turns done", true);
check("status ready", /ready/.test(await page.textContent("#status")));

// --- switch to B: its finished transcript replays/keeps, attn clears ----------
await page.click("#menu-btn");
await page.waitForTimeout(300);
await page.locator(".convo-pick").nth(0).click(); // B is most recent? A was touched by steer+finish... find by text instead
if ((await log()).includes("A after steer")) {
	await page.click("#menu-btn");
	await page.waitForTimeout(300);
	const picks = page.locator(".convo-pick");
	for (let i = 0; i < (await picks.count()); i++) {
		if ((await picks.nth(i).innerText()).includes("Task B")) await picks.nth(i).click();
	}
	await page.waitForTimeout(800);
}
const bLog = await log();
check("B transcript intact", bLog.includes("B done text") && bLog.includes("Task B please"), bLog.replace(/\n/g, " | ").slice(0, 200));

if (errs.length) {
	console.log("ERRORS\n" + errs.join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
