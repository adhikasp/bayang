import { newSeededContext } from "./seed.mjs";
import { chromium, devices } from "playwright-core";
const EXE = process.env.CHROME_PATH || chromium.executablePath();
const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await newSeededContext(browser, { ...devices["iPhone 13"] });
const page = await ctx.newPage();
await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => document.querySelector("#status")?.className === "ok", { timeout: 240000 });

const prompt = `Do this in three steps, with a short sentence of text before and after each tool call:
1. run \`uname -sr\`
2. run \`nproc\`
3. Then finish with a markdown answer that has a heading "## Result", a bullet list of the two values, one **bold** word, inline code, a fenced bash block showing uname, a table with 2 columns and a link to https://example.com.`;

await page.fill("#prompt", prompt);
await page.click("#send");
await page.waitForFunction(() => !window.__kelir.busy, null, { timeout: 420000 });
await page.waitForTimeout(500);

const m = await page.evaluate(() => {
	const flow = document.querySelectorAll(".flow");
	const last = flow[flow.length - 1];
	const kids = [...last.children].map((e) => ({
		kind: e.classList.contains("call") ? "call" : e.classList.contains("msg") ? "msg" : e.className,
		title: e.querySelector?.(".title")?.textContent || null,
		state: e.querySelector?.(".state")?.textContent || null,
		open: e.classList.contains("open"),
		outVisible: e.querySelector?.(".out") ? getComputedStyle(e.querySelector(".out")).display : null,
		hasPre: !!e.querySelector?.("pre"),
	}));
	const body = last.querySelector(".msg.agent:last-of-type .body") || last.querySelector(".msg.agent .body");
	return {
		kinds: kids,
		md: {
			h2: !!last.querySelector("h2"),
			ul: last.querySelectorAll("ul li").length,
			ol: last.querySelectorAll("ol li").length,
			strong: !!last.querySelector("strong"),
			code: !!last.querySelector("code"),
			pre: last.querySelectorAll(".code pre").length,
			table: !!last.querySelector("table"),
			link: !!last.querySelector('a[href^="https://example.com"]'),
			copyBtn: last.querySelectorAll(".code-head .copy").length,
		},
		scrollW: document.documentElement.scrollWidth,
		vw: innerWidth,
	};
});
console.log(JSON.stringify(m, null, 1));
await page.screenshot({ path: "/tmp/m-order.png", fullPage: false });

// expand a call by tapping its header and screenshot
const firstCall = page.locator(".flow .call").first();
await firstCall.locator(".head").click();
await page.waitForTimeout(300);
await page.screenshot({ path: "/tmp/m-open.png" });
const opened = await page.evaluate(() => {
	const c = document.querySelector(".flow .call");
	const o = c.querySelector(".out");
	return {
		open: c.classList.contains("open"),
		display: getComputedStyle(o).display,
		cmd: c.querySelector("pre.cmd")?.textContent?.slice(0, 60),
		out: c.querySelector("pre.output")?.textContent?.slice(0, 60),
	};
});
console.log("OPENED", JSON.stringify(opened));
await browser.close();
