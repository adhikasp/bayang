// The page side of an app: `window.bayang`, a small async API that turns each
// call into one `kernel.exec` in the guest. Pure dispatch — it takes an `exec`
// and returns the object; src/app.mjs supplies the real kernel and the DOM.
//
// Two shapes of exec are in play, and the difference matters:
//   - the page's `sh()` returns `{out, code}` (stdout+stderr merged)
//   - the kernel's `exec()` returns `{stdout, stderr, exitCode}` and THROWS on
//     abort or over-cap
// The bridge asks for the kernel shape (`ExecFn`) and shapes the result itself.
//
// Rules the spike (#2) settled, all of them load-bearing:
//   - `exec`'s `timeout` does NOT bound a running process; the deadline is an
//     `AbortSignal.timeout`, which aborts with PtyError ABORTED. The signal
//     kills the direct child only — a backgrounded grandchild can outlive it,
//     which is why the convention doc says "do not background".
//   - `cwd` is a real exec option (opt 132), so `run()` never puts `cd` in a
//     shell string.
//   - `env` replaces the environment wholesale: every call passes HOME and, for
//     a path, one BAYANG_* variable — a path is never interpolated into the
//     command text.
//   - a non-zero exit resolves `{code, stdout, stderr}`; only abort and
//     over-cap reject.

import { APPS_DIR, APP_HTML_MAX, appDir, validSlug } from "./model.ts";

export type ExecResult = { stdout: unknown; stderr: unknown; exitCode: number | null };

/** What the bridge needs from the kernel: one process, captured output. */
export type ExecFn = (file: string, args: string[], opts: Record<string, unknown>) => Promise<ExecResult>;

export type BridgeOptions = {
	exec: ExecFn;
	/** Absolute guest directory of the open app (`/home/user/apps/<slug>`). */
	appDir: string;
	/** Called after a write with what `write()` changed, for the disk sync. */
	onWrite?: (path: string) => void;
	/** Called once per call, for the viewer's activity log. */
	onCall?: (call: CallRecord) => void;
};

export type CallRecord = {
	/** "run" | "exec" | "read" | "write" | "readBytes" | "list". */
	kind: string;
	/** A one-line, human-readable description for the activity log. */
	label: string;
	/** Milliseconds it took. */
	ms: number;
	/** Exit code, or null when the call was aborted / over cap. */
	code: number | null;
	ok: boolean;
};

export type RunResult = { code: number | null; stdout: string; stderr: string };
export type FileEntry = { name: string; size: number; mtime: number; dir: boolean };

export type Bridge = {
	/** Guest dir of the open app. */
	dir: string;
	run(cmd: string, opts?: RunOpts): Promise<RunResult>;
	exec(file: string, args?: string[], opts?: RunOpts): Promise<RunResult>;
	read(path: string): Promise<string>;
	readBytes(path: string): Promise<Uint8Array>;
	write(path: string, data: string | Uint8Array): Promise<{ path: string; bytes: number }>;
	list(dir?: string): Promise<FileEntry[]>;
	onCleanup(fn: CleanupFn): void;
	/** Internal: run the registered cleanups, in reverse. Called by the page. */
	dispose(): void;
};

export type CleanupFn = () => void;
export type RunOpts = {
	/** Milliseconds; default 30 s, hard max 120 s. */
	timeout?: number;
	/** Bytes; default 2 MiB. Over it the call rejects. */
	maxBuffer?: number;
	/** stdin for `exec`, and for `run` if the command wants it. */
	input?: string | Uint8Array;
};

export const TIMEOUT_DEFAULT = 30000;
export const TIMEOUT_MAX = 120000;
export const MAX_BUFFER_DEFAULT = 2 * 1024 * 1024;
export const MAX_BUFFER_MAX = 16 * 1024 * 1024;
const HOME = "/home/user";
/** Write payloads stay well under the pipe buffer that a single write can push. */
export const WRITE_MAX = APP_HTML_MAX;

/**
 * A path is only ever a path under /home/user. Relative ones resolve against
 * the open app's directory, so an app can say `read("data.json")`; `..` is
 * refused outright rather than resolved, because a guest directory the agent
 * named `..` or a symlink is not worth reasoning about here.
 */
export function resolveGuestPath(p: unknown, dir: string): string | null {
	const raw = String(p ?? "").trim();
	if (!raw || raw.includes("\0")) return null;
	const abs = raw.startsWith("/") ? raw : `${dir}/${raw}`;
	const parts: string[] = [];
	for (const seg of abs.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") return null;
		parts.push(seg);
	}
	const out = `/${parts.join("/")}`;
	if (out !== HOME && !out.startsWith(`${HOME}/`)) return null;
	return out;
}

const clampTimeout = (t: unknown): number => {
	const n = Number(t);
	if (!Number.isFinite(n) || n <= 0) return TIMEOUT_DEFAULT;
	return Math.min(TIMEOUT_MAX, Math.max(250, Math.round(n)));
};
const clampBuffer = (b: unknown): number => {
	const n = Number(b);
	if (!Number.isFinite(n) || n <= 0) return MAX_BUFFER_DEFAULT;
	return Math.min(MAX_BUFFER_MAX, Math.max(4096, Math.round(n)));
};

