import { beforeEach, describe, expect, it, vi } from "vitest";
import { MOUNT_REGISTRY, STYLE_ATTR, WRAPPER_CLASS, mountApp, mountRegistry, planApp, removeAllApps, scopeScript } from "./loader.ts";

const DOC = `<!doctype html>
<html><head><title>Demo</title>
<style>.app-demo p { color: red }</style>
<style>body { outline: 1px solid red }</style>
<link rel="stylesheet" href="theme.css">
</head><body>
<h1 class="hdr">Hi</h1>
<p id="out">pending</p>
<script>window.__log.push("classic-1")</script>
<script type="module">window.__log.push("module-1")</script>
<script type="text/javascript">window.__log.push("classic-2")</script>
</body></html>`;

let root: HTMLElement;
beforeEach(() => {
	document.head.replaceChildren();
	document.body.replaceChildren();
	root = document.createElement("div");
	root.id = "app-root";
	document.body.append(root);
	(globalThis as unknown as { __log: string[] }).__log = [];
	(window as unknown as { __log: string[] }).__log = [];
});

describe("planApp", () => {
	it("ignores the document wrappers and splits styles, body and scripts", () => {
		const plan = planApp(DOC, "demo");
		expect(plan.slug).toBe("demo");
		expect(plan.styles).toHaveLength(2);
		expect(plan.styles[0]).toContain(".app-demo p");
		expect(plan.bodyHtml).toContain('<h1 class="hdr">Hi</h1>');
		expect(plan.bodyHtml).not.toContain("<script");
		expect(plan.bodyHtml).not.toContain("<!doctype");
		expect(plan.scripts.map((s) => s.kind)).toEqual(["classic", "module", "classic"]);
		expect(plan.links).toEqual(["theme.css"]);
	});
	it("accepts a fragment with no head or body tag", () => {
		const plan = planApp("<div id='x'>hi</div><script>1</script>", "frag");
		expect(plan.bodyHtml).toContain("hi");
		expect(plan.scripts).toHaveLength(1);
	});
	it("treats any non-module type as classic", () => {
		expect(planApp('<script type="text/javascript">1</script>', "x").scripts[0].kind).toBe("classic");
		expect(planApp('<script type="MODULE">1</script>', "x").scripts[0].kind).toBe("module");
		expect(planApp("<script>1</script>", "x").scripts[0].kind).toBe("classic");
	});
	it("notes a src script instead of silently dropping it", () => {
		const plan = planApp('<script src="./app.js"></script>', "x");
		expect(plan.scripts[0].src).toBe("./app.js");
	});
	it("survives an empty document", () => {
		expect(planApp("", "empty")).toEqual({ slug: "empty", styles: [], bodyHtml: "", scripts: [], links: [] });
	});
});

