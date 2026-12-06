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
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { highlightHTML } from "@speed-highlight/core";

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

function getMarked(): Marked {
	if (marked) return marked;
	const m = new Marked({
		gfm: true,
		breaks: true,
		async: false,
	});
	// Fenced code keeps the app's own header (language label + Copy button).
	m.use({
		renderer: {
			code({ text, lang }) {
				return codeBlock(text.replace(/\n$/, ""), lang);
			},
			// Links leave the page, never inherit the opener, and never carry a referrer.
			link({ href, title, tokens }) {
				const label = this.parser.parseInline(tokens);
				const t = title ? ` title="${esc(title)}"` : "";
				return `<a href="${esc(href)}" target="_blank" rel="noreferrer noopener"${t}>${label}</a>`;
			},
			// Images are not rendered from model output: a chat reply has no business
			// loading a remote pixel, and this origin holds the visitor's key.
			image({ text }) {
				return esc(text || "");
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
		],
		ALLOWED_ATTR: ["href", "title", "class", "target", "rel", "type", "data-code", "aria-hidden"],
		// No inline event handlers, no style, no src: a reply cannot script this page
		// or make it fetch anything.
		FORBID_ATTR: ["style", "src", "srcset", "onerror", "onload", "onclick", "formaction", "action"],
		ALLOW_DATA_ATTR: true,
		// A tag that is not allowed is dropped but its text is kept.
		KEEP_CONTENT: true,
	});
	// The Copy button's icon is ours, not the model's: the sanitiser refuses <svg>
	// outright, so it is added back here, after the arbitrary part is gone.
	if (!clean.includes('class="copy"')) return clean;
	const box = document.createElement("div");
	box.innerHTML = clean;
	for (const b of box.querySelectorAll(".copy")) b.insertAdjacentHTML("afterbegin", COPY_ICON);
	return box.innerHTML;
}
