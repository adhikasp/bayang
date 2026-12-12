// A live app embedded in a chat shares the page's document and window, so its
// key handlers see (and may cancel) keystrokes meant for the chat box. This
// driver embeds games that grab keys the way real ones do and asserts that the
// composer still takes typing. Offline: the guest is stubbed (test/apps-mock.mjs).
//   APP_URL=http://127.0.0.1:8791/ node test/embed-keys.mjs
import { chromium } from "playwright-core";
import { installAppsStub } from "./apps-mock.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8793/";
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

// Each game: a canvas, a Start button, and the key handling a snake clone has.
const game = (id, handler) => `<!doctype html><title>${id}</title>
<div class="app-${id}"><canvas id="cv-${id}" width="120" height="80" tabindex="0"></canvas><button id="start-${id}">Start</button></div>
<script>
  window.__keys_${id} = [];
  ${handler}
</script>`;
const APPS = {
	// takes every key and cancels it: the classic "preventDefault on everything"
	greedy: game("greedy", `window.addEventListener("keydown", function (e) { window.__keys_greedy.push(e.key); e.preventDefault(); });`),
	// WASD + arrows + space, cancelled; listens on document
	wasd: game(
		"wasd",
		`document.addEventListener("keydown", function (e) {
    if ("wasd".includes(e.key.toLowerCase()) || e.key.startsWith("Arrow") || e.key === " ") { window.__keys_wasd.push(e.key); e.preventDefault(); }
  });`,
	),
	// keeps focus on its canvas on every tick, like a game that wants keys always
	focus: game(
		"focus",
		`document.getElementById("cv-focus").focus();
  setInterval(function () { document.getElementById("cv-focus").focus(); }, 100);
  document.getElementById("cv-focus").addEventListener("keydown", function (e) { e.preventDefault(); });`,
	),
};
const FILES = {};
for (const [slug, html] of Object.entries(APPS)) {
	FILES[`/home/user/apps/${slug}/index.html`] = html;
	FILES[`/home/user/apps/${slug}/manifest.json`] = JSON.stringify({ name: slug });
}

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
	if (!localStorage.getItem("bayang.machines"))
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 }]),
		);
	localStorage.setItem("bayang.sidebar", "open");
});
await ctx.addInitScript(installAppsStub, FILES);
const page = await ctx.newPage();
await page.goto(URL + (URL.includes("?") ? "&debug" : "?debug"), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await page.evaluate(() => window.__appsStub(window.__kelir.kernel));

check("control: composer is enabled and takes typing with no app", await (async () => {
	await page.evaluate(() => window.__kelirUi.switchConvo("t-control"));
	await page.waitForTimeout(150);
	const dis = await page.evaluate(() => document.querySelector("#prompt").disabled + "/" + document.querySelector("#status")?.className);
	await page.click("#prompt");
	await page.keyboard.type("hello wasd", { delay: 5 });
	const v = await page.inputValue("#prompt");
	console.log("  control state", dis, JSON.stringify(v));
	await page.fill("#prompt", "");
	return v === "hello wasd";
})());

const TEXT = "swap the wasd snake for a maze";
for (const slug of Object.keys(APPS)) {
	await page.evaluate((t) => window.__kelirUi.switchConvo(`t-${t}`), slug);
	await page.waitForTimeout(150);
	await page.evaluate((s) => window.__kelirUi.addMessage("agent", "Here it is:\n\n![](app:" + s + ")\n"), slug);
	await page.waitForSelector(`#cv-${slug}`, { timeout: 30000 });
	await page.click(`#start-${slug}`); // start the game (a real gesture inside the app)
	await page.click("#prompt");
	await page.fill("#prompt", "");
	await page.keyboard.type(TEXT, { delay: 15 });
	await page.waitForTimeout(300); // let a focus-stealing app have its ticks
	const got = await page.inputValue("#prompt");
	check(`${slug}: the composer takes all of "${TEXT}" after the game started`, got === TEXT, JSON.stringify(got));
	const active = await page.evaluate(() => document.activeElement?.id);
	check(`${slug}: focus is still in the composer`, active === "prompt", String(active));
	// and the game still gets keys when ITS canvas is focused
	if (slug !== "focus") {
		await page.click(`#cv-${slug}`);
		await page.keyboard.press("w");
		const seen = await page.evaluate((s) => window[`__keys_${s}`].includes("w"), slug);
		check(`${slug}: the game still receives keys while it has focus`, seen);
	}
}
await browser.close();
if (fails) {
	console.log(`\n${fails} FAILED`);
	process.exit(1);
}
console.log("\nall passed");
