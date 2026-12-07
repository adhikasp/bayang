// The starter prompts a first-time (free trial) visitor sees, end to end: click
// one, let the turn finish, then open what the agent wrote from the Apps view and
// prove it does its job — the calculator computes 7 × 8 = 56, and a note reaches
// a file on the machine and is still listed after a full page reload.
//
// Opened from a FRESH chat on purpose: while the reply's own embed is mounted, a
// second copy in the Apps pane is inert (its document.getElementById finds the
// embed's nodes first), so the honest place to judge an app is alone.
// Spends real turns on the free relay unless OPENROUTER_API_KEY is set.
//   APP_URL=… node test/starter-prompts.mjs            (default: the live URL)
//   APP_URL=… node test/starter-prompts.mjs "Build a calculator app"
import fs from "node:fs";
import { chromium } from "playwright-core";
const BASE = process.env.APP_URL || "https://bayang.adhikasp.id/";
const OUT = process.env.OUT || "/tmp/bayang-shots";
const CHIPS = process.argv.slice(2).length ? process.argv.slice(2) : ["Build a calculator app", "Build a notes app"];
// A personal key skips the shared relay; without one the free trial is used, as a
// first-time visitor would.
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
let fails = 0;
const check = (n, ok, info = "") => {
	console.log((ok ? "PASS " : "FAIL ") + n + (ok ? "" : "  " + info));
	if (!ok) fails++;
};
const browser = await chromium.launch({ executablePath: "/opt/google/chrome/chrome", headless: true, args: ["--no-sandbox"] });
const guest = (page, cmd) => page.evaluate(async (c) => {
	const r = await window.__kelir.kernel.exec("sh", ["-lc", c], { env: { HOME: "/home/user" } });
	return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}, cmd);

for (const chip of CHIPS) {
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
	const page = await ctx.newPage();
	page.on("pageerror", (e) => console.log("  PAGEERROR", e.message.slice(0, 160)));
	console.log(`\n=== ${chip}`);
	if (key) {
		await page.addInitScript((k) => {
			if (localStorage.getItem("bayang.settings")) return;
			localStorage.setItem("bayang.settings", JSON.stringify({ key: k, provider: "openrouter", net: "fetch", model: "stealth/tinsel-alpha" }));
			localStorage.setItem("bayang.machines", JSON.stringify([{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 }]));
		}, key);
	}
	await page.goto(BASE + "?debug", { waitUntil: "domcontentloaded" });
	if (key) {
		await page.waitForSelector("#suggest button", { state: "visible", timeout: 60000 });
		await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", null, { timeout: 300000 });
	} else {
		await page.waitForSelector("#wel-try", { state: "visible", timeout: 60000 });
		await page.click("#wel-try");
	}
	await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", null, { timeout: 300000 });
	const t0 = Date.now();
	await page.click(`#suggest button:has(.s-t:text-is("${chip}"))`);
	let saw = false, quiet = 0, last = -1;
	for (let i = 0; i < 900; i++) {
		await page.waitForTimeout(1000);
		const st = await page.evaluate(() => ({ busy: !!window.__kelir?.busy, len: document.querySelector("#log").innerText.length }));
		if (st.busy) { saw = true; quiet = 0; } else if (saw && st.len === last && ++quiet >= 12) break;
		last = st.len;
	}
	console.log(`  turn ${((Date.now() - t0) / 1000).toFixed(0)}s`);
	const disk = (await guest(page, 'for d in /home/user/apps/*/; do [ -d "$d" ] && echo "$d $(wc -c < "$d/index.html" 2>/dev/null || echo 0)"; done')).trim();
	const m = disk.match(/\/home\/user\/apps\/([^/\s*]+)\/ ([1-9]\d*)/);
	check("the agent wrote an app file", !!m, disk);
	if (!m) { await page.screenshot({ path: `${OUT}/alone-${chip.replace(/\W+/g, "-")}-noapp.png` }); await ctx.close(); continue; }
	const slug = m[1];
	// Fresh chat: the reply's embed is gone, so the Apps mount is the only copy.
	await page.click("#new-chat");
	await page.waitForTimeout(1500);
	if (await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden"))) await page.click("#apps-btn");
	await page.waitForSelector(`.app-card[data-slug='${slug}']`, { state: "visible", timeout: 60000 });
	await page.click(`.app-card[data-slug='${slug}']`);
	await page.waitForTimeout(5000);
	const mounts = await page.evaluate(() => document.querySelectorAll("[data-app-root]").length);
	console.log("  mounts:", mounts, "| text:", (await page.evaluate(() => document.querySelector("#app-root")?.innerText.replace(/\s+/g, " "))).slice(0, 140));
	check("exactly one mount while verifying", mounts === 1, String(mounts));
	if (/calc/i.test(slug)) {
		// The agent picks its own key labels (× vs *, Esc vs CE), so accept any
		// spelling of each key rather than one exact text.
		const press = async (labels) => {
			for (const l of labels) {
				const h = (await page.$(`#app-root button:text-is("${l}")`)) || (await page.$(`#app-root button[data-value="${l}"], #app-root button[data-op="${l}"], #app-root button[aria-label*="${l}" i]`));
				if (h) { await h.click(); await page.waitForTimeout(150); return true; }
			}
			return false;
		};
		const pressed = [await press(["7"]), await press(["×", "x", "*"]), await press(["8"]), await press(["=", "Enter"])];
		if (pressed.includes(false)) console.log("  missing key(s):", JSON.stringify(pressed));
		await page.waitForTimeout(700);
		const t = await page.evaluate(() => document.querySelector("#app-root").innerText.replace(/\s+/g, " "));
		check("calculator: 7 × 8 = 56", /\b56\b/.test(t), t.slice(0, 140));
	} else {
		const ta = await page.$("#app-root textarea");
		const title = await page.$("#app-root input[type=text], #app-root input:not([type])");
		check("notes: a text box to type in", !!ta);
		if (title) await title.fill("shopping");
		if (ta) await ta.fill("milk and coffee");
		const save = await page.$("#app-root button:has-text('Save'), #app-root button:has-text('save')");
		check("notes: a save button", !!save);
		if (save) await save.click();
		await page.waitForTimeout(6000);
		// Where the app keeps its notes is its own choice (data/, notes/, ~/notes/),
		// and the agent names the file after whatever it likes — so prove it by the
		// file's content, not by its path.
		const f = (await guest(page, 'grep -rl "milk and coffee" /home/user 2>/dev/null | grep -v "apps/notes/index.html" | head -1')).trim();
		console.log("  saved at:", JSON.stringify(f || "(nowhere)"));
		const shown = await page.evaluate(() => document.querySelector("#app-root").innerText.replace(/\s+/g, " "));
		check("notes: the note reached a file on the machine", !!f, shown.slice(0, 140));
		// Reload the page: the disk survives, so the note must come back.
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", null, { timeout: 300000 });
		if (await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden"))) await page.click("#apps-btn");
		await page.waitForSelector(`.app-card[data-slug='${slug}']`, { state: "visible", timeout: 60000 });
		await page.click(`.app-card[data-slug='${slug}']`);
		await page.waitForTimeout(6000);
		const after = await page.evaluate(() => document.querySelector("#app-root").innerText.replace(/\s+/g, " "));
		check("notes: still listed after a full page reload", /shopping|milk|coffee/i.test(after), after.slice(0, 160));
	}
	await page.screenshot({ path: `${OUT}/alone-${slug}.png` });
	await ctx.close();
}
await browser.close();
console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
process.exit(fails ? 1 : 0);
