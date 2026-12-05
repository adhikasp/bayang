// unkernel-kelir: a browser Linux box that runs kelir (Adhika's agent harness)
// entirely in the page. This server only serves static files, hands the page
// its config (the OpenRouter key + free model list), and runs the Wisp proxy
// that gives the guest its TCP. Nothing of the agent runs here.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { server as wisp } from "@mercuryworkshop/wisp-js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8791);
const HOST = process.env.HOST || "127.0.0.1";

// ---- credentials (server side only; the guest never holds the key) -------
function readEnvFile(file) {
	const out = {};
	try {
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
			if (!m) continue;
			let v = m[2];
			if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
			out[m[1]] = v;
		}
	} catch {}
	return out;
}
const ENVFILE = process.env.ENVFILE || path.join(ROOT, ".env");
const ENV = { ...readEnvFile(ENVFILE), ...process.env };
const OPENROUTER_KEY = ENV.OPENROUTER_API_KEY || "";
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || "stealth/tinsel-alpha";

// ---- free model list from OpenRouter, cached ----------------------------
let modelsCache = { at: 0, list: [] };
async function freeModels() {
	if (Date.now() - modelsCache.at < 3600_000 && modelsCache.list.length) return modelsCache.list;
	const res = await fetch("https://openrouter.ai/api/v1/models", {
		headers: {
			Authorization: `Bearer ${OPENROUTER_KEY}`,
			"User-Agent": "unkernel-kelir/1.0",
		},
	});
	const body = await res.json();
	const list = (body.data || [])
		.filter((m) => m.pricing?.prompt === "0" && m.pricing?.completion === "0")
		.filter((m) => (m.supported_parameters || []).includes("tools"))
		.filter((m) => !/lyria|clip|tts|whisper|audio/i.test(m.id))
		.map((m) => ({
			id: m.id,
			name: m.name || m.id,
			context: m.context_length || null,
		}))
		.sort((a, b) => (a.id === DEFAULT_MODEL ? -1 : b.id === DEFAULT_MODEL ? 1 : a.id.localeCompare(b.id)));
	modelsCache = { at: Date.now(), list };
	return list;
}

// ---- static files -------------------------------------------------------
const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".wasm": "application/wasm",
	".map": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".md": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".sh": "text/plain; charset=utf-8",
};
const SDK_DIR = path.join(ROOT, "node_modules/unkernel/dist");
const ASSET_DIR = path.join(ROOT, "public/assets");
const PUB = path.join(ROOT, "public");

function resolveStatic(urlPath) {
	if (urlPath.startsWith("/sdk/")) return path.join(SDK_DIR, urlPath.slice(5));
	if (urlPath.startsWith("/assets/")) return path.join(ASSET_DIR, urlPath.slice(8));
	return path.join(PUB, urlPath === "/" ? "index.html" : urlPath);
}

function sendFile(req, res, file) {
	let st;
	try {
		st = fs.statSync(file);
	} catch {
		return notFound(res);
	}
	if (!st.isFile()) return notFound(res);
	if (path.basename(file) === "kelir" || file.endsWith(".erofs") || file.endsWith(".wasm")) {
		res.setHeader("Cache-Control", "public, max-age=3600");
	} else {
		res.setHeader("Cache-Control", "no-cache");
	}
	res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
	res.setHeader("Accept-Ranges", "bytes");
	const range = req.headers.range;
	if (range) {
		const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
		if (m) {
			let start = m[1] === "" ? null : Number(m[1]);
			let end = m[2] === "" ? null : Number(m[2]);
			if (start === null && end !== null) {
				start = Math.max(0, st.size - end);
				end = st.size - 1;
			} else {
				start = start ?? 0;
				end = end === null ? st.size - 1 : Math.min(end, st.size - 1);
			}
			if (start > end || start >= st.size) {
				res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
				return res.end();
			}
			res.writeHead(206, {
				"Content-Range": `bytes ${start}-${end}/${st.size}`,
				"Content-Length": end - start + 1,
			});
			if (req.method === "HEAD") return res.end();
			return fs.createReadStream(file, { start, end }).pipe(res);
		}
	}
	res.setHeader("Content-Length", st.size);
	if (req.method === "HEAD") return res.end();
	fs.createReadStream(file).pipe(res);
}

function notFound(res) {
	res.writeHead(404, { "Content-Type": "text/plain" });
	res.end("not found\n");
}

function json(res, obj, status = 200) {
	const body = JSON.stringify(obj);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		"Content-Length": Buffer.byteLength(body),
	});
	res.end(body);
}

// ---- server -------------------------------------------------------------
const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
	// Cross-origin isolation: shared memory, threads and OPFS want it.
	res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
	res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	res.setHeader("X-Content-Type-Options", "nosniff");

	if (url.pathname === "/api/config") {
		if (!OPENROUTER_KEY) return json(res, { error: "OPENROUTER_API_KEY missing on the server" }, 500);
		let models = [];
		let modelError = null;
		try {
			models = await freeModels();
		} catch (e) {
			modelError = String(e && e.message ? e.message : e);
		}
		return json(res, {
			key: OPENROUTER_KEY,
			defaultModel: DEFAULT_MODEL,
			models,
			modelError,
		});
	}
	if (url.pathname === "/api/health") return json(res, { ok: true, models: modelsCache.list.length });

	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { Allow: "GET, HEAD" });
		return res.end();
	}
	if (url.pathname === "/wisp" || url.pathname === "/wisp/") {
		res.writeHead(426, { "Content-Type": "text/plain" });
		return res.end("wisp is a websocket endpoint\n");
	}
	return sendFile(req, res, resolveStatic(decodeURIComponent(url.pathname)));
});

// Wisp: the guest's TCP goes out through here (raw sockets on this host).
server.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url, "http://localhost");
	if (url.pathname !== "/wisp/" && url.pathname !== "/wisp") {
		socket.destroy();
		return;
	}
	// Only the page's own origin may use this proxy: it is the guest's egress,
	// not a general-purpose SOCKS for the tailnet.
	const origin = req.headers.origin;
	if (origin) {
		let ok = false;
		try {
			ok = new URL(origin).host === req.headers.host;
		} catch {}
		if (!ok) {
			socket.destroy();
			return;
		}
	}
	try {
		wisp.routeRequest(req, socket, head);
	} catch (e) {
		console.error("wisp upgrade failed:", e);
		socket.destroy();
	}
});

server.listen(PORT, HOST, () => {
	console.log(`unkernel-kelir on http://${HOST}:${PORT} (key: ${OPENROUTER_KEY ? "present" : "MISSING"})`);
});
