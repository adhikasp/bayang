// An on-device model for bayang: llama.cpp compiled to wasm (wllama) running in
// this tab, answering the guest's chat requests through the page's fetch() hook.
//
// How it plugs in: net-fetch.mjs lets the guest speak plain HTTP to a routed
// host and replays it with fetch(). Here the routed host is `local.llm`, and the
// fetch we hand the backend answers it from the in-page model instead of the
// network, so kelir (inside the guest) just sees an OpenAI-compatible endpoint
// at http://local.llm/v1. Nothing leaves the browser after the one-time
// download, which wllama stores in the browser's own cache.
//
// The weights are a stock LFM3-1.7B quantisation (Q2_K) made by mradermacher, not
// the importance-matrix IQ2_M: on this class of GPU the i-quant kernels have no
// fast path in the wasm build, and Q2_K prefill/decode ran about 1.5x faster in
// the bench (38/15 tok/s vs 33/10 on an AMD iGPU). The URL is pinned to a commit,
// and a download whose byte size differs from the pinned file is discarded.
// wllama stays a verbatim directory next to the page (dist/llm/, copied by
// scripts/vendor.mjs): it resolves its own .wasm through import.meta.url, so it
// is loaded at runtime instead of bundled. Everything else here is page code.
const wllamaMod = await import(/* @vite-ignore */ new URL("llm/index.js", document.baseURI).href);
const { Wllama, ModelManager, ModelValidationStatus } = wllamaMod;

export const LOCAL_HOST = "local.llm";
export const LOCAL_BASE_URL = `http://${LOCAL_HOST}/v1`;
export const LOCAL_MODEL = {
	id: "lfm3-1.7b-q2_k",
	name: "LFM3 1.7B (on-device)",
	url: "https://huggingface.co/mradermacher/LFM3-1.7B-i1-GGUF/resolve/b9e084471408b6c0e1859af1ccf2ac0cc06b266d/LFM3-1.7B.i1-Q2_K.gguf",
	bytes: 750155200,
	// The bench is most of the way to the model's ceiling at 4096 with a ~16 MB KV
	// cache; a bigger window costs memory in the tab and buys little for kelir's turns.
	ctx: 4096,
	// A runaway generation is the known failure of 2-bit quants: cap every reply.
	maxTokens: 1024,
};

const WASM = new URL("llm/wasm/wllama.wasm", document.baseURI).href;
let manager = null;
let wllama = null;
let loading = null;
let queue = Promise.resolve();

const mgr = () => (manager ||= new ModelManager());

async function cachedModel() {
	try {
		const all = await mgr().getModels();
		return all.find((m) => m.url === LOCAL_MODEL.url && m.size === LOCAL_MODEL.bytes && m.validate() === ModelValidationStatus.VALID) || null;
	} catch {
		return null;
	}
}

/** True when the weights are already in the browser cache (no download needed). */
export async function isCached() {
	return !!(await cachedModel());
}

/** Drop the cached weights and the loaded engine. */
export async function removeCached() {
	try {
		await wllama?.exit?.();
	} catch {}
	wllama = null;
	loading = null;
	const m = await cachedModel();
	if (m) await m.remove();
}

/**
 * Download (first time only) and load the model.
 * @param {(p:{phase:"download"|"load", loaded?:number, total?:number})=>void} [onProgress]
 */
