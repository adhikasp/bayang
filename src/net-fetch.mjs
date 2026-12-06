// A NetBackend for unkernel that serves the guest's plain-HTTP requests with
// the page's own fetch(), so a static page needs no proxy for HTTPS APIs.
//
// How it works: the guest does its own TLS, so a backend never sees HTTP inside
// an HTTPS stream. Instead the guest talks plain HTTP/1.1 to a *routed host*
// (say http://openrouter.ai/api/v1, which kelir's KELIR_BASE_URL allows). This
// backend gives that name a fake address, parses the request off the guest's
// TCP stream (method, headers, Content-Length or chunked body) and replays it
// as fetch("https://openrouter.ai/…"), then streams the response back chunked,
// so Server-Sent Events arrive as they are produced. The page's fetch() needs
// the target to answer CORS (OpenRouter does); the traffic never touches a
// third-party proxy.
//
// The SDK's own fetchRoutes() does the same for GET/HEAD only; it rejects
// request bodies, which is why a POST (chat completions) needs this file.
//
// Anything not routed goes to `inner` (e.g. wispBackend()) or is refused.

const enc = new TextEncoder();
const dec = new TextDecoder();

const BASE = [198, 51, 100]; // TEST-NET-2, the same family fetchRoutes() uses
const MAX_HEAD = 64 * 1024;
const MAX_BODY = 32 * 1024 * 1024;

// Headers that belong to the guest's connection, not to the replayed request.
const DROP_REQ = new Set([
	"host",
	"connection",
	"keep-alive",
	"content-length",
	"transfer-encoding",
	"expect",
	"upgrade",
	"te",
	"trailer",
	"proxy-connection",
	"proxy-authorization",
	"accept-encoding",
]);
// Headers fetch() already decoded or that describe the framing we rewrite.
const DROP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "set-cookie2"]);

const REASONS = {
	200: "OK",
	201: "Created",
	204: "No Content",
	301: "Moved Permanently",
	302: "Found",
	304: "Not Modified",
	400: "Bad Request",
	401: "Unauthorized",
	402: "Payment Required",
	403: "Forbidden",
	404: "Not Found",
	408: "Request Timeout",
	413: "Payload Too Large",
	429: "Too Many Requests",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
};

