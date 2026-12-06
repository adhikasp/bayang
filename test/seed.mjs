// Seeds the browser-side settings (key + network) so the UI tests skip the dialog.
// The key comes from OPENROUTER_API_KEY or ./.env and is never printed.
import fs from "node:fs";

export function testKey() {
	if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
	try {
		return /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {
		return "";
	}
}

export async function newSeededContext(browser, opts = {}) {
	const ctx = await browser.newContext(opts);
	await ctx.addInitScript(
		([key, net, wisp]) => {
			if (!localStorage.getItem("bayang.settings")) {
				localStorage.setItem("bayang.settings", JSON.stringify({ key, net, wisp, model: "stealth/tinsel-alpha" }));
			}
		},
		[testKey(), process.env.NET || "fetch", process.env.WISP || ""],
	);
	return ctx;
}
