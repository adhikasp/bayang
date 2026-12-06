// The kelir event log, as data. A live turn and a replayed session go through
// the same reducer; the DOM writer (transcript.ts) only follows the actions it
// returns. Keeping the decision of *what* an event means out of the DOM is what
// makes src/chat/events.test.ts able to run a recorded events.jsonl in node.
//
// Event grammar (kelir run --json, one JSON object per line), and the action it
// produces:
//   user            → {kind:"user", text}                     (replay only)
//   session_started → {kind:"status", state:"working", model}
//   step_started    → {kind:"pin", provider, model}            (what the chat ran on)
//   assistant       → {kind:"agent", text, unlabeled, calls[]}
//   call_started    → {kind:"call", id, info}                  (tool/mcp only)
//   call_settled    → {kind:"call-settled", id, exit_code, result}
//   error           → {kind:"note", cls:"err", text}  + failed
//   turn_ended      → {kind:"agent", …final_text} when it is not already shown,
//                     then {kind:"note"} for any outcome but done
//   result          → {kind:"note", cls:"err", text}  when ev.error
// Anything else is ignored, including a line that is not JSON: kelir's stderr
// is piped separately, and a partial line can end a stream.
//
// Text fields are kelir Payloads: a string inline, or a {spilled, path, bytes,
// preview} blob ref when the text exceeded 10 KB (the full text is a file in
// the guest session dir). app.mjs resolves blob refs to the real text before
// reduce(); payloadText here is the preview fallback.

export type CallAction = { kind: "call"; id: string; info: ToolInfo };
export type ToolInfo = { name?: string; input?: Record<string, unknown> };

export type Action =
	| { kind: "user"; text: string }
	| { kind: "status"; state: "working"; model: string }
	| { kind: "pin"; provider: string; model: string }
	| { kind: "agent"; text: string; unlabeled: boolean }
	| CallAction
	| { kind: "call-info"; id: string; info: ToolInfo }
	| { kind: "call-settled"; id: string; exitCode: number | undefined; result: string }
	| { kind: "note"; text: string; cls: string };

export type ReducerState = {
	/** The last assistant text shown, for turn_ended's final_text dedupe. */
	lastAgentText: string;
	/** Has this turn shown an agent bubble yet (only the first is labelled)? */
	spokeInTurn: boolean;
	failed: boolean;
};

export const initialState = (): ReducerState => ({ lastAgentText: "", spokeInTurn: false, failed: false });

/** A turn boundary: replay shows a "user" event, a live turn adds one itself. */
export function resetTurn(s: ReducerState): ReducerState {
	return { ...s, lastAgentText: "", spokeInTurn: false };
}

/** A kelir Payload that spilled to a blob file (>10 KB): the event carries
 * this object in place of the value, the full text lives at
 * `<session-dir>/<path>` in the guest (see resolveEventBlobs in app.mjs,
 * which reads it back before reduce()). The preview is the fallback for
 * anything that reaches the reducer unresolved (tests, a missing blob). */
export type BlobRef = { spilled: true; path: string; bytes?: number; preview: string };
export function isBlobRef(v: unknown): v is BlobRef {
	return (
		typeof v === "object" &&
		v !== null &&
		!Array.isArray(v) &&
		(v as BlobRef).spilled === true &&
		typeof (v as BlobRef).path === "string" &&
		(v as BlobRef).path.startsWith("blobs/") &&
		typeof (v as BlobRef).preview === "string"
	);
}

function textFromParts(v: unknown): string | null {
	if (typeof v === "string") return v;
	if (Array.isArray(v)) {
		const parts = v.map(textFromParts).filter((p): p is string => p !== null);
		return parts.length ? parts.join("") : null;
	}
	if (typeof v === "object" && v !== null) {
		const r = v as Record<string, unknown>;
		for (const k of ["text", "content", "output_text", "value"]) {
			const t = textFromParts(r[k]);
			if (t !== null) return t;
		}
	}
	return null;
}

/** A Payload as displayable text: a string, a blob's preview, structured
 * content parts joined, or JSON for any remaining structured value. Never
 * "[object Object]". */
export function payloadText(v: unknown): string {
	if (v === null || v === undefined) return "";
	if (typeof v === "string") return v;
	if (isBlobRef(v)) return v.preview;
	const parts = textFromParts(v);
	if (parts !== null) return parts;
	return JSON.stringify(v) ?? String(v);
}

/** A Payload as a value (tool args/input): inline values pass through, a
 * blob falls back to its preview string until app.mjs resolves it. */
