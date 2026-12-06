// The agent's markdown. Pure: no DOM and no globals, so src/chat/markdown.test.ts
// runs it in node against the exact strings kelir prints.
import { icon } from "../ui/icon.ts";
// Small, safe subset rendered for the agent: fenced code (with a copy button
// and a language label), headings, bullet/numbered lists, blockquotes, rules,
// tables, bold/italic/strikethrough, inline code and http(s) links. HTML is
// escaped first, so nothing the model prints can become markup.
export function esc(s) {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function inline(s) {
	// s is already escaped; protect code spans while the other rules run.
	const codes = [];
	s = s.replace(/`([^`]+)`/g, (_, c) => {
		codes.push(c);
		return `\u0000${codes.length - 1}\u0000`;
	});
	s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
	s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
	return s;
}

// A deliberately small highlighter: comments, strings, numbers, keywords and
// shell variables, for the languages an agent actually prints in a terminal.
const KW = {
	sh: "if then else elif fi for while until do done case esac in function return export local readonly echo cd test exit set unset source alias trap shift break continue",
	py: "def class import from as return if elif else for while in not and or is None True False try except finally with lambda yield pass raise global nonlocal async await break continue print",
	js: "const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of null undefined true false this void",
	rs: "fn let mut pub struct enum impl trait use mod match if else for while loop return self Self true false const static ref move async await where as in unsafe",
	c: "int char long short unsigned signed float double void struct enum typedef static const extern return if else for while do switch case break continue sizeof NULL include define",
	go: "func package import var const type struct interface map chan return if else for range switch case break continue go defer select nil true false",
	conf: "true false null yes no on off",
};
const LANG = { sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh", dockerfile: "sh", python: "py", py: "py", javascript: "js", js: "js", mjs: "js", ts: "js", typescript: "js", jsx: "js", tsx: "js", json: "conf", jsonc: "conf", toml: "conf", yaml: "conf", yml: "conf", ini: "conf", rust: "rs", rs: "rs", c: "c", cpp: "c", "c++": "c", h: "c", java: "c", go: "go" };
const kwSets = Object.fromEntries(Object.entries(KW).map(([k, v]) => [k, new Set(v.split(" "))]));
const hlCache = {};
function hlRegex(kind) {
	if (hlCache[kind]) return hlCache[kind];
	const cmt = kind === "sh" || kind === "py" || kind === "conf" ? "(?<![\\w$\\{])#[^\\n]*" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
	const str = `"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\``;
	const vr = kind === "sh" ? "\\$\\{[^}\\n]*\\}|\\$[A-Za-z_]\\w*|\\$[0-9@#?!*$-]" : "(?!)";
	return (hlCache[kind] = new RegExp(`(${cmt})|(${str})|(${vr})|(\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_][\\w-]*)`, "g"));
}
export function highlight(code, lang) {
	const kind = LANG[String(lang || "").toLowerCase()];
	if (!kind || code.length > 20000) return esc(code);
	const kws = kwSets[kind];
	const re = hlRegex(kind);
	re.lastIndex = 0;
	let out = "", last = 0, m;
	while ((m = re.exec(code))) {
		out += esc(code.slice(last, m.index));
		const t = m[0];
		const cls = m[1] ? "c" : m[2] ? "s" : m[3] ? "v" : m[4] ? "n" : kws.has(t) ? "k" : "";
		out += cls ? `<span class="tok-${cls}">${esc(t)}</span>` : esc(t);
		last = m.index + t.length;
		if (t.length === 0) re.lastIndex++;
	}
	return out + esc(code.slice(last));
}

export function codeBlock(body, lang) {
	const label = `<span>${esc(lang || "text")}</span>`;
	return `<div class="code"><div class="code-head">${label}<button class="copy" type="button" data-code="${esc(body)}">${icon("copy")}<span>Copy</span></button></div><pre>${highlight(body, lang)}</pre></div>`;
}

export function renderMarkdown(text) {
	text = String(text || "").replace(/\r\n/g, "\n");
	const out = [];
	const fences = text.split(/^```/m);
	for (let i = 0; i < fences.length; i++) {
		if (i % 2 === 1) {
			// opening fence: first line may be a language tag
			const nl = fences[i].indexOf("\n");
			const tag = (nl >= 0 ? fences[i].slice(0, nl) : fences[i]).trim();
			const body = nl >= 0 ? fences[i].slice(nl + 1) : "";
			out.push(codeBlock(body.replace(/\n$/, ""), tag));
			continue;
		}
		// Escaped here, not inside inline(): inline()'s rules match the *prose*, and
		// the only way model output becomes markup is if this line lets it. (It did:
		// until 2026-12-06 prose went to innerHTML raw, so a reply containing
		// <img onerror=…> ran as markup on the origin that holds the OpenRouter key.)
		out.push(renderProse(esc(fences[i])));
	}
	return out.join("");
}

export function renderProse(src) {
	const lines = src.split("\n");
	const html = [];
	let list = null; // { tag, items: [] }
	let para = [];
	let quote = [];
	const flushPara = () => {
		if (para.length) {
			html.push(`<p>${para.map(inline).join("<br>")}</p>`);
			para = [];
		}
	};
	const flushQuote = () => {
		if (quote.length) {
			html.push(`<blockquote>${quote.map(inline).join("<br>")}</blockquote>`);
			quote = [];
		}
	};
	const flushList = () => {
		if (list) {
			html.push(`<${list.tag}>${list.items.map((it) => `<li>${inline(it)}</li>`).join("")}</${list.tag}>`);
			list = null;
		}
	};
	const flushAll = () => { flushPara(); flushQuote(); flushList(); };

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\s+$/, "");
		if (!line.trim()) {
			flushAll();
			continue;
		}
		let m;
		if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
			flushAll();
			const n = m[1].length;
			html.push(`<h${n}>${inline(m[2])}</h${n}>`);
			continue;
		}
		if (/^\s{0,3}([-*_])\1{2,}\s*$/.test(line)) {
			flushAll();
			html.push("<hr>");
			continue;
		}
		if ((m = line.match(/^\s{0,3}>\s?(.*)$/))) {
			flushPara(); flushList();
			quote.push(m[1]);
			continue;
		}
		flushQuote();
		if ((m = line.match(/^\s*([-*+])\s+(.*)$/)) || (m = line.match(/^\s*(\d{1,3})[.)]\s+(.*)$/))) {
			flushPara();
			const ordered = /^\d/.test(m[1]);
			const tag = ordered ? "ol" : "ul";
			if (!list || list.tag !== tag) {
				flushList();
				list = { tag, items: [] };
			}
			list.items.push(m[2]);
			continue;
		}
		// table: a pipe row directly above a separator row
		if (line.includes("|") && /^\s*\|?[\s:|-]{3,}\|?\s*$/.test(lines[i + 1] || "")) {
			flushAll();
			const cells = (l) => l.replace(/^\s*\||\|\s*$/g, "").split("|").map((c) => c.trim());
			const head = cells(line);
			const rows = [];
			let j = i + 2;
			while (j < lines.length && lines[j].includes("|") && lines[j].trim()) {
				rows.push(cells(lines[j]));
				j++;
			}
			html.push(
				`<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
					.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
					.join("")}</tbody></table></div>`,
			);
			i = j - 1;
			continue;
		}
		flushList();
		para.push(line);
	}
	flushAll();
	return html.join("");
}
