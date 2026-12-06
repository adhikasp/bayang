import { describe, expect, it } from "vitest";
import { initialState, parseLine, reduce, splitLines, type Action } from "./events.ts";

const run = (events: any[], opts = { live: true }) => {
	let s = initialState();
	const actions: Action[] = [];
	for (const ev of events) {
		const r = reduce(s, ev, opts);
		s = r.state;
		actions.push(...r.actions);
	}
	return { state: s, actions };
};

describe("live turn", () => {
	it("labels only the turn's first agent bubble", () => {
		const { actions } = run([
			{ type: "assistant", text: "checking" },
			{ type: "assistant", text: "done" },
		]);
		const agents = actions.filter((a) => a.kind === "agent") as Extract<Action, { kind: "agent" }>[];
		expect(agents.map((a) => a.unlabeled)).toEqual([false, true]);
	});

	it("does not echo the user's own message (main already added it)", () => {
		const { actions } = run([{ type: "user", text: "hi" }]);
		expect(actions).toEqual([]);
	});

	it("pin follows step_started", () => {
		const { actions } = run([{ type: "step_started", provider: "opencode-go", model: "deepseek-v4.1-flash" }]);
		expect(actions).toEqual([{ kind: "pin", provider: "opencode-go", model: "deepseek-v4.1-flash" }]);
	});

	it("turns tool_calls into call actions with parsed arguments", () => {
		const { actions } = run([
			{
				type: "assistant",
				tool_calls: [
					{ id: "a", name: "bash", function: { arguments: '{"command":"uname -m"}' } },
					{ id: "b", function: { name: "read", arguments: "not json" } },
				],
			},
		]);
		expect(actions.filter((a) => a.kind === "call")).toEqual([
			{ kind: "call", id: "a", info: { name: "bash", input: { command: "uname -m" } } },
			{ kind: "call", id: "b", info: { name: "read", input: {} } },
		]);
	});

	it("does not show turn_ended.final_text twice", () => {
		const { actions } = run([
			{ type: "assistant", text: "aarch64" },
			{ type: "turn_ended", outcome: "done", final_text: "aarch64" },
		]);
		expect(actions.filter((a) => a.kind === "agent")).toHaveLength(1);
		expect(actions.filter((a) => a.kind === "note")).toEqual([]);
	});

	it("shows final_text when it is not what the last step already printed", () => {
		const { actions } = run([
			{ type: "assistant", text: "thinking" },
			{ type: "turn_ended", outcome: "done", final_text: "aarch64, git 2.54.1" },
		]);
		const agents = actions.filter((a) => a.kind === "agent") as Extract<Action, { kind: "agent" }>[];
		expect(agents.map((a) => a.text)).toEqual(["thinking", "aarch64, git 2.54.1"]);
		expect(agents[1].unlabeled).toBe(true);
	});

	it("marks a failed turn and notes a non-done outcome", () => {
		const { state, actions } = run([
			{ type: "error", message: "provider openrouter: missing API key", status: 401 },
			{ type: "turn_ended", outcome: "failed", reason: "api" },
		]);
		expect(state.failed).toBe(true);
		expect(actions.filter((a) => a.kind === "note")).toEqual([
			{ kind: "note", text: "error: provider openrouter: missing API key (401)", cls: "err" },
			{ kind: "note", text: "turn failed (api)", cls: "err" },
		]);
	});

	it("keeps a paused turn's note quiet", () => {
		const { state, actions } = run([{ type: "turn_ended", outcome: "paused" }]);
		expect(actions).toEqual([{ kind: "note", text: "turn paused", cls: "" }]);
		expect(state.failed).toBe(false);
	});

	it("ignores call events that are not tool/mcp", () => {
		const { actions } = run([
			{ type: "call_started", kind: "model", id: "x" },
			{ type: "call_settled", kind: "model", id: "x" },
		]);
		expect(actions).toEqual([]);
	});

	it("settles a tool call with its exit code and result", () => {
		const { actions } = run([{ type: "call_settled", kind: "tool", id: "a", exit_code: 127, result: "not found" }]);
		expect(actions).toEqual([{ kind: "call-settled", id: "a", exitCode: 127, result: "not found" }]);
	});

	it("does not touch the DOM-less state for unknown events", () => {
		const s = initialState();
		expect(reduce(s, { type: "something_new" })).toEqual({ state: s, actions: [] });
		expect(reduce(s, null as any).actions).toEqual([]);
	});
});

