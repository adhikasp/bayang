// The other half of the pin: a chat whose session already runs the machine's
// provider/model must resume in place, not restart on every message.
//   APP_URL=http://127.0.0.1:8791/ node test/pin-same.mjs
import { chromium } from "playwright-core";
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
await c.addInitScript(() => {
	localStorage.setItem("bayang.settings", JSON.stringify({ goAuth: { access: "fake", refresh: "r", expires: Date.now() + 3600e3 } }));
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
	localStorage.setItem("bayang.convos.default", JSON.stringify({ active: "browser", list: [{ id: "browser", title: "old", used: true, updated: 1 }] }));
});
const p = await c.newPage();
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
// A Go session, as one made by the fixed page would be.
await p.evaluate(async () => {
	await window.__kelir.kernel.exec(
		"sh",
		[
			"-lc",
			`HOME=/home/user KELIR_GO_API_KEY=fake kelir run --json --name browser --provider opencode-go --model deepseek-v4.1-flash --max-steps 1 "hi" 2>&1 | head -2`,
		],
		{ timeout: 120000 },
	);
});
console.log("MODEL", await p.evaluate(() => document.querySelector("#model").value));
const model = await p.evaluate(() => document.querySelector("#model").value);
await p.fill("#prompt", "Say hi in three words.");
await p.click("#send");
await p.waitForFunction(() => window.__kelir && window.__kelir.busy === true, { timeout: 20000 }).catch(() => {});
await p.waitForFunction(() => !window.__kelir.busy, { timeout: 180000 });
const convos = await p.evaluate(() => window.__kelir.convos);
console.log("CONVOS", JSON.stringify(convos.list.map((x) => [x.id, x.provider, x.model])));
ok(convos.active === "browser", "the same chat continued in place", convos.active);
ok(convos.list.length === 1, "no extra chat was created", JSON.stringify(convos.list.map((x) => x.id)));
ok(model === "deepseek-v4.1-flash", "the composer showed the chat's own model", model);
const log = await p.innerText("#log");
ok(!/provider `openrouter`/.test(log), "no openrouter note");
await b.close();
process.exit(bad ? 1 : 0);
