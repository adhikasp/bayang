// The app's service worker, in two jobs:
//
// 1. Cross-origin isolation on hosts that cannot send the headers (python
//    -m http.server, GitHub Pages): same-origin responses get COOP/COEP, so
//    SharedArrayBuffer and worker kernels work there too. A host that already
//    sends them (gatotkaca's Caddy) is unaffected.
// 2. The Android share target: a POST to /share (manifest share_target) is
//    stored in IndexedDB and answered with a redirect into the app, which
//    turns it into a chat draft after boot.
//
// No caching: bayang is a single page with a 29 MB guest image; an offline
// shell would claim more than it delivers.
const SHARE_DB = "bayang-share";
const SHARE_STORE = "drafts";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

function shareDb() {
	return new Promise((resolve, reject) => {
		const r = indexedDB.open(SHARE_DB, 1);
		r.onupgradeneeded = () => {
			if (!r.result.objectStoreNames.contains(SHARE_STORE)) r.result.createObjectStore(SHARE_STORE, { keyPath: "id" });
		};
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
}

async function saveShare(request) {
	const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(36).slice(2);
	const form = await request.formData();
	const draft = {
		id,
		title: String(form.get("title") || ""),
		text: String(form.get("text") || ""),
		url: String(form.get("url") || ""),
		files: form.getAll("files").filter((f) => f && typeof f !== "string" && f.size > 0),
		ts: Date.now(),
	};
	const db = await shareDb();
	await new Promise((resolve, reject) => {
		const tx = db.transaction(SHARE_STORE, "readwrite");
		tx.objectStore(SHARE_STORE).put(draft);
		tx.oncomplete = resolve;
		tx.onerror = () => reject(tx.error);
	});
	db.close();
	return id;
}

async function handleShare(request) {
	try {
		const id = await saveShare(request);
		const to = new URL("./?share=" + encodeURIComponent(id), self.registration.scope);
		return Response.redirect(to.href, 303);
	} catch (err) {
		return new Response("Could not take the share: " + (err && err.message ? err.message : err), {
			status: 500,
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	}
}

self.addEventListener("fetch", (event) => {
	const r = event.request;
	const url = new URL(r.url);
	if (url.origin !== self.location.origin) return;
	if (r.method === "POST" && url.pathname.replace(/\/+$/, "").endsWith("/share")) {
		event.respondWith(handleShare(r));
		return;
	}
	if (r.method !== "GET") return;
	if (r.cache === "only-if-cached" && r.mode !== "same-origin") return;
	event.respondWith(
		fetch(r).then((res) => {
			if (!res.status || res.type === "opaque") return res;
			const h = new Headers(res.headers);
			h.set("Cross-Origin-Embedder-Policy", "require-corp");
			h.set("Cross-Origin-Opener-Policy", "same-origin");
			h.set("Cross-Origin-Resource-Policy", "same-origin");
			return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
		}),
	);
});

// A finished turn's notification: bring the app back, or open it.
self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = new URL("./", self.registration.scope).href;
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
			for (const c of list) {
				if (c.url.startsWith(self.registration.scope)) return c.focus();
			}
			return self.clients.openWindow ? self.clients.openWindow(target) : undefined;
		}),
	);
});
