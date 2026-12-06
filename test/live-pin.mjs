// Live public page, Direct (fetch) network: a real kelir turn in a real guest.
// Checks the provider pin's first-turn path and the busy flag on the deployed
// app.mjs. The key comes from ./.env (or OPENROUTER_API_KEY), never printed.
import fs from "node:fs";
const KEY = process.env.OPENROUTER_API_KEY || /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))[1].replace(/^"|"$/g, "");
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
await c.addInitScript((KEY) => {
	localStorage.setItem("bayang.settings", JSON.stringify({ key: KEY, net: "fetch" }));
	localStorage.setItem("bayang.convos.default", JSON.stringify({ active: "browser", list: [{ id: "browser", title: "old", used: true, updated: 1 }] }));
	window.__spawns = [];
}, KEY);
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
// One real turn on the deployed page; the message is cheap but real.
await p.fill("#prompt", "Reply with exactly the word LIVE.");
await p.click("#send");
await p.waitForFunction(() => window.__kelir?.busy === true, { timeout: 30000 }).catch(() => {});
await p.waitForFunction(() => !window.__kelir.busy, { timeout: 240000 });
const r = await p.evaluate(() => ({
	notes: [...document.querySelectorAll("#log .turn-note.err")].map((e) => e.textContent.trim()),
	answers: [...document.querySelectorAll("#log .msg.agent .body")].map((e) => e.textContent.trim()).filter(Boolean),
	spawns: window.__spawns,
	convos: window.__kelir.convos.list.map((x) => `${x.id}:${x.provider}`),
}));
console.log("LIVE", JSON.stringify(r));
ok(r.spawns.length === 1, "one turn, one kelir run", String(r.spawns.length));
ok(r.notes.length === 0, "no error note", r.notes.join(" | "));
ok(/LIVE/i.test(r.answers.join(" ")), "the deployed page answered", JSON.stringify(r.answers));
ok(/browser:openrouter/.test(r.convos.join(" ")), "the chat resumed in place on its own provider", JSON.stringify(r.convos));
await b.close();
process.exit(bad ? 1 : 0);
