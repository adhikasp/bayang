// PWA + files: manifest and install metadata, the service worker (with the
// share target), storage/persist, home export/import, drops into the guest, and
// the view-transition helper.
//   APP_URL=http://127.0.0.1:8791/ node test/e2e-pwa.mjs
// (key from OPENROUTER_API_KEY or ./.env, never printed; no agent turn is run)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { clickDest } from "./nav-helpers.mjs";

const URL = process.env.APP_URL || "http://127.0.0.1:8791/";
// window.__kelir* (the test handles) ship only when ?debug is on.
const debugUrl = (u) => (u.includes("?") ? u + "&debug" : u + "?debug");

const EXE = process.env.CHROME_PATH || chromium.executablePath();
let key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
	try {
		key = /^OPENROUTER_API_KEY=(.*)$/m.exec(fs.readFileSync(".env", "utf8"))?.[1]?.replace(/^"|"$/g, "") || "";
	} catch {}
}
if (!key) throw new Error("no OPENROUTER_API_KEY");

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
await ctx.addInitScript((k) => {
	if (!localStorage.getItem("bayang.settings")) {
		localStorage.setItem("bayang.settings", JSON.stringify({ key: k }));
		localStorage.setItem(
			"bayang.machines",
			JSON.stringify([
				{ id: "default", name: "Default", memMiB: 1024, cpus: 1, provider: "openrouter", model: "", net: "fetch", wisp: "", createdAt: 1, lastUsed: 1 },
			]),
		);
		localStorage.setItem("bayang.activeMachine", "default");
	}
}, key);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("pageerror: " + e.message));
let fails = 0;
const check = (name, ok, info = "") => {
	console.log(ok ? "PASS" : "FAIL", name, info);
	if (!ok) fails++;
};

async function waitUntil(p, fn, label = "", timeout = 240000) {
	const t0 = Date.now();
	for (;;) {
		try {
			if (await p.evaluate(fn)) return;
		} catch {}
		if (Date.now() - t0 > timeout) throw new Error("timeout waiting for " + label);
		await p.waitForTimeout(700);
	}
}
const guest = (p, cmd) =>
	p.evaluate(async (c) => {
		const r = await window.__kelir.kernel.exec("sh", ["-lc", c], { timeout: 60000, env: { HOME: "/home/user" } });
		return ((r.stdout || "") + (r.stderr ? "\n" + r.stderr : "")).trim();
	}, cmd);

await page.goto(debugUrl(URL), { waitUntil: "domcontentloaded" });
await waitUntil(page, () => document.querySelector("#status")?.className === "ok" && !!window.__kelir, "boot", 240000);
check("booted", true);

// 1. Manifest: installable metadata, icons that exist, the Android share target.
const manifest = await page.evaluate(async () => {
	const res = await fetch("./manifest.json");
	return { status: res.status, type: res.headers.get("content-type"), body: await res.json() };
});
check("manifest is linked and served", manifest.status === 200 && /json/.test(manifest.type || ""), `${manifest.status} ${manifest.type}`);
check("standalone, scoped, named", manifest.body.display === "standalone" && manifest.body.scope === "./" && !!manifest.body.name);
check(
	"share_target posts multipart into ./share",
	manifest.body.share_target?.method === "POST" &&
		manifest.body.share_target?.enctype === "multipart/form-data" &&
		manifest.body.share_target?.action === "./share" &&
		Array.isArray(manifest.body.share_target?.params?.files),
);
const icons = await page.evaluate(async (icons) => {
	const out = [];
	for (const i of icons) {
		const r = await fetch(i.src);
		out.push({ src: i.src, ok: r.ok, size: (await r.blob()).size, type: r.headers.get("content-type") });
	}
	return out;
}, manifest.body.icons);
check(
	"all icons load",
	icons.every((i) => i.ok && i.size > 500),
	icons.map((i) => `${i.src}:${i.size}`).join(" "),
);
check(
	"has 192 and 512 any + a maskable",
	manifest.body.icons.some((i) => i.sizes === "192x192") &&
		manifest.body.icons.some((i) => i.sizes === "512x512" && i.purpose === "any") &&
		manifest.body.icons.some((i) => i.purpose === "maskable"),
);

