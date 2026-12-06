// An app embedded in a chat message — live, not a card and not a link.
//
// A reply can say three things, and each becomes one *marker* in the sanitised
// markdown, which src/app.mjs then turns into a real mount:
//
//   ![](app:system-info)          an app that is already on this machine's disk
//   ```app system-info```         the same, as a fence
//   ```html-app ...html... ```    an app that is not saved yet: the fence body
//                                 IS its index.html
//
// The marker is inert. `class="md-app"`, `data-app-embed="<slug>"` (or
// `inline-<n>` for the not-yet-saved kind) and `data-app-inline="1"`. It carries
// no markup from the model and no script, and DOMPurify runs over it like any
// other element. This module is the DOM-free half: what a marker means, which
// markers may mount, and the HTML of the frame a person sees (built from
// validated strings only, never from model text).
//
// Two things here are load-bearing security decisions:
//
//   - a marker only mounts if the renderer made it. `renderMarkdown` stamps a
//     per-render nonce (data-app-nonce) and its post-sanitise pass removes any
//     marker that does not carry it. Model HTML therefore cannot mount
//     anything: `![](app:demo)` names an app on the disk, and the inline kind's
//     body is not even in the DOM — markdown.ts keeps it in a WeakMap keyed by
//     the element, so a forged `data-app-inline="1"` has no payload to run.
//   - a slug is a slug: validSlug() here, the same check the Apps view and the
//     bridge use, so an embed can only name one directory under ~/apps.
//
// The cap is per conversation view (EMBED_MAX live mounts); the rest get a
// one-line fallback, because an app is a process and a script editor waiting to
// happen, and a transcript that replays on every visit must not start forty.

import { APP_HTML_MAX, validSlug } from "./model.ts";

/** Live embedded apps per conversation view. Over it, a one-line fallback. */
export const EMBED_MAX = 4;

/**
 * How many mounts this pass may start: the cap, minus the apps this view has
 * already mounted, minus the slots a pass has claimed but not filled yet.
 *
 * The second subtraction is what makes the cap hold. A mount reads its app from
 * the guest — an await — so a pass that asked "is there room?" once on entry and
 * then awaited each mount would let two passes in the same tick (two steps of a
 * turn, a replay racing a live bubble) each see the full cap and start twice as
 * many apps as allowed. The caller claims its slots before the first await.
 */
export function embedRoom(mounted: number, reserved = 0, max = EMBED_MAX): number {
	return Math.max(0, Math.floor(max - mounted - reserved));
}
/** An inline app is an index.html: the same cap the reader and the bridge use. */
export const INLINE_APP_MAX = APP_HTML_MAX;

/** The marker's class; the frame reuses it as `.md-app-frame`. */
export const MARKER_CLASS = "md-app";
/** Verified marker: the slug (named) or `inline-<n>` (not yet saved). */
export const SLOT_ATTR = "data-app-embed";
/** `"1"` on the not-yet-saved kind; its HTML rides in a WeakMap, not the DOM. */
export const INLINE_ATTR = "data-app-inline";
/** The per-render forgery check; markdown.ts strips it before the element ships. */
export const NONCE_ATTR = "data-app-nonce";
/** Set by app.mjs on the marker once a mount owns it, so it never mounts twice. */
export const STATE_ATTR = "data-app-state";
// A marker ships from markdown.ts already stamped `pending` (it survives the
// innerHTML round-trip that keeps an inline app's body addressable), so the
// guard is "some pass already owns this", not "it has a state at all".
export const PENDING_STATE = "pending";
/** `![](app:<slug>)` — the embed scheme, next to the guest-image one. */
export const EMBED_SCHEME = "app:";

export type EmbedSpec = { kind: "app"; slug: string } | { kind: "inline"; html: string };

export type EmbedTask = { el: HTMLElement; id: string; kind: "app" | "inline"; slug: string; html: string };
export type EmbedProblem = { el: HTMLElement; reason: string };
export type EmbedPlan = { live: EmbedTask[]; overflow: EmbedProblem[]; bad: EmbedProblem[] };

const esc = (s: unknown): string =>
	String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/**
 * `app:<slug>` in a markdown image href -> the slug, or null. Anything else
 * (a path, `app:` with no slug, `app:../etc`) is not an embed.
 */
export function parseAppHref(href: unknown): string | null {
	const raw = String(href ?? "");
	if (!raw.startsWith(EMBED_SCHEME)) return null;
	return validSlug(raw.slice(EMBED_SCHEME.length).trim());
}

/**
 * A fenced block's info string -> what it is.
 *   `app` / `app <slug>`   a fence around a slug (or, with no slug, a broken one)
 *   `html-app` / `html app` an inline app whose body is its index.html
 * Anything else is an ordinary code block.
 */
