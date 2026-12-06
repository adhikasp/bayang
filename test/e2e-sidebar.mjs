// Desktop sidebar: at >= 761px the conversation list is a sidebar in the
// layout shell (open by default, no scrim, switching chats never closes it,
// ☰ collapses it to 0px and that persists). Running and done-unread rows
// paint live in it without opening anything. Below the breakpoint the old
// slide-over drawer (scrim, close on pick) is unchanged.
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-sidebar.mjs
// The guest kernel is real; kelir spawns are stubbed as in e2e-concurrent.
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const EXE = process.env.CHROME_PATH || chromium.executablePath();

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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
const box = async (sel) => page.locator(sel).first().boundingBox().catch(() => null);
const drawerW = async () => (await box("#drawer"))?.width ?? -1;

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className) && window.__kelir, { timeout: 240000 });

// Stub kelir spawns (held open until the test emits/finishes), as e2e-concurrent.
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
const emit = (i, ev) => page.evaluate(([i, ev]) => window.__fake.procs[i].emit(ev), [i, ev]);
const finish = (i) => page.evaluate((i) => window.__fake.procs[i].finish(), i);
const send = async (text) => {
	await page.fill("#prompt", text);
	await page.click("#send");
};
const pickByText = async (text) => {
	const picks = page.locator(".convo-pick");
	for (let i = 0; i < (await picks.count()); i++) {
		if ((await picks.nth(i).innerText()).includes(text)) {
			await picks.nth(i).click();
			return true;
		}
	}
	return false;
};
const rowByText = (text) =>
	page.evaluate((text) => {
		const r = [...document.querySelectorAll(".convo")].find((x) => x.innerText.includes(text));
		return r ? { cls: r.className, text: r.innerText } : null;
	}, text);

// --- sidebar is there on load, in the layout, no menu tap needed ------------
check("sidebar open by default at desktop width", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
const mainBox = await box("#main");
check("main sits beside (not under) the sidebar", (mainBox?.x ?? 0) >= 278, `main.x=${mainBox?.x}`);
check("no scrim on desktop", await page.evaluate(() => getComputedStyle(document.querySelector("#drawer-scrim")).display === "none"));
check("menu-btn reports expanded", (await page.getAttribute("#menu-btn", "aria-expanded")) === "true");

// --- A runs; New chat is right there in the sidebar --------------------------
await send("Task A please");
await page.waitForFunction(() => window.__fake.procs.length === 1, { timeout: 15000 });
await emit(0, { type: "session_started", provider: "openrouter", model: "stealth/tinsel-alpha" });
await emit(0, { type: "assistant", text: "A working", tool_calls: [] });
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("A working"), { timeout: 5000 });

await page.click("#new-chat"); // in the sidebar, no ☰ tap first
await page.waitForTimeout(400);
check("sidebar still open after New chat", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
check("A row shows working while B is on screen", ((await rowByText("Task A"))?.text || "").includes("working"), JSON.stringify(await rowByText("Task A")));

await send("Task B please");
await page.waitForFunction(() => window.__fake.procs.length === 2, { timeout: 15000 });
await emit(1, { type: "session_started", provider: "openrouter", model: "stealth/tinsel-alpha" });
await emit(1, { type: "assistant", text: "B working", tool_calls: [] });
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("B working"), { timeout: 5000 });
check("both rows running in the sidebar", (await page.locator(".convo.running").count()) === 2);

// --- switch back to A from the sidebar; sidebar stays ------------------------
check("found A row to pick", await pickByText("Task A"));
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("A working"), { timeout: 5000 });
await page.waitForTimeout(700); // let the switch transition (and its dropView of B's still-running view) settle
check("sidebar still open after switching chats", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);

// --- B finishes while away: done-unread, no drawer-opening needed ------------
await emit(1, { type: "assistant", text: "B done text", tool_calls: [] });
await emit(1, { type: "turn_ended", outcome: "done", final_text: "B done text" });
await finish(1);
await page.waitForFunction(() => window.__kelir.turns().length === 1, { timeout: 5000 });
const bRow = await rowByText("Task B");
check("B row marked done-unread", !!bRow && bRow.cls.includes("attn") && bRow.text.includes("done") && !bRow.text.includes("working"), JSON.stringify(bRow));

// --- collapse: pane takes the width, preference persists, badge shows --------
await page.click("#menu-btn");
await page.waitForFunction(() => Math.abs(document.querySelector("#drawer").getBoundingClientRect().width) < 5, { timeout: 5000 });
check("collapsed to 0px", (await drawerW()) < 5, `w=${await drawerW()}`);
check("pane back to full width", (await box("#main"))?.x < 5, `main.x=${(await box("#main"))?.x}`);
check("collapse persisted", (await page.evaluate(() => localStorage.getItem("bayang.sidebar"))) === "closed");
check("menu-btn reports collapsed", (await page.getAttribute("#menu-btn", "aria-expanded")) === "false");
check("badge counts the unread chat", await page.evaluate(() => {
	const b = document.querySelector("#menu-badge");
	return !b.classList.contains("hidden") && b.textContent === "1";
}));

