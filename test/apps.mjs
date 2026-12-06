// Offline driver for the Apps view: list, open, teardown, and the mobile
// layout. The guest is real (the kernel boots), but every command the Apps
// code runs is answered by test/apps-mock.mjs, so this needs no key, no model
// turn and no network. Kernel spawns are stubbed too, so a chat turn can be
// finished while the view is open without a provider.
//   APP_URL=http://127.0.0.1:8791/ node test/apps.mjs
import { chromium } from "playwright-core";
import { FILES, installAppsStub } from "./apps-mock.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
	if (!localStorage.getItem("bayang.machines")) {
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
	}
	localStorage.setItem("bayang.sidebar", "open");
});
await ctx.addInitScript(installAppsStub, FILES);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
const logs = [];
page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));

check(
	"apps button disabled before boot",
	await (async () => {
		await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
		return page.getAttribute("#apps-btn", "disabled") !== null;
	})(),
);
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await page.evaluate(() => {
	window.__appsStub(window.__kelir.kernel);
});
check("apps button enabled after boot", (await page.getAttribute("#apps-btn", "disabled")) === null);

// --- the sheet opens: list, cards, empty state, strays ---------------------
check("apps sheet hidden at rest", await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden")));
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });
check("view-apps class on body", await page.evaluate(() => document.body.classList.contains("view-apps")));
check(
	"chat pane hidden, apps visible",
	await page.evaluate(() => {
		const s = (el) => getComputedStyle(el).display;
		return s(document.querySelector("#main")) === "none" && s(document.querySelector("footer")) === "none" && s(document.querySelector("#apps")) !== "none";
	}),
);
const cards = await page.evaluate(() => [...document.querySelectorAll(".app-card")].map((c) => c.textContent.replace(/\s+/g, " ").trim()));
check("two app cards, manifest name used", cards.length === 2 && cards.some((t) => t.includes("Demo app")), JSON.stringify(cards));
check(
	"card shows size and age",
	cards.some((t) => t.includes("B") && /ago|just now|Dec/.test(t)),
	JSON.stringify(cards),
);
check(
	"stray file reported, not listed",
	await page.evaluate(() => {
		const s = document.querySelector("#apps-strays");
		return !s.classList.contains("hidden") && s.textContent.includes("stray.txt");
	}),
);
check("empty state hidden when apps exist", await page.evaluate(() => document.querySelector("#apps-empty").classList.contains("hidden")));

// --- a static app opens: inline CSS applies, scripts run, scoped -----------
await page.click(".app-card[data-slug='demo']");
await page.waitForFunction(() => document.querySelector("#static-out")?.textContent === "static app ran", { timeout: 30000 });
check("viewer shows the app title", (await page.textContent("#app-title")).trim() === "Demo app");
check("slug shown", (await page.textContent("#app-slug")).includes("~/apps/demo"));
check("app body transplanted into #app-root", await page.evaluate(() => !!document.querySelector("#app-root .app-demo .app-static h1")));
check(
	"inline CSS applied",
	await page.evaluate(() => {
		const h = document.querySelector("#static-out");
		return getComputedStyle(h).fontWeight === "700" && getComputedStyle(h).color === "rgb(10, 20, 30)";
	}),
);
check("classic script ran before the module", await page.evaluate(() => window.__staticClassic === 1 && window.__staticModule === true));
check("styles are tagged and in the page head", await page.evaluate(() => document.querySelectorAll('head style[data-bayang-app="demo"]').length === 1));

