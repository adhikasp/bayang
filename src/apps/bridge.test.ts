import { describe, expect, it, vi } from "vitest";
import { CMD, MAX_BUFFER_DEFAULT, TIMEOUT_DEFAULT, TIMEOUT_MAX, WRITE_MAX, createBridge, parseList, resolveGuestPath, sizeLabel } from "./bridge.ts";

type Call = { file: string; args: string[]; opts: Record<string, unknown> };

/** A kernel stand-in: records every exec and answers from a script. */
function fakeExec(
	answer: (c: Call) => Partial<{ stdout: unknown; stderr: unknown; exitCode: number | null }> | Error = () => ({ stdout: "", stderr: "", exitCode: 0 }),
) {
	const calls: Call[] = [];
	const exec = vi.fn(async (file: string, args: string[], opts: Record<string, unknown>) => {
		const c = { file, args, opts };
		calls.push(c);
		const r = answer(c);
		if (r instanceof Error) throw r;
		return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? 0 };
	});
	return { exec, calls };
}

const DIR = "/home/user/apps/demo";
const bridgeFor = (exec: ReturnType<typeof fakeExec>["exec"], extra = {}) => createBridge({ exec, appDir: DIR, ...extra });

describe("paths", () => {
	it("resolves a relative path against the app dir", () => {
		expect(resolveGuestPath("data.json", DIR)).toBe(`${DIR}/data.json`);
		expect(resolveGuestPath("./a/b.txt", DIR)).toBe(`${DIR}/a/b.txt`);
	});
	it("keeps an absolute path inside the home", () => {
		expect(resolveGuestPath("/home/user/notes.md", DIR)).toBe("/home/user/notes.md");
		expect(resolveGuestPath("/home/user", DIR)).toBe("/home/user");
	});
	it("refuses anything that escapes the home", () => {
		for (const p of ["/etc/passwd", "/home/user/../etc/passwd", "../x", "/home/username/x", "", "   ", "/home/user/a/../../b", "a\0b"]) {
			expect(resolveGuestPath(p, DIR), p).toBeNull();
		}
		expect(resolveGuestPath(null, DIR)).toBeNull();
	});
	it("refuses an app dir that is not a slug, so no bridge is built for it", () => {
		expect(() => createBridge({ exec: vi.fn(), appDir: "/home/user/apps/../etc" })).toThrow();
		expect(() => createBridge({ exec: vi.fn(), appDir: "/home/user/apps/Bad Slug" })).toThrow();
		expect(bridgeFor(fakeExec().exec).dir).toBe(DIR);
	});
	it("accepts the guest home, for an app embedded straight from a reply", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "x", stderr: "", exitCode: 0 }));
		const b = createBridge({ exec, appDir: "/home/user/" });
		expect(b.dir).toBe("/home/user");
		await b.run("pwd");
		expect(calls[0].opts.cwd).toBe("/home/user");
		// a relative path resolves against the home, and the guard still holds
		await expect(b.read("../../etc/passwd")).rejects.toThrow();
		expect(calls).toHaveLength(1);
		await b.read("notes.md");
		expect(calls[calls.length - 1]?.opts.env).toEqual({ HOME: "/home/user", BAYANG_PATH: "/home/user/notes.md", BAYANG_MAX: String(MAX_BUFFER_DEFAULT) });
		// and nothing else: a home-scoped bridge is not a licence for any dir
		expect(() => createBridge({ exec: vi.fn(), appDir: "/home/user/a/b" })).toThrow();
		expect(() => createBridge({ exec: vi.fn(), appDir: "/home/users" })).toThrow();
	});
});

