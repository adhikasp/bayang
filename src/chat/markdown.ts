// The agent's markdown, in the transcript.
//
// Two libraries, both deliberately chosen over hand-rolling:
//   marked       the parser. The hand-written version had a real stored-XSS
//                (prose went to innerHTML unescaped while a comment claimed it
//                was escaped) and a long tail of half-parsed edge cases.
//   DOMPurify    the sanitiser that runs after it. Model output is untrusted:
//                it comes from an LLM that reads the guest's files, and it lands
//                in innerHTML on the origin whose localStorage holds the
//                visitor's OpenRouter key. marked does not sanitise (it says so);
//                this does, with no HTML allowed at all except what the renderer
//                itself emits.
//
// Highlighting is @speed-highlight/core: real per-language grammars, ~8 KB, and
// it emits its own spans, so the code text never reaches innerHTML unescaped
// either (it escapes internally). The class names map onto this app's palette.
//
// Markdown images (`![alt](src)`) do render, in the three forms a reply can
// legitimately carry: a hotlinked http(s) image, an inline data: image, and a
// path inside the guest. Local paths are emitted with no src at all and gain a
// blob: URL only when the guest loader in app.mjs hands back verified image
// bytes (see upgradeImages below), because the page has no way to serve the
// guest's filesystem itself. Every other scheme, and raw model HTML, stays
// alt-text only: a pass after DOMPurify drops any <img> that is not inside a
// renderer-made figure.
//
// An app embed is an IMAGE with the `app:` scheme, or a fence:
//   ![](app:system-info)      /  ```app system-info```
//   ```html-app ...```        an app that is not saved yet
// Those become an inert marker (see src/apps/embed.ts), which app.mjs mounts
// after the bubble is in the transcript. The marker is tagged with a nonce this
// render made; the pass below removes every marker that does not carry it, so a
// reply's own HTML cannot mint one. An inline app's HTML never enters the
// sanitised output at all: it stays in `inlineApps`, keyed by the element.
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { highlightHTML } from "@speed-highlight/core";
import { INLINE_ATTR, MARKER_CLASS, NONCE_ATTR, SLOT_ATTR, STATE_ATTR, fenceKind, isClosedFence, markerHtml, parseAppHref } from "../apps/embed.ts";
import { validSlug } from "../apps/model.ts";

/** The Copy button's icon: markup this file owns, never model text. */
const COPY_ICON = '<svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>';

let domPurify: ReturnType<typeof DOMPurify> | null = null;
const purify = () => (domPurify ||= DOMPurify(window));

/** Languages the guest actually prints in a terminal; an alias -> a grammar name. */
const LANG: Record<string, string> = {
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	shell: "bash",
	console: "bash",
	dockerfile: "bash",
	py: "py",
	python: "py",
	js: "js",
	javascript: "js",
	mjs: "js",
	ts: "ts",
	typescript: "ts",
	jsx: "js",
	tsx: "ts",
	json: "json",
	jsonc: "json",
	toml: "toml",
	yaml: "yaml",
	yml: "yaml",
	ini: "toml",
	rs: "rs",
	rust: "rs",
	c: "c",
	h: "c",
	cpp: "c",
	"c++": "c",
	java: "java",
	go: "go",
	html: "html",
	xml: "xml",
	css: "css",
	md: "md",
	markdown: "md",
	diff: "diff",
	sql: "sql",
	yml2: "yaml",
};

/** Escape text that will be placed in HTML by hand (copy buttons, labels). */
export const esc = (s: unknown): string =>
	String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/**
 * speed-highlight's own class names -> this page's tok-* tokens. Kept as a map
 * so the design tokens in style.css stay the only place colour is decided.
 */
const KIND: Record<string, string> = {
	kwd: "k",
	kw: "k",
	str: "s",
	num: "n",
	cmnt: "c",
	var: "v",
	oper: "o",
	fn: "f",
	func: "f",
	bool: "k",
};

/** A markdown image href, sorted into the only three shapes we will render. */
export type ClassifiedImage = { kind: "remote" | "data" | "local"; src?: string; path?: string };