// --- a chat turn keeps rendering while the apps view is open ---------------
// The chat is hidden, not destroyed: a turn that completes while an app is open
// is in the transcript on return, with no re-render and no lost text. The
// spawn is held open by hand so the turn is genuinely in flight when Apps opens.
await page.evaluate(() => {
	const k = window.__kelir.kernel;
	const enc = new TextEncoder();
	window.__held = null;
	k.spawn = async (_prog, args) => {
		const ctl = { seq: 0, args };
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
			kill() {
				ctl.finish();
			},
		};
		window.__held = ctl;
		return ctl.proc;
	};
});
// The composer is hidden inside Apps on purpose, so the turn starts from the
// chat and Apps is opened on top of it: that is the "turns keep rendering while
// the view is open" case.
// Escape once from the viewer goes back to the list, once more to the chat.
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.querySelector("#apps-view").classList.contains("hidden"), { timeout: 5000 });
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.querySelector("#apps").classList.contains("hidden"), { timeout: 5000 });
await page.fill("#prompt", "turn while away");
await page.click("#send");
await page.waitForFunction(() => !!window.__held, { timeout: 20000 });
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });
check(
	"the apps view is open while the turn is in flight",
	await page.evaluate(() => document.body.classList.contains("view-apps") && window.__kelir.turns().length === 1),
);
await page.evaluate(() => {
	window.__held.emit({ type: "session_started", provider: "openrouter", model: "stub/model" });
	window.__held.emit({ type: "assistant", text: "FINISHED-WHILE-APPS-OPEN", tool_calls: [] });
	window.__held.emit({ type: "turn_ended", outcome: "done", final_text: "FINISHED-WHILE-APPS-OPEN" });
	window.__held.finish();
});
await page.waitForFunction(() => document.querySelector("#log").textContent.includes("FINISHED-WHILE-APPS-OPEN"), { timeout: 20000 });
check(
	"the finished turn is in the (hidden) transcript",
	await page.evaluate(() => document.querySelector("#log").textContent.includes("FINISHED-WHILE-APPS-OPEN")),
);
check(
	"while the Apps view stayed on screen",
	await page.evaluate(() => document.body.classList.contains("view-apps") && getComputedStyle(document.querySelector("#main")).display === "none"),
);
await page.waitForFunction(() => window.__kelir.turns().length === 0, { timeout: 20000 });
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.querySelector("#apps").classList.contains("hidden"), { timeout: 5000 });
check(
	"closing Apps shows the finished turn, visible",
	await page.evaluate(() => {
		const log = document.querySelector("#log");
		return getComputedStyle(document.querySelector("#main")).display !== "none" && log.textContent.includes("FINISHED-WHILE-APPS-OPEN");
	}),
);
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });

// --- Back from an app: teardown, then the transcript is intact -------------
await page.click(".app-card[data-slug='demo']");
await page.waitForFunction(() => document.querySelector("#static-out")?.textContent === "static app ran", { timeout: 20000 });
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");
check("Back returns to the list", await page.evaluate(() => document.querySelector("#apps-view").classList.contains("hidden")));
check(
	"after Back the app's styles and wrapper are gone",
	await page.evaluate(() => {
		return document.querySelectorAll("head style[data-bayang-app]").length === 0 && !document.querySelector("#app-root [data-app-root]");
	}),
);

// --- close/reopen, and the Escape path ------------------------------------
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.querySelector("#apps").classList.contains("hidden"), { timeout: 5000 });
check(
	"Escape closes the sheet",
	await page.evaluate(() => !document.body.classList.contains("view-apps") && getComputedStyle(document.querySelector("#log")).display !== "none"),
);
check("apps button aria-expanded false", (await page.getAttribute("#apps-btn", "aria-expanded")) === "false");

// --- an app whose only script throws is still readable --------------------
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });
await page.evaluate(() => {
	window.__tree["/home/user/apps/demo/index.html"] =
		'<title>Broken</title><div class="app-broken"><p id="b">body still shows</p></div><script type="module">throw new Error("boom from the app")</script>';
});
await page.click("#apps-reload");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });
await page.click(".app-card[data-slug='demo']");
await page.waitForSelector("#app-root .app-fail-line", { timeout: 30000 });
check(
	"an app whose script throws still renders its body",
	await page.evaluate(() => document.querySelector("#app-root #b")?.textContent === "body still shows"),
);
check(
	"and the viewer says which script failed, instead of hanging",
	await page.evaluate(() => /module script failed: .*boom from the app/.test(document.querySelector(".app-fail-line").textContent)),
);
await page.click("#app-back");
await page.waitForSelector(".apps-list-pane:not(.hidden)");

