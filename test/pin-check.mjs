// The provider pin, without a login: a chat whose kelir session was created
// under OpenRouter must not be resumed after the machine moved to OpenCode Go.
// The check is the argv the page hands the guest: the old chat is left alone
// and a new `--name` is used instead.
//   APP_URL=http://127.0.0.1:8791/ node test/pin-check.mjs
import { chromium } from "playwright-core";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
let bad = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x)); if (!c) bad++; };
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
await c.addInitScript(() => {
	// Signed in to Go (token never used: the spawn is stubbed below), machine on Go,
	// and one chat whose session log says it ran on OpenRouter.
	localStorage.setItem("bayang.settings", JSON.stringify({ goAuth: { access: "at", refresh: "rt", expires: Date.now() + 3600e3 } }));
	localStorage.setItem("bayang.machines", JSON.stringify([{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "opencode-go", model: "deepseek-v4.1-flash", net: "custom", wisp: "ws://127.0.0.1:5001", createdAt: 1, lastUsed: 1 }]));
	localStorage.setItem("bayang.convos.default", JSON.stringify({ active: "browser", list: [{ id: "browser", title: "old", used: true, updated: 1, provider: "openrouter", model: "stealth/tinsel-alpha" }] }));
	// No real guest turn: record the argv and answer like an idle session.
	window.__spawns = [];
	const wait = () => new Promise(() => {});
	window.__stubSpawn = (kernel) => {
		kernel.spawn = async (prog, args) => {
			window.__spawns.push(args.join(" "));
			return { stdout: new ReadableStream({ start(ct) { ct.enqueue(new TextEncoder().encode(JSON.stringify({ type: "turn_ended", outcome: "done", final_text: "stubbed" }) + "\n")); ct.close(); } }), stderr: null, kill() {}, wait };
		};
	};
});
const p = await c.newPage();
await p.goto(URL, { waitUntil: "domcontentloaded" });
// The boot asks for a device code and waits for approval: cancel it, then the
// page opens Settings. Close Settings; the kernel is up either way.
await p.waitForSelector("#go-device:not(.hidden)", { timeout: 240000 }).catch(() => {});
await p.click("#go-cancel").catch(() => {});
await p.waitForSelector("#settings[open]", { timeout: 60000 }).catch(() => {});
await p.click("#set-cancel").catch(() => {});
await p.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel));
const before = await p.evaluate(() => window.__kelir.convos.active);
await p.fill("#prompt", "hi");
await p.click("#send");
await p.waitForFunction(() => window.__spawns.length > 0, { timeout: 30000 }).catch(() => {});
const spawns = await p.evaluate(() => window.__spawns);
const after = await p.evaluate(() => window.__kelir.convos);
console.log("SPAWN", JSON.stringify(spawns));
console.log("ACTIVE", before, "->", after.active, "list", after.list.map((x) => `${x.id}:${x.provider}`).join(" "));
ok(spawns.length === 1, "one spawn for the turn");
ok(after.active !== before, "the chat moved to a new session", after.active);
ok(/--provider opencode-go/.test(spawns[0] || ""), "the turn asked for opencode-go", spawns[0]);
ok(!spawns[0].includes(before + " "), "it is not the old (openrouter) session", spawns[0]);
const old = after.list.find((x) => x.id === before);
ok(old && old.used, "the old chat is still in the drawer", JSON.stringify(old));
console.log(old ? "PASS old chat still listed" : "FAIL old chat lost");
await b.close();
process.exit(bad ? 1 : 0);