/** Extensions a *local* (guest-path) markdown image may carry. Remote URLs need none. */
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i;
/** The reply itself is a chat message; an inline image bigger than this is a paste accident. */
export const MAX_DATA_IMAGE_CHARS = 11_000_000;
/** Cap for guest files turned into blob URLs by upgradeImages (app.mjs enforces it again). */
export const MAX_GUEST_IMAGE_BYTES = 25 * 1024 * 1024;

function normalizeGuestPath(p: string): string | null {
	const parts: string[] = [];
	for (const seg of p.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			parts.pop();
			continue;
		}
		parts.push(seg);
	}
	return parts.length ? "/" + parts.join("/") : null;
}

/**
 * Classify a markdown image href; null means "render the alt text only".
 * Pure, so markdown.test.ts covers the URL policy without a browser.
 *
 * - remote: http(s) (protocol-relative counts as https:), no credentials in
 *   the URL, any path — image endpoints often have no extension at all.
 * - data: base64 data:image/... only (no percent-encoded payloads to sniff).
 * - local: a guest path — relative to the guest home (/home/user), ~/...
 *   or absolute — that names an image file. Query/fragment are dropped,
 *   %XX is decoded once, and .. is resolved inside the home so
 *   `../shot.png` and `uploads/../shot.png` land on the same file. The
 *   path is only ever read by the guest itself, as the guest user.
 *
 * Everything else — javascript:, file:, blob:, Windows paths, non-image
 * files — is rejected.
 */
export function classifyImageHref(href: unknown): ClassifiedImage | null {
	const raw = String(href ?? "").trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control chars in a URL are smuggled-scheme bait, rejected by design
	if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes("\\")) return null;
	const data = DATA_IMAGE_RE.exec(raw);
	if (data) {
		const payload = data[1].replace(/\s/g, "");
		if (!payload || payload.length > MAX_DATA_IMAGE_CHARS) return null;
		return { kind: "data", src: `${raw.slice(0, raw.indexOf(",") + 1)}${payload}` };
	}
	const remoteRaw = raw.startsWith("//") ? `https:${raw}` : raw;
	if (/^https?:\/\//i.test(remoteRaw)) {
		try {
			const u = new URL(remoteRaw);
			if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname && !u.username && !u.password) return { kind: "remote", src: remoteRaw };
		} catch {}
		return null;
	}
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return null;
	let p = raw.split("#")[0].split("?")[0];
	try {
		p = decodeURIComponent(p);
	} catch {
		return null;
	}
	if (!IMAGE_EXT_RE.test(p)) return null;
	const abs = p.startsWith("~/") ? `/home/user/${p.slice(2)}` : p.startsWith("/") ? p : `/home/user/${p}`;
	const path = normalizeGuestPath(abs);
	return path && IMAGE_EXT_RE.test(path) ? { kind: "local", path } : null;
}

/**
 * The MIME type of an image's first bytes, or null. SVG has no magic bytes,
 * so it is scanned as text and refused when it carries script, handlers,
 * javascript: URLs or foreignObject: inert inside an <img>, it would still
 * run if opened as a top-level blob: document, on this origin.
 */
export function sniffImageMime(bytes: unknown): string | null {
	const b =
		bytes instanceof Uint8Array
			? bytes
			: ArrayBuffer.isView(bytes)
				? new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)
				: bytes instanceof ArrayBuffer
					? new Uint8Array(bytes)
					: null;
	if (!b?.length) return null;
	const at = (n: number, len: number) => String.fromCharCode(...b.subarray(n, n + len));
	if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (at(0, 4) === "GIF8") return "image/gif";
	if (at(0, 4) === "RIFF" && at(8, 4) === "WEBP") return "image/webp";
	if (at(0, 2) === "BM") return "image/bmp";
	if (at(4, 4) === "ftyp" && ["avif", "avis", "mif1", "mif2"].includes(at(8, 4))) return "image/avif";
	if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return "image/x-icon";
	try {
		const head = new TextDecoder().decode(b.subarray(0, 2048));
		if (
			/<svg[\s>]/i.test(head) &&
			!/<script[\s>]/i.test(head) &&
			!/\son[a-z]+\s*=/i.test(head) &&
			!/javascript:/i.test(head) &&
			!/<foreignObject[\s>]/i.test(head)
		)
			return "image/svg+xml";
	} catch {}
	return null;
}

