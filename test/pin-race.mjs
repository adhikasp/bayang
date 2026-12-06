// The busy flag is taken before runTurn's first await (reading a chat's session
// log), so a second tap during that read must not start a second turn.
//   node test/pin-race.mjs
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
// An unstamped, used chat: runTurn must await sessionPin before it can spawn.
await c.addInitScript(() => {
	localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-v1-x", net: "fetch" }));
	localStorage.setItem("bayang.convos.default", JSON.stringify({ active: "browser", list: [{ id: "browser", title: "old", used: true, updated: 1 }] }));
	window.__spawns = [];
});
const p = await c.newPage();
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
await p.evaluate(() => {
	const k = window.__kelir.kernel;
	const real = k.spawn.bind(k);
	k.spawn = (prog, args, opts) => {
		window.__spawns.push(args.join(" "));
		return real(prog, args, { ...opts, timeout: 60000 });
	};
});
// Three taps in the same tick: only one turn may start.
await p.evaluate(() => {
	const el = document.getElementById("prompt");
	el.value = "Reply with exactly: RACE";
	const send = document.getElementById("send");
	send.click();
	send.click();
	document.getElementById("prompt").dispatchEvent(new Event("input"));
	window.__kelir.runTurn("Reply with exactly: RACE");
});
await p.waitForFunction(() => window.__spawns.length > 0, { timeout: 30000 }).catch(() => {});
await p.waitForTimeout(3000);
const spawns = await p.evaluate(() => window.__spawns);
console.log("SPAWNS", spawns.length, JSON.stringify(spawns));
ok(spawns.length === 1, "three taps started exactly one turn", String(spawns.length));
await p.waitForFunction(() => !window.__kelir.busy, { timeout: 180000 }).catch(() => {});
ok(await p.evaluate(() => window.__kelir.busy === false), "the turn finished and cleared busy");
await b.close();
process.exit(bad ? 1 : 0);
