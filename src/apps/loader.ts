// Direct load: an app's HTML lands in the bayang page's own DOM (no iframe), so
// this module does the unwrapping and is explicit about what that costs.
//
// Two halves, split so the DOM-free half is unit-testable: `planApp` reads the
// parsed document and says what must be inserted and in what order;
// `mountApp` performs it against a real document. `unmountApp` undoes exactly
// what mount added: the tagged <style> nodes and the wrapper — and nothing else,
// because a script that already ran cannot be unloaded. Globals, listeners and
// timers an app leaves behind are the app's job, via `bayang.onCleanup`.
//
// Ordering (verified in the guest-page spike, #2): classic scripts run as soon
// as they are inserted, so they are inserted one at a time; a module script is
// imported from a blob URL and awaited before the next script is inserted. That
// keeps document order even when a module body awaits.
//
// ## One mount, one `bayang`
//
// The viewer app and every app embedded in a chat mount the same way, so
// `window.bayang` — one global, one app — is no longer enough: two mounts would
// fight over it and the second would inherit the first's cleanups. Each mount
// therefore gets its own bridge, handed to its scripts as a *binding*:
//
//   - a classic script is inserted as a function body called with `bayang` as
//     its argument, which is an ordinary lexical binding: `bayang.run(…)` at
//     the top level of the script resolves to it, and a later `window.bayang = …`
//     by the app does not move it;
//   - a module is rewritten once, before its blob URL is made, to import the
//     bridge and declare `bayang` in module scope, where it wins over
//     `window.bayang` for the module's own top level.
//
// The limits are real and documented in image/docs/apps.md: a script that never
// says `bayang` (a bare `run(…)`, or `window.bayang` explicitly) reads the
// global — which is the viewer's bridge while the viewer is open and the first
// live embed's otherwise — and a callback that runs after the app was torn down
// (a `setTimeout` never registered with onCleanup) reads that same global, which
// by then belongs to somebody else or to nobody. Only a mount's own scripts get
// the guaranteed binding; onCleanup is what makes the rest correct.

export type ScriptKind = "classic" | "module";

export type AppPlan = {
	slug: string;
	/** Inline CSS text, in document order. */
	styles: string[];
	/** Body HTML to place inside the wrapper (scripts removed). */
	bodyHtml: string;
	/** Scripts, in document order. */
	scripts: { kind: ScriptKind; code: string; src: string }[];
	/** <link rel=stylesheet> hrefs that are not inlineable — reported, not loaded. */
	links: string[];
};

export const WRAPPER_CLASS = (slug: string): string => `app-${slug}`;
export const STYLE_ATTR = "data-bayang-app";

/**
 * Parse an app's HTML and say what goes where. Anything outside <head>/<body>
 * (doctype, <html>, comments) is ignored: the page supplies those. A document
 * without <head> or <body> (a fragment, which is legal HTML) still works: the
 * parser builds them.
 *
 * Scripts and styles are collected from the WHOLE document, in document order,
 * because HTML parsing puts a leading `<script>`/`<style>` in <head>: `<title>`
 * followed by `<script>` is the most natural way to write an app, and looking
 * only at <body> would silently drop its script.
 */