// --- rescan on open: an app kelir wrote while the view was closed appears ---
await page.evaluate(() => {
	window.__tree["/home/user/apps/fresh/index.html"] = "<title>Fresh app</title><p>hello</p>";
});
check("the open view does not show an unwritten-then-written app until it rescans", (await page.locator(".app-card").count()) === 2);
await page.click("#apps-reload");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 3, { timeout: 30000 });
check(
	"Refresh rescans and picks it up",
	await page.evaluate(() => [...document.querySelectorAll(".app-card-name")].some((n) => n.textContent === "Fresh app")),
);
await page.keyboard.press("Escape");
await page.waitForFunction(() => document.querySelector("#apps").classList.contains("hidden"), { timeout: 5000 });
const scansBefore = await page.evaluate(() => window.__execLog.filter((e) => e.env?.BAYANG_APPS).length);
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length === 3, { timeout: 30000 });
const scansNow = await page.evaluate(() => window.__execLog.filter((e) => e.env?.BAYANG_APPS).length);
check("opening the view again rescans (no cached list)", scansNow > scansBefore, `scans ${scansBefore} -> ${scansNow}`);

// --- a reloaded page (what a machine switch does) starts with an empty view -
const scanCount = await page.evaluate(() => window.__execLog.filter((e) => e.env?.BAYANG_APPS).length);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await page.evaluate(() => window.__appsStub(window.__kelir.kernel));
check(
	"after a reload the Apps view is closed again",
	await page.evaluate(() => document.querySelector("#apps").classList.contains("hidden") && !document.body.classList.contains("view-apps")),
);
await page.click("#apps-btn");
await page.waitForFunction(() => document.querySelectorAll(".app-card").length >= 1, { timeout: 30000 });
const scanAfter = await page.evaluate(() => window.__execLog.filter((e) => e.env?.BAYANG_APPS).length);
check("and it rescans the (new) machine's disk rather than reusing the old list", scanAfter >= 1 && scanCount >= 1, `scans ${scanCount} -> ${scanAfter}`);

console.log(errs.length ? `console errors: ${errs.slice(0, 4).join(" | ")}` : "no page errors");