// 2. Service worker: active, controlling, and adding COOP/COEP on this host
// (python -m http.server sends neither).
const sw = await page.evaluate(async () => {
	const r = await navigator.serviceWorker.ready;
	return { scope: r.scope, active: !!r.active, controller: navigator.serviceWorker.controller?.scriptURL || "" };
});
check("service worker active and controlling", sw.active && sw.controller.endsWith("/sw.js"), JSON.stringify(sw));
check("page is cross-origin isolated through the worker", await page.evaluate(() => window.crossOriginIsolated === true));
const coi = await page.evaluate(async () => {
	const r = await fetch("./index.html", { cache: "no-store" });
	return { coop: r.headers.get("cross-origin-opener-policy"), coep: r.headers.get("cross-origin-embedder-policy") };
});
check("same-origin responses carry COOP/COEP", coi.coop === "same-origin" && coi.coep === "require-corp", JSON.stringify(coi));

// 3. Files into the guest (the primitive behind paste, drop and share).
const up = await page.evaluate(async () => {
	const p = await window.__kelirPwa.putGuestFile("hello.txt", new TextEncoder().encode("hello guest"));
	return p;
});
check("putGuestFile writes bytes into /home/user/uploads", (await guest(page, `cat ${up}`)) === "hello guest", up);
check("names get a suffix so two pastes do not collide", /hello-[0-9a-f]{4}\.txt$/.test(up), up);

// 4. The real share path: a multipart POST to /share is taken by sw.js, stored
// in IndexedDB, answered with a redirect, and becomes a message after boot.
const shared = await page.evaluate(async () => {
	const fd = new FormData();
	fd.set("title", "A page from Android");
	fd.set("text", "share this into bayang");
	fd.set("url", "https://example.com/x");
	fd.append("files", new File([new TextEncoder().encode("shared bytes")], "shared.txt", { type: "text/plain" }));
	const res = await fetch("./share", { method: "POST", body: fd });
	const u = new URL(res.url);
	// The worker's redirect carries only ?share=…; keep ?debug so this tab still
	// has the test handles after the import reload below (the app itself keeps
	// every other param when it consumes the share).
	u.searchParams.set("debug", "");
	history.replaceState(null, "", u.pathname + u.search);
	return { ok: res.ok, status: res.status, url: res.url };
});
check("POST /share is handled by the worker and redirects with an id", shared.ok && /[?&]share=[^&]+/.test(shared.url), JSON.stringify(shared));
await page.evaluate(() => window.__kelirPwa.consumeShareDraft());
await waitUntil(page, () => document.querySelector("#prompt").value.includes("share this into bayang"), "share draft in composer", 15000);
const draft = await page.evaluate(() => ({ text: document.querySelector("#prompt").value, search: location.search }));
check("share text and url land in the composer", draft.text.includes("A page from Android") && draft.text.includes("https://example.com/x"), draft.text);
check("shared file is attached by guest path", /\[attached: \/home\/user\/uploads\/shared-[0-9a-f]{4}\.txt\]/.test(draft.text));
check("?share is cleared after taking it", !/[?&]share=/.test(draft.search), draft.search);
check("shared file contents are in the guest", (await guest(page, "cat /home/user/uploads/shared-*.txt")) === "shared bytes");

// 5. A drop on the composer files the bytes and mentions the path.
await page.evaluate(() => {
	document.querySelector("#prompt").value = "";
});
await page.evaluate(() => {
	const dt = new DataTransfer();
	dt.items.add(new File([new TextEncoder().encode("dropped here")], "drop.txt", { type: "text/plain" }));
	document.querySelector(".box").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
});
await waitUntil(page, () => document.querySelector("#prompt").value.includes("drop-"), "drop attached", 20000);
check(
	"a dropped file is written and referenced",
	(await guest(page, "cat /home/user/uploads/drop-*.txt")) === "dropped here",
	await page.evaluate(() => document.querySelector("#prompt").value),
);