function imageFigure(img: ClassifiedImage, altText: string, title?: string | null): string {
	const t = title ? ` title="${esc(title)}"` : "";
	const cap = img.kind === "remote" ? img.src || "" : img.kind === "local" ? img.path || "" : altText || "image";
	if (img.kind === "local") {
		return (
			`<figure class="md-img is-local" data-md-image="1">` +
			`<img data-guest-src="${esc(img.path)}" alt="${esc(altText || "")}"${t} loading="lazy" decoding="async" referrerpolicy="no-referrer">` +
			`<figcaption>${esc(cap)}</figcaption></figure>`
		);
	}
	const pic =
		`<img src="${esc(img.src)}" alt="${esc(altText || "")}"${t} loading="lazy" decoding="async" referrerpolicy="no-referrer"` +
		`${img.kind === "remote" ? ` crossorigin="anonymous"` : ""}>`;
	const inner = img.kind === "remote" ? `<a href="${esc(img.src)}" target="_blank" rel="noreferrer noopener">${pic}</a>` : pic;
	return `<figure class="md-img" data-md-image="1">${inner}<figcaption>${esc(cap)}</figcaption></figure>`;
}

/** A guest path -> its bytes: app.mjs's kernel-backed loader; null = no such file. */
export type GuestImageLoader = (path: string) => Promise<Uint8Array | ArrayBuffer | null>;

export interface UpgradeImagesOptions {
	loadGuestImage?: GuestImageLoader | null;
	/** Namespace for the blob URL cache (the active machine id): disks differ per machine. */
	cacheKey?: string;
	createObjectURL?: (blob: Blob) => string;
	revokeObjectURL?: (url: string) => void;
}

/** path -> blob URL, across messages: a screenshot referenced twice loads once. */
const imageUrlCache = new Map<string, string>();
/** Same, in flight: two bubbles naming one path must not read the guest twice. */
const imageUrlInflight = new Map<string, Promise<string>>();
const GUEST_IMAGE_CACHE_MAX = 48;

function markImageBroken(img: HTMLImageElement): void {
	img.closest("figure")?.classList.add("is-broken");
}

/**
 * Give the guest-local images in a just-inserted transcript node their bytes,
 * in place (the upgradeCode counterpart): each data-guest-src is read from
 * the guest, sniffed, and swapped for a blob: URL. Remote images already
 * have a src; this only adds their failure marking. A missing, unreadable
 * or non-image file leaves the caption (the path) and marks the figure
 * broken. Idempotent, and safe to call before the guest exists: with no
 * loader it is a no-op and the figures keep their captions.
 */
export async function upgradeImages(root: ParentNode, opts: UpgradeImagesOptions = {}): Promise<void> {
	const imgs = [...root.querySelectorAll<HTMLImageElement>("img")];
	for (const img of imgs) {
		if (img.dataset.mdBound) continue;
		img.dataset.mdBound = "1";
		img.addEventListener("error", () => markImageBroken(img), { once: true });
	}
	const pending = imgs.filter((img) => img.dataset.guestSrc && !img.dataset.guestDone);
	if (!pending.length || typeof opts.loadGuestImage !== "function") return;
	const load = opts.loadGuestImage;
	const makeUrl = opts.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
	const dropUrl = opts.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
	for (const img of pending) img.dataset.guestDone = "1";
	await Promise.all(
		pending.map(async (img) => {
			const path = img.dataset.guestSrc || "";
			try {
				// Re-validate: this attribute came through innerHTML, so a forged
				// figure could carry any path. Only a normalised local image
				// path, exactly as classifyImageHref produced it, may be read.
				const cls = classifyImageHref(path);
				if (cls?.kind !== "local" || cls.path !== path) throw new Error("bad guest path");
				const key = `${opts.cacheKey ?? ""} ${path}`;
				let url = imageUrlCache.get(key);
				if (url) {
					imageUrlCache.delete(key);
					imageUrlCache.set(key, url);
				}
				if (!url) {
					let flying = imageUrlInflight.get(key);
					if (!flying) {
						flying = (async () => {
							const bytes = await load(path);
							if (!bytes) throw new Error("no such image");
							const mime = sniffImageMime(bytes);
							if (!mime) throw new Error("not an image");
							const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
							// One owned buffer: BlobPart rejects a view over a
							// SharedArrayBuffer, and the loader may reuse its array.
							const owned = new Uint8Array(view.byteLength);
							owned.set(view);
							const made = makeUrl(new Blob([owned.buffer], { type: mime }));
							if (!made) throw new Error("no blob URL");
							imageUrlCache.set(key, made);
							while (imageUrlCache.size > GUEST_IMAGE_CACHE_MAX) {
								const [oldKey, oldUrl] = imageUrlCache.entries().next().value as [string, string];
								if (oldKey === key) break;
								imageUrlCache.delete(oldKey);
								try {
									dropUrl(oldUrl);
								} catch {}
							}
							return made;
						})();
						imageUrlInflight.set(key, flying);
					}
					try {
						url = await flying;
					} finally {
						imageUrlInflight.delete(key);
					}
				}
				img.src = url || "";
			} catch {
				img.removeAttribute("src");
				markImageBroken(img);
			}
		}),
	);
}