export function payloadValue(v: unknown): unknown {
	if (v === null || v === undefined) return null;
	if (isBlobRef(v)) return v.preview;
	return v;
}

const toolInput = (tc: any): Record<string, unknown> => {
	const args = payloadValue(tc?.args);
	if (args && typeof args === "object") return args as Record<string, unknown>;
	if (typeof args === "string" && args.trim()) {
		try {
			const p = JSON.parse(args);
			if (p && typeof p === "object") return p;
		} catch {}
	}
	if (typeof tc?.function?.arguments === "string") {
		try {
			const p = JSON.parse(tc.function.arguments);
			return p && typeof p === "object" ? p : {};
		} catch {
			return {};
		}
	}
	if (tc?.function?.arguments && typeof tc.function.arguments === "object") return tc.function.arguments;
	return {};
};

export function reduce(s: ReducerState, ev: any, { live = true } = {}): { state: ReducerState; actions: Action[] } {
	const actions: Action[] = [];
	let next = s;
	const push = (a: Action) => actions.push(a);

	switch (ev?.type) {
		case "user": {
			const text = payloadText(ev.text);
			if (!live && text) {
				next = resetTurn(s);
				push({ kind: "user", text });
			}
			break;
		}

		case "session_started":
			if (live)
				push({
					kind: "status",
					state: "working",
					model:
						String(ev.model || "")
							.split("/")
							.pop() || "",
				});
			break;

		case "step_started":
			// The model a request actually went to: the chat remembers it, so the next
			// turn asks for the same one instead of restarting the session.
			if (ev.model) push({ kind: "pin", provider: String(ev.provider || ""), model: String(ev.model) });
			break;

		case "assistant": {
			// One bubble per step, in order: earlier steps' text stays above the tool
			// calls it produced, and the next step writes below them.
			const unlabeled = s.spokeInTurn;
			const text = payloadText(ev.text);
			if (text) {
				next = { ...s, spokeInTurn: true, lastAgentText: text };
				push({ kind: "agent", text, unlabeled });
			} else {
				next = { ...s, lastAgentText: "" };
			}
			for (const tc of ev.tool_calls || []) {
				push({ kind: "call", id: String(tc.id ?? ""), info: { name: tc.name || tc.function?.name, input: toolInput(tc) } });
			}
			break;
		}

		case "call_started":
			if (ev.kind === "tool" || ev.kind === "mcp") {
				const info = ev.info || {};
				push({
					kind: "call-info",
					id: String(ev.id ?? ""),
					info: { ...info, input: payloadValue(info.input), cmd: payloadValue(info.cmd) },
				});
			}
			break;

		case "call_settled":
			if (ev.kind === undefined || ev.kind === "tool" || ev.kind === "mcp") {
				push({ kind: "call-settled", id: String(ev.id ?? ""), exitCode: ev.exit_code, result: payloadText(ev.result) });
			}
			break;

		case "error":
			push({ kind: "note", text: `error: ${payloadText(ev.message)}${ev.status ? ` (${ev.status})` : ""}`, cls: "err" });
			next = { ...next, failed: true };
			break;

		case "turn_ended": {
			const final = payloadText(ev.final_text);
			// final_text repeats the last step's text, which already has its own bubble.
			if (final && final.trim() !== s.lastAgentText.trim()) {
				push({ kind: "agent", text: final, unlabeled: s.spokeInTurn });
				next = { ...next, spokeInTurn: true, lastAgentText: final };
			}
			if (ev.outcome !== "done") {
				push({ kind: "note", text: `turn ${ev.outcome}${ev.reason ? ` (${ev.reason})` : ""}`, cls: ev.outcome === "paused" ? "" : "err" });
			}
			break;
		}

		case "result":
			if (ev.error) {
				push({ kind: "note", text: `kelir: ${payloadText(ev.error)}`, cls: "err" });
				next = { ...next, failed: true };
			}
			break;

		default:
			break;
	}
	return { state: next, actions };
}

/** One NDJSON chunk → complete lines, and the leftover for the next chunk. */
export function splitLines(buf: string, chunk: string): { lines: string[]; rest: string } {
	const all = buf + chunk;
	const parts = all.split("\n");
	return { lines: parts.slice(0, -1), rest: parts[parts.length - 1] };
}

export function parseLine(line: string): any | null {
	const t = line.trim();
	if (!t) return null;
	try {
		return JSON.parse(t);
	} catch {
		return null;
	}
}