export function ensureLoaded(onProgress = () => {}) {
	if (wllama) return Promise.resolve(wllama);
	loading ||= (async () => {
		let model = await cachedModel();
		if (!model) {
			model = await mgr().downloadModel(LOCAL_MODEL.url, {
				progressCallback: ({ loaded, total }) => onProgress({ phase: "download", loaded, total }),
			});
			if (model.validate() !== ModelValidationStatus.VALID || model.size !== LOCAL_MODEL.bytes) {
				const got = model.size;
				await model.remove().catch(() => {});
				throw new Error(`the downloaded model is not the expected file (${got} of ${LOCAL_MODEL.bytes} bytes)`);
			}
		}
		onProgress({ phase: "load" });
		const w = new Wllama({ default: WASM }, {});
		const hw = navigator.hardwareConcurrency || 4;
		// WebGPU is the difference between ~4 and ~38 tokens/s of prefill on a laptop
		// iGPU (bench, 2026-12-05): offload every layer when a shader-f16 adapter
		// exists, else stay on the CPU with as many wasm threads as isolation allows.
		let gpuLayers = 0;
		try {
			if (w.isSupportWebGPU()) {
				const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
				if (adapter?.features.has("shader-f16")) gpuLayers = 999;
			}
		} catch {}
		await w.loadModel(model, {
			n_ctx: LOCAL_MODEL.ctx,
			n_batch: 256,
			n_ubatch: 256,
			n_threads: self.crossOriginIsolated ? Math.max(1, Math.min(6, hw - 2)) : 1,
			jinja: true,
			...(gpuLayers ? { n_gpu_layers: gpuLayers } : {}),
		});
		wllama = w;
		return w;
	})().catch((e) => {
		loading = null;
		throw e;
	});
	return loading;
}

// ---- the OpenAI-compatible surface -----------------------------------------

const enc = new TextEncoder();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const oaiError = (status, message, type = "invalid_request_error", code = null) => json(status, { error: { message, type, code } });

function flatten(content) {
	if (typeof content === "string" || content == null) return content ?? "";
	return content.map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text : "")).join("");
}
function cleanMessages(messages) {
	return (messages || []).map((m) => {
		if (m.role === "assistant") {
			const o = { role: "assistant", content: flatten(m.content) };
			if (m.tool_calls?.length) o.tool_calls = m.tool_calls;
			return o;
		}
		if (m.role === "tool") return { role: "tool", content: flatten(m.content), tool_call_id: m.tool_call_id };
		return { role: m.role === "developer" ? "system" : m.role, content: flatten(m.content) };
	});
}

// One request at a time: the model is a single wasm instance. The lock is held
// until the reply stream has finished (or been cancelled), not just until the
// Response object exists.
function acquire() {
	let release;
	const next = new Promise((r) => {
		release = r;
	});
	const prev = queue;
	queue = prev.then(() => next);
	return prev.then(() => release);
}

// Timings for each request, kept in memory and mirrored to the console (never sent anywhere).
export const stats = [];
function note(entry) {
	stats.push(entry);
	if (stats.length > 200) stats.shift();
	console.info("[local-llm] " + JSON.stringify(entry));
}