describe("run", () => {
	it("is one sh -lc with cwd, a deadline, and only HOME in the env", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "hi\n", stderr: "", exitCode: 0 }));
		const r = await bridgeFor(exec).run("uname -a");
		expect(r).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
		expect(calls).toHaveLength(1);
		const [c] = calls;
		expect(c.file).toBe("sh");
		expect(c.args).toEqual(["-lc", "uname -a"]);
		expect(c.opts.cwd).toBe(DIR);
		expect(c.opts.env).toEqual({ HOME: "/home/user" });
		expect(c.opts.timeout).toBe(TIMEOUT_DEFAULT);
		expect(c.opts.maxBuffer).toBe(MAX_BUFFER_DEFAULT);
		expect((c.opts.signal as AbortSignal).aborted).toBe(false);
	});
	it("never puts the key or the machine env in a call", async () => {
		const { exec, calls } = fakeExec();
		await bridgeFor(exec).run("env | sort");
		const env = calls[0].opts.env as Record<string, string>;
		expect(env.OPENROUTER_API_KEY).toBeUndefined();
		expect(Object.keys(env)).toEqual(["HOME"]);
	});
	it("resolves a non-zero exit instead of throwing", async () => {
		const { exec } = fakeExec(() => ({ stdout: "out", stderr: "err", exitCode: 7 }));
		await expect(bridgeFor(exec).run("false")).resolves.toEqual({ code: 7, stdout: "out", stderr: "err" });
	});
	it("clamps a timeout and a buffer to the documented caps", async () => {
		const { exec, calls } = fakeExec();
		const b = bridgeFor(exec);
		await b.run("x", { timeout: 999_999, maxBuffer: 999_999_999 });
		expect(calls[0].opts.timeout).toBe(TIMEOUT_MAX);
		expect(calls[0].opts.maxBuffer).toBe(16 * 1024 * 1024);
		await b.run("x", { timeout: 0, maxBuffer: -1 });
		expect(calls[1].opts.timeout).toBe(TIMEOUT_DEFAULT);
		expect(calls[1].opts.maxBuffer).toBe(MAX_BUFFER_DEFAULT);
	});
	it("rejects an empty command without an exec", async () => {
		const { exec, calls } = fakeExec();
		await expect(bridgeFor(exec).run("   ")).rejects.toThrow(/empty command/);
		expect(calls).toHaveLength(0);
	});
	it("turns an abort into a readable timeout error", async () => {
		const { exec } = fakeExec(() => Object.assign(new Error("kwtty: exec() was aborted; the program got SIGKILL"), { code: "ABORTED" }));
		await expect(bridgeFor(exec).run("sleep 60", { timeout: 500 })).rejects.toThrow("run timed out after 500 ms (the command was killed)");
	});
	it("turns an over-cap kill into a readable error naming the cap", async () => {
		const { exec } = fakeExec(() =>
			Object.assign(new Error("kwtty: stdout went over maxBuffer (2097152 bytes); the program got SIGKILL"), { code: "ENOBUFS" }),
		);
		await expect(bridgeFor(exec).run("head -c 999999999 /dev/zero")).rejects.toThrow(/more than 2\.1 MB of output.*killed/);
	});
	it("reports every call to onCall, with its timing and exit code", async () => {
		const seen: { kind: string; label: string; code: number | null; ok: boolean }[] = [];
		const { exec } = fakeExec(() => ({ stdout: "", exitCode: 3 }));
		await bridgeFor(exec, { onCall: (c: { kind: string; label: string; code: number | null; ok: boolean }) => seen.push(c) }).run("ls /nope");
		expect(seen).toEqual([{ kind: "run", label: "ls /nope", code: 3, ok: false, ms: expect.any(Number) }]);
	});
});

describe("exec", () => {
	it("passes argv verbatim, so an argument needs no quoting", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "{}", exitCode: 0 }));
		const r = await bridgeFor(exec).exec("python3", ["tool.py", "--name", "a b; rm -rf /", "--json"], { input: "stdin" });
		expect(r.stdout).toBe("{}");
		expect(calls[0].file).toBe("python3");
		expect(calls[0].args).toEqual(["tool.py", "--name", "a b; rm -rf /", "--json"]);
		expect(calls[0].opts.input).toBe("stdin");
		expect(calls[0].opts.cwd).toBe(DIR);
	});
	it("stringifies numbers and refuses an empty program", async () => {
		const { exec, calls } = fakeExec();
		const b = bridgeFor(exec);
		await b.exec("sh", [1, 2] as unknown as string[]);
		expect(calls[0].args).toEqual(["1", "2"]);
		await expect(b.exec("")).rejects.toThrow(/no program/);
	});
});

