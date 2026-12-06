// Adhika's 01:55 bug, end to end in a real guest, as an A/B.
//
// The chat's kelir session was created under OpenRouter (as it was before he
// switched the machine to OpenCode Go), the machine is now on Go, and there is
// no OpenRouter key. kelir keeps a session's provider from its log and ignores
// --provider on resume, so before the fix the turn went out as openrouter and
// kelir answered   provider `openrouter`: missing API key: set OPENROUTER_API_KEY …
// After the fix the page continues the chat in a new session, which goes to Go.
// The Go token here is fake: Go answers 401 "Invalid credential" — that is the
// point, the request reached Go.
//   APP_URL=http://127.0.0.1:8791/ node test/pin-e2e.mjs
import { chromium } from "playwright-core";
import { FAKE_GO_AUTH, ONE_STEP, TURN_ERROR, installTurnStub } from "./mock-turn.mjs";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const WISP = process.env.WISP || "ws://127.0.0.1:5001";
// A REAL OpenCode Go credential, when one is exported to this file (never printed,
// never committed): `opencode auth export opencode > /tmp/go-export.json`.
// Without it the test still runs, but Go only refuses a fake token (401).
import fs from "node:fs";
const EXPORT = process.env.GO_EXPORT || "";
// A credential that already names its workspace, so boot never calls opencode.ai.
// Without a real store the turn is stubbed and answers like Go's 401; with one
// the stub is not installed and the request really goes out.
let goAuth = { ...FAKE_GO_AUTH };
let real = false;
if (EXPORT && fs.existsSync(EXPORT)) {
	const entry = JSON.parse(fs.readFileSync(EXPORT, "utf8")).find((e) => e.integrationID === "opencode");
	if (entry?.value?.access) {
		goAuth = {
			access: entry.value.access,
			refresh: entry.value.refresh,
			expires: entry.value.expires,
			...(entry.value.metadata?.orgID ? { orgID: entry.value.metadata.orgID } : {}),
		};
		real = true;
	}
}
console.log("GO CREDENTIAL", real ? "real (opencode store)" : "fake");
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext();
// Without a real credential the guest turn is stubbed: what this test proves is
// the page's choice of session and provider, which is decided before the spawn.
if (!real) await c.addInitScript(installTurnStub, TURN_ERROR("Invalid credential", 401));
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
		localStorage.setItem("bayang.convos.default", JSON.stringify({ active: "browser", list: [{ id: "browser", title: "old", used: true, updated: 1 }] }));
	},
	[WISP, goAuth],
);
const p = await c.newPage();
const errs = [];
p.on("pageerror", (e) => errs.push(e.message));
await p.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
console.log("STATUS", await p.textContent("#status"));
if (!real) await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel));

// Seed the guest the way his browser's disk was: a session named "browser" whose
// log says openrouter. The fake key lets kelir start the session (it fails the
// request, which does not matter: the log is what a resume reads).
const seed = await p.evaluate(async () => {
	const cmd = `HOME=/home/user OPENROUTER_API_KEY=sk-or-v1-fake kelir run --json --name browser --provider openrouter --model stealth/tinsel-alpha --max-steps 1 "hi" 2>&1 | head -3`;
	const r = await window.__kelir.kernel.exec("sh", ["-lc", cmd], { timeout: 120000 });
	const log = await window.__kelir.kernel.exec("sh", ["-lc", `grep -o '"provider":"[^"]*"' /home/user/.local/state/kelir/sessions/*/events.jsonl | sort -u`], {
		timeout: 60000,
	});
	return { run: (r.stdout || "").slice(0, 300), providers: (log.stdout || "").trim().split("\n").slice(0, 6) };
});
console.log("SEED", JSON.stringify(seed));
ok(/openrouter/.test(seed.providers.join(" ")), "the guest has an openrouter session to resume", seed.providers.join(" "));

await p.fill("#prompt", "Say hi in three words.");
await p.click("#send");
await p.waitForFunction(() => window.__kelir && window.__kelir.busy === true, { timeout: 20000 }).catch(() => {});
await p.waitForFunction(() => !window.__kelir.busy, { timeout: 180000 });
const log = await p.innerText("#log");
// An error note is a `.note.err` row, not a word in the prose: count them.
const errNotes = await p.evaluate(() => [...document.querySelectorAll("#log .turn-note.err")].map((e) => e.textContent.trim()));
console.log("TRANSCRIPT\n" + log.slice(-900));
ok(!/provider `openrouter`/.test(log), "no 'provider openrouter: missing API key' note");
console.log("ERROR NOTES", JSON.stringify(errNotes));
if (real) {
	ok(errNotes.length === 0, "a real Go turn ended with no error note", errNotes.join(" | "));
	const answered = await p.evaluate(() => [...document.querySelectorAll("#log .msg.agent")].map((e) => e.textContent.trim()).filter(Boolean));
	console.log("ANSWER", JSON.stringify(answered.slice(-2)));
	ok(answered.length > 0 && answered.join(" ").trim().length > 0, "and kelir wrote an answer", JSON.stringify(answered));
} else {
	ok(
		errNotes.some((t) => /401|Invalid credential/.test(t)),
		"the turn reached Go and Go refused the fake token",
		errNotes.join(" | "),
	);
}
const convos = await p.evaluate(() => window.__kelir.convos);
console.log("CONVOS", JSON.stringify(convos.list.map((x) => [x.id, x.provider, x.model])));
ok(convos.active !== "browser", "the turn went to a new chat, not the openrouter one", convos.active);
ok(
	convos.list.some((x) => x.id === "browser"),
	"the old chat is still in the drawer",
);
ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
await b.close();
process.exit(bad ? 1 : 0);
