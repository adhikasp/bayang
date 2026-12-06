// The guest stub for the apps drivers: a kernel whose exec answers the four
// commands the Apps view runs (scan, read a file, list, write) from an
// in-memory tree, so the whole list -> open -> bridge -> teardown path is
// assertable with no key and no boot cost.
//
// Usage, before goto():  ctx.addInitScript(installAppsStub, FILES)
// then:                  await p.evaluate(() => window.__appsStub(window.__kelir.kernel))
//
// `files` maps a guest path to its text. The scan and list commands are parsed
// from the env vars the page passes (BAYANG_APPS / BAYANG_PATH / BAYANG_DIR), so
// the stub fails exactly when the page's env plumbing changes.

export const DEMO_APP = `<!doctype html>
<html><head><title>Machine info</title>
<style>.app-static h1 { color: rgb(10, 20, 30); } #static-out { font-weight: 700; }</style>
</head><body>
<div class="app-static"><h1 id="static-out">static app is here</h1></div>
<script>window.__staticClassic = (window.__staticClassic || 0) + 1;</script>
<script type="module">
  document.getElementById("static-out").textContent = "static app ran";
  window.__staticModule = true;
</script>
</body></html>`;

export const RUN_APP = `<!doctype html><title>Bridge run</title>
<div class="app-run"><pre id="run-out">running…</pre><button id="go">Again</button></div>
<script type="module">
  const out = document.getElementById("run-out");
  const once = async () => { const r = await bayang.run("uname -m"); out.textContent = r.stdout.trim() + " exit=" + r.code; };
  await once();
  document.getElementById("go").addEventListener("click", once);
  bayang.onCleanup(() => { window.__runCleanup = (window.__runCleanup || 0) + 1; });
</script>`;

export const FILES = {
	"/home/user/apps/demo/index.html": DEMO_APP,
	"/home/user/apps/demo/manifest.json": JSON.stringify({ name: "Demo app", description: "A static page", extra: "dropped" }),
	"/home/user/apps/runner/index.html": RUN_APP,
	"/home/user/apps/stray.txt": "not an app",
};