describe("read", () => {
	it("cats through a guarded shell, the path in the env only", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "hello", exitCode: 0 }));
		await expect(bridgeFor(exec).read("note.txt")).resolves.toBe("hello");
		const [c] = calls;
		expect(c.args[0]).toBe("-lc");
		expect(c.args[1]).toBe(CMD.read);
		expect(c.args[1]).not.toContain("note.txt"); // never interpolated
		expect(c.opts.env).toMatchObject({ BAYANG_PATH: `${DIR}/note.txt`, HOME: "/home/user" });
	});
	it("names the file when the guest says 3 (missing) and the cap when 4", async () => {
		const b = bridgeFor(fakeExec(() => ({ exitCode: 3 })).exec);
		await expect(b.read("gone.txt")).rejects.toThrow(/no such file: .*gone.txt/);
		const b4 = bridgeFor(fakeExec(() => ({ exitCode: 4 })).exec);
		await expect(b4.read("big.bin")).rejects.toThrow(/over 2\.1 MB/);
	});
	it("refuses a path outside the home without an exec", async () => {
		const { exec, calls } = fakeExec();
		await expect(bridgeFor(exec).read("/etc/shadow")).rejects.toThrow(/outside your home/);
		expect(calls).toHaveLength(0);
	});
	it("decodes a buffer answer too", async () => {
		const { exec } = fakeExec(() => ({ stdout: new TextEncoder().encode("bytes"), exitCode: 0 }));
		await expect(bridgeFor(exec).read("a.txt")).resolves.toBe("bytes");
	});
});

describe("readBytes", () => {
	it("asks for a buffer with the app-html cap", async () => {
		const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const { exec, calls } = fakeExec(() => ({ stdout: bytes, exitCode: 0 }));
		const out = await bridgeFor(exec).readBytes("shot.png");
		expect(out).toBeInstanceOf(Uint8Array);
		expect([...out]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(calls[0].opts.env).toMatchObject({ BAYANG_PATH: `${DIR}/shot.png`, BAYANG_MAX: String(5 * 1024 * 1024) });
	});
	it("surfaces 3 and 4 like read", async () => {
		await expect(bridgeFor(fakeExec(() => ({ exitCode: 3 })).exec).readBytes("x.png")).rejects.toThrow(/no such file/);
		await expect(bridgeFor(fakeExec(() => ({ exitCode: 4 })).exec).readBytes("x.png")).rejects.toThrow(/over 5\.2 MB/);
	});
});

describe("write", () => {
	it("pipes stdin to cat and reports the bytes the guest counted", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "6\n", exitCode: 0 }));
		const r = await bridgeFor(exec).write("notes/a.txt", "hello\n");
		expect(r).toEqual({ path: `${DIR}/notes/a.txt`, bytes: 6 });
		expect(calls[0].args).toEqual(["-lc", CMD.write]);
		expect(new TextDecoder().decode(calls[0].opts.input as Uint8Array)).toBe("hello\n");
		expect(calls[0].args[1]).not.toContain("notes/a.txt");
	});
	it("tells the page to sync the disk, once per successful write", async () => {
		const onWrite = vi.fn();
		await bridgeFor(fakeExec(() => ({ stdout: "1", exitCode: 0 })).exec, { onWrite }).write("a.txt", "x");
		expect(onWrite).toHaveBeenCalledWith(`${DIR}/a.txt`);
		const onWrite2 = vi.fn();
		await expect(bridgeFor(fakeExec(() => ({ exitCode: 6 })).exec, { onWrite: onWrite2 }).write("a.txt", "x")).rejects.toThrow();
		expect(onWrite2).not.toHaveBeenCalled();
	});
	it("refuses an over-size payload before any exec", async () => {
		const { exec, calls } = fakeExec();
		await expect(bridgeFor(exec).write("big.txt", "x".repeat(WRITE_MAX + 1))).rejects.toThrow(/over the 5\.2 MB limit/);
		expect(calls).toHaveLength(0);
	});
	it("refuses a path outside the home", async () => {
		await expect(bridgeFor(fakeExec().exec).write("/etc/passwd", "x")).rejects.toThrow(/outside your home/);
	});
});

