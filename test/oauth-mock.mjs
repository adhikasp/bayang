// A stand-in for openrouter.ai, served from the same origin as dist/ so the whole
// PKCE round trip runs without the internet (and without CORS noise).
//
// It is not a mock of the page: it validates the PKCE proof for real (it hashes the
// code_verifier the page sends and compares it with the code_challenge it was given),
// so a regression in the page's challenge generation, form encoding, state handling
// or exchange body fails the test instead of passing silently.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha = (s) => b64url(crypto.createHash("sha256").update(s).digest());

const TYPES = {
	".html": "text/html; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".wasm": "application/wasm",
	".json": "application/json",
	".erofs": "application/octet-stream",
	".svg": "image/svg+xml",
};

export function startMock({ port = 0 } = {}) {
	const st = {
		// What /auth does when the test navigates there.
		//  approve  redirect back with a code (the normal flow)
		//  deny     redirect back with ?error=access_denied
		//  mismatch redirect back with somebody else's state
		//  hold     do not redirect (it shows the code, like headless mode)
		mode: "approve",
		auths: [], // every /auth?… query string received
		exchanges: [], // every POST body received
		keys: [], // every Authorization header seen on /api/v1/key
		codes: new Map(), // code -> { challenge, mode }
		issued: 0,
		denyExchange: null, // { status, message } to answer the next exchange with
	};

	function send(res, status, body, headers = {}) {
		const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
		res.writeHead(status, { "content-length": buf.length, ...headers });
		res.end(buf);
	}
	const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { "content-type": "application/json" });

	function authRoute(req, res, url) {
		const q = Object.fromEntries(url.searchParams);
		st.auths.push(q);
		const code = "code-" + ++st.issued;
		st.codes.set(code, { challenge: q.code_challenge, method: q.code_challenge_method, state: q.state, callback: q.callback_url });
		if (st.mode === "hold" || !q.callback_url) {
			// headless: no redirect, the human copies the code off the screen
			return send(res, 200, `<h1>Authorize</h1><pre id="code">${code}</pre>`, { "content-type": "text/html" });
		}
		const back = new URL(q.callback_url);
		if (st.mode === "deny") back.searchParams.set("error", "access_denied");
		else {
			back.searchParams.set("code", code);
			back.searchParams.set("state", st.mode === "mismatch" ? "not-our-state" : q.state || "");
		}
		res.writeHead(302, { location: back.toString(), "content-length": 0 });
		res.end();
	}

	async function exchangeRoute(req, res) {
		let raw = "";
		for await (const c of req) raw += c;
		let body = {};
		try {
			body = JSON.parse(raw);
		} catch {}
		st.exchanges.push(body);
		const origin = req.headers.origin || "";
		const cors = { "access-control-allow-origin": origin || "*" };
		if (st.denyExchange) {
			const d = st.denyExchange;
			st.denyExchange = null;
			return json(res, d.status, { error: { message: d.message, code: d.status } }, cors);
		}
		const rec = st.codes.get(body.code);
		if (!rec) return json(res, 400, { error: { message: "Invalid code", code: 400 } }, cors);
		if ((body.code_challenge_method || "plain") !== "S256") {
			return json(res, 400, { error: { message: "Invalid code_challenge_method", code: 400 } }, cors);
		}
		// The real PKCE check: H(code_verifier) must be the challenge from /auth.
		if (sha(body.code_verifier || "") !== rec.challenge) {
			return json(res, 403, { error: { message: "Invalid code or code_verifier", code: 403 } }, cors);
		}
		st.codes.delete(body.code); // single use
		return json(res, 200, { key: "sk-or-v1-test-" + b64url(crypto.randomBytes(8)), user_id: "user_test" }, cors);
	}

	function keyRoute(req, res) {
		st.keys.push(req.headers.authorization || "");
		const ok = /^Bearer sk-or-v1-test-/.test(req.headers.authorization || "");
		return json(
			res,
			ok ? 200 : 401,
			ok
				? {
						data: {
							label: "bayang",
							limit: 0.01,
							limit_remaining: 0.01,
							limit_reset: null,
							expires_at: "2026-12-12T00:00:00Z",
							is_free_tier: true,
							free_model_daily_requests: { limit: 50, remaining: 50, used: 0 },
						},
					}
				: { error: { message: "Missing Authentication header", code: 401 } },
		);
	}

	function staticRoute(req, res, url) {
		let rel = decodeURIComponent(url.pathname);
		if (rel === "/" || rel === "") rel = "/index.html";
		const file = path.join(DIST, rel);
		if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, "not found");
		const size = fs.statSync(file).size;
		const type = TYPES[path.extname(file)] || "application/octet-stream";
		const headers = {
			"content-type": type,
			"cross-origin-opener-policy": "same-origin",
			"cross-origin-embedder-policy": "require-corp",
			"cache-control": "no-cache",
		};
		// The kernel reads the guest image with Range requests; answer 206 like a real host.
		const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
		if (m) {
			const start = m[1] ? Number(m[1]) : 0;
			const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
			const buf = Buffer.alloc(end - start + 1);
			const fd = fs.openSync(file, "r");
			fs.readSync(fd, buf, 0, buf.length, start);
			fs.closeSync(fd);
			return send(res, 206, buf, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
		}
		send(res, 200, fs.readFileSync(file), { ...headers, "accept-ranges": "bytes" });
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		try {
			if (req.method === "OPTIONS" && url.pathname === "/api/v1/auth/keys") {
				return send(res, 204, "", {
					"access-control-allow-origin": req.headers.origin || "*",
					"access-control-allow-methods": "POST",
					"access-control-allow-headers": "content-type,authorization",
				});
			}
			if (url.pathname === "/auth") return authRoute(req, res, url);
			if (url.pathname === "/api/v1/auth/keys" && req.method === "POST") return exchangeRoute(req, res);
			if (url.pathname === "/api/v1/key") return keyRoute(req, res);
			return staticRoute(req, res, url);
		} catch (e) {
			send(res, 500, "mock: " + (e && e.message));
		}
	});

	return new Promise((resolve) => {
		server.listen(port, "127.0.0.1", () => {
			const base = `http://127.0.0.1:${server.address().port}`;
			resolve({
				base,
				state: st,
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}