/**
 * One fenced block's body -> highlighted HTML. Async because speed-highlight
 * loads a grammar module per language on demand (it remembers it afterwards).
 * The grammar escapes the text itself, so nothing here reaches innerHTML raw.
 * A language the guest prints that has no grammar, or a pathological block, is
 * escaped and left plain: highlighting is never worth a blank message.
 */
export async function highlight(code: string, lang?: string): Promise<string> {
	const name = LANG[String(lang || "").toLowerCase()];
	if (!name || code.length > 60000) return esc(code);
	try {
		const html = await highlightHTML(code, name, { block: false });
		return html.replace(/shj-syn-(\w+)/g, (_m, k) => `tok-${KIND[k] || ""}`);
	} catch {
		return esc(code);
	}
}

function codeBlock(body: string, lang?: string): string {
	const tag = String(lang || "text");
	// `marked` is synchronous; the body starts escaped and is replaced with the
	// highlighted version once the grammar module arrives (upgradeCode below).
	return (
		`<div class="code" data-lang="${esc(tag)}"><div class="code-head"><span>${esc(tag)}</span>` +
		`<button class="copy" type="button" data-code="${esc(body)}">${COPY_ICON}<span>Copy</span></button></div>` +
		`<pre>${esc(body)}</pre></div>`
	);
}

/**
 * Highlight the code blocks in a just-inserted transcript node, in place. The
 * source text rides on the block's own Copy button (data-code), unescaped by the
 * browser when read back, so this never re-parses the markdown looking for
 * fences. A language without a grammar, or a failure, keeps the escaped text.
 */
export async function upgradeCode(root: ParentNode): Promise<void> {
	const blocks = [...root.querySelectorAll<HTMLElement>(".code[data-lang]")];
	await Promise.all(
		blocks.map(async (box) => {
			const pre = box.querySelector("pre");
			const btn = box.querySelector<HTMLElement>(".copy");
			if (!pre || !btn || pre.dataset.hl === "1") return;
			pre.dataset.hl = "1";
			// Sanitised again on the way in: the grammar escapes its input, but the
			// only markup this may produce is spans with a token class.
			const html = purify().sanitize(await highlight(btn.dataset.code || "", box.dataset.lang), {
				ALLOWED_TAGS: ["span"],
				ALLOWED_ATTR: ["class"],
			});
			// Written even when the node is still detached: the transcript appends a
			// bubble before the grammar module has arrived, so this often runs early.
			if (html) pre.innerHTML = html;
		}),
	);
}

let marked: Marked | null = null;

/** A per-render nonce, so only markers this render made survive its pass. */
let renderSeq = 0;
const newNonce = (): string => `n${++renderSeq}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * An inline app's HTML, per render: kept here, not in the sanitised DOM. The
 * marker is inert either way, so a marker copied out of one reply into another
 * text finds nothing here (its nonce is not in this map) and is reported as
 * empty rather than run somebody else's HTML.
 *
 * Keyed by nonce + id, not by element: the caller does
 * `body.innerHTML = renderMarkdown(text)`, so the elements app.mjs finally sees
 * are fresh ones parsed from the string. The nonce rides on the marker
 * (data-app-nonce) for exactly that lookup; it is unforgeable because it is
 * random per render and never appears in the model's own text.
 */
const inlineApps = new Map<string, string>();
/** Renders kept: a chat re-renders a bubble at most a few times per visit. */
const INLINE_RENDERS_KEPT = 24;
const inlineKey = (nonce: string, id: string): string => `${nonce}#${id}`;