export function installAppsStub(files) {
	window.__execLog = [];
	window.__appsStub = (kernel) => {
		const tree = { ...files };
		const roundtripScan = (root) => {
			const lines = [];
			const names = new Set();
			for (const p of Object.keys(tree)) {
				const rel = p.startsWith(`${root}/`) ? p.slice(root.length + 1) : null;
				if (!rel) continue;
				const [head, ...rest] = rel.split("/");
				if (rest.length === 1 && rest[0] === "index.html") names.add(head);
				else if (rest.length === 0) names.add(`x:${head}`);
			}
			for (const n of names) {
				if (n.startsWith("x:")) {
					lines.push(`x\t${n.slice(2)}`);
					continue;
				}
				if (n.startsWith(".")) continue;
				const html = tree[`${root}/${n}/index.html`] || "";
				const mtime = 1796542184;
				lines.push(`a\t${n}\t${new TextEncoder().encode(html).length}\t${mtime}`);
			}
			return lines.sort().join("\n") + (lines.length ? "\n" : "");
		};
		const roundtripList = (dir) => {
			const out = [];
			const seen = new Set();
			for (const p of Object.keys(tree)) {
				if (!p.startsWith(`${dir}/`)) continue;
				const rel = p.slice(dir.length + 1);
				const head = rel.split("/")[0];
				if (!head || seen.has(head)) continue;
				seen.add(head);
				const dirFlag = rel.includes("/");
				const bytes = dirFlag ? 0 : new TextEncoder().encode(tree[p]).length;
				out.push(`${dirFlag ? "d" : "f"}\t${bytes}\t1796542184\t${head}`);
			}
			return out.join("\n") + (out.length ? "\n" : "");
		};
		// One process. The four commands the Apps code runs are recognised by the
		// BAYANG_* variable they read; a few plain shell commands (what a small app
		// asks for offline) get a canned answer; anything else is echoed back.
		// `signal` is honoured, so a timeout test hangs for real and then aborts
		// the way the kernel does (ABORTED), and an over-cap request rejects with
		// ENOBUFS — the two failure modes the bridge must translate.
		kernel.exec = async (file, args, opts = {}) => {
			const env = opts.env || {};
			const cmd = String(args?.[1] ?? "");
			const done = (stdout, exitCode = 0, stderr = "") => ({ stdout, stderr, exitCode });
			const bin = (v) => new TextEncoder().encode(v);
			window.__execLog.push({ file, args, env, opts: { ...opts, signal: undefined }, at: Date.now() });

			// python3 is a real `exec()` program call, not a shell string: answer it
			// from the script the app wrote beside itself, the way the guest would
			// run it. Only the dogfood script's own output shape is emulated.
			if (file === "python3") {
				const script = `${opts.cwd || ""}/${args[0] || ""}`;
				const src = tree[script] || "";
				if (!src) return done("", 2, `python3: can't open file '${args[0]}'`);
				if (src.includes("statvfs")) {
					const total = 31 * 1024 * 1024 * 1024;
					const free = 19 * 1024 * 1024 * 1024;
					return done(JSON.stringify({ used: total - free, free, path: "/home/user" }));
				}
				return done(`<ran ${args[0]}>`);
			}

			// A command asked to hang: resolve only if the deadline never comes.
			if (cmd.includes("BAYANG_HANG")) {
				await new Promise((_, reject) => {
					const t = setTimeout(() => reject(new Error("stub: BAYANG_HANG resolved, no deadline")), 15000);
					opts.signal?.addEventListener("abort", () => {
						clearTimeout(t);
						const e = new Error("aborted");
						e.code = "ABORTED";
						reject(e);
					});
				});
			}
			// A command that floods: the kernel rejects with ENOBUFS over maxBuffer.
			if (cmd.includes("BAYANG_SPEW")) {
				const e = new Error("exec: output over maxBuffer");
				e.code = "ENOBUFS";
				throw e;
			}
			if (cmd.includes("BAYANG_APPS")) {
				if (!env.BAYANG_APPS) return done("", 1, "no BAYANG_APPS");
				return done(roundtripScan(env.BAYANG_APPS));
			}
			if (cmd.includes("BAYANG_DIR")) {
				if (!env.BAYANG_DIR) return done("", 1, "no BAYANG_DIR");
				return done(roundtripList(env.BAYANG_DIR));
			}
			if (cmd.includes("BAYANG_PATH")) {
				const p = env.BAYANG_PATH;
				if (!p) return done("", 1, "no BAYANG_PATH");
				if (cmd.includes("cat >")) {
					const bytes = opts.input instanceof Uint8Array ? opts.input : bin(String(opts.input ?? ""));
					tree[p] = new TextDecoder().decode(bytes);
					window.__writes = [...(window.__writes || []), { path: p, text: tree[p] }];
					return done(String(bytes.length));
				}
				if (!(p in tree)) return done("", 3, `cat: ${p}: No such file`);
				const bytes = bin(tree[p]);
				if (Number(env.BAYANG_MAX || 0) && bytes.length > Number(env.BAYANG_MAX)) return done("", 4);
				return opts.encoding === "buffer" ? done(bytes) : done(tree[p]);
			}
			// Canned shell answers, for a dogfood app that reads the machine.
			if (/^uname\b/.test(cmd)) return done("Linux bayang aarch64 GNU/Linux\n");
			if (/^\s*df\b/.test(cmd)) return done("/dev/root 29696 11008 18688 37% /home/user\n");
			const cat = /^cat "?([^"\s]+)"?$/.exec(cmd.trim());
			if (cat) return cat[1] in tree ? done(tree[cat[1]]) : done("", 1, `cat: ${cat[1]}`);
			const echo = /^echo\s+(.*)$/.exec(cmd.trim());
			if (echo) return done(echo[1].replace(/^["']|["']$/g, "") + "\n");
			return done(`ran: ${cmd}\n`);
		};
		window.__tree = tree;
	};
}