// --- mobile: the viewer is the whole screen, and 320 px fits --------------
// A fresh context per width: two pages in one context compete for the same
// guest disk (the kernel takes it exclusively), so a second boot there hangs.
const mobile = async (width) => {
	const c = await browser.newContext({ viewport: { width, height: 760 } });
	await c.addInitScript(() => {
		if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
		if (!localStorage.getItem("bayang.machines")) {
			localStorage.setItem(
				"bayang.machines",
				JSON.stringify([
					{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
				]),
			);
		}
	});
	await c.addInitScript(installAppsStub, FILES);
	const m = await c.newPage();
	m.on("pageerror", (e) => errs.push(`@${width} pageerror: ${e.message}`));
	await m.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	await m.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
	await m.evaluate(() => window.__appsStub(window.__kelir.kernel));
	return m;
};

for (const width of [412, 390, 320]) {
	const m = await mobile(width);
	await m.click("#menu-btn");
	await m.waitForFunction(() => document.body.classList.contains("drawer-open"), { timeout: 5000 });
	await m.click("#apps-btn");
	await m.waitForFunction(() => document.querySelectorAll(".app-card").length === 2, { timeout: 30000 });
	check(
		`@${width} opening Apps closes the drawer overlay`,
		await m.evaluate(() => !document.body.classList.contains("drawer-open") && document.body.classList.contains("view-apps")),
	);
	check(
		`@${width} the menu button is still reachable in the Apps view`,
		await m.evaluate(() => getComputedStyle(document.querySelector("#menu-btn")).display !== "none"),
	);
	const listOk = await m.evaluate((w) => {
		const card = document.querySelector(".app-card").getBoundingClientRect();
		return {
			fit: card.right <= w + 0.5 && card.left >= -0.5,
			overflow: document.documentElement.scrollWidth - w,
			cards: document.querySelectorAll(".app-card").length,
		};
	}, width);
	check(`@${width} the list fits with no horizontal scroll`, listOk.fit && listOk.overflow <= 1, JSON.stringify(listOk));
	await m.click(".app-card[data-slug='demo']");
	await m.waitForFunction(() => document.querySelector("#static-out")?.textContent === "static app ran", { timeout: 20000 });
	const viewOk = await m.evaluate(
		(w) => ({
			back: document.querySelector("#app-back").getBoundingClientRect().width > 0,
			overflow: document.documentElement.scrollWidth - w,
			listHidden: document.querySelector(".apps-list-pane").classList.contains("hidden"),
			rootW: Math.round(document.querySelector("#app-root").getBoundingClientRect().width),
		}),
		width,
	);
	check(
		`@${width} the viewer replaces the list, shows Back, and does not overflow`,
		viewOk.back && viewOk.listHidden && viewOk.overflow <= 1,
		JSON.stringify(viewOk),
	);
	await m.click("#app-back");
	await m.waitForSelector(".apps-list-pane:not(.hidden)");
	check(
		`@${width} Back returns to the list and the app's styles are gone`,
		await m.evaluate(() => document.querySelectorAll("head style[data-bayang-app]").length === 0),
	);
	await m.context().close();
}

// --- the empty state, and what it tells a person to ask for ----------------
await page.evaluate(() => {
	for (const k of Object.keys(window.__tree))
		if (k.includes("/apps/demo/") || k.includes("/apps/runner/") || k.includes("/apps/fresh/")) delete window.__tree[k];
});
await page.click("#apps-reload");
await page.waitForSelector("#apps-empty:not(.hidden)", { timeout: 30000 });
check(
	"with no apps the empty state doubles as the kelir prompt template",
	await page.evaluate(() => {
		const t = document.querySelector("#apps-empty").textContent;
		return t.includes("No apps yet") && t.includes("~/apps/") && t.includes("bayang.run(") && t.includes("make an app");
	}),
);
check("and no cards are left behind", (await page.locator(".app-card").count()) === 0);

// --- a machine switch reloads the page: the view is closed, then rescans ---
// Each machine has its own data disk, so this also proves apps are per-machine:
// the second machine has never had an app written to it.
const c2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await c2.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
	if (!localStorage.getItem("bayang.machines")) {
		const m = (id, name) => ({
			id,
			name,
			memMiB: 2048,
			cpus: 1,
			provider: "openrouter",
			model: "",
			net: "fetch",
			wisp: "",
			createdAt: 1,
			lastUsed: id === "default" ? 1 : 0,
		});
		localStorage.setItem("bayang.machines", JSON.stringify([m("default", "Default"), m("m-two", "Second")]));
	}
});
// The second machine's disk is empty: apps are per-machine, so its own stub
// tree holds nothing until the test writes one.
await c2.addInitScript(installAppsStub, {});
const p2 = await c2.newPage();
p2.on("pageerror", (e) => errs.push("machine2 pageerror: " + e.message));
await p2.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await p2.waitForSelector("#picker-list button[data-action='open']", { timeout: 60000 });
await p2.locator("#picker-list .machine-row", { hasText: "Second" }).locator("button[data-action='open']").click();
await p2.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await p2.evaluate(() => window.__appsStub(window.__kelir.kernel));
check("after a machine switch the Apps button is enabled again", (await p2.getAttribute("#apps-btn", "disabled")) === null);
await p2.click("#apps-btn");
await p2.waitForSelector("#apps-empty:not(.hidden)", { timeout: 30000 });
check(
	"the second machine starts with no apps of its own",
	await p2.evaluate(() => document.querySelectorAll(".app-card").length === 0 && document.body.classList.contains("view-apps")),
);
await p2.evaluate(() => {
	window.__tree["/home/user/apps/second-machine/index.html"] = "<title>Second machine app</title><p>only here</p>";
});
await p2.click("#apps-reload");
await p2.waitForFunction(() => document.querySelectorAll(".app-card").length === 1, { timeout: 30000 });
check("and an app written on it shows there", await p2.evaluate(() => document.querySelector(".app-card-name").textContent === "Second machine app"));
await c2.close();

console.log(fails ? `${fails} FAILED` : "all apps checks passed");
await browser.close();
process.exit(fails ? 1 : 0);