const dec = (v: unknown): string => (typeof v === "string" ? v : new TextDecoder().decode((v as Uint8Array) ?? new Uint8Array()));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const aborted = (e: unknown): boolean => {
	const m = `${(e as { code?: string })?.code ?? ""} ${errText(e)}`;
	return /ABORTED|aborted|ETIMEDOUT|TimeoutError|timeout/i.test(m);
};

/** Shell snippets, all of which read their path from the environment. */
export const CMD = {
	read: ["f=$BAYANG_PATH", '[ -f "$f" ] || exit 3', "sz=$(wc -c < \"$f\" | tr -d ' ')", '[ "$sz" -le "$BAYANG_MAX" ] || exit 4', 'cat "$f"'].join("\n"),
	write: ["p=$BAYANG_PATH", "d=${p%/*}", 'mkdir -p "$d" || exit 5', 'cat > "$p" || exit 6', "wc -c < \"$p\" | tr -d ' '"].join("\n"),
	list: [
		"d=$BAYANG_DIR",
		'[ -d "$d" ] || exit 3',
		'for e in "$d"/* "$d"/.[!.]*; do',
		'  [ -e "$e" ] || [ -L "$e" ] || continue',
		"  n=${e##*/}",
		'  if [ -d "$e" ]; then t=d; s=0; else t=f; s=$(wc -c < "$e" 2>/dev/null | tr -d \' \'); fi',
		'  m=$(date -r "$e" +%s 2>/dev/null || echo 0)',
		'  printf \'%s\\t%s\\t%s\\t%s\\n\' "$t" "${s:-0}" "${m:-0}" "$n"',
		"done",
		"exit 0",
	].join("\n"),
};

/** The list command's output -> entries, hidden files excluded. */
export function parseList(out: unknown): FileEntry[] {
	const rows: FileEntry[] = [];
	for (const line of String(out ?? "").split("\n")) {
		if (!line) continue;
		const f = line.split("\t");
		if (f.length < 4) continue;
		const name = f[3];
		if (!name || name.startsWith(".")) continue;
		const size = Number.parseInt(f[1], 10);
		const mtime = Number.parseInt(f[2], 10);
		rows.push({ name, size: Number.isFinite(size) ? size : 0, mtime: Number.isFinite(mtime) ? mtime : 0, dir: f[0] === "d" });
	}
	rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
	return rows;
}

/** "12 B" style size for an app to show without its own formatter. */
export const sizeLabel = (n: number): string => (n < 1000 ? `${n} B` : n < 1000000 ? `${(n / 1000).toFixed(1)} kB` : `${(n / 1000000).toFixed(1)} MB`);

/** An app embedded straight from a reply is not on the disk: its dir is home. */
export const HOME_DIR = HOME;

