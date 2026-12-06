// A reply is untrusted: it comes from a model that reads the guest's files, and
// it lands in innerHTML on the origin whose localStorage holds the visitor's
// OpenRouter key. This is the regression test for the 2026-12-06 stored-XSS
// (prose went to innerHTML unescaped), and it needs no key and no turn.
//   APP_URL=http://127.0.0.1:8791/ node test/xss.mjs
import { chromium } from "playwright-core";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const EXE = process.env.CHROME_PATH || chromium.executablePath();
const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const page = await (await browser.newContext()).newPage();
let pwned = false;
await page.exposeFunction("__pwned", () => {
	pwned = true;
});
await page.addInitScript(() => {
	// Any path that reaches an event handler or a javascript: URL lands here.
	window.__xss = [];
	document.addEventListener("securitypolicyviolation", (e) => window.__xss.push("csp:" + e.violatedDirective));
});
const errs = [];
page.on("pageerror", (e) => errs.push(String(e.message)));
page.on("console", (m) => {
	if (m.type() === "error") errs.push(m.text().slice(0, 160));
});

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__kelirUi, { timeout: 60000 });

const payloads = [
	'<img src=x onerror="__pwned()">',
	"<script>__pwned()</script>",
	'<svg onload="__pwned()"></svg>',
	'<iframe src="javascript:__pwned()"></iframe>',
	"[a](javascript:__pwned())",
	'<a href="javascript:__pwned()">x</a>',
	'<div style="background:url(javascript:__pwned())">s</div>',
	"<math><mtext><table><mglyph><style><img src=x onerror=__pwned()>",
	'```html\n<img src=x onerror="__pwned()">\n```',
	"**bold** <img src=x onerror=__pwned()>",
	// Markdown images now render, so the URL policy around them is attack
	// surface too: no handler may ride the alt/title, and no scheme but
	// http(s)/data:image/guest-path may reach an <img src>.
	"![x](javascript:__pwned())",
	'![x" onerror="__pwned()](https://example.com/x.png)',
	"![x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
	"![x](file:///etc/passwd.png)",
];
for (const p of payloads) {
	await page.evaluate((text) => window.__kelirUi.addMessage("agent", text), p);
}
await page.waitForTimeout(1500);

const result = await page.evaluate(() => {
	const log = document.querySelector("#log");
	return {
		imgs: log.querySelectorAll("img").length,
		// The one legitimate hotlinked markdown image renders inside a
		// renderer-made figure; every other <img> (raw HTML payloads above)
		// must stay stripped to alt text.
		imgsInFigures: [...log.querySelectorAll("img")].filter((i) => i.closest("figure.md-img")).length,
		imgsOutsideFigures: [...log.querySelectorAll("img")].filter((i) => !i.closest("figure.md-img")).length,
		scripts: log.querySelectorAll("script").length,
		svgs: log.querySelectorAll("svg:not([aria-hidden])").length,
		iframes: log.querySelectorAll("iframe").length,
		badHrefs: [...log.querySelectorAll("a")].filter((a) => /^javascript:/i.test(a.getAttribute("href") || "")).length,
		badImgs: [...log.querySelectorAll("img")].filter((i) =>
			/^(javascript|vbscript|data:text)/i.test((i.getAttribute("src") || "").trim()) && !i.closest("figure.md-img"),
		).length,
		inlineHandlers: [...log.querySelectorAll("*")].filter((el) => [...el.attributes].some((a) => /^on/i.test(a.name))).length,
		text: log.innerText.slice(0, 400),
	};
});
console.log("DOM", JSON.stringify(result, null, 1));
if (pwned) console.log("FAIL: an event handler executed");
if (errs.length) console.log("ERRORS\n" + errs.slice(0, 6).join("\n"));
const ok =
	!("imgs" in result) === false &&
	result.imgsOutsideFigures === 0 &&
	result.imgsInFigures === 1 &&
	result.scripts === 0 &&
	result.iframes === 0 &&
	result.badHrefs === 0 &&
	result.badImgs === 0 &&
	result.inlineHandlers === 0 &&
	!pwned;
// The code block's literal text must still be visible to the reader.
const keepsText = result.text.includes("onerror");
console.log(ok && keepsText ? "PASS" : "FAIL");
await browser.close();
process.exit(ok && keepsText ? 0 : 1);
