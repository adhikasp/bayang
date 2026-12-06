// Offline driver for apps embedded in a chat message (#embed-apps): two embeds
// in one transcript each run with their OWN bayang bridge, a re-render or a
// conversation switch tears them down (cleanups run), the Apps viewer coexists
// with them, a streamed (unclosed) fence does not mount, a missing app shows a
// failure box, and everything over the cap falls back to one line. The guest is
// stubbed (test/apps-mock.mjs), so this needs no key and no model turn.
//   APP_URL=http://127.0.0.1:8793/ node test/apps-embed.mjs
import { chromium } from "playwright-core";
import { installAppsStub } from "./apps-mock.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8793/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

/** An app that CALLS its bridge and registers a cleanup the driver can count. */
const callerApp = (id, extra = "") => {
	// `id` is a slug (hyphens are fine in a slug, not in a JS identifier):
	// `varName` is the same name as an identifier, for the cleanup counter.
	const varName = id.replace(/[^a-z0-9]/gi, "_");
	return `<!doctype html><title>Caller ${id}</title>
<style>#caller-${id}-out { font-weight: 600; }</style>
<div class="app-caller"><pre id="caller-${id}-out">running…</pre></div>
<script type="module">
  const out = document.getElementById("caller-${id}-out");
  const r = await bayang.run("echo ${id}");
  out.textContent = "app ${id}: " + r.stdout.trim() + " dir=" + bayang.dir;
  window.__clean_${varName} = (window.__clean_${varName} || 0) + 1; // once per mount
  bayang.onCleanup(() => { window.__clean_${varName}++; });
  ${extra}
</script>`;
};

