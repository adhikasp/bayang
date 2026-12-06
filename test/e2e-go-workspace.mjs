// Go inference refuses a request it cannot tie to a workspace (403 "Workspace
// selection is required"), so bayang writes the signed-in workspace into the
// guest's kelir config. Three things then have to hold in a real guest:
//   1. boot writes that file from the sign-in's workspace;
//   2. kelir reads it and really sends `x-opencode-org-id` on the request;
//   3. a real Go turn answers with no error note.
// (1) and (2) are deterministic against a recorder inside the guest; (3) needs a
// real credential (`opencode auth export opencode > /tmp/go-export.json`).
//   GO_EXPORT=/tmp/go-export.json node test/e2e-go-workspace.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";
const U = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
const WISP = process.env.WISP || "ws://127.0.0.1:5001";
const EXPORT = process.env.GO_EXPORT || "";
const real = EXPORT && fs.existsSync(EXPORT);
const entry = real ? JSON.parse(fs.readFileSync(EXPORT, "utf8")).find((e) => e.integrationID === "opencode") : null;
// A test workspace keeps the header half deterministic without a network call; the real
// credential carries the real one, and the live turn is what needs it. `noWorkspace` seeds
// the credential the way the old device flow saved it (no `orgID` at all) — the state a
// visitor's tab is in right now, which boot must heal without signing out.
const orgID = entry?.value?.metadata?.orgID || "org_TESTWORKSPACE";
const goAuth = entry?.value?.access
	? { access: entry.value.access, refresh: entry.value.refresh, expires: entry.value.expires, orgID }
	: { access: "fake-token", refresh: "rt", expires: Date.now() + 3600e3, orgID };
