// Boot the served build and run one shell snippet in the guest (as the page does).
//   APP_URL=http://127.0.0.1:8791/ node test/probe-guest.mjs 'id; uname -m'
import { chromium } from "playwright-core";
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const cmd = process.argv[2] || "id";
const b = await chromium.launch({ executablePath: chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const c = await b.newContext({ viewport: { width: 1280, height: 900 } });
await c.addInitScript(() => {
	if (localStorage.getItem("bayang.machines")) return;
	localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-or-probe" }));
	localStorage.setItem("bayang.machines", JSON.stringify([{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 }]));
});
const p = await c.newPage();
await p.goto(URL + "?debug", { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => !!window.__kelir?.kernel, { timeout: 240000 });
const r = await p.evaluate(async (s) => {
	const x = await window.__kelir.kernel.exec("sh", ["-lc", s], { timeout: 120000 });
	return { out: x.out ?? x.stdout, err: x.err ?? x.stderr, code: x.code ?? x.exitCode };
}, cmd);
console.log(r.out, r.err ? "\nSTDERR: " + r.err : "", "\nexit", r.code);
await b.close();