// --- reopen: unread still there; opening B clears it, sidebar stays ----------
await page.click("#menu-btn");
await page.waitForFunction(() => document.querySelector("#drawer").getBoundingClientRect().width > 278, null, { timeout: 5000 });
check("reopened to 280px", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
check("reopen persisted", (await page.evaluate(() => localStorage.getItem("bayang.sidebar"))) === "open");
check("B still done-unread after reopen", ((await rowByText("Task B"))?.cls || "").includes("attn"));
await emit(0, { type: "turn_ended", outcome: "done", final_text: "A working" });
await finish(0); // A is active: finishes read, no attn
await page.waitForFunction(() => window.__kelir.turns().length === 0, { timeout: 5000 });
check("found B row to pick", await pickByText("Task B"));
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("B done text"), null, { timeout: 15000 });
await page.waitForTimeout(300);
const bAfter = await rowByText("Task B");
check("opening B clears done-unread", !!bAfter && !bAfter.cls.includes("attn"), JSON.stringify(bAfter));
check("sidebar STILL open after picking B", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);

// --- a spilled (>10 KB) payload resolves from the guest blob, not "[object Object]"
await page.evaluate(async () => {
	const k = window.__kelir.kernel;
	const id = window.__kelir.convos.active;
	const txt = "BLOB-MARKER-9823 the full spilled answer, resolved from the guest blob file.";
	const cmd = [
		'mkdir -p "$HOME/.local/state/kelir/sessions/sess-blob/blobs" "$HOME/.local/state/kelir/names"',
		'printf %s "$BAYANG_TXT" > "$HOME/.local/state/kelir/sessions/sess-blob/blobs/999-text"',
		"printf '{\"session\":\"sess-blob\"}' > \"$HOME/.local/state/kelir/names/$BAYANG_CONVO\"",
	].join("; ");
	const r = await k.exec("sh", ["-lc", cmd], { env: { BAYANG_TXT: txt, BAYANG_CONVO: id } });
	if (r.exitCode !== 0) throw new Error("blob seed failed: " + r.exitCode + " " + (r.stderr || ""));
});
await send("blob please");
await page.waitForFunction(() => window.__fake.procs.length === 3, { timeout: 15000 });
const blobRef = (path) => ({ spilled: true, path, bytes: 81, preview: "BLOB-MARKER-9823 preview only" });
await emit(2, { type: "session_started", provider: "openrouter", model: "stealth/tinsel-alpha" });
await emit(2, { type: "assistant", text: blobRef("blobs/999-text") });
await page.waitForFunction(() => document.querySelector("#log").innerText.includes("resolved from the guest blob"), null, { timeout: 15000 });
check("spilled text resolved in full", (await log()).includes("BLOB-MARKER-9823") && !(await log()).includes("[object Object]") && !(await log()).includes("preview only"));
await emit(2, { type: "turn_ended", outcome: "done", final_text: blobRef("blobs/999-text") });
await finish(2);
await page.waitForFunction(() => window.__kelir.turns().length === 0, { timeout: 5000 });
await page.waitForTimeout(300);
check("spilled final_text dedupes against its step", ((await log()).match(/BLOB-MARKER-9823/g) || []).length === 1, `n=${((await log()).match(/BLOB-MARKER-9823/g) || []).length}`);