function concat(a, b) {
	if (!a.length) return b;
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function indexOfCRLFCRLF(buf) {
	for (let i = 0; i + 3 < buf.length; i++) {
		if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
	}
	return -1;
}

function refused(ev, code = "ECONNREFUSED") {
	queueMicrotask(() => ev.onClose(Object.assign(new Error(code), { code })));
	return {
		write() {},
		end() {},
		destroy() {},
		pause() {},
		resume() {},
		get buffered() {
			return 0;
		},
	};
}

/**
 * @param {object} opts
 * @param {Record<string,string>} opts.hosts  guest-visible name -> https origin it is replayed against
 * @param {object} [opts.inner]               NetBackend for everything else (default: refuse)
 * @param {(m:string)=>void} [opts.log]
 * @param {typeof fetch} [opts.fetch]
 */
export function fetchBackend({ hosts, inner, log = () => {}, fetch: fetchImpl } = {}) {
	const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
	const byName = new Map();
	const byIp = new Map();
	let n = 0;
	for (const [name, origin] of Object.entries(hosts || {})) {
		const ip = `${BASE[0]}.${BASE[1]}.${BASE[2]}.${++n}`;
		const r = { name: name.toLowerCase(), origin: origin.replace(/\/+$/, ""), ip };
		byName.set(r.name, r);
		byIp.set(ip, r);
	}
	const open = new Set();

	function serve(route, ev) {
		let buf = new Uint8Array(0);
		let dead = false;
		let ended = false; // the guest half-closed
		let paused = false;
		let resumeFn = null;
		let wake = null;
		let ctl = null;
		let running = false;

		const emit = (b) => {
			if (!dead) ev.onData(typeof b === "string" ? enc.encode(b) : b);
		};
		const finish = (err) => {
			if (dead) return;
			dead = true;
			open.delete(abortAll);
			ctl?.abort();
			wake?.();
			resumeFn?.();
			if (!err) ev.onEnd();
			ev.onClose(err || null);
		};
		const abortAll = () => finish(new Error("backend closed"));
		open.add(abortAll);
		queueMicrotask(() => {
			if (!dead) ev.onConnect();
		});

		const need = () =>
			new Promise((res) => {
				wake = res;
			});
		const waitResume = async () => {
			while (paused && !dead)
				await new Promise((res) => {
					resumeFn = res;
				});
		};

		// Read until `buf` holds a full request head; null when the guest closed first.
		async function readHead() {
			for (;;) {
				// tolerate stray CRLFs between pipelined requests
				while (buf.length >= 2 && buf[0] === 13 && buf[1] === 10) buf = buf.subarray(2);
				const i = indexOfCRLFCRLF(buf);
				if (i >= 0) {
					const head = dec.decode(buf.subarray(0, i));
					buf = buf.subarray(i + 4);
					return head;
				}
				if (buf.length > MAX_HEAD) throw Object.assign(new Error("request head too large"), { status: 431 });
				if (dead || ended) return null;
				await need();
			}
		}
		async function readN(len) {
			if (len > MAX_BODY) throw Object.assign(new Error("request body too large"), { status: 413 });
			while (buf.length < len) {
				if (dead || ended) throw Object.assign(new Error("body truncated"), { status: 400 });
				await need();
			}
			const out = buf.slice(0, len);
			buf = buf.subarray(len);
			return out;
		}
		async function readLine() {
			for (;;) {
				for (let i = 0; i + 1 < buf.length; i++) {
					if (buf[i] === 13 && buf[i + 1] === 10) {
						const line = dec.decode(buf.subarray(0, i));
						buf = buf.subarray(i + 2);
						return line;
					}
				}
				if (buf.length > MAX_HEAD) throw Object.assign(new Error("chunk header too large"), { status: 400 });
				if (dead || ended) throw Object.assign(new Error("body truncated"), { status: 400 });
				await need();
			}
		}
		async function readChunked() {
			let out = new Uint8Array(0);
			for (;;) {
				const size = parseInt((await readLine()).split(";")[0].trim(), 16);
				if (!Number.isFinite(size) || size < 0) throw Object.assign(new Error("bad chunk size"), { status: 400 });
				if (size === 0) {
					// trailers, up to the blank line
					while ((await readLine()) !== "") {
						/* skip */
					}
					return out;
				}
				out = concat(out, await readN(size));
				await readLine(); // the CRLF after the chunk
				if (out.length > MAX_BODY) throw Object.assign(new Error("request body too large"), { status: 413 });
			}
		}

		function simple(status, text, close) {
			const body = enc.encode(text + "\n");
			emit(
				`HTTP/1.1 ${status} ${REASONS[status] || ""}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: ${close ? "close" : "keep-alive"}\r\n\r\n`,
			);
			emit(body);
		}

		async function one() {
			const head = await readHead();
			if (head === null) return false;
			const lines = head.split("\r\n");
			const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0]);
			if (!m) {
				simple(400, "bad request", true);
				return false;
			}
			const [, method, target] = m;
			const headers = [];
			for (const l of lines.slice(1)) {
				const i = l.indexOf(":");
				if (i <= 0) {
					simple(400, "bad header", true);
					return false;
				}
				headers.push([l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()]);
			}
			const get = (k) => headers.find(([h]) => h === k)?.[1];
			const close = /\bclose\b/i.test(get("connection") || "");
			if (/100-continue/i.test(get("expect") || "")) emit("HTTP/1.1 100 Continue\r\n\r\n");

			let body = null;
			if (/chunked/i.test(get("transfer-encoding") || "")) body = await readChunked();
			else if (get("content-length")) {
				const len = Number(get("content-length"));
				if (!Number.isInteger(len) || len < 0) {
					simple(400, "bad content-length", true);
					return false;
				}
				body = len ? await readN(len) : null;
			}

			const path = /^https?:\/\//i.test(target) ? target.replace(/^https?:\/\/[^/]*/i, "") || "/" : target;
			if (!path.startsWith("/")) {
				simple(400, "bad target", true);
				return false;
			}
			const url = route.origin + path;
			const h = new Headers();
			for (const [k, v] of headers) if (!DROP_REQ.has(k)) h.append(k, v);

			ctl = new AbortController();
			let res;
			try {
				res = await doFetch(url, {
					method,
					headers: h,
					body: method === "GET" || method === "HEAD" ? undefined : body,
					signal: ctl.signal,
					mode: "cors",
					credentials: "omit",
					cache: "no-store",
					referrerPolicy: "no-referrer",
				});
			} catch (e) {
				if (dead) return false;
				log(`[fetch-net] ${method} ${url} failed: ${e?.message || e}`);
				simple(502, `fetch failed: ${e?.message || e} (the page could not reach ${route.origin}; usually CORS or offline)`, close);
				return !close;
			}

			const noBody = method === "HEAD" || res.status === 204 || res.status === 304 || !res.body;
			let out = `HTTP/1.1 ${res.status} ${res.statusText || REASONS[res.status] || "OK"}\r\n`;
			for (const [k, v] of res.headers) if (!DROP_RES.has(k.toLowerCase())) out += `${k}: ${v}\r\n`;
			out += noBody ? "Content-Length: 0\r\n" : "Transfer-Encoding: chunked\r\n";
			out += `Connection: ${close ? "close" : "keep-alive"}\r\n\r\n`;
			emit(out);
			if (noBody) {
				res.body?.cancel().catch(() => {});
				return !close;
			}
			const reader = res.body.getReader();
			try {
				for (;;) {
					await waitResume();
					if (dead) {
						reader.cancel().catch(() => {});
						return false;
					}
					const { value, done } = await reader.read();
					if (done) break;
					if (!value?.length) continue;
					emit(enc.encode(value.length.toString(16) + "\r\n"));
					emit(value);
					emit("\r\n");
				}
			} catch (e) {
				// the upstream stream broke mid-body: do not fake a clean end
				log(`[fetch-net] ${method} ${url} stream error: ${e?.message || e}`);
				finish(e instanceof Error ? e : new Error(String(e)));
				return false;
			}
			emit("0\r\n\r\n");
			return !close;
		}

		async function loop() {
			if (running) return;
			running = true;
			try {
				while (!dead) {
					let again;
					try {
						again = await one();
					} catch (e) {
						if (dead) break;
						simple(e.status || 400, e.message || "bad request", true);
						again = false;
					}
					if (!again) break;
				}
			} finally {
				running = false;
				finish(null);
			}
		}
		queueMicrotask(loop);

		return {
			write(data) {
				if (dead) return;
				buf = concat(buf, data);
				wake?.();
			},
			end() {
				ended = true;
				wake?.();
			},
			destroy() {
				if (dead) return;
				dead = true;
				open.delete(abortAll);
				ctl?.abort();
				wake?.();
				resumeFn?.();
			},
			pause() {
				paused = true;
			},
			resume() {
				paused = false;
				resumeFn?.();
				resumeFn = null;
			},
			get buffered() {
				return 0;
			},
		};
	}

	return {
		async lookup(name) {
			const r = byName.get(String(name).toLowerCase().replace(/\.$/, ""));
			if (r) return [r.ip];
			if (inner) return inner.lookup(name);
			throw Object.assign(new Error(`no such host: ${name}`), { code: "ENOTFOUND" });
		},
		connect(addr, ev) {
			const r = byIp.get(addr.host) || byName.get(String(addr.host).toLowerCase());
			if (r) return addr.port === 80 ? serve(r, ev) : refused(ev);
			return inner ? inner.connect(addr, ev) : refused(ev);
		},
		udp: inner?.udp ? (a, e) => inner.udp(a, e) : undefined,
		ping: inner?.ping ? (h, t) => inner.ping(h, t) : undefined,
		close() {
			for (const a of [...open]) a();
			inner?.close?.();
		},
	};
}
