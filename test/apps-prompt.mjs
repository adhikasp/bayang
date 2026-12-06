// The prompt marker, on a real guest: an existing disk whose prompt predates
// the current "bayang-prompt N" is upgraded (old one kept as prompt.md.bak), and
// an agent-customised prompt that already carries the marker is left alone.
// Offline: boots the guest, spends no model turn.
//   APP_URL=http://127.0.0.1:8791/ node test/apps-prompt.mjs
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => {
	if (!localStorage.getItem("bayang.settings"))
		localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter", net: "fetch" }));
	if (!localStorage.getItem("bayang.machines")) {
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
	}
});
const page = await ctx.newPage();
const boot = async () => {
	await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => window.__kelir?.kernel && document.querySelector("#status")?.className === "ok", { timeout: 240000 });
};
// Write a prompt (and a stale .bak, to prove it is not left over from before).
// Write a prompt (and clear any .bak, to prove a later BAK is not a leftover).
const writePrompt = (text) =>
	page.evaluate(async (t) => {
		const k = window.__kelir.kernel;
		const r = await k.exec("sh", ["-lc", "P=/home/user/.config/kelir/prompt.md; cat > $P && rm -f $P.bak && wc -c < $P"], {
			env: { HOME: "/home/user" },
			input: t,
		});
		// The guest disk reaches IndexedDB only on a sync; without one the
		// next boot still reads the pristine prompt.
		await k.sync({ timeout: 15000 });
		return { bytes: String(r.stdout ?? "").trim(), code: r.exitCode };
	}, text);
const prompt = async (p) => {
	const r = await page.evaluate(
		async (path) =>
			window.__kelir.kernel.exec("sh", ["-lc", 'cat "$p" 2>/dev/null; echo "---"; test -f "$p.bak" && echo BAK || echo NOBAK'], {
				env: { HOME: "/home/user", p: path },
			}),
		p,
	);
	return String(r.stdout ?? "");
};

await boot();
const fresh = await prompt("/home/user/.config/kelir/prompt.md");
check("a fresh guest carries the current marker", /bayang-prompt 4/.test(fresh), fresh.split("---")[1]?.trim());
check("and the apps.md line in its table of contents", /`apps\.md` writing an app, embedding one/.test(fresh));

// An old disk: prompt from the previous image (marker 2) plus a user's own note.
const old = await writePrompt("## This machine <!-- bayang-prompt 2 -->\n\nmy own note\n");
check("the driver wrote an older prompt to the disk", old.code === 0 && old.bytes === "54", JSON.stringify(old));
await boot();
const upgraded = await prompt("/home/user/.config/kelir/prompt.md");
const [up, upTail] = upgraded.split("---");
check("an older disk is upgraded to the new prompt", /bayang-prompt 4/.test(up) && /`apps\.md`/.test(up), upTail?.trim());
check("and the old prompt is kept as prompt.md.bak", /BAK/.test(upTail ?? "") && !/NOBAK/.test(upTail ?? ""));
const bak = await prompt("/home/user/.config/kelir/prompt.md.bak");
check("the backup is the old prompt, not the new one", /bayang-prompt 2/.test(bak) && /my own note/.test(bak));

// A customised prompt that already carries the marker: hands off.
const own = await writePrompt("## This machine <!-- bayang-prompt 4 -->\n\nhand-tuned by the agent\n");
check("the driver wrote a customised prompt to the disk", own.code === 0 && Number(own.bytes) > 40, JSON.stringify(own));
await boot();
const kept = await prompt("/home/user/.config/kelir/prompt.md");
const [keptText, keptTail] = kept.split("---");
check("a customised prompt with the current marker is left alone", /hand-tuned by the agent/.test(keptText) && !/`apps\.md`/.test(keptText));
check("and nothing new was written beside it", /NOBAK/.test(keptTail ?? ""), keptTail?.trim());

// The docs the prompt points at are in the image.
const docs = await page.evaluate(async () => {
	const r = await window.__kelir.kernel.exec("sh", ["-lc", "ls /usr/share/bayang/docs/; echo ---; wc -c < /usr/share/bayang/docs/apps.md"], {
		env: { HOME: "/home/user" },
	});
	return String(r.stdout ?? "");
});
check("apps.md is baked into /usr/share/bayang/docs/", /apps\.md/.test(docs.split("---")[0]), docs.split("---")[0]?.trim().replace(/\n/g, " "));
check("and it is not an empty stub", Number(docs.split("---")[1]) > 2000, docs.split("---")[1]?.trim());

await browser.close();
console.log(fails ? `\n${fails} check(s) failed` : "\nall prompt checks passed (real guest)");
process.exit(fails ? 1 : 0);