async function chat(body, signal) {
	const t0 = performance.now();
	const entry = { msgs: (body.messages || []).length, tools: (body.tools || []).length, chars: JSON.stringify(body.messages || []).length };
	const release = await acquire();
	console.info("[local-llm] start " + JSON.stringify(entry));
	let released = false;
	const done = () => {
		if (!released) {
			released = true;
			release();
		}
	};
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	if (signal) {
		if (signal.aborted) ac.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	try {
		const w = await ensureLoaded();
		const stream = body.stream !== false;
		const params = {
			messages: cleanMessages(body.messages),
			stream,
			max_tokens: Math.min(Number(body.max_tokens ?? body.max_completion_tokens) || LOCAL_MODEL.maxTokens, LOCAL_MODEL.maxTokens),
			abortSignal: ac.signal,
		};
		for (const k of ["temperature", "top_p", "top_k", "min_p", "penalty_repeat", "tools", "tool_choice", "seed"]) if (body[k] != null) params[k] = body[k];
		if (!params.tools?.length) {
			delete params.tools;
			delete params.tool_choice;
		}
		// 2-bit weights loop or drift without a little pressure; kelir's turns re-send the
		// same transcript, so a small repeat penalty costs nothing on well-behaved outputs.
		params.penalty_repeat ??= 1.08;
		// LFM3 thinks before it answers by default, and a 1.7B model's thinking never
		// converges on a long agent prompt: the first end-to-end runs spent the whole
		// max_tokens budget in `reasoning_content` and called no tool. Off, it answers
		// with a tool call in about a second after the prompt is read.
		params.chat_template_kwargs = { enable_thinking: false, ...(body.chat_template_kwargs || {}) };
		// Reuse the KV cache for the shared prefix of every turn: the agent re-sends the
		// whole conversation, and re-prefilling ~1.7k tokens costs ~49 s on a laptop iGPU
		// (38 tok/s), so without this every follow-up pays the first-turn wait again.
		params.cache_prompt = true;

		if (!stream) {
			const r = await w.createChatCompletion(params);
			done();
			return json(200, { ...r, model: LOCAL_MODEL.id });
		}
		const it = await w.createChatCompletion(params);
		const out = new ReadableStream({
			async start(ctl) {
				// The guest's TCP stack resets a connection that sends nothing for ~31 s
				// (it retransmits the unacked request and gives up), and a 2-bit model
				// prefilling a 3k-token prompt is silent that long. A comment line is a
				// whole SSE block with no data, so the client skips it and the socket stays warm.
				const beat = setInterval(() => {
					try {
						ctl.enqueue(enc.encode(": keepalive\n\n"));
					} catch {
						clearInterval(beat);
					}
				}, 5000);
				try {
					for await (const chunk of it) {
						if (entry.first === undefined) entry.first = Math.round(performance.now() - t0);
						entry.chunks = (entry.chunks || 0) + 1;
						ctl.enqueue(enc.encode(`data: ${JSON.stringify({ ...chunk, model: LOCAL_MODEL.id })}\n\n`));
					}
					ctl.enqueue(enc.encode("data: [DONE]\n\n"));
				} catch (e) {
					if (!ac.signal.aborted) ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: String(e?.message || e) } })}\n\n`));
				} finally {
					clearInterval(beat);
					try {
						ctl.close();
					} catch {}
					entry.total = Math.round(performance.now() - t0);
					entry.aborted = ac.signal.aborted;
					note(entry);
					done();
				}
			},
			cancel() {
				ac.abort();
			},
		});
		return new Response(out, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
	} catch (e) {
		done();
		throw e;
	}
}

/**
 * A fetch() that answers requests for local.llm from the in-page model and
 * forwards everything else to `inner` (or refuses it).
 * @param {typeof fetch} [inner]
 */
export function createLocalFetch(inner) {
	return async function localFetch(input, init = {}) {
		const url = new URL(typeof input === "string" ? input : input.url);
		if (url.hostname !== LOCAL_HOST) {
			if (inner) return inner(input, init);
			return oaiError(403, "this page only serves the on-device model");
		}
		const method = (init.method || "GET").toUpperCase();
		const path = url.pathname.replace(/\/+$/, "");
		if (method === "GET" && /\/models$/.test(path)) {
			return json(200, {
				object: "list",
				data: [
					{
						id: LOCAL_MODEL.id,
						object: "model",
						name: LOCAL_MODEL.name,
						context_length: LOCAL_MODEL.ctx,
						supported_parameters: ["tools", "temperature", "max_tokens"],
						architecture: { input_modalities: ["text"], output_modalities: ["text"] },
					},
				],
			});
		}
		if (method === "POST" && /\/chat\/completions$/.test(path)) {
			let body;
			try {
				const raw = init.body;
				body = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
			} catch {
				return oaiError(400, "invalid JSON body");
			}
			try {
				return await chat(body, init.signal);
			} catch (e) {
				const msg = String(e?.message || e);
				if (/context|n_ctx|too long|exceed/i.test(msg)) return oaiError(400, msg, "invalid_request_error", "context_length_exceeded");
				return oaiError(500, msg, "server_error");
			}
		}
		return oaiError(404, `no such route: ${method} ${url.pathname}`);
	};
}