export function planApp(html: unknown, slug: string, doc?: Document): AppPlan {
	const source = String(html ?? "");
	const parse = doc ?? (typeof DOMParser !== "undefined" ? new DOMParser().parseFromString(source, "text/html") : null);
	if (!parse) return { slug, styles: [], bodyHtml: source, scripts: [], links: [] };
	const rootEl = parse.documentElement ?? parse.body;

	const styles: string[] = [];
	for (const node of Array.from(rootEl?.querySelectorAll("style") ?? [])) styles.push(node.textContent ?? "");

	const links: string[] = [];
	const external: string[] = [];
	for (const node of Array.from(rootEl?.querySelectorAll('link[rel="stylesheet"]') ?? [])) {
		const href = node.getAttribute("href") ?? "";
		// An absolute URL is the app's own business (a CDN, a webfont); a
		// relative one would resolve against bayang's page, not the guest disk,
		// so it is reported and dropped rather than quietly fetching garbage.
		if (/^(https?:)?\/\//i.test(href)) external.push(href);
		else if (href) links.push(href);
	}

	const scripts: AppPlan["scripts"] = [];
	const body = parse.body;
	if (!body) return { slug, styles, bodyHtml: "", scripts, links };
	for (const node of Array.from(rootEl?.querySelectorAll("script") ?? [])) {
		const kind: ScriptKind = (node.getAttribute("type") ?? "").toLowerCase() === "module" ? "module" : "classic";
		const src = node.getAttribute("src") ?? "";
		scripts.push({ kind, code: node.textContent ?? "", src });
	}
	// Scripts and the styles already collected are removed from the tree the
	// HTML is serialised from, so the wrapper can never re-execute a script or
	// apply a duplicated style behind our back. Only <body> content is kept: the
	// wrapper replaces <body>, not the page's <head>.
	const clone = body.cloneNode(true) as HTMLElement;
	for (const node of Array.from(clone.querySelectorAll("script, style"))) node.remove();
	for (const node of Array.from(clone.querySelectorAll('link[rel="stylesheet"]'))) {
		const href = node.getAttribute("href") ?? "";
		if (!/^(https?:)?\/\//i.test(href)) node.remove();
	}
	return { slug, styles, bodyHtml: clone.innerHTML, scripts, links };
}

export type MountOptions = {
	slug: string;
	root: HTMLElement;
	/** Where tagged styles go; the real page's <head>. */
	head: HTMLElement;
	/**
	 * This mount's own bridge, handed to its scripts as the `bayang` binding
	 * (see the header). Omitted, the scripts read `window.bayang` and the mount
	 * is a child of one: the viewer keeps one live app and releases it itself.
	 */
	binding?: object;
	/**
	 * A unique id for this mount, its style tags and its scripts. Defaults to a
	 * fresh one, so two embeds of one app never share a style tag and a teardown
	 * of one cannot take the other's CSS with it.
	 */
	mountId?: string;
	/** The blob URL factory, injectable for tests (jsdom has no import()). */
	blobUrl?: (code: string) => string;
	/** Import a module URL; injectable for tests. */
	importModule?: (url: string) => Promise<unknown>;
	revoke?: (url: string) => void;
	/**
	 * Insert a classic script, returning when it has run. The default appends an
	 * inline <script> to the wrapper; injected in tests, where the DOM is inert.
	 */
	runClassic?: (node: HTMLScriptElement) => void | Promise<void>;
};

export type MountedApp = {
	slug: string;
	/** This mount's id: its style tags carry it, and its registry entry does. */
	mountId: string;
	/** Runs every module script's import, in order; resolves when they settle. */
	ready: Promise<void>;
	/** Removes tagged styles and the wrapper; no window globals are touched. */
	destroy(): void;
	/** A script that failed to load, if any (the app is still mounted). */
	failed: { kind: ScriptKind; message: string } | null;
};

let mountSeq = 0;
const nextMountId = (): string => `m${++mountSeq}-${Math.random().toString(36).slice(2, 8)}`;

/** The global registry of live mounts, for the `window.bayang` accessor. */
export const MOUNT_REGISTRY = "__bayangMounts";
/**
 * Every live mount's bridge, in mount order. app.mjs installs a `window.bayang`
 * accessor that answers with the viewer's bridge when the viewer has an app
 * open and with the first live mount's otherwise, so an app that reads the
 * global (rather than its binding) gets an object that at least belongs to a
 * live app. `destroy()` removes its entry, so this never grows.
 */
export function mountRegistry(scope: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): Map<string, unknown> {
	const box = scope as { [MOUNT_REGISTRY]?: Map<string, unknown> };
	if (!(box[MOUNT_REGISTRY] instanceof Map)) box[MOUNT_REGISTRY] = new Map<string, unknown>();
	return box[MOUNT_REGISTRY] as Map<string, unknown>;
}

/**
 * The same script, with `bayang` bound to this mount's bridge.
 *
 * Classic: the whole body becomes a function body invoked with the bridge as
 * its only parameter. A blank line after a top-level comment keeps that comment
 * from swallowing the call, and a trailing `return` (legal at the top level of a
 * script, a syntax error in a function) is dropped — the two shapes an inline
 * script in an app realistically has.
 *
 * Module: a `const bayang = …` in front of the module's own statements, read
 * out of the mount registry by mount id. It is a lexical binding in module
 * scope, so it wins over `window.bayang` for the module's own top level, and
 * it needs no import map (a bare `bayang-mount:` specifier would be
 * unresolvable: the app is a blob URL whose importer is the page, which has
 * none). A module's `import` declarations are hoisted, so the const placed
 * after them is still initialised before the first statement runs; a body that
 * begins with one gets the const after it, and the rest of the file is
 * untouched either way.
 */
export function scopeScript(kind: ScriptKind, code: string, mountId: string, hasBinding: boolean): string {
	if (!hasBinding) return code;
	if (kind === "module") {
		// Skip the leading comments, then any leading import declarations (a
		// hoisted `import` binds before any statement, so this keeps the
		// binding in front of everything that could read it).
		const lead = /^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*/;
		let at = lead.exec(code)?.[0].length ?? 0;
		for (;;) {
			const imp = /^\s*import\s*(?:[^;'"\n]*?\s*from\s*)?["'][^"'\n]+["']\s*;?/;
			const m = imp.exec(code.slice(at));
			if (!m) break;
			at += m[0].length;
		}
		const bindingLine = `\nconst bayang = globalThis.${MOUNT_REGISTRY}.get(${JSON.stringify(mountId)});\n`;
		return `${code.slice(0, at)}${bindingLine}${code.slice(at)}`;
	}
	return `(function (bayang) {\n${code.replace(/\breturn\s*;?\s*$/, "")}\n})(globalThis.${MOUNT_REGISTRY}.get(${JSON.stringify(mountId)}));`;
}

const defaultBlobUrl = (code: string): string => URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
const defaultImport = (url: string): Promise<unknown> => import(/* @vite-ignore */ url);
const defaultRevoke = (url: string): void => URL.revokeObjectURL(url);

/**
 * Insert the plan into the live page: styles tagged with the slug, the body
 * inside one wrapper, then scripts in document order. Does not await the
 * modules — `ready` does, so the caller can paint the app shell first.
 */
export function mountApp(plan: AppPlan, opts: MountOptions): MountedApp {
	const { slug, root, head } = opts;
	const blobUrl = opts.blobUrl ?? defaultBlobUrl;
	const importModule = opts.importModule ?? defaultImport;
	const revoke = opts.revoke ?? defaultRevoke;
	const runClassic = opts.runClassic ?? ((node: HTMLScriptElement) => wrapper.append(node));
	const doc = root.ownerDocument;
	const mountId = opts.mountId ?? nextMountId();
	const binding = opts.binding;
	const registry = binding ? mountRegistry() : null;
	if (registry && binding) registry.set(mountId, binding);

	// Prepended, in document order: at equal specificity the page's own rules
	// then win, so an app's stray `body {}` or `button {}` cannot restyle bayang.
	// Tagged with the mount, not just the slug: two embeds of one app coexist.
	const styleNodes: HTMLStyleElement[] = [];
	for (const css of [...plan.styles].reverse()) {
		const node = doc.createElement("style");
		node.setAttribute(STYLE_ATTR, slug);
		node.setAttribute("data-app-mount", mountId);
		node.textContent = css;
		head.insertBefore(node, head.firstChild);
		styleNodes.unshift(node);
	}

	const wrapper = doc.createElement("div");
	wrapper.className = WRAPPER_CLASS(slug);
	wrapper.setAttribute("data-app-root", slug);
	wrapper.setAttribute("data-app-mount", mountId);
	// The body HTML came from a DOMParser document in the app's own origin; the
	// app is trusted by design (see the accepted risk on #1). It is inserted
	// with innerHTML rather than sanitised — sanitising would break the scripts'
	// own markup with no security gain, since the scripts run either way.
	wrapper.innerHTML = plan.bodyHtml;
	root.append(wrapper);

	const mounted: MountedApp = {
		slug,
		mountId,
		ready: Promise.resolve(),
		failed: null,
		destroy() {
			for (const node of styleNodes.splice(0)) node.remove();
			wrapper.remove();
			registry?.delete(mountId);
		},
	};

	const run = async () => {
		for (const s of plan.scripts) {
			try {
				if (s.src) {
					mounted.failed = { kind: s.kind, message: `an app script may not load a file (${s.src}); inline it` };
					continue;
				}
				if (s.kind === "module") {
					const url = blobUrl(scopeScript("module", s.code, mountId, !!binding));
					try {
						await importModule(url);
					} finally {
						revoke(url);
					}
				} else {
					// A classic inline script, run as the page would run it: the
					// browser executes an inline <script> the moment it is inserted.
					const node = doc.createElement("script");
					node.textContent = scopeScript("classic", s.code, mountId, !!binding);
					await runClassic(node);
				}
			} catch (e) {
				// One broken script must not take the viewer down; the app shows
				// what it managed to render.
				mounted.failed = { kind: s.kind, message: e instanceof Error ? e.message : String(e) };
			}
		}
	};
	mounted.ready = Promise.resolve().then(run);
	return mounted;
}

/** Remove every tag this module ever put in a document (a machine switch). */
export function removeAllApps(doc: Document, root: HTMLElement): void {
	for (const node of Array.from(doc.head.querySelectorAll(`style[${STYLE_ATTR}]`))) node.remove();
	root.replaceChildren();
}