if (!real) console.log("no GO_EXPORT: the live-turn half is skipped, the header half still runs");
let bad = 0;
const ok = (c, m, x = "") => {
	console.log((c ? "PASS " : "FAIL ") + m + (c ? "" : "  " + x));
	if (!c) bad++;
};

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
					name: "D",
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
const errs = [];
p.on("pageerror", (e) => errs.push(e.message));
await p.goto(debugUrl(U), { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
ok((await p.textContent("#status")).includes("ready"), "the guest booted", await p.textContent("#status"));

// A recorder the guest can reach, so the assertion is about the bytes on the wire.
const RECORDER = `
import http.server, json, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        open("/tmp/seen.json", "w").write(json.dumps({k.lower(): v for k, v in dict(self.headers).items()}))
        body = json.dumps({"choices": [{"message": {"content": "ok"}}]}).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
socketserver.TCPServer(("127.0.0.1", 8899), H).serve_forever()
`;
// Start the recorder and run one request at it: the assertion is about the headers on the
// wire, so a short-lived turn is enough and the test stays fast.
const out = await p.evaluate(
	async ([key, rec]) => {
		const sh = async (cmd, t = 180000) => (await window.__kelir.kernel.exec("sh", ["-lc", cmd], { timeout: t })).stdout || "";
		const cfg = await sh("cat /home/user/.kelir/config.toml", 30000);
		await sh("cat > /tmp/rec.py <<'PY'\n" + rec + "PY", 30000);
		await sh("python3 /tmp/rec.py >/tmp/rec.log 2>&1 &", 30000);
		const up = await sh("sleep 2; curl -s -o /dev/null -w '%{http_code}' -X POST -d '{}' http://127.0.0.1:8899/", 60000);
		await sh(
			`rm -f /tmp/seen.json; HOME=/home/user KELIR_GO_API_KEY='${key}' KELIR_BASE_URL=http://127.0.0.1:8899 timeout 45 kelir run --json --provider opencode-go --model deepseek-v4.1-flash --max-steps 1 "hi" >/tmp/t.jsonl 2>&1`,
			90000,
		);
		return { cfg, up, seen: await sh("cat /tmp/seen.json 2>/dev/null", 30000) };
	},
	[goAuth.access, RECORDER],
);

console.log("CONFIG\n" + out.cfg);
ok(out.cfg.includes(orgID), "boot wrote the sign-in's workspace into the guest config", out.cfg);
const header = (() => {
	try {
		return JSON.parse(out.seen)["x-opencode-org-id"];
	} catch {
		return undefined;
	}
})();
ok(header === orgID, "kelir really sends x-opencode-org-id on the request", out.seen.slice(0, 300));
ok(/x-opencode-session/.test(out.seen), "the session header still rides along", out.seen.slice(0, 200));

if (real) {
	// The same call, straight at Go, through the chat UI: a browser turn end to end.
	await p.fill("#prompt", "Say hi in three words.");
	await p.click("#send");
	await p.waitForFunction(() => window.__kelir && window.__kelir.busy === true, { timeout: 20000 }).catch(() => {});
	await p.waitForFunction(() => !window.__kelir.busy, { timeout: 180000 });
	const errNotes = await p.evaluate(() => [...document.querySelectorAll("#log .turn-note.err")].map((e) => e.textContent.trim()));
	const answers = await p.evaluate(() => [...document.querySelectorAll("#log .msg.agent")].map((e) => e.textContent.trim()).filter(Boolean));
	console.log("ANSWER", JSON.stringify(answers.slice(-1)));
	ok(errNotes.length === 0, "a real Go turn ended with no error note", errNotes.join(" | "));
	ok(answers.length > 0, "and kelir answered", JSON.stringify(answers));
}
ok(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
await b.close();

if (real) {
	// The state his tab is in: a credential saved by the old device flow, with no workspace.
	// Boot must look it up and write the header instead of failing every turn.
	const b2 = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
	const c2 = await b2.newContext();
	const old = { access: goAuth.access, refresh: goAuth.refresh, expires: goAuth.expires };
	await c2.addInitScript(
		([wisp, goAuth]) => {
			localStorage.setItem("bayang.settings", JSON.stringify({ goAuth }));
			localStorage.setItem(
				"bayang.machines",
				JSON.stringify([
					{
						id: "default",
						name: "D",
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
		[WISP, old],
	);
	const p2 = await c2.newPage();
	const errs2 = [];
	p2.on("pageerror", (e) => errs2.push(e.message));
	await p2.goto(debugUrl(U), { waitUntil: "domcontentloaded" });
	await p2.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 300000 });
	ok((await p2.textContent("#status")).includes("ready"), "a credential with no workspace still boots", await p2.textContent("#status"));
	const saved = await p2.evaluate(() => JSON.parse(localStorage.getItem("bayang.settings")).goAuth);
	ok(/^org_/.test(saved.orgID || ""), "boot looked the workspace up and saved it", JSON.stringify(saved.orgID));
	const healedCfg = await p2.evaluate(
		async () => (await window.__kelir.kernel.exec("sh", ["-lc", "cat /home/user/.kelir/config.toml"], { timeout: 30000 })).stdout,
	);
	ok(healedCfg.includes(saved.orgID), "and wrote it into the guest config", healedCfg);
	await p2.fill("#prompt", "Say hi in three words.");
	await p2.click("#send");
	await p2.waitForFunction(() => window.__kelir && window.__kelir.busy === true, { timeout: 30000 }).catch(() => {});
	await p2.waitForFunction(() => !window.__kelir.busy, { timeout: 240000 });
	const errs2b = await p2.evaluate(() => [...document.querySelectorAll("#log .turn-note.err")].map((e) => e.textContent.trim()));
	const ans2 = await p2.evaluate(() => [...document.querySelectorAll("#log .msg.agent")].map((e) => e.textContent.trim()).filter(Boolean));
	console.log("HEALED ANSWER", JSON.stringify(ans2.slice(-1)));
	ok(errs2b.length === 0, "and a healed sign-in turns cleanly", errs2b.join(" | "));
	ok(ans2.length > 0, "with an answer", JSON.stringify(ans2));
	ok(errs2.length === 0, "no page errors on the healed boot", errs2.slice(0, 3).join(" | "));
	await b2.close();
}
process.exit(bad ? 1 : 0);
