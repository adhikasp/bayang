// Screenshots of a chat with two live embedded apps, desktop and phone, dark and
// light — the design review pass for #embed-apps. The guest is stubbed
// (test/apps-mock.mjs), so no key and no turn.
//   APP_URL=http://127.0.0.1:8793/ node test/apps-embed-shots.mjs   (OUT=dir)
import fs from "node:fs";
import { chromium, devices } from "playwright-core";
import { installAppsStub } from "./apps-mock.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8793/";
const OUT = process.env.OUT || "/tmp/embed-shots";
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");
fs.mkdirSync(OUT, { recursive: true });

// A small, real-looking app: a bordered counter and a command it ran.
const SYSTEM_INFO = `<!doctype html>
<title>System info</title>
<style>
  .app-embed-demo { font: 13px/1.5 system-ui, sans-serif; padding: 10px 12px; }
  .app-embed-demo dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 0; }
  .app-embed-demo dt { color: #6b7280; }
  .app-embed-demo dd { margin: 0; font-weight: 600; }
</style>
<div class="app-embed-demo">
  <dl><dt>arch</dt><dd id="arch">…</dd><dt>disk</dt><dd id="disk">…</dd><dt>home</dt><dd id="home">…</dd></dl>
</div>
<script type="module">
  const arch = await bayang.run("uname -m");
  const disk = await bayang.run("df -h /home/user");
  document.getElementById("arch").textContent = arch.stdout.trim();
  // Last non-empty row: real df prints a header first, the stub does not.
  const row = disk.stdout.split("\\n").filter(Boolean).pop().split(/\\s+/);
  document.getElementById("disk").textContent = row[2] + " used";
  document.getElementById("home").textContent = bayang.dir;
</script>`;

const NOTES = `<!doctype html>
<title>Quick notes</title>
<style>
  .app-notes { font: 13px/1.5 system-ui, sans-serif; padding: 10px 12px; }
  .app-notes textarea { width: 100%; min-height: 62px; font: inherit; padding: 6px; border-radius: 8px; border: 1px solid #cbd5e1; }
  .app-notes p { margin: 6px 0 0; color: #6b7280; }
</style>
<div class="app-notes">
  <textarea id="n" placeholder="Scratch space for this chat…"></textarea>
  <p id="st">saved to ~/notes.txt</p>
</div>
<script type="module">
  const t = document.getElementById("n"), st = document.getElementById("st");
  t.addEventListener("input", () => { st.textContent = "saving…"; });
  t.addEventListener("change", async () => {
    await bayang.write("notes.txt", t.value);
    st.textContent = "saved to ~/notes.txt (" + bayang.dir + ")";
  });
  bayang.onCleanup(() => { st.textContent = "closed"; });
</script>`;

const APPS = {
	"/home/user/apps/system-info/index.html": SYSTEM_INFO,
	"/home/user/apps/system-info/manifest.json": JSON.stringify({ name: "System info", description: "What this machine is" }),
	"/home/user/apps/notes/index.html": NOTES,
	"/home/user/apps/notes/manifest.json": JSON.stringify({ name: "Quick notes" }),
};

const REPLY = `Here is the machine, live, and a scratch pad beside it:

![](app:system-info)

\`\`\`app notes
\`\`\`

Write in the pad and it lands in \`~/notes.txt\`.`;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true, args: ["--no-sandbox"] });
for (const [name, opts] of [
	["desktop", { viewport: { width: 1280, height: 900 } }],
	["mobile", devices["iPhone 13"]],
]) {
	for (const scheme of ["dark", "light"]) {
		const ctx = await browser.newContext({ ...opts, colorScheme: scheme });
		await ctx.addInitScript(() => {
			if (!localStorage.getItem("bayang.settings")) localStorage.setItem("bayang.settings", JSON.stringify({ key: "sk-test-dummy", provider: "openrouter" }));
			if (!localStorage.getItem("bayang.machines")) {
				localStorage.setItem(
					"bayang.machines",
					JSON.stringify([
						{ id: "default", name: "Default", memMiB: 2048, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
					]),
				);
			}
			localStorage.setItem("bayang.sidebar", "open");
		});
		await ctx.addInitScript(installAppsStub, APPS);
		const page = await ctx.newPage();
		await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => window.__kelir && ["ok", "err"].includes(document.querySelector("#status")?.className), { timeout: 240000 });
		await page.evaluate(() => window.__appsStub(window.__kelir.kernel));
		await page.evaluate(() => window.__kelirUi.addMessage("user", "show me this machine and give me somewhere to jot notes"));
		await page.evaluate((text) => window.__kelirUi.addMessage("agent", text), REPLY);
		await page.waitForFunction(() => document.querySelectorAll("#log .md-app-frame").length === 2, { timeout: 30000 });
		await page.waitForTimeout(600);
		await page.screenshot({ path: `${OUT}/${name}-${scheme}.png` });
		// the frame alone, the way a design review wants to see it
		await page
			.locator("#log .md-app-frame")
			.first()
			.screenshot({ path: `${OUT}/${name}-${scheme}-frame.png` });
		await ctx.close();
	}
}
await browser.close();
console.log(`shots in ${OUT}`);
