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

const toolInput = (tc: any): Record<string, unknown> => {
	if (tc?.args) return tc.args;
	try {
		return JSON.parse(tc?.function?.arguments ?? "{}");
	} catch {
		return {};
	}
};

export function reduce(s: ReducerState, ev: any, { live = true } = {}): { state: ReducerState; actions: Action[] } {
	const actions: Action[] = [];
	let next = s;
	const push = (a: Action) => actions.push(a);

	switch (ev?.type) {
		case "user":
			if (!live && ev.text) {
				next = resetTurn(s);
				push({ kind: "user", text: String(ev.text) });
			}
			break;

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
			const text = ev.text ? String(ev.text) : "";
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
			if (ev.kind === "tool" || ev.kind === "mcp") push({ kind: "call-info", id: String(ev.id ?? ""), info: ev.info || {} });
			break;

		case "call_settled":
			if (ev.kind === undefined || ev.kind === "tool" || ev.kind === "mcp") {
				push({ kind: "call-settled", id: String(ev.id ?? ""), exitCode: ev.exit_code, result: String(ev.result ?? "") });
			}
			break;

		case "error":
			push({ kind: "note", text: `error: ${ev.message}${ev.status ? ` (${ev.status})` : ""}`, cls: "err" });
			next = { ...next, failed: true };
			break;

		case "turn_ended": {
			const final = String(ev.final_text || "");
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
				push({ kind: "note", text: `kelir: ${ev.error}`, cls: "err" });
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