// 6. Storage panel: usage is real, persist state is honest.
await clickDest(page, "settings-btn");
await page.locator('#set-nav [data-tab="machine"]').click();
await page.waitForSelector("#panel-machine:not(.hidden)");
await waitUntil(page, () => / of .* used$/.test(document.querySelector("#storage-line")?.textContent || ""), "storage estimate", 15000);
const storage = await page.evaluate(async () => ({
	line: document.querySelector("#storage-line").textContent,
	persisted: await navigator.storage.persisted(),
	buttonHidden: document.querySelector("#storage-persist").classList.contains("hidden"),
}));
check("storage line shows usage of a quota", / of .* used$/.test(storage.line), storage.line);
check("persist button agrees with navigator.storage.persisted()", storage.buttonHidden === storage.persisted, JSON.stringify(storage));

// 7. Export home: a real gzipped tar of /home/user, with a marker we wrote.
await guest(page, "echo EXPORT-MARKER > ~/export-marker.txt");
await page.evaluate(async () => {
	try {
		await window.__kelir.kernel.sync({ timeout: 15000 });
	} catch {}
});
const [download] = await Promise.all([page.waitForEvent("download", { timeout: 180000 }), page.click("#home-export")]);
const out = path.join(os.tmpdir(), "bayang-home-test.tar.gz");
await download.saveAs(out);
const head = fs.readFileSync(out).subarray(0, 2);
check("export downloads a gzip file", head[0] === 0x1f && head[1] === 0x8b, download.suggestedFilename());
const listing = execFileSync("tar", ["tzf", out], { encoding: "utf8" });
check(
	"export contains the guest's home",
	/\.\/export-marker\.txt/.test(listing) && /\.\/\.config\/kelir\/prompt\.md/.test(listing),
	`${(fs.statSync(out).size / 1024).toFixed(1)} KB`,
);
check(
	"export is named for the machine and day",
	/^bayang-default-home-\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(download.suggestedFilename()),
	download.suggestedFilename(),
);

// 7b. Import that archive back: delete the marker, import, and it returns.
await guest(page, "rm -f /home/user/export-marker.txt");
await page.evaluate(async () => {
	try {
		await window.__kelir.kernel.sync({ timeout: 15000 });
	} catch {}
});
check("marker is gone before the import", (await guest(page, "test -f /home/user/export-marker.txt && echo yes || echo no")) === "no");
page.on("dialog", (d) => d.accept());
const origin0 = await page.evaluate(() => performance.timeOrigin);
await page.setInputFiles("#home-import-file", {
	name: "home.tar.gz",
	mimeType: "application/gzip",
	buffer: fs.readFileSync(out),
});
// The import reloads the page when it is done: wait for the new document, not
// for the old one to still look ready.
await page.waitForFunction((t) => performance.timeOrigin > t, origin0, { timeout: 300000 });
await waitUntil(page, () => document.querySelector("#status")?.className === "ok" && !!window.__kelir, "reload after import", 240000);
check("import restores the marker", (await guest(page, "cat /home/user/export-marker.txt")) === "EXPORT-MARKER");
await clickDest(page, "settings-btn");
await page.locator('#set-nav [data-tab="machine"]').click();
await page.waitForSelector("#panel-machine:not(.hidden)");
await page.click("#set-cancel");

// 8. View transitions run the callback and count.
const vt = await page.evaluate(async () => {
	const before = window.__kelirPwa.state().transitions;
	let ran = false;
	await window.__kelirPwa.transitioned(() => {
		ran = true;
		document.body.dataset.vt = "1";
	});
	return { before, after: window.__kelirPwa.state().transitions, ran, painted: document.body.dataset.vt === "1", api: !!document.startViewTransition };
});
check("view transition runs its callback", vt.ran && vt.painted, JSON.stringify(vt));
check("view transition is counted where the API exists", vt.api ? vt.after === vt.before + 1 : vt.after === vt.before, JSON.stringify(vt));

// 9. The wake lock API exists and a request settles (headless may refuse it).
const wake = await page.evaluate(async () => {
	if (!navigator.wakeLock) return { api: false };
	try {
		const l = await navigator.wakeLock.request("screen");
		await l.release();
		return { api: true, ok: true };
	} catch (e) {
		return { api: true, ok: false, err: String(e && e.name) };
	}
});
check("screen wake lock is available", wake.api && wake.ok, JSON.stringify(wake));

fs.rmSync(out, { force: true });
if (errs.length) {
	console.log("ERRORS\n" + errs.slice(0, 8).join("\n"));
	fails++;
}
await browser.close();
process.exit(fails ? 1 : 0);