/** What a marker element means to the mount pass: the not-yet-saved kind's HTML. */
export type EmbeddedApp = { html: string | null };
export function embedInfo(el: Element): EmbeddedApp | null {
	if (!el.hasAttribute(SLOT_ATTR)) return null;
	const nonce = el.getAttribute(NONCE_ATTR) ?? "";
	const id = el.getAttribute(SLOT_ATTR) ?? "";
	return { html: nonce && id ? (inlineApps.get(inlineKey(nonce, id)) ?? null) : null };
}

function getMarked(): Marked {
	if (marked) return marked;
	const m = new Marked({
		gfm: true,
		breaks: true,
		async: false,
	});
	// Fenced code keeps the app's own header (language label + Copy button),
	// except the two info strings that mean "this fence is an app".
	m.use({
		renderer: {
			code({ text, lang, raw }) {
				const fence = fenceKind(lang);
				if (fence?.kind === "app") {
					// An unclosed fence is a live stream: show the code it has, and let
					// the finished message's own render mount it.
					if (!isClosedFence(raw)) return codeBlock(text.replace(/\n$/, ""), lang);
					return fence.slug
						? markerHtml("app", fence.slug, renderCtx.nonce)
						: `<p class="md-app-bad">Not an app name: <code>${esc(String(lang || "").trim())}</code></p>`;
				}
				if (fence?.kind === "inline") {
					if (!isClosedFence(raw)) return codeBlock(text, lang);
					renderCtx.bodies.push(text);
					return markerHtml("inline", `inline-${renderCtx.bodies.length}`, renderCtx.nonce);
				}
				return codeBlock(text.replace(/\n$/, ""), lang);
			},
			// Links leave the page, never inherit the opener, and never carry a referrer.
			link({ href, title, tokens }) {
				const label = this.parser.parseInline(tokens);
				const t = title ? ` title="${esc(title)}"` : "";
				return `<a href="${esc(href)}" target="_blank" rel="noreferrer noopener"${t}>${label}</a>`;
			},
			// Markdown images render in the three shapes classifyImageHref
			// accepts (remote hotlink, data:, guest path), plus one more: an
			// `app:` href is an app embed. Anything else — javascript:, file:, a
			// non-image local file — is alt text only, exactly as before.
			image({ href, text, title }) {
				const slug = parseAppHref(href);
				if (slug) return markerHtml("app", slug, renderCtx.nonce);
				if (/^app:/i.test(String(href ?? "").trim())) {
					return `<p class="md-app-bad">Not an app name: <code>${esc(href)}</code></p>`;
				}
				const img = classifyImageHref(href);
				return img ? imageFigure(img, text || "", title) : esc(text || "");
			},
		},
	});
	marked = m;
	return m;
}

/**
 * Model text -> safe HTML for the transcript. Pure, so markdown.test.ts runs it
 * with jsdom; the sanitiser is the last step in production and the parser itself
 * is still escape-first for anything it does not understand.
 */
export function renderMarkdown(text: unknown): string {
	const src = String(text ?? "").replace(/\r\n/g, "\n");
	if (!src.trim()) return "";
	const nonce = newNonce();
	const box = document.createElement("div");
	renderInto(src, box, nonce);
	return box.innerHTML;
}

/** This render's inline bodies, in fence order: `inline-<n>` -> bodies[n - 1]. */
const bodies: string[] = [];

/** The render in progress: its nonce (the forgery check) and its inline bodies. */
const renderCtx = { nonce: "", bodies };