describe("spilled (blob) payloads", () => {
	// Kelir spills a Payload over 10 KB to a guest blob file; the event then
	// carries this ref instead of the text. app.mjs resolves the full text
	// before reduce(); unresolved, the reducer must show the preview, never
	// "[object Object]".
	const blob = (preview: string, path = "blobs/9-text") => ({ spilled: true, path, bytes: 50_000, preview });

	it("shows the preview for a spilled assistant text", () => {
		const { actions } = run([{ type: "assistant", text: blob("the long answer starts…") }]);
		const agents = actions.filter((a) => a.kind === "agent") as Extract<Action, { kind: "agent" }>[];
		expect(agents.map((a) => a.text)).toEqual(["the long answer starts…"]);
	});

	it("dedupes a spilled final_text against the spilled step that printed it", () => {
		const { actions } = run([
			{ type: "assistant", text: blob("same long answer") },
			{ type: "turn_ended", outcome: "done", final_text: blob("same long answer", "blobs/10-final_text") },
		]);
		expect(actions.filter((a) => a.kind === "agent")).toHaveLength(1);
	});

	it("settles a call from a spilled result preview", () => {
		const { actions } = run([{ type: "call_settled", kind: "tool", id: "a", exit_code: 0, result: blob("tool output…", "blobs/3-result") }]);
		expect(actions).toEqual([{ kind: "call-settled", id: "a", exitCode: 0, result: "tool output…" }]);
	});

	it("replays a spilled user text from its preview", () => {
		const { actions } = run([{ type: "user", text: blob("a very long prompt…", "blobs/1-user.text") }], { live: false });
		expect(actions).toEqual([{ kind: "user", text: "a very long prompt…" }]);
	});

	it("joins structured content parts and JSON-encodes other objects", () => {
		const { actions } = run([
			{
				type: "assistant",
				text: [
					{ type: "text", text: "hel" },
					{ type: "text", text: "lo" },
				],
			},
			{ type: "call_settled", kind: "tool", id: "a", exit_code: 0, result: { stdout: "aarch64" } },
		]);
		const agents = actions.filter((a) => a.kind === "agent") as Extract<Action, { kind: "agent" }>[];
		expect(agents.map((a) => a.text)).toEqual(["hello"]);
		const settled = actions.filter((a) => a.kind === "call-settled") as Extract<Action, { kind: "call-settled" }>[];
		expect(settled[0].result).toBe('{"stdout":"aarch64"}');
	});

	it("accepts tool args already resolved to an object", () => {
		const { actions } = run([{ type: "assistant", tool_calls: [{ id: "a", name: "bash", args: { command: "uname -m" } }] }]);
		expect(actions.filter((a) => a.kind === "call")).toEqual([{ kind: "call", id: "a", info: { name: "bash", input: { command: "uname -m" } } }]);
	});
});

describe("replay", () => {
	it("renders the user message and resets the turn", () => {
		const { state, actions } = run([{ type: "user", text: "what machine is this" }], { live: false });
		expect(actions).toEqual([{ kind: "user", text: "what machine is this" }]);
		expect(state.spokeInTurn).toBe(false);
	});

	it("labels the first bubble of each replayed turn separately", () => {
		const { actions } = run(
			[
				{ type: "user", text: "one" },
				{ type: "assistant", text: "answer one" },
				{ type: "user", text: "two" },
				{ type: "assistant", text: "answer two" },
			],
			{ live: false },
		);
		const agents = actions.filter((a) => a.kind === "agent") as Extract<Action, { kind: "agent" }>[];
		expect(agents.map((a) => a.unlabeled)).toEqual([false, false]);
	});

	it("stays quiet about live-only status during replay", () => {
		const { actions } = run([{ type: "session_started", model: "x/y" }], { live: false });
		expect(actions).toEqual([]);
	});
});

describe("stream plumbing", () => {
	it("holds a partial line until its newline arrives", () => {
		let buf = "";
		let r = splitLines(buf, '{"type":"a"}\n{"type":"b"');
		expect(r.lines).toEqual(['{"type":"a"}']);
		buf = r.rest;
		r = splitLines(buf, "}\n");
		expect(r.lines).toEqual(['{"type":"b"}']);
		expect(r.rest).toBe("");
	});

	it("returns null for a line that is not json", () => {
		expect(parseLine("not json")).toBeNull();
		expect(parseLine("   ")).toBeNull();
		expect(parseLine('{"a":1}')).toEqual({ a: 1 });
	});
});

describe("a recorded session", () => {
	// The shape kelir actually writes: one turn, two steps, a settled call.
	const recorded = [
		{ type: "session_started", session: "browser", provider: "openrouter", model: "stealth/tinsel-alpha" },
		{ type: "user", text: "run uname -m" },
		{ type: "step_started", provider: "openrouter", model: "stealth/tinsel-alpha" },
		{ type: "assistant", text: "Sure.", tool_calls: [{ id: "t1", name: "bash", function: { arguments: '{"command":"uname -m"}' } }] },
		{ type: "call_started", kind: "tool", id: "t1", info: { name: "bash", input: { command: "uname -m" } } },
		{ type: "call_settled", kind: "tool", id: "t1", exit_code: 0, result: "aarch64" },
		{ type: "assistant", text: "It is aarch64." },
		{ type: "turn_ended", outcome: "done", final_text: "It is aarch64." },
	];

	it("produces the transcript a replayed chat should show", () => {
		const { state, actions } = run(recorded, { live: false });
		expect(actions.map((a) => a.kind)).toEqual(["user", "pin", "agent", "call", "call-info", "call-settled", "agent"]);
		expect(state.failed).toBe(false);
	});
});
