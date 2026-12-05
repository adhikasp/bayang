// The Connect-OpenRouter flow, end to end, against a local mock (test/oauth-mock.mjs)
// that serves dist/ and validates the PKCE proof for real. No internet, no key.
//   node test/oauth.mjs            (CHROME_PATH, HEADED=1 to watch it)
import { chromium } from "playwright-core";
import crypto from "node:crypto";
import { startMock } from "./oauth-mock.mjs";

const EXE = process.env.CHROME_PATH || chromium.executablePath();
const headed = process.env.HEADED === "1";
const mock = await startMock();
const results = [];
const ok = (cond, name, extra = "") => {
	results.push({ ok: !!cond, name });
	console.log((cond ? "PASS " : "FAIL ") + name + (extra && !cond ? " — " + extra : ""));
};

const browser = await chromium.launch({ executablePath: EXE, headless: !headed, args: ["--no-sandbox"] });
const sha = (s) => crypto.createHash("sha256").update(s).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Endpoints are read once, at module evaluation: set them before the page's script runs.
function context() {
	return browser.newContext();
}
async function open(ctx, { boot = false } = {}) {
	const page = await ctx.newPage();
	page.on("pageerror", (e) => console.log("pageerror: " + e.message));
	await page.goto(mock.base + "/", { waitUntil: "domcontentloaded" });
	return page;
}
// A successful exchange ends with location.reload(), so a one-shot evaluate can
// land mid-navigation: read through waitForFunction, which re-runs after the load.
const savedSettings = async (page) => {
	for (let i = 0; i < 20; i++) {
		try {
			return await page.evaluate(() => JSON.parse(localStorage.getItem("bayang.settings") || "{}"));
		} catch (e) {
			if (!/Execution context was destroyed|navigat/i.test(e.message)) throw e;
			await page.waitForLoadState("domcontentloaded").catch(() => {});
		}
	}
	return {};
};
const waitForKey = (page) => page.waitForFunction(
	() => !!JSON.parse(localStorage.getItem("bayang.settings") || "{}").key,
	{ timeout: 60000 },
);
// Every URL the tab actually visited (a waitForURL on "/" would match the page
// before the click, since that is where it already is).
const trackUrls = (page) => {
	const seen = [];
	page.on("framenavigated", (f) => { if (f === page.mainFrame()) seen.push(f.url()); });
	return seen;
};
const hasCodeUrl = (seen) => seen.some((u) => /[?&]code=/.test(u));

// The page's endpoints are module constants; point them at the mock by seeding the
// global the module reads, then let the test drive a real navigation.
async function installEndpoints(ctx) {
	await ctx.addInitScript((base) => {
		globalThis.__bayangEndpoints = {
			auth: base + "/auth",
			exchange: base + "/api/v1/auth/keys",
			keyInfo: base + "/api/v1/key",
		};
	}, mock.base);
}