/** One render: parse, sanitise, then the passes that need a DOM. */
function renderInto(src: string, box: HTMLElement, nonce: string): void {
	bodies.length = 0;
	renderCtx.nonce = nonce;
	const raw = getMarked().parse(src, { async: false }) as string;
	const clean = purify().sanitize(raw, {
		ALLOWED_TAGS: [
			"p",
			"br",
			"hr",
			"h1",
			"h2",
			"h3",
			"h4",
			"h5",
			"h6",
			"strong",
			"em",
			"del",
			"code",
			"pre",
			"ul",
			"ol",
			"li",
			"blockquote",
			"a",
			"table",
			"thead",
			"tbody",
			"tr",
			"th",
			"td",
			"div",
			"span",
			"button",
			"figure",
			"figcaption",
			"img",
		],
		ALLOWED_ATTR: [
			"href",
			"title",
			"class",
			"target",
			"rel",
			"type",
			"data-code",
			"aria-hidden",
			"src",
			"alt",
			"width",
			"height",
			"loading",
			"decoding",
			"referrerpolicy",
			"crossorigin",
		],
		// No inline styles, handlers or srcset: a reply cannot script this
		// page. src is allowed only on renderer-made figures (stripped below
		// otherwise); DOMPurify's own URI check still refuses javascript:
		// and data:text/html in href/src.
		FORBID_ATTR: ["style", "srcset", "onerror", "onload", "onclick", "formaction", "action"],
		ALLOW_DATA_ATTR: true,
		// A tag that is not allowed is dropped but its text is kept.
		KEEP_CONTENT: true,
	});
	// Image URLs are the renderer's to mint, not the model's. Re-validate
	// every surviving <img> against the same classifier the renderer used:
	// a forged figure.md-img in the reply text gets only what a real
	// markdown image could have carried, and a raw <img> — which no
	// markdown image produces — is removed outright.
	{
		const host = document.createElement("div");
		host.innerHTML = clean;
		for (const img of [...host.querySelectorAll("img")]) {
			const fig = img.closest("figure.md-img");
			if (!fig) {
				img.remove();
				continue;
			}
			const guest = img.getAttribute("data-guest-src");
			const src = img.getAttribute("src");
			if (guest !== null) {
				const cls = classifyImageHref(guest);
				if (cls?.kind !== "local" || cls.path !== guest || src !== null) img.remove();
			} else {
				const cls = src === null ? null : classifyImageHref(src);
				if (cls?.kind === "local" || !cls) img.remove();
			}
		}
		// App markers are the renderer's too. A marker without THIS render's
		// nonce was written by the model as raw HTML, and is removed: markdown
		// cannot mint one any other way. The nonce stays on the element (the
		// caller serialises the HTML, so the mount pass needs it to find an
		// inline app's body), and an ordinary slug embed carries no payload at
		// all, so it needs nothing beyond its name.
		const kept: Element[] = [];
		for (const el of [...host.querySelectorAll(`[${SLOT_ATTR}]`)]) {
			if (el.getAttribute(NONCE_ATTR) !== nonce) {
				el.remove();
				continue;
			}
			for (const attr of [INLINE_ATTR, STATE_ATTR]) el.removeAttribute(attr);
			const id = el.getAttribute(SLOT_ATTR) ?? "";
			const inline = /^inline-(\d+)$/.exec(id);
			if (inline) {
				const html = bodies[Number(inline[1]) - 1] ?? "";
				if (!html) {
					el.remove();
					continue;
				}
				el.setAttribute(INLINE_ATTR, "1");
				inlineApps.set(inlineKey(nonce, id), html);
			} else if (!validSlug(id)) {
				el.remove();
				continue;
			}
			el.classList.add(MARKER_CLASS);
			el.setAttribute(STATE_ATTR, "pending");
			kept.push(el);
		}
		while (inlineApps.size > INLINE_RENDERS_KEPT * 4) inlineApps.delete(inlineApps.keys().next().value as string);
		// A marker that a paragraph wrapped (the image form is inline markdown)
		// is lifted out, so the frame is a block of the bubble and not a line
		// inside a paragraph.
		for (const el of kept) {
			const p = el.parentElement;
			if (!p || p === host || p.tagName !== "P" || p.childNodes.length !== 1) continue;
			p.replaceWith(el);
		}
		// Tables get the `.tbl` scroll container: cells wrap (see
		// style.css), so only a genuinely wide table (many columns)
		// overflows, and then it scrolls inside its own box instead of
		// widening the transcript.
		for (const table of [...host.querySelectorAll("table")]) {
			if (table.parentElement?.classList.contains("tbl")) continue;
			const wrap = document.createElement("div");
			wrap.className = "tbl";
			table.replaceWith(wrap);
			wrap.append(table);
		}
		if (host.innerHTML.includes('class="copy"')) {
			for (const b of host.querySelectorAll(".copy")) b.insertAdjacentHTML("afterbegin", COPY_ICON);
		}
		box.innerHTML = host.innerHTML;
	}
}
