// The everyday path with a REAL OpenCode Go turn: two messages in one chat.
// The first creates the session; the second must resume it in place (the pin
// compares against the same provider/model, so no restart) and answer again.
//   GO_EXPORT=/tmp/go-export.json node test/pin-two.mjs
import fs from "node:fs";
import { chromium } from "playwright-core";
import { FAKE_GO_AUTH, ONE_STEP, installTurnStub } from "./mock-turn.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const WISP = process.env.WISP || "ws://127.0.0.1:5001";
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
// Without a real export the two turns are stubbed: this test is about the page
// resuming its own session in place, not about what Go answers.
const EXPORT = process.env.GO_EXPORT || "";
const real = !!EXPORT && fs.existsSync(EXPORT);
const entry = real ? JSON.parse(fs.readFileSync(EXPORT, "utf8")).find((e) => e.integrationID === "opencode") : null;
// A credential that already names its workspace: boot then never calls opencode.ai.
const goAuth = real
	? {
			access: entry.value.access,
			refresh: entry.value.refresh,
			expires: entry.value.expires,
			...(entry.value.metadata?.orgID ? { orgID: entry.value.metadata.orgID } : {}),
		}
	: FAKE_GO_AUTH;
console.log("GO CREDENTIAL", real ? "real (opencode store)" : "stubbed turn");
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
await c.addInitScript(
	([wisp, goAuth]) => {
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
					wisp,
					createdAt: 1,
					lastUsed: 1,
				},
			]),
		);
	},
	[WISP, goAuth],
);
const p = await c.newPage();
// The stub answers both turns with ALPHA; what the second turn proves is that the
// page asked for the same session again (one chat, no restart).
if (!real) await c.addInitScript(installTurnStub, ONE_STEP("ALPHA"));
const errs = [];
p.on("pageerror", (e) => errs.push(e.message));
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
if (!real) await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel));
const send = async (text) => {
	await p.fill("#prompt", text);
	await p.click("#send");
	await p.waitForFunction(() => window.__kelir?.busy === true, { timeout: 20000 }).catch(() => {});
	await p.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
	return p.evaluate(() => ({
		spawns: (window.__spawns || []).map((x) => x.args.join(" ")),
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
// What proves the resume is the argv: the second turn names the same kelir
// session, so the guest appends to it instead of starting a new one.
const nameOf = (argv) => argv.split(" ")[argv.split(" ").indexOf("--name") + 1];
ok(two.spawns.length === 2 && nameOf(two.spawns[0]) === nameOf(two.spawns[1]), "the second turn resumed the same kelir session", JSON.stringify(two.spawns));
ok(/ALPHA/i.test(two.answers.join(" ")), "and answered twice in one chat", JSON.stringify(two.answers));
ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
await b.close();
process.exit(bad ? 1 : 0);