try {
	// ---- 1. happy path ---------------------------------------------------
	{
		const ctx = await context();
		await installEndpoints(ctx);
		const page = await open(ctx);
		const seen = trackUrls(page);
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		ok(await page.isVisible("#or-connect"), "first run offers Connect OpenRouter");
		ok(await page.isVisible("#set-key"), "the paste-a-key field is still there");

		await page.click("#or-connect");
		await waitForKey(page);

		const auth = mock.state.auths.at(-1) || {};
		ok(auth.code_challenge_method === "S256", "authorization used S256");
		ok(auth.key_label === "bayang", "key_label prefilled as bayang", JSON.stringify(auth.key_label));
		ok(auth.limit === "0.01", "limit prefilled to 0.01 (0 is 'invalid' and means uncapped)", JSON.stringify(auth.limit));
		ok(auth.expiration === "7-days", "expiration prefilled to 7-days", JSON.stringify(auth.expiration));
		ok(auth.callback_url === mock.base + "/", "callback is this page (no fragment, no query)", JSON.stringify(auth.callback_url));
		ok(/^[A-Za-z0-9_-]{43}$/.test(auth.code_challenge || ""), "challenge is base64url(SHA-256)");

		const ex = mock.state.exchanges.at(-1) || {};
		ok(typeof ex.code === "string" && ex.code.length > 0, "exchange sent the code");
		ok(ex.code_challenge_method === "S256", "exchange sent S256", JSON.stringify(ex.code_challenge_method));
		ok(typeof ex.code_verifier === "string" && ex.code_verifier.length >= 43, "exchange sent a verifier");
		ok(sha(ex.code_verifier || "") === auth.code_challenge, "H(verifier) equals the challenge that was sent");
		ok(!JSON.stringify(Object.keys(ex)).includes("codeVerifier"), "body uses snake_case field names");

		const stored = await savedSettings(page);
		ok(/^sk-or-v1-test-/.test(stored.key || ""), "the key was saved");
		ok(stored.provider === "openrouter", "provider switches to openrouter");
		ok(hasCodeUrl(seen), "the callback really carried a ?code= (the flow ran)");
		ok(!page.url().includes("code="), "the code is gone from the address bar");
		const hist = await page.evaluate(() => JSON.stringify(history.state) + location.href);
		ok(!/code=/.test(hist), "and from the tab's current entry");
		ok(mock.state.keys.some((h) => h === "Bearer " + stored.key), "/api/v1/key was checked with the new key");

		// Deliberately not waiting for the guest to boot: the OAuth flow has no
		// business depending on a 14 MB wasm VM, and this test avoids it so a
		// broken image cannot mask a broken sign-in. The dialog is opened with a
		// dispatched click because, while the guest is still booting, #boot covers
		// the header and Playwright would refuse to click through it.
		await page.waitForLoadState("domcontentloaded");
		await page.evaluate(() => document.getElementById("settings-btn").click());
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		await page.waitForFunction(() => /Key ready/.test(document.querySelector("#or-status")?.textContent || ""), { timeout: 30000 });
		const line = await page.textContent("#or-status");
		ok(/\$0\.01 of \$0\.01 left/.test(line), "settings reports the cap left", line);
		ok(/expires 2026-12-12/.test(line), "settings reports the expiry", line);
		ok(/free requests left today/.test(line), "settings reports the free-model quota", line);
		await ctx.close();
	}

	// ---- 2. the user says no ---------------------------------------------
	{
		mock.state.mode = "deny";
		const ctx = await context();
		await installEndpoints(ctx);
		const page = await open(ctx);
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		await page.click("#or-connect");
		await page.waitForFunction(() => /declined|denied|error/.test(document.querySelector("#or-status")?.textContent || ""), { timeout: 60000 });
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		const err = await page.textContent("#or-status");
		ok(/access_denied/.test(err), "a declined authorization is reported", err);
		ok(!(await savedSettings(page)).key, "and no key is saved");
		ok(!page.url().includes("error="), "the error is not left in the URL");
		await ctx.close();
	}

	// ---- 3. a callback that is not ours ----------------------------------
	{
		mock.state.mode = "mismatch";
		const ctx = await context();
		await installEndpoints(ctx);
		const page = await open(ctx);
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		const before = mock.state.exchanges.length;
		await page.click("#or-connect");
		await page.waitForFunction(() => /does not belong/.test(document.querySelector("#or-status")?.textContent || ""), { timeout: 60000 });
		ok(mock.state.exchanges.length === before, "a foreign callback never reaches the exchange");
		ok(!(await savedSettings(page)).key, "and no key is saved");
		await ctx.close();
	}

	// ---- 4. the exchange is refused --------------------------------------
	{
		mock.state.mode = "approve";
		const ctx = await context();
		await installEndpoints(ctx);
		const page = await open(ctx);
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		const before = mock.state.exchanges.length;
		mock.state.denyExchange = { status: 403, message: "Invalid code or code_verifier" };
		await page.click("#or-connect");
		await page.waitForFunction(() => /Invalid code/.test(document.querySelector("#or-status")?.textContent || ""), { timeout: 60000 });
		ok(mock.state.exchanges.length === before + 1, "the page called the exchange");
		const err = await page.textContent("#or-status");
		ok(/Invalid code or code_verifier/.test(err), "a rejected exchange shows OpenRouter's reason", err);
		ok(/Start the connect again/.test(err), "and tells the person what to do");
		ok(!(await savedSettings(page)).key, "no key is saved on failure");
		await ctx.close();
	}

	// ---- 5. headless: the code is pasted ---------------------------------
	{
		mock.state.mode = "hold";
		const ctx = await context();
		await installEndpoints(ctx);
		const page = await open(ctx);
		await page.waitForSelector("dialog#settings[open]", { timeout: 20000 });
		await page.click("#or-headless");
		await page.waitForSelector("#or-paste-row:not(.hidden)", { timeout: 20000 });
		const code = [...mock.state.codes.keys()].at(-1);
		ok(!!code, "the mock showed a code (no callback_url was sent)");
		ok(!(mock.state.auths.at(-1) || {}).callback_url, "headless mode omits callback_url");
		await page.fill("#or-paste", code);
		await page.evaluate(() => document.querySelector("#or-paste-go").click());
		await waitForKey(page);
		ok(/^sk-or-v1-test-/.test((await savedSettings(page)).key || ""), "a pasted code is exchanged for a key");
		await ctx.close();
	}
} finally {
	await browser.close();
	await mock.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