export function createBridge({ exec, appDir: dirRaw, onWrite, onCall }: BridgeOptions): Bridge {
	// An app dir is exactly one segment under the apps root: `..` and a nested
	// path are refused here rather than resolved, so no bridge can be built for
	// a directory that is not an app. The guest home itself is the one other
	// legal dir, for an app embedded from a reply (```html-app```): it is not
	// saved anywhere yet, and home is where a person's own shell starts.
	const raw = String(dirRaw ?? "").replace(/\/+$/, "");
	const last = raw.split("/").filter(Boolean).pop() ?? "";
	const slug = raw === appDir(last) ? validSlug(last) : null;
	if (raw !== HOME && (!slug || raw !== appDir(slug))) throw new Error("createBridge: not an app directory");
	const dir = raw === HOME ? HOME : appDir(slug as string);
	const cleanups: CleanupFn[] = [];
	let disposed = false;

	/** One call: a deadline, an abort signal, timing, and the activity record. */
	async function call(
		kind: string,
		label: string,
		file: string,
		args: string[],
		opts: RunOpts & Record<string, unknown>,
		env: Record<string, string>,
	): Promise<ExecResult> {
		if (disposed) throw new Error("this app is closed");
		const timeout = clampTimeout(opts.timeout);
		const maxBuffer = clampBuffer(opts.maxBuffer);
		const signal = AbortSignal.timeout(timeout);
		const t0 = Date.now();
		let rec: CallRecord = { kind, label, ms: 0, code: null, ok: false };
		try {
			const r = await exec(file, args, {
				cwd: dir,
				env: { HOME, ...env },
				timeout,
				maxBuffer,
				signal,
				...(opts.input !== undefined ? { input: opts.input } : {}),
			});
			rec = { ...rec, ms: Date.now() - t0, code: r.exitCode, ok: r.exitCode === 0 };
			return r;
		} catch (e) {
			rec = { ...rec, ms: Date.now() - t0, code: null, ok: false };
			if (aborted(e) || signal.aborted) {
				throw new Error(`${kind} timed out after ${timeout < 1000 ? `${timeout} ms` : `${Math.round(timeout / 1000)}s`} (the command was killed)`);
			}
			if (/ENOBUFS|maxBuffer/i.test(errText(e))) {
				throw new Error(
					`${kind} produced more than ${sizeLabel(maxBuffer)} of output; it was killed. Narrow the command (head, tail, --json with fewer fields).`,
				);
			}
			throw new Error(`${kind} failed: ${errText(e)}`);
		} finally {
			onCall?.(rec);
		}
	}

	const text = (r: ExecResult) => ({ code: r.exitCode, stdout: dec(r.stdout), stderr: dec(r.stderr) });

	const bridge: Bridge = {
		dir,

		async run(cmd, opts = {}) {
			const command = String(cmd ?? "");
			if (!command.trim()) throw new Error("bayang.run: empty command");
			return text(await call("run", command, "sh", ["-lc", command], opts, {}));
		},

		async exec(file, args = [], opts = {}) {
			const prog = String(file ?? "");
			if (!prog) throw new Error("bayang.exec: no program");
			const argv = (Array.isArray(args) ? args : []).map((a) => String(a));
			return text(await call("exec", [prog, ...argv].join(" "), prog, argv, opts, {}));
		},

		async read(path) {
			const p = resolveGuestPath(path, dir);
			if (!p) throw new Error("bayang.read: that path is outside your home directory");
			const r = await call("read", p, "sh", ["-lc", CMD.read], {}, { BAYANG_PATH: p, BAYANG_MAX: String(MAX_BUFFER_DEFAULT) });
			if (r.exitCode === 3) throw new Error(`bayang.read: no such file: ${p}`);
			if (r.exitCode === 4) throw new Error(`bayang.read: ${p} is over ${sizeLabel(MAX_BUFFER_DEFAULT)} (use bayang.readBytes for a picture)`);
			if (r.exitCode !== 0) throw new Error(`bayang.read: ${p}: ${dec(r.stderr).trim() || `exit ${r.exitCode}`}`);
			return dec(r.stdout);
		},

		async readBytes(path) {
			const p = resolveGuestPath(path, dir);
			if (!p) throw new Error("bayang.readBytes: that path is outside your home directory");
			const r = await call("readBytes", p, "sh", ["-lc", CMD.read], { maxBuffer: APP_HTML_MAX + 65536 }, { BAYANG_PATH: p, BAYANG_MAX: String(APP_HTML_MAX) });
			if (r.exitCode === 3) throw new Error(`bayang.readBytes: no such file: ${p}`);
			if (r.exitCode === 4) throw new Error(`bayang.readBytes: ${p} is over ${sizeLabel(APP_HTML_MAX)}`);
			if (r.exitCode !== 0) throw new Error(`bayang.readBytes: ${p}: ${dec(r.stderr).trim() || `exit ${r.exitCode}`}`);
			return r.stdout instanceof Uint8Array ? r.stdout : new TextEncoder().encode(dec(r.stdout));
		},

		async write(path, data) {
			const p = resolveGuestPath(path, dir);
			if (!p) throw new Error("bayang.write: that path is outside your home directory");
			const input =
				typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new TextEncoder().encode(String(data ?? ""));
			if (input.length > WRITE_MAX) throw new Error(`bayang.write: ${sizeLabel(input.length)} is over the ${sizeLabel(WRITE_MAX)} limit`);
			const r = await call("write", p, "sh", ["-lc", CMD.write], { input }, { BAYANG_PATH: p });
			if (r.exitCode === 5) throw new Error(`bayang.write: cannot create the directory for ${p}`);
			if (r.exitCode !== 0) throw new Error(`bayang.write: ${p}: ${dec(r.stderr).trim() || `exit ${r.exitCode}`}`);
			const bytes = Number.parseInt(dec(r.stdout).trim(), 10);
			onWrite?.(p);
			return { path: p, bytes: Number.isFinite(bytes) ? bytes : input.length };
		},

		async list(which) {
			const d = which === undefined || which === "" ? dir : resolveGuestPath(which, dir);
			if (!d) throw new Error("bayang.list: that path is outside your home directory");
			const r = await call("list", `ls ${d}`, "sh", ["-lc", CMD.list], {}, { BAYANG_DIR: d });
			if (r.exitCode === 3) throw new Error(`bayang.list: no such directory: ${d}`);
			if (r.exitCode !== 0) throw new Error(`bayang.list: ${d}: ${dec(r.stderr).trim() || `exit ${r.exitCode}`}`);
			return parseList(r.stdout);
		},

		onCleanup(fn) {
			if (typeof fn === "function") cleanups.push(fn);
		},

		dispose() {
			if (disposed) return;
			disposed = true;
			// Reverse order: a listener registered after the thing it depends on
			// comes off before that thing does.
			for (const fn of cleanups.splice(0).reverse()) {
				try {
					fn();
				} catch {
					/* one app's cleanup must not stop the rest */
				}
			}
		},
	};
	return bridge;
}

/** Unused imports kept honest: APPS_DIR is the root every app path sits under. */
export const appsRoot = APPS_DIR;
