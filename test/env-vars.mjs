// Settings → Environment: the variables a machine carries reach the spawn the
// page makes (argv/env are recorded by the turn stub), a change applies to the
// very next turn without a reload, they belong to one machine only, and a name
// the page owns is refused in the editor.
//   APP_URL=http://127.0.0.1:8791/ node test/env-vars.mjs
import fs from "node:fs";
import { chromium } from "playwright-core";
import { ONE_STEP, installTurnStub } from "./mock-turn.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ viewport: { width: 1280, height: 900 } });
await c.addInitScript(installTurnStub, ONE_STEP("stubbed"));
await c.addInitScript(
	([k]) => {
		if (localStorage.getItem("bayang.machines")) return;
		localStorage.setItem("bayang.settings", JSON.stringify({ key: k }));
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
				{ id: "m-two", name: "Second", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 0 },
			]),
		);
		// One machine already has a list, the other starts empty.
		localStorage.setItem("bayang.env.m-two", JSON.stringify([{ name: "SECOND_ONLY", value: "2" }]));
	},
	[key],
);
const p = await c.newPage();
const errs = [];
p.on("pageerror", (e) => errs.push(e.message));
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
// Two machines, so the picker comes first: open the default one.
await p.waitForSelector("#picker-list button[data-action='open']", { timeout: 60000 });
await p.locator("#picker-list .machine-row", { hasText: "Default" }).locator("button[data-action='open']").click();
await p.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel));

// Add a variable through the editor, not through localStorage.
await p.click("#settings-btn");
await p.click('#set-nav [data-tab="env"]');
ok(await p.isVisible("#panel-env"), "the Environment tab opens its panel");
ok(await p.isVisible("#env-empty"), "an empty machine says so");
await p.fill("#env-name", "HOME");
await p.click("#env-add");
ok(await p.isVisible("#env-err"), "a reserved name is refused with a reason", await p.textContent("#env-err"));
ok((await p.locator(".env-row").count()) === 0, "the refused name did not become a row");
await p.fill("#env-name", "1BAD");
await p.click("#env-add");
ok(await p.isVisible("#env-err"), "an invalid name is refused", await p.textContent("#env-err"));
await p.fill("#env-name", "BAYANG_TEST_VAR");
await p.fill("#env-value", "hello from settings");
await p.click("#env-add");
ok((await p.locator(".env-row").count()) === 1, "the variable is listed");
ok(await p.isVisible("#env-empty") === false, "the empty note is gone");
const stored = await p.evaluate(() => localStorage.getItem("bayang.env.default"));
ok(!!stored && JSON.parse(stored).some((r) => r.name === "BAYANG_TEST_VAR" && r.value === "hello from settings"), "it was written per machine", String(stored));
ok((await p.evaluate(() => localStorage.getItem("bayang.env.m-two"))) === JSON.stringify([{ name: "SECOND_ONLY", value: "2" }]), "the other machine's list is untouched");

// The next turn: no reload, the spawn carries it.
await p.click("#set-back");
await p.fill("#prompt", "hi");
await p.click("#send");
await p.waitForFunction(() => window.__spawns.length > 0, { timeout: 60000 });
const env = await p.evaluate(() => window.__spawns[0].env);
ok(env.BAYANG_TEST_VAR === "hello from settings", "the turn's spawn carries the variable", JSON.stringify(env));
ok(env.HOME === "/home/user", "the page's own HOME still wins", String(env.HOME));
ok(!env.SECOND_ONLY, "the other machine's variable is not here", JSON.stringify(env));
ok(!!env.OPENROUTER_API_KEY, "the provider key still reaches kelir", Object.keys(env).join(","));

// Edit in place, then remove.
await p.waitForFunction(() => !window.__kelir.busy, { timeout: 60000 });
await p.click("#settings-btn");
await p.click('#set-nav [data-tab="env"]');
await p.fill(".env-row .env-value", "changed");
await p.locator(".env-row .env-value").press("Tab");
await p.waitForFunction(() => JSON.parse(localStorage.getItem("bayang.env.default") || "[]")[0]?.value === "changed", { timeout: 5000 }).catch(() => {});
ok(JSON.parse(await p.evaluate(() => localStorage.getItem("bayang.env.default")))[0].value === "changed", "an edited value is saved");
await p.click(".env-row .env-eye");
ok((await p.getAttribute(".env-row .env-value", "type")) === "text", "the eye reveals the value");
await p.click(".env-row .env-del");
ok((await p.locator(".env-row").count()) === 0, "Remove drops the row");
ok(JSON.parse(await p.evaluate(() => localStorage.getItem("bayang.env.default"))).length === 0, "and the storage entry with it");

await p.click("#set-back");
await p.fill("#prompt", "again");
await p.click("#send");
await p.waitForFunction(() => window.__spawns.length > 1, { timeout: 60000 });
const env2 = await p.evaluate(() => window.__spawns[1].env);
ok(!env2.BAYANG_TEST_VAR, "the removed variable is gone from the next turn", JSON.stringify(env2));

ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
await b.close();
process.exit(bad ? 1 : 0);
