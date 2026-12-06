// Unit test for src/net-fetch.mjs with a fake fetch (no network).  node test/net-fetch.test.mjs
import assert from "node:assert/strict";
import { fetchBackend } from "../src/net-fetch.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const seen = [];
async function fakeFetch(url, init) {
	const body = init.body ? dec.decode(init.body) : "";
	seen.push({ url, method: init.method, body, headers: Object.fromEntries(init.headers) });
	if (url.endsWith("/sse")) {
		const stream = new ReadableStream({
			async start(c) {
				for (const s of ["data: a\n\n", "data: b\n\n", "data: [DONE]\n\n"]) {
					c.enqueue(enc.encode(s));
					await new Promise((r) => setTimeout(r, 5));
				}
				c.close();
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } });
	}
	if (url.endsWith("/boom")) throw new TypeError("Failed to fetch");
	return Response.json({ echo: body, method: init.method }, { status: 201 });
}

const be = fetchBackend({ hosts: { "openrouter.ai": "https://openrouter.ai" }, fetch: fakeFetch });
const [ip] = await be.lookup("openrouter.ai");
assert.match(ip, /^198\.51\.100\.\d+$/);
await assert.rejects(be.lookup("example.com"), { code: "ENOTFOUND" });

// one guest TCP connection; collects what the host sends back
function conn(host = ip, port = 80) {
	let out = new Uint8Array(0);
	let closed = null,
		ended = false,
		wake;
	const ev = {
		onConnect() {},
		onDrain() {},
		onData(d) {
			const n = new Uint8Array(out.length + d.length);
			n.set(out);
			n.set(d, out.length);
			out = n;
			wake?.();
		},
		onEnd() {
			ended = true;
			wake?.();
		},
		onClose(e) {
			closed = { e };
			wake?.();
		},
	};
	const c = be.connect({ host, port }, ev);
	return {
		c,
		text: () => dec.decode(out),
		async until(pred, ms = 2000) {
			const t = Date.now();
			while (!pred(dec.decode(out)) && !closed) {
				if (Date.now() - t > ms) throw new Error("timeout; got: " + dec.decode(out));
				await new Promise((r) => {
					wake = r;
					setTimeout(r, 20);
				});
			}
			return dec.decode(out);
		},
		get closed() {
			return closed;
		},
		get ended() {
			return ended;
		},
	};
}
const send = (x, s) => x.c.write(enc.encode(s));

// 1) POST with Content-Length, JSON back
{
	const x = conn();
	const body = JSON.stringify({ hi: "there" });
	send(
		x,
		`POST /api/v1/chat/completions HTTP/1.1\r\nHost: openrouter.ai\r\nAuthorization: Bearer k\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nAccept-Encoding: gzip\r\n\r\n${body}`,
	);
	const t = await x.until((s) => s.includes("0\r\n\r\n"));
	assert.match(t, /^HTTP\/1\.1 201 /);
	assert.match(t, /Transfer-Encoding: chunked/i);
	assert.equal(seen.at(-1).url, "https://openrouter.ai/api/v1/chat/completions");
	assert.equal(seen.at(-1).body, body);
	assert.equal(seen.at(-1).headers.authorization, "Bearer k");
	assert.equal(seen.at(-1).headers.host, undefined);
	assert.equal(seen.at(-1).headers["accept-encoding"], undefined);

	// 2) keep-alive: second request on the same connection, split across writes
	send(x, "GET /api/v1/models HTTP/1.1\r\nHo");
	send(x, "st: openrouter.ai\r\n\r\n");
	await x.until((s) => (s.match(/HTTP\/1\.1 /g) || []).length === 2 && s.endsWith("0\r\n\r\n"));
	assert.equal(seen.at(-1).method, "GET");
	x.c.destroy();
}

// 3) chunked request body
{
	const x = conn();
	send(x, "POST /p HTTP/1.1\r\nHost: openrouter.ai\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n");
	await x.until((s) => s.includes("0\r\n\r\n"));
	assert.equal(seen.at(-1).body, "hello world");
	x.c.destroy();
}

// 4) streaming response arrives chunked, content-encoding stripped, Connection: close honored
{
	const x = conn();
	send(x, "GET /sse HTTP/1.1\r\nHost: openrouter.ai\r\nConnection: close\r\n\r\n");
	const t = await x.until((s) => s.includes("[DONE]") && s.endsWith("0\r\n\r\n"));
	assert.doesNotMatch(t, /content-encoding/i);
	assert.match(t, /text\/event-stream/);
	assert.match(t, /Connection: close/i);
	await x.until(() => x.ended);
	assert.ok(x.ended && x.closed, "connection closed after Connection: close");
}

// 5) upstream failure -> readable 502, connection survives
{
	const x = conn();
	send(x, "GET /boom HTTP/1.1\r\nHost: openrouter.ai\r\n\r\n");
	const t = await x.until((s) => /Failed to fetch/.test(s));
	assert.match(t, /^HTTP\/1\.1 502 /);
	x.c.destroy();
}

// 6) other ports and unknown hosts are refused (no inner backend)
for (const [h, p] of [
	[ip, 443],
	["198.51.100.99", 80],
	["93.184.216.34", 80],
]) {
	const x = conn(h, p);
	await x.until(() => x.closed);
	assert.equal(x.closed.e.code, "ECONNREFUSED", `${h}:${p} refused`);
}

// 7) a non-routed connect goes to `inner`
{
	let got = null;
	const inner = {
		lookup: async () => ["1.2.3.4"],
		connect: (a) => {
			got = a;
			return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
		},
	};
	const b2 = fetchBackend({ hosts: { "openrouter.ai": "https://openrouter.ai" }, inner, fetch: fakeFetch });
	assert.deepEqual(await b2.lookup("github.com"), ["1.2.3.4"]);
	b2.connect({ host: "1.2.3.4", port: 443 }, {});
	assert.deepEqual(got, { host: "1.2.3.4", port: 443 });
}
console.log("net-fetch: all checks passed");
process.exit(0);