describe("mountApp", () => {
	const noImport = () => vi.fn(async () => ({}));
	/** A browser runs an inserted inline script; jsdom under vitest does not. */
	const inertClassic = () => {};
	it("puts tagged styles in the head and one wrapper in the root", async () => {
		const mounted = mountApp(planApp(DOC, "demo"), {
			slug: "demo",
			root,
			head: document.head,
			importModule: noImport(),
			blobUrl: () => "blob:1",
			revoke: () => {},
			runClassic: () => {},
		});
		await mounted.ready;
		const styles = document.head.querySelectorAll(`style[${STYLE_ATTR}="demo"]`);
		expect(styles).toHaveLength(2);
		expect(root.children).toHaveLength(1);
		expect(root.firstElementChild?.className).toBe(WRAPPER_CLASS("demo"));
		expect(root.querySelector("#out")?.textContent).toBe("pending");
	});
	it("runs classic scripts in order and awaits each module before the next", async () => {
		// jsdom under vitest does not execute an inserted script, so the classic
		// run is injected: the contract under test is the ORDER of insertion, and
		// that a module's import is awaited before the next script is inserted.
		const order: string[] = [];
		const plan = planApp('<script>one</script><script type="module">two</script><script>three</script>', "s");
		const mounted = mountApp(plan, {
			slug: "s",
			root,
			head: document.head,
			blobUrl: (code) => `blob:${code}`,
			revoke: () => {},
			runClassic: (node) => {
				order.push(`classic:${node.textContent}`);
			},
			importModule: async (url) => {
				order.push(`module-start:${url.slice(5)}`);
				await new Promise((r) => setTimeout(r, 5));
				order.push(`module-end:${url.slice(5)}`);
			},
		});
		await mounted.ready;
		expect(order).toEqual(["classic:one", "module-start:two", "module-end:two", "classic:three"]);
	});
	it("revokes the blob URL after a module import, and after a failure", async () => {
		const revoke = vi.fn();
		const ok = mountApp(planApp('<script type="module">1</script>', "m"), {
			slug: "m",
			root,
			head: document.head,
			blobUrl: () => "blob:ok",
			revoke,
			runClassic: inertClassic,
			importModule: async () => ({}),
		});
		await ok.ready;
		expect(revoke).toHaveBeenCalledWith("blob:ok");
		const bad = mountApp(planApp('<script type="module">throw 1</script>', "m2"), {
			slug: "m2",
			root,
			head: document.head,
			blobUrl: () => "blob:bad",
			revoke,
			importModule: async () => {
				throw new Error("boom");
			},
		});
		await bad.ready;
		expect(revoke).toHaveBeenCalledWith("blob:bad");
	});
	it("records a failing script without unmounting the app", async () => {
		const mounted = mountApp(planApp(DOC, "demo"), {
			slug: "demo",
			root,
			head: document.head,
			blobUrl: () => "blob:x",
			revoke: () => {},
			runClassic: inertClassic,
			importModule: async () => {
				throw new Error("module blew up");
			},
		});
		await mounted.ready;
		expect(mounted.failed).toEqual({ kind: "module", message: "module blew up" });
		expect(root.querySelector("#out")).not.toBeNull();
	});
	it("does not run a src script and says why", async () => {
		const mounted = mountApp(planApp('<script src="x.js"></script>', "s"), {
			slug: "s",
			root,
			head: document.head,
			importModule: noImport(),
			runClassic: inertClassic,
		});
		await mounted.ready;
		expect(mounted.failed?.message).toMatch(/inline it/);
	});
	it("destroy removes exactly the tagged styles and the wrapper", async () => {
		const keep = document.createElement("style");
		keep.textContent = "/* page's own */";
		document.head.append(keep);
		const neighbour = document.createElement("div");
		neighbour.id = "chat";
		root.after(neighbour);
		const mounted = mountApp(planApp(DOC, "demo"), {
			slug: "demo",
			root,
			head: document.head,
			importModule: noImport(),
			blobUrl: () => "b",
			revoke: () => {},
			runClassic: inertClassic,
		});
		await mounted.ready;
		mounted.destroy();
		expect(document.head.querySelectorAll(`style[${STYLE_ATTR}]`)).toHaveLength(0);
		expect(document.head.contains(keep)).toBe(true);
		expect(root.children).toHaveLength(0);
		expect(document.getElementById("chat")).toBe(neighbour);
	});
	it("two apps in a row leave no style from the first behind", async () => {
		const a = mountApp(planApp(DOC, "one"), {
			slug: "one",
			root,
			head: document.head,
			importModule: noImport(),
			blobUrl: () => "b",
			revoke: () => {},
			runClassic: inertClassic,
		});
		await a.ready;
		a.destroy();
		const b = mountApp(planApp(DOC, "two"), {
			slug: "two",
			root,
			head: document.head,
			importModule: noImport(),
			blobUrl: () => "b",
			revoke: () => {},
			runClassic: inertClassic,
		});
		await b.ready;
		expect([...document.head.querySelectorAll(`style[${STYLE_ATTR}]`)].map((n) => n.getAttribute(STYLE_ATTR))).toEqual(["two", "two"]);
	});
});

describe("removeAllApps", () => {
	/** A browser runs an inserted inline script; jsdom under vitest does not. */
	const inertClassic = () => {};
	it("clears every tagged style and the root", async () => {
		mountApp(planApp(DOC, "one"), {
			slug: "one",
			root,
			head: document.head,
			importModule: async () => ({}),
			blobUrl: () => "b",
			revoke: () => {},
			runClassic: inertClassic,
		});
		removeAllApps(document, root);
		expect(document.head.querySelectorAll(`style[${STYLE_ATTR}]`)).toHaveLength(0);
		expect(root.childNodes).toHaveLength(0);
	});
});