describe("list", () => {
	const OUT = ["d\t0\t1796542184\tsub", "f\t1300\t1796542184\tindex.html", "f\t5\t1796542184\t.hidden", "f\t9\t1796542184\ta b.txt"].join("\n");
	it("defaults to the app dir and hides dotfiles", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: OUT, exitCode: 0 }));
		const rows = await bridgeFor(exec).list();
		expect(rows.map((r) => r.name)).toEqual(["sub", "a b.txt", "index.html"]); // dirs first, then by name
		expect(calls[0].opts.env).toMatchObject({ BAYANG_DIR: DIR });
	});
	it("takes a relative or absolute directory", async () => {
		const { exec, calls } = fakeExec(() => ({ stdout: "", exitCode: 0 }));
		const b = bridgeFor(exec);
		await b.list("data");
		expect(calls[0].opts.env).toMatchObject({ BAYANG_DIR: `${DIR}/data` });
		await b.list("/home/user/uploads");
		expect(calls[1].opts.env).toMatchObject({ BAYANG_DIR: "/home/user/uploads" });
	});
	it("names a missing directory and refuses an escape", async () => {
		await expect(bridgeFor(fakeExec(() => ({ exitCode: 3 })).exec).list("nope")).rejects.toThrow(/no such directory/);
		await expect(bridgeFor(fakeExec().exec).list("/etc")).rejects.toThrow(/outside your home/);
	});
});

describe("parseList", () => {
	it("reads type, size, mtime, name and drops hidden entries", () => {
		expect(parseList("d\t0\t1\tsub\nf\t42\t2\t.hidden\nf\t7\t3\tx.txt\njunk\n")).toEqual([
			{ name: "sub", size: 0, mtime: 1, dir: true },
			{ name: "x.txt", size: 7, mtime: 3, dir: false },
		]);
	});
	it("survives an empty answer", () => {
		expect(parseList("")).toEqual([]);
		expect(parseList(null)).toEqual([]);
	});
});

describe("cleanups", () => {
	it("run in reverse, once, and a throw does not stop the rest", async () => {
		const order: string[] = [];
		const b = bridgeFor(fakeExec().exec);
		b.onCleanup(() => order.push("a"));
		b.onCleanup(() => order.push("b"));
		b.onCleanup(() => {
			throw new Error("boom");
		});
		b.onCleanup(() => order.push("c"));
		b.dispose();
		b.dispose();
		expect(order).toEqual(["c", "b", "a"]);
	});
	it("a call after dispose is refused", async () => {
		const { exec, calls } = fakeExec();
		const b = bridgeFor(exec);
		b.dispose();
		await expect(b.run("echo hi")).rejects.toThrow(/closed/);
		expect(calls).toHaveLength(0);
	});
	it("ignores a non-function", () => {
		const b = bridgeFor(fakeExec().exec);
		expect(() => b.onCleanup(null as unknown as () => void)).not.toThrow();
		b.dispose();
	});
});

describe("sizeLabel", () => {
	it("is readable at every scale", () => {
		expect(sizeLabel(12)).toBe("12 B");
		expect(sizeLabel(1300)).toBe("1.3 kB");
		expect(sizeLabel(2_400_000)).toBe("2.4 MB");
	});
});
