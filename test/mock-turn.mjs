// A stubbed guest turn, for tests about what the page ASKS FOR, not what the
// provider answers: the spawn is recorded (argv and env, which is where the
// provider, the model, the session name and the key are decided) and answered
// with a scripted JSONL stream, exactly the one `kelir run --json` writes.
//
// This keeps the pin tests offline and fast: reaching the real OpenCode Go
// endpoint needs a credential, and the wire-level half of that (the workspace
// header on the request) is proven separately against a recorder inside the
// guest in test/e2e-go-workspace.mjs.
//
// Usage, before goto():  ctx.addInitScript(installTurnStub, [EVENTS])
// then:                  await p.evaluate(() => window.__stubSpawn(window.__kelir.kernel))

/** A credential the page accepts without a round trip to opencode.ai. */
export const FAKE_GO_AUTH = {
	access: "fake-token",
	refresh: "rt",
	expires: 4102444800000, // 2100: never refreshes, so no network in a turn
	orgID: "org_TESTWORKSPACE",
	orgName: "Test",
};

/** The JSONL a successful one-step turn writes. `{{prompt}}` is substituted. */
export const ONE_STEP = (answer) => [
	{ type: "session_started", provider: "opencode-go", model: "deepseek-v4.1-flash" },
	{ type: "user", text: "{{prompt}}" },
	{ type: "step_started", provider: "opencode-go", model: "deepseek-v4.1-flash" },
	{ type: "assistant", text: answer, tool_calls: [] },
	{ type: "turn_ended", outcome: "done", final_text: answer },
	{ type: "result", exit_code: 0 },
];

/** The JSONL of a turn the provider refused (what a bad token produces). */
export const TURN_ERROR = (message, status) => [
	{ type: "session_started", provider: "opencode-go", model: "deepseek-v4.1-flash" },
	{ type: "step_started", provider: "opencode-go", model: "deepseek-v4.1-flash" },
	{ type: "error", message, status },
	{ type: "turn_ended", outcome: "error", reason: message },
	{ type: "result", exit_code: 1 },
];

/** Runs in the page. `events` is passed as an addInitScript argument. */
export function installTurnStub(events) {
	window.__spawns = [];
	// Arrays must stay arrays: tool_calls is iterated by the renderer, and an
	// object where a list belongs throws mid-stream (a silent, empty transcript).
	const fill = (v, prompt) => {
		if (typeof v === "string") return v.replaceAll("{{prompt}}", prompt);
		if (Array.isArray(v)) return v.map((x) => fill(x, prompt));
		if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, prompt)]));
		return v;
	};
	window.__stubSpawn = (kernel) => {
		kernel.spawn = async (prog, args, opts = {}) => {
			// The prompt is the last argv entry: `kelir run --json --name … "<text>"`.
			const prompt = args[args.length - 1];
			const recorded = { prog, args, env: { ...(opts.env || {}) } };
			window.__spawns.push({ ...recorded, prompt });
			const enc = new TextEncoder();
			const body = events.map((e) => JSON.stringify(fill(e, prompt))).join("\n") + "\n";
			const stream = (text) =>
				new ReadableStream({
					start(c) {
						if (text) c.enqueue(enc.encode(text));
						c.close();
					},
				});
			const ended = Promise.resolve({ code: 0 });
			return { stdout: stream(body), stderr: stream(""), ended, kill() {}, wait: () => ended };
		};
	};
}