describe("the per-mount bayang binding", () => {
	const inert = () => {};
	/** The text of the one classic script a mount inserted (jsdom will not run it). */
	const captured = (code: string, binding?: object, kind: "classic" | "module" = "classic") => {
		let text = "";
		const mounted = mountApp(planApp(kind === "classic" ? `<script>${code}</script>` : `<script type="module">${code}</script>`, "b"), {
			slug: "b",
			root,
			head: document.head,
			binding,
			runClassic: (node) => {
				text = node.textContent ?? "";
			},
			importModule: async () => ({}),
			blobUrl: (c) => {
				text = c;
				return "blob:x";
			},
			revoke: () => {},
		});
		return { mounted, text: () => text };
	};

	it("scopes a classic script to a function taking `bayang`", async () => {
		const b = { run: async () => {} };
		const { mounted, text } = captured("bayang.run('uname');", b);
		await mounted.ready;
		expect(text()).toMatch(/^\(function \(bayang\) \{/);
		expect(text()).toContain("bayang.run('uname')");
		expect(text()).toContain(MOUNT_REGISTRY);
	});
	it("leaves a script alone when the mount has no binding (the viewer)", async () => {
		const { mounted, text } = captured("bayang.run('x')");
		await mounted.ready;
		expect(text()).toBe("bayang.run('x')");
	});
	it("drops a trailing top-level return that a function body would reject", () => {
		expect(scopeScript("classic", "if (x) { go() }\nreturn;", "m1", true)).not.toMatch(/return;?\s*\n\}\)\(/);
		// and a return in the middle stays: one that the app's own function owns.
		expect(scopeScript("classic", "function f() { return 1 }", "m1", true)).toContain("return 1");
	});
	it("declares the module's binding out of the registry, ahead of its own code", () => {
		const out = scopeScript("module", "const a = 1;\nawait go();", "m1", true);
		expect(out).toContain(`globalThis.${MOUNT_REGISTRY}.get("m1")`);
		expect(out.indexOf("const bayang")).toBeLessThan(out.indexOf("const a = 1;"));
	});
	it("skips leading comments and imports, so the binding is initialised first", () => {
		for (const lead of ["// a note\n", "/* block */\n", "/* multi\nline */\n"]) {
			const out = scopeScript("module", `${lead}const x = 1;`, "m9", true);
			expect(out.startsWith(lead), lead).toBe(true);
			expect(out.slice(lead.length).startsWith(`\nconst bayang = globalThis.${MOUNT_REGISTRY}.get("m9");`), lead).toBe(true);
			expect(out).toContain("const x = 1;");
		}
		// an `import` line (declarations hoist, but nothing may read bayang earlier)
		const withImport = scopeScript("module", "import a from './a.js';\nawait a();", "m2", true);
		expect(withImport.indexOf("const bayang")).toBeGreaterThan(withImport.indexOf("./a.js"));
		expect(withImport.indexOf("const bayang")).toBeLessThan(withImport.indexOf("await a();"));
	});
	it("registers the bridge for the mount's scripts and drops it on destroy", () => {
		const b1 = { id: "one" };
		const b2 = { id: "two" };
		const m1 = mountApp(planApp("<p>a</p>", "a"), {
			slug: "a",
			root,
			head: document.head,
			binding: b1,
			mountId: "mount-one",
			runClassic: inert,
			importModule: async () => ({}),
		});
		const m2 = mountApp(planApp("<p>b</p>", "b"), {
			slug: "b",
			root,
			head: document.head,
			binding: b2,
			mountId: "mount-two",
			runClassic: inert,
			importModule: async () => ({}),
		});
		expect(mountRegistry().get("mount-one")).toBe(b1);
		expect(mountRegistry().get("mount-two")).toBe(b2);
		m1.destroy();
		expect(mountRegistry().has("mount-one")).toBe(false);
		expect(mountRegistry().get("mount-two")).toBe(b2);
		m2.destroy();
		expect(mountRegistry().has("mount-two")).toBe(false);
	});
	it("gives each mount its own style tags, so one teardown keeps the other's CSS", () => {
		const opts = { slug: "demo", root, head: document.head, runClassic: inert, importModule: async () => ({}) };
		const a = mountApp(planApp("<style>.app-demo p{color:red}</style><p>a</p>", "demo"), opts);
		const b = mountApp(planApp("<style>.app-demo p{color:red}</style><p>b</p>", "demo"), opts);
		expect(a.mountId).not.toBe(b.mountId);
		expect(document.head.querySelectorAll(`style[${STYLE_ATTR}="demo"]`)).toHaveLength(2);
		a.destroy();
		const left = [...document.head.querySelectorAll(`style[${STYLE_ATTR}="demo"]`)];
		expect(left).toHaveLength(1);
		expect(left[0].getAttribute("data-app-mount")).toBe(b.mountId);
		expect(root.querySelector(`[data-app-mount="${b.mountId}"]`)).not.toBeNull();
		b.destroy();
	});
	it("a module's binding is a real lexical one, not the global", () => {
		const b = { who: "mine" };
		mountRegistry().set("m-mod", b);
		globalThis.window = globalThis.window ?? ({} as never);
		const wrapped = scopeScript("module", "export const got = bayang.who;", "m-mod", true);
		const url = `data:text/javascript,${encodeURIComponent(wrapped)}`;
		return import(/* @vite-ignore */ url).then((m) => {
			expect(m.got).toBe("mine");
			mountRegistry().delete("m-mod");
		});
	});
	it("a classic script's binding is a real lexical one, not the global", () => {
		// The wrapper is what makes `bayang` in the script's own top level the
		// mount's bridge; a later `window.bayang = …` cannot move it.
		const b = { who: "mine" };
		mountRegistry().set("m-real", b);
		const wrapped = scopeScript("classic", "return bayang.who;", "m-real", true);
		const got = new Function(`return ${wrapped}`)();
		expect(got).toBe("mine");
		mountRegistry().delete("m-real");
		// Without a mount in the registry the same script sees nothing, never
		// the viewer's bridge: the binding is looked up by mount id.
		expect(() => new Function(`return ${wrapped}`)()).toThrow();
	});
});