export function fenceKind(info: unknown): { kind: "app"; slug: string | null } | { kind: "inline" } | null {
	const text = String(info ?? "")
		.trim()
		.toLowerCase();
	if (!text) return null;
	if (/^html[-_ ]app$/.test(text)) return { kind: "inline" };
	const m = /^app(?:\s+|:)(.*)$/.exec(text) ?? (/^app$/.test(text) ? ["app", ""] : null);
	if (!m) return null;
	return { kind: "app", slug: validSlug(m[1].trim()) };
}

/** Is a fence token's raw text closed? An unclosed one (a live stream) is code. */
export function isClosedFence(raw: unknown): boolean {
	const text = String(raw ?? "");
	const open = /(^|\n)(`{3,})[^\n]*\n/.exec(text);
	if (!open) return false;
	const tick = open[2];
	const body = text.slice((open.index ?? 0) + open[0].length);
	const m = /(^|\n)`{3,}[ \t]*(?:\n[ \t]*)?$/.exec(body);
	return !!m && tick.length >= 3;
}

/** The inert marker, as the markdown renderer emits it (pre-sanitise). */
export function markerHtml(kind: "app" | "inline", id: string, nonce: string): string {
	const tag = kind === "inline" ? "div" : "span";
	const inline = kind === "inline" ? ` ${INLINE_ATTR}="1"` : "";
	return `<${tag} class="${MARKER_CLASS}" ${SLOT_ATTR}="${esc(id)}"${inline} ${NONCE_ATTR}="${esc(nonce)}"></${tag}>`;
}

/**
 * What a sanitised transcript node's markers mean, in DOM order: which may
 * mount, which are over this view's cap, and which are broken. `limit` is the
 * number of live mounts this pass may still start; `inlineHtml` supplies the
 * not-yet-saved body (markdown.ts keeps it out of the DOM).
 */
export function planEmbeds(root: ParentNode, opts: { limit?: number; inlineHtml?: (el: Element) => string | null } = {}): EmbedPlan {
	const live: EmbedTask[] = [];
	const overflow: EmbedProblem[] = [];
	const bad: EmbedProblem[] = [];
	let room = Math.max(0, Math.floor(opts.limit ?? EMBED_MAX));
	for (const el of Array.from(root.querySelectorAll<HTMLElement>(`[${SLOT_ATTR}]`))) {
		if (el.getAttribute(STATE_ATTR) && el.getAttribute(STATE_ATTR) !== PENDING_STATE) continue; // a pass already owns this marker
		const id = el.getAttribute(SLOT_ATTR) ?? "";
		const inline = el.getAttribute(INLINE_ATTR) === "1";
		let html = "";
		let slug = id;
		if (inline) {
			const body = opts.inlineHtml?.(el) ?? null;
			if (!body?.trim()) {
				bad.push({ el, reason: "this inline app has no content" });
				continue;
			}
			if (body.length > INLINE_APP_MAX) {
				bad.push({ el, reason: `this inline app is over ${Math.round(INLINE_APP_MAX / 1024 / 1024)} MB` });
				continue;
			}
			html = body;
			slug = "";
		} else {
			const clean = validSlug(id);
			if (!clean) {
				bad.push({ el, reason: `“${id}” is not an app name` });
				continue;
			}
			slug = clean;
		}
		if (room <= 0) {
			overflow.push({ el, reason: `only ${EMBED_MAX} apps can run in one chat` });
			continue;
		}
		room--;
		live.push({ el, id, kind: inline ? "inline" : "app", slug, html });
	}
	return { live, overflow, bad };
}

/** The frame a mounted app sits in: a bordered box, a name, and the way out. */
export function frameHtml(opts: { slug: string; name: string; inline: boolean }): string {
	const label = opts.inline ? "not saved yet" : `~/apps/${esc(opts.slug)}`;
	const open = opts.inline
		? ""
		: `<button type="button" class="md-app-open" data-app-open="${esc(opts.slug)}" title="Open this app in the Apps view">Open in Apps</button>`;
	return (
		`<div class="md-app-frame">` +
		`<div class="md-app-head"><span class="md-app-name">${esc(opts.name)}</span><span class="md-app-slug">${label}</span>${open}</div>` +
		`<div class="md-app-body"></div>` +
		`</div>`
	);
}

/** The one-line fallback for a marker over the cap (or a broken one). */
export function noticeHtml(opts: { reason: string; slug?: string; what?: string }): string {
	const open = opts.slug ? ` <button type="button" class="md-app-open" data-app-open="${esc(opts.slug)}">Open in Apps</button>` : "";
	const what = opts.what ? `<code>${esc(opts.what)}</code> ` : "";
	return `<div class="md-app-more">${what}${esc(opts.reason)}${open}</div>`;
}

/** A failed load, in place: never a blank box. */
export function failureHtml(opts: { slug?: string; what: string; message: string }): string {
	const open = opts.slug ? ` <button type="button" class="md-app-open" data-app-open="${esc(opts.slug)}">Open in Apps</button>` : "";
	return (
		`<div class="md-app-fail" role="alert"><p><strong>This app could not be embedded.</strong> ${esc(opts.message)}</p>` +
		`<p><code>${esc(opts.what)}</code>${open}</p></div>`
	);
}