const APPS = {
	"/home/user/apps/alpha/index.html": callerApp("alpha"),
	"/home/user/apps/alpha/manifest.json": JSON.stringify({ name: "Alpha app" }),
	"/home/user/apps/beta/index.html": callerApp("beta"),
	"/home/user/apps/beta/manifest.json": JSON.stringify({ name: "Beta app" }),
	// over the cap: EMBED_MAX = 4, so with alpha+beta live this one falls back
	"/home/user/apps/gamma/index.html": callerApp("gamma"),
	"/home/user/apps/gamma/manifest.json": JSON.stringify({ name: "Gamma app" }),
	"/home/user/apps/delta/index.html": callerApp("delta"),
	"/home/user/apps/delta/manifest.json": JSON.stringify({ name: "Delta app" }),
	"/home/user/apps/epsilon/index.html": callerApp("epsilon"),
	"/home/user/apps/epsilon/manifest.json": JSON.stringify({ name: "Epsilon app" }),
	// a classic script (not a module): the binding must reach it too
	"/home/user/apps/classic/index.html": `<!doctype html><title>Classic</title>
<div class="app-classic"><pre id="classic-out">…</pre></div>
<script>
  bayang.run("echo classic").then(function (r) {
    document.getElementById("classic-out").textContent = "classic: " + r.stdout.trim();
  });
  bayang.onCleanup(function () { window.__clean_classic = (window.__clean_classic || 0) + 1; });
</script>`,
	"/home/user/apps/classic/manifest.json": JSON.stringify({ name: "Classic app" }),
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
await ctx.addInitScript(installAppsStub, APPS);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
page.on("console", (m) => {
	if (m.type() === "error") errs.push("console: " + m.text().slice(0, 200));
});

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
await page.evaluate(() => window.__appsStub(window.__kelir.kernel));

const render = (md) => page.evaluate((text) => window.__kelirUi.addMessage("agent", text), md);
// Each section gets its own conversation view, so a query is about one message.
const freshConvo = async (tag) => {
	await page.evaluate((t) => window.__kelirUi.switchConvo(`t-${t}`), tag);
	await page.waitForTimeout(150);
};
const active = () => "#log .convo-view:not([hidden])";
const count = (sel) => page.evaluate(([root, s]) => document.querySelector(root).querySelectorAll(s).length, [active(), sel]);
const frames = () => count(".md-app-frame");
const cleanups = () => page.evaluate(() => ({ alpha: window.__clean_alpha || 0, beta: window.__clean_beta || 0, classic: window.__clean_classic || 0 }));

// --- 1. two embeds in one message, each with its own bridge ----------------
await render("Two apps:\n\n![](app:alpha)\n\n```app beta\n```\n");
await page.waitForFunction(() => document.querySelector("#caller-alpha-out")?.textContent.startsWith("app alpha"), { timeout: 30000 });
await page.waitForFunction(() => document.querySelector("#caller-beta-out")?.textContent.startsWith("app beta"), { timeout: 30000 });
check("both embeds mounted inside the same message bubble", (await frames()) === 2);
const outs = await page.evaluate(() => [document.querySelector("#caller-alpha-out")?.textContent, document.querySelector("#caller-beta-out")?.textContent]);
check(
	"each app's bayang call ran in ITS OWN directory",
	outs[0]?.includes("dir=/home/user/apps/alpha") && outs[1]?.includes("dir=/home/user/apps/beta"),
	JSON.stringify(outs),
);
check(
	"each app got its own stdout, so the bridges are not shared",
	outs[0]?.includes("app alpha: alpha") && outs[1]?.includes("app beta: beta"),
	JSON.stringify(outs),
);
check(
	"the frame names the app and offers the Apps view",
	await page.evaluate((root) => {
		const f = document.querySelector(root).querySelector(".md-app-frame");
		return f.querySelector(".md-app-name").textContent === "Alpha app" && f.querySelector("[data-app-open]")?.dataset.appOpen === "alpha";
	}, active()),
);
check("styles are tagged per mount, so two apps coexist", (await page.evaluate(() => document.querySelectorAll("head style[data-bayang-app]").length)) >= 2);
check(
	"the app body is scoped to its own frame, not the viewer's root",
	await page.evaluate(
		(root) =>
			document.querySelector("#app-root")?.children.length === 0 && document.querySelector(root).querySelectorAll(".md-app-body .app-caller").length === 2,
		active(),
	),
);
check("an embed does not mount twice", (await frames()) === 2);

// --- 2. a classic script gets the binding too -----------------------------
await freshConvo("classic");
await render("```app classic\n```\n");
await page.waitForFunction(() => document.querySelector("#classic-out")?.textContent.startsWith("classic:"), { timeout: 30000 });
check("a classic script's bayang binding works", (await page.textContent("#classic-out")) === "classic: classic");

// --- 3. the viewer coexists with the embeds -------------------------------
await freshConvo("viewer");
await render("Three embeds, one viewer:\n\n![](app:alpha)\n\n```app beta\n```\n\n```app classic\n```\n");
await page.waitForFunction(
	() => document.querySelectorAll("#log .convo-view:not([hidden]) .app-caller").length >= 2 && !!document.querySelector("#classic-out"),
	{ timeout: 30000 },
);
check("three mounts are live in the view", (await frames()) === 3);
check("and registered for teardown", (await page.evaluate(() => window.__kelirUi.embeds().size)) === 3);
await page.click("#apps-btn");
await page.waitForSelector(".app-card[data-slug='alpha']", { timeout: 30000 });
await page.click(".app-card[data-slug='alpha']");
await page.waitForFunction(() => !!document.querySelector("#app-root .app-caller"), { timeout: 30000 });
check("opening the same app in the viewer leaves the embeds alone", (await frames()) === 3);
check("window.bayang is the VIEWER's bridge while the viewer is open", await page.evaluate(() => window.bayang?.dir === "/home/user/apps/alpha"));
await page.click("#app-back");
await page.click("#apps-btn");
await page.waitForSelector("#apps.hidden", { state: "hidden", timeout: 10000 });
check(
	"after the viewer closes, window.bayang follows a live embed",
	await page.evaluate(() => ["/home/user/apps/alpha", "/home/user/apps/beta", "/home/user/apps/classic"].includes(window.bayang?.dir)),
);
check("the embeds survived the trip into Apps", (await frames()) === 3);

// --- 4. an inline app, mounted from the fence body, scoped to home ---------
await freshConvo("inline");
await render("```html-app\n" + callerApp("inline-demo") + "\n```\n");
await page.waitForFunction(() => document.querySelector("#caller-inline-demo-out")?.textContent.startsWith("app inline-demo"), { timeout: 30000 });
const inlineOut = await page.textContent("#caller-inline-demo-out");
check("an inline app runs with the bridge, cwd = ~/", /dir=\/home\/user$/.test(inlineOut.trim()), inlineOut);
check(
	"and it says it is not saved yet, with no Apps link",
	await page.evaluate((root) => {
		const f = document.querySelector(root).querySelector(".md-app-frame");
		return f.querySelector(".md-app-slug").textContent === "not saved yet" && !f.querySelector("[data-app-open]");
	}, active()),
);

// --- 5. the cap: a fifth embed is one line, not a mount -------------------
await freshConvo("cap");
await render("![](app:alpha)\n\n![](app:beta)\n\n![](app:delta)\n\n![](app:epsilon)\n\n![](app:gamma)\n");
await page.waitForFunction(() => document.querySelectorAll("#log .convo-view:not([hidden]) .md-app-body .app-caller").length === 4, { timeout: 30000 });
await page.waitForTimeout(500);
const cap = await page.evaluate(
	(root) => ({
		frames: document.querySelector(root).querySelectorAll(".md-app-frame").length,
		bodies: document.querySelector(root).querySelectorAll(".md-app-body .app-caller").length,
		more: [...document.querySelector(root).querySelectorAll(".md-app-more")].map((n) => n.textContent.replace(/\s+/g, " ").trim()),
	}),
	active(),
);
check("the cap holds at EMBED_MAX live mounts per view", cap.frames === 4 && cap.bodies === 4, JSON.stringify(cap));
check(
	"the one over the cap is a line with a way into Apps",
	cap.more.length === 1 && cap.more[0].includes("only 4 apps") && cap.more[0].includes("Open in Apps"),
	JSON.stringify(cap.more),
);

// --- 5b. the cap holds when two bubbles mount in the same tick ------------
// Each mount reads its app from the guest, so a pass that asked "is there room?"
// once and then awaited would let two passes each start a full cap's worth.
await freshConvo("cap-race");
await page.evaluate((t) => {
	window.__kelirUi.addMessage("agent", t);
	window.__kelirUi.addMessage("agent", t);
}, "![](app:alpha)\n\n![](app:beta)\n\n![](app:delta)\n");
await page.waitForTimeout(4000);
const raced = await page.evaluate(
	(root) => ({
		frames: document.querySelector(root).querySelectorAll(".md-app-frame").length,
		bodies: document.querySelector(root).querySelectorAll(".md-app-body .app-caller").length,
		live: window.__kelirUi.embeds().size,
		overflow: [...document.querySelector(root).querySelectorAll("[data-app-state='overflow']")].length,
	}),
	active(),
);
check(
	"two messages mounting at once still stop at the cap (not 2× it)",
	raced.frames === 4 && raced.bodies === 4 && raced.live === 4 && raced.overflow === 2,
	JSON.stringify(raced),
);

// --- 6. a missing app: a visible failure box, never blank -----------------
await freshConvo("fail");
await render("![](app:does-not-exist)\n");
await page.waitForSelector("#log .convo-view:not([hidden]) .md-app-fail", { timeout: 30000 });
const fail = await page.evaluate((root) => {
	const f = document.querySelector(root).querySelector(".md-app-fail");
	return { text: f.textContent.replace(/\s+/g, " ").trim(), role: f.getAttribute("role"), open: !!f.querySelector("[data-app-open]") };
}, active());
check("a missing app shows a failure box in place", fail.text.includes("could not be embedded") && fail.text.includes("does-not-exist"), JSON.stringify(fail));
check("the failure box is announced and offers the Apps view", fail.role === "alert" && fail.open, JSON.stringify(fail));

// --- 7. a conversation switch tears every mount down ----------------------
await freshConvo("teardown");
await render("![](app:alpha)\n\n```app beta\n```\n\n```app classic\n```\n");
await page.waitForFunction(() => document.querySelector("#classic-out")?.textContent.startsWith("classic:"), { timeout: 30000 });
const before = await cleanups();
const regBefore = await page.evaluate(() => window.__bayangMounts.size);
await page.evaluate(() => window.__kelirUi.switchConvo("t-away"));
await page.waitForTimeout(500);
const after = await cleanups();
const gone = await page.evaluate(() => ({
	live: document.querySelectorAll("#log .md-app-body .app-caller").length,
	classic: !!document.querySelector("#log .convo-view:not([hidden]) #classic-out"),
	styles: document.querySelectorAll("head style[data-bayang-app]").length,
	registry: window.__bayangMounts.size,
}));
check(
	"a conversation switch runs every embed's onCleanup",
	after.alpha > before.alpha && after.beta > before.beta && after.classic > before.classic,
	JSON.stringify({ before, after }),
);
check("it unregisters every mount's bridge", regBefore === 3 && gone.registry === 0, JSON.stringify({ regBefore, gone }));
check("and leaves no app markup or style tag behind", gone.live === 0 && gone.classic === false && gone.styles === 0, JSON.stringify(gone));

// --- 7b. a hidden-but-kept view (a running turn) comes back mounted ------
// A view kept while hidden is not replayed on return, so the frames clearEmbeds
// empties are re-mounted by remountEmbeds; otherwise a switch back to a running
// turn would show four empty boxes.
await page.evaluate(() => window.__kelirUi.switchConvo("t-kept"));
await page.waitForTimeout(150);
await render("![](app:alpha)\n");
await page.waitForFunction(() => document.querySelectorAll("#log .convo-view:not([hidden]) .md-app-body .app-caller").length === 1, { timeout: 30000 });
await page.evaluate(() => window.__kelirUi.clearEmbeds());
const emptied = await page.evaluate(() => {
	const root = document.querySelector("#log .convo-view:not([hidden])");
	return {
		frames: root.querySelectorAll(".md-app-frame").length,
		bodies: root.querySelectorAll(".md-app-body .app-caller").length,
		state: root.querySelector("[data-app-embed]")?.getAttribute("data-app-state"),
	};
});
check(
	"tearing a kept view down leaves the frame, not a hole",
	emptied.frames === 1 && emptied.bodies === 0 && emptied.state === "unmounted",
	JSON.stringify(emptied),
);
const back = await page.evaluate(async () => {
	window.__kelirUi.remountEmbeds();
	await new Promise((r) => setTimeout(r, 1200));
	const root = document.querySelector("#log .convo-view:not([hidden])");
	return { bodies: root.querySelectorAll(".md-app-body .app-caller").length, state: root.querySelector("[data-app-embed]")?.getAttribute("data-app-state") };
});
check("and coming back mounts it again", back.bodies === 1 && back.state === "mounted", JSON.stringify(back));

// --- 8. streaming does not mount early, and a closed fence does ----------
await freshConvo("stream");
const streaming = await page.evaluate(async () => {
	window.__kelirUi.addMessage("agent", "Here it comes:\n\n```app alpha\n", { complete: false });
	await new Promise((r) => setTimeout(r, 800));
	const root = document.querySelector("#log .convo-view:not([hidden])");
	return { frames: root.querySelectorAll(".md-app-frame").length, code: root.textContent.includes("app alpha") };
});
check("an unclosed fence in a live reply does not mount", streaming.frames === 0, JSON.stringify(streaming));
check("it is still shown as text while the reply streams", streaming.code, JSON.stringify(streaming));
await render("Here it comes:\n\n```app alpha\n```\n");
await page.waitForFunction(() => document.querySelectorAll("#log .convo-view:not([hidden]) .md-app-frame").length === 1, { timeout: 30000 });
check("the finished message mounts it", (await frames()) === 1, "a complete message mounts on its own, even beside a streamed one");

// --- 9. model text cannot mint an embed ----------------------------------
await freshConvo("forged");
await render('<span class="md-app" data-app-embed="beta" data-app-nonce="guessed"></span>\n\n![](app:../etc/passwd)\n\n```app Bad Slug\nx\n```');
await page.waitForTimeout(800);
const forged = await page.evaluate((root) => {
	const el = document.querySelector(root);
	return {
		frames: el.querySelectorAll(".md-app-frame").length,
		markers: el.querySelectorAll("[data-app-embed]").length,
		text: el.textContent.replace(/\s+/g, " "),
	};
}, active());
check("a raw html marker is stripped, not mounted", forged.frames === 0 && forged.markers === 0, JSON.stringify(forged).slice(0, 240));
check("a forged slug and a bad fence say so as text", forged.text.includes("Not an app name"), JSON.stringify(forged).slice(0, 240));

console.log(errs.length ? `console/page errors: ${errs.slice(0, 5).join(" | ")}` : "no page errors");
check("no page errors", errs.length === 0, errs.slice(0, 3).join(" | "));

// --- 10. phones: the frame fits, and does not widen the page -------------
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
	await c.addInitScript(installAppsStub, APPS);
	const m = await c.newPage();
	m.on("pageerror", (e) => errs.push(`@${width} pageerror: ${e.message}`));
	await m.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	await m.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
	await m.evaluate(() => window.__appsStub(window.__kelir.kernel));
	return { c, m };
};
for (const width of [412, 390, 320]) {
	const { c, m } = await mobile(width);
	await m.evaluate((text) => window.__kelirUi.addMessage("agent", text), "![](app:alpha)\n\n```app beta\n```\n");
	await m.waitForFunction(() => document.querySelector("#caller-beta-out")?.textContent.startsWith("app beta"), { timeout: 30000 });
	const fit = await m.evaluate((w) => {
		const frames = [...document.querySelectorAll("#log .md-app-frame")].map((f) => f.getBoundingClientRect());
		return {
			frames: frames.length,
			inside: frames.every((r) => r.left >= -0.5 && r.right <= w + 0.5),
			overflow: document.documentElement.scrollWidth - w,
			scrolled: [...document.querySelectorAll("#log .md-app-body")].every((b) => b.scrollHeight >= 0 && b.clientHeight <= Math.round(innerHeight * 0.6) + 2),
			head: document.querySelector("#log .md-app-head")?.getBoundingClientRect().height,
		};
	}, width);
	check(`@${width} both embeds mount and fit the column`, fit.frames === 2 && fit.inside && fit.overflow <= 1, JSON.stringify(fit));
	check(`@${width} a tall app scrolls inside its frame, not the page`, fit.scrolled, JSON.stringify(fit));
	await c.close();
}

console.log(fails ? `${fails} FAILED` : "all embed checks passed");
await browser.close();
process.exit(fails ? 1 : 0);
