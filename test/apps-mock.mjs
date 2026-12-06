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
		kernel.exec = async (file, args, opts = {}) => {
			const env = opts.env || {};
			const cmd = args?.[1] ?? "";
			const entry = { file, args, env, opts };
			const done = (stdout, exitCode = 0, stderr = "") => ({ stdout, stderr, exitCode });
			window.__execLog.push({ ...entry, at: Date.now() });
			if (file === "python3") {
				// an `exec()` caller, not the shell
				return done(`<${args.join(" ")}>`);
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
					const text = new TextDecoder().decode(opts.input || new Uint8Array());
					tree[p] = text;
					window.__writes = [...(window.__writes || []), { path: p, text }];
					return done(String(new TextEncoder().encode(text).length));
				}
				if (!(p in tree)) return done("", 3);
				const value = tree[p];
				const max = Number(env.BAYANG_MAX || 0);
				const bytes = new TextEncoder().encode(value);
				if (max && bytes.length > max) return done("", 4);
				return done(opts.encoding === "buffer" ? bytes : value);
			}
			if (cmd === "uname -m") return done("aarch64\n");
			if (cmd.startsWith("uname")) return done("aarch64\n");
			return done(`ran: ${cmd}\n`);
		};
		window.__tree = tree;
	};
}
