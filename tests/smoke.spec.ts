// The page must boot, isolate itself and render a transcript with no key, no
// model turn and no network beyond its own origin. This is what CI can prove
// on every commit; the keyed turn tests live in test/ and run by hand.
import { expect, test } from "@playwright/test";

const BOOT_TIMEOUT = 120_000;

test("asks for a key instead of booting a guest with none", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(String(e.message)));

	await page.goto("/?debug");
	await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className ?? ""), { timeout: BOOT_TIMEOUT });

	const state = await page.evaluate(() => ({
		// Narrow viewports show the short label ("setup"); the full text is the title.
		status: document.querySelector("#status")?.title,
		isolated: window.crossOriginIsolated,
		boot: document.querySelector("#bootlog")?.textContent ?? "",
	}));
	// With no key the page must stop at the settings dialog: booting a 28 MB guest
	// and a kernel that can never reach a provider is the wrong default.
	expect(state.status).toBe("choose a model");
	expect(state.boot).not.toContain("Agent ready");
	expect(errors).toEqual([]);
	// First open is the one-button welcome; the settings form hides behind "More options".
	await expect(page.locator("#welcome")).toBeVisible();
	await expect(page.locator("#wel-start")).toBeVisible();
	await expect(page.locator("#settings")).toBeHidden();
	await page.locator("#wel-more").click();
	await expect(page.locator("#settings")).toBeVisible();
	await expect(page.locator("#welcome")).toBeHidden();
});

test("keeps the shell usable and unoverflowed on a phone", async ({ page }) => {
	await page.goto("/?debug");
	await page.waitForFunction(() => ["ok", "err"].includes(document.querySelector("#status")?.className ?? ""), { timeout: BOOT_TIMEOUT });
	const m = await page.evaluate(() => ({
		scrollW: document.documentElement.scrollWidth,
		vw: window.innerWidth,
		composer: !!document.querySelector("#prompt"),
	}));
	expect(m.composer).toBe(true);
	expect(m.scrollW).toBeLessThanOrEqual(m.vw + 1);
});

test("renders a transcript without letting model markup execute", async ({ page }) => {
	await page.goto("/?debug");
	await page.waitForFunction(() => !!window.__kelirUi, { timeout: BOOT_TIMEOUT });
	await page.evaluate(() => {
		window.__kelirUi.addMessage("user", "hello");
		window.__kelirUi.addMessage("agent", 'Result: **aarch64** <img src=x onerror="window.__xss=1">');
		window.__kelirUi.addCall({ name: "bash", input: { command: "uname -m" } });
	});
	expect(await page.locator("#log .msg.agent strong").first().textContent()).toBe("aarch64");
	expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
	expect(await page.locator("#log img").count()).toBe(0);
});

test("installs a service worker that isolates a dumb host", async ({ page }) => {
	await page.goto("/?debug");
	// Registration is async and the SW needs to activate before it controls the
	// page; poll rather than sampling once (a single call was flaky).
	const reg = await page
		.waitForFunction(
			async () => {
				const r = await navigator.serviceWorker.getRegistration();
				return !!r?.active;
			},
			null,
			{ timeout: 30_000 },
		)
		.then(() => true)
		.catch(() => false);
	expect(reg).toBe(true);
});