// --- Settings is a destination in the sidebar footer: the sidebar stays,
//     highlights it, and closes back to the chat when the destination closes ---
await page.click("#settings-btn");
await page.waitForTimeout(400);
check("sidebar still there in Settings", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
check("Settings highlighted as the active destination", (await page.getAttribute("#settings-btn", "aria-current")) === "page");
check("Settings reports itself expanded", (await page.getAttribute("#settings-btn", "aria-expanded")) === "true");
await page.click("#set-back");
await page.waitForTimeout(400);
check("sidebar still there after Settings", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
check("Settings no longer highlighted", (await page.getAttribute("#settings-btn", "aria-current")) === null);
check(
	"Apps and Settings are both in the sidebar, not the header",
	await page.evaluate(() => !!document.querySelector("#drawer #apps-btn") && !!document.querySelector("#drawer #settings-btn") && !document.querySelector("header #apps-btn") && !document.querySelector("header #settings-btn")),
);

// --- Apps: opening it highlights Apps and keeps the sidebar in place -------
await page.click("#apps-btn");
await page.waitForTimeout(500);
check("sidebar stays in Apps", Math.abs((await drawerW()) - 280) < 2, `w=${await drawerW()}`);
check("Apps highlighted, Settings not", await page.evaluate(() => document.querySelector("#apps-btn").getAttribute("aria-current") === "page" && !document.querySelector("#settings-btn").hasAttribute("aria-current")));
check("opening Apps did not scroll the chats away", await page.evaluate(() => document.querySelector("#convo-list").getBoundingClientRect().height > 40));
await page.click("#settings-btn");
await page.waitForTimeout(500);
check("opening Settings closed Apps (one destination at a time)", await page.evaluate(() => !document.body.classList.contains("view-apps") && document.body.classList.contains("view-settings")));
await page.click("#set-back");
await page.waitForTimeout(400);

// --- the sidebar is rendered from the registry, not from index.html -------
const registry = await page.evaluate(() => ({
	buttons: [...document.querySelectorAll("#drawer .nav-item")].map((b) => ({ id: b.id, label: b.querySelector("span")?.textContent, dest: b.dataset.dest })),
	main: [...document.querySelectorAll("#nav-main .nav-item")].map((b) => b.id),
	foot: [...document.querySelectorAll("#nav-foot .nav-item")].map((b) => b.id),
	serverMarkup: document.querySelector("#nav-main").innerHTML.length > 0,
}));
check("every nav button comes from the registry (id = data-dest = the entry id)", registry.buttons.length >= 2 && registry.buttons.every((b) => b.id === b.dest && b.label), JSON.stringify(registry.buttons));
check("Settings is the footer group, Apps the main one", JSON.stringify(registry.foot) === JSON.stringify(["settings-btn"]) && registry.main.includes("apps-btn"), JSON.stringify(registry));

// --- clicking the open destination again closes it (a toggle) --------------
await page.click("#apps-btn");
await page.waitForTimeout(500);
check("Apps open after a click", await page.evaluate(() => document.body.classList.contains("view-apps")));
await page.click("#apps-btn");
await page.waitForTimeout(400);
check(
	"clicking the open destination again returns to the chat",
	await page.evaluate(() => !document.body.classList.contains("view-apps") && !document.querySelector("#apps-btn").hasAttribute("aria-current") && document.querySelector("#apps-btn").getAttribute("aria-expanded") === "false"),
);

// --- picking a chat closes the open destination view -----------------------
await page.click("#settings-btn");
await page.waitForTimeout(400);
check("settings open before picking a chat", await page.evaluate(() => document.body.classList.contains("view-settings")));
check("found a row to pick while Settings is open", await pickByText("Task B"));
await page.waitForTimeout(700);
check("picking a chat closed Settings", await page.evaluate(() => !document.body.classList.contains("view-settings") && getComputedStyle(document.querySelector("#main")).display !== "none"));

// --- persisted collapse survives a reload (applied before first paint) ------
await page.click("#menu-btn");
await page.waitForFunction(() => document.querySelector("#drawer").getBoundingClientRect().width < 5, { timeout: 5000 });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className) && window.__kelir, { timeout: 240000 });
await page.waitForTimeout(600);
check("collapse survives reload", (await drawerW()) < 5, `w=${await drawerW()}`);

// --- phone width: the slide-over drawer is unchanged -------------------------
await page.setViewportSize({ width: 390, height: 780 });
await page.waitForTimeout(600);
const mobBox = await box("#drawer");
check("phone: drawer closed off-screen", !!mobBox && mobBox.x + mobBox.width <= 5, JSON.stringify(mobBox));
check("phone: menu reports collapsed", (await page.getAttribute("#menu-btn", "aria-expanded")) === "false");
await page.click("#menu-btn");
await page.waitForTimeout(500);
const mobOpen = await box("#drawer");
check("phone: menu opens the drawer over a scrim", !!mobOpen && mobOpen.x >= -5 && (await page.evaluate(() => getComputedStyle(document.querySelector("#drawer-scrim")).opacity)) === "1", JSON.stringify(mobOpen));
check("phone: found B row in drawer", await pickByText("Task B"));
await page.waitForTimeout(500);
const mobClosed = await box("#drawer");
check("phone: picking a chat closes the drawer", !!mobClosed && mobClosed.x + mobClosed.width <= 5, JSON.stringify(mobClosed));

// --- phone: Settings is a drawer entry now, and ☰ must stay reachable there --
await page.click("#menu-btn");
await page.waitForTimeout(500);
await page.click("#settings-btn");
await page.waitForTimeout(600);
check(
	"phone: Settings opens over the chat, overlay closed",
	await page.evaluate(() => document.body.classList.contains("view-settings") && !document.body.classList.contains("drawer-open")),
);
check("phone: ☰ is still reachable in Settings", await page.evaluate(() => getComputedStyle(document.querySelector("#menu-btn")).display !== "none"));
const mobSettingsClosed = await box("#drawer");
check("phone: drawer stays out of the way in Settings", !!mobSettingsClosed && mobSettingsClosed.x + mobSettingsClosed.width <= 5, JSON.stringify(mobSettingsClosed));
await page.click("#menu-btn");
await page.waitForTimeout(500);
check(
	"phone: ☰ opens the drawer on top of Settings, with Settings highlighted",
	await page.evaluate(() => document.body.classList.contains("drawer-open") && document.querySelector("#settings-btn").getAttribute("aria-current") === "page"),
);

if (errs.length) {
	console.log("ERRORS\n" + errs.join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
