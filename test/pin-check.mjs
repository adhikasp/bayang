// The provider pin, without a login: a chat whose kelir session was created
// under OpenRouter must not be resumed after the machine moved to OpenCode Go.
// The check is the argv the page hands the guest: the old chat is left alone
// and a new `--name` is used instead.
//   APP_URL=http://127.0.0.1:8791/ node test/pin-check.mjs
import { chromium } from "playwright-core";
import { FAKE_GO_AUTH, ONE_STEP, installTurnStub } from "./mock-turn.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
await c.addInitScript(installTurnStub, ONE_STEP("stubbed"));
await c.addInitScript((goAuth) => {
	// Signed in to Go (token never used: the spawn is stubbed below), machine on Go,
	// and one chat whose session log says it ran on OpenRouter. The credential
	// carries its workspace: without one the page asks opencode.ai for it first,
	// which is a network call this test must not need.
	localStorage.setItem("bayang.settings", JSON.stringify({ goAuth }));
	localStorage.setItem(
		"bayang.machines",
		JSON.stringify([
			{
				id: "default",
				name: "Default",
				memMiB: 2048,
				cpus: 1,
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				net: "custom",
				wisp: "ws://127.0.0.1:5001",
				createdAt: 1,
				lastUsed: 1,
			},
		]),
	);
	localStorage.setItem(
		"bayang.convos.default",
		JSON.stringify({
			active: "browser",
			list: [{ id: "browser", title: "old", used: true, updated: 1, provider: "openrouter", model: "stealth/tinsel-alpha" }],
		}),
	);
}, FAKE_GO_AUTH);
const p = await c.newPage();
const errs = [];
p.on("pageerror", (e) => errs.push(e.message));
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
// The credential already names its workspace, so boot never asks for a device
// code: it goes straight to the guest.
await p.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel));
const before = await p.evaluate(() => window.__kelir.convos.active);
await p.fill("#prompt", "hi");
await p.click("#send");
await p.waitForFunction(() => window.__spawns.length > 0, { timeout: 30000 }).catch(() => {});
const spawns = await p.evaluate(() => window.__spawns);
// The stub records argv and env; the assertions below read argv as one string.
const argvs = spawns.map((x) => x.args.join(" "));
const after = await p.evaluate(() => window.__kelir.convos);
console.log("SPAWN", JSON.stringify(spawns));
console.log("ACTIVE", before, "->", after.active, "list", after.list.map((x) => `${x.id}:${x.provider}`).join(" "));
ok(spawns.length === 1, "one spawn for the turn", JSON.stringify(spawns.map((x) => x.args)));
ok(after.active !== before, "the chat moved to a new session", after.active);
ok(
	spawns.some((x) => x.args.includes("--provider") && x.args[x.args.indexOf("--provider") + 1] === "opencode-go"),
	"the turn asked for opencode-go",
	argvs[0],
);
ok(!argvs[0]?.includes(before + " "), "it is not the old (openrouter) session", argvs[0]);
// The key the page hands the guest is the sign-in's, not the OpenRouter one.
ok(
	Object.values(spawns[0]?.env || {}).includes(FAKE_GO_AUTH.access),
	"the turn got the Go token, not an openrouter key",
	JSON.stringify(Object.keys(spawns[0]?.env || {})),
);
const old = after.list.find((x) => x.id === before);
ok(old && old.used, "the old chat is still in the drawer", JSON.stringify(old));
ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
await b.close();
process.exit(bad ? 1 : 0);
