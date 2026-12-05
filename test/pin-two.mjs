// The everyday path with a REAL OpenCode Go turn: two messages in one chat.
// The first creates the session; the second must resume it in place (the pin
// compares against the same provider/model, so no restart) and answer again.
//   GO_EXPORT=/tmp/go-export.json node test/pin-two.mjs
import fs from "node:fs";
import { chromium } from "playwright-core";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const WISP = process.env.WISP || "ws://127.0.0.1:5001";
let bad = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x)); if (!c) bad++; };
const entry = JSON.parse(fs.readFileSync(process.env.GO_EXPORT, "utf8")).find((e) => e.integrationID === "opencode");
const goAuth = { access: entry.value.access, refresh: entry.value.refresh, expires: entry.value.expires };
console.log("GO CREDENTIAL real (opencode store)");
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
await c.addInitScript(([wisp, goAuth]) => {
	localStorage.setItem("bayang.settings", JSON.stringify({ goAuth }));
	localStorage.setItem("bayang.machines", JSON.stringify([{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "opencode-go", model: "deepseek-v4.1-flash", net: "custom", wisp, createdAt: 1, lastUsed: 1 }]));
}, [WISP, goAuth]);
const p = await c.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
await p.goto(URL, { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
const send = async (text) => {
	await p.fill("#prompt", text);
	await p.click("#send");
	await p.waitForFunction(() => window.__kelir?.busy === true, { timeout: 20000 }).catch(() => {});
	await p.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
	return p.evaluate(() => ({
		notes: [...document.querySelectorAll("#log .turn-note.err")].map((e) => e.textContent.trim()),
		answers: [...document.querySelectorAll("#log .msg.agent .body")].map((e) => e.textContent.trim()).filter(Boolean),
		convos: window.__kelir.convos.list.map((x) => `${x.id}:${x.provider}:${x.model}`),
		active: window.__kelir.convos.active,
	}));
};
const one = await send("Reply with exactly the word ALPHA.");
console.log("TURN1", JSON.stringify(one));
ok(one.notes.length === 0, "first turn had no error", one.notes.join(" | "));
ok(/ALPHA/i.test(one.answers.join(" ")), "first turn answered", JSON.stringify(one.answers));
const activeAfterOne = one.active;
const two = await send("What single word did I ask you to reply with? One word.");
console.log("TURN2", JSON.stringify(two));
ok(two.notes.length === 0, "second turn had no error", two.notes.join(" | "));
ok(two.active === activeAfterOne, "the second turn resumed the same chat", `${activeAfterOne} -> ${two.active}`);
ok(two.convos.length === 1, "no extra chat was created", JSON.stringify(two.convos));
ok(/ALPHA/i.test(two.answers.join(" ")), "and it remembered the earlier message (context kept)", JSON.stringify(two.answers.slice(-1)));
ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
await b.close();
process.exit(bad ? 1 : 0);
