import { describe, expect, it } from "vitest";
import { esc, highlight, renderMarkdown } from "./markdown.ts";

describe("esc", () => {
	it("escapes every html-significant character", () => {
		expect(esc(`<script>&"'`)).toBe("&lt;script&gt;&amp;&quot;&#39;".replace("&#39;", "'"));
	});
	it("leaves plain text alone", () => {
		expect(esc("aarch64, ok")).toBe("aarch64, ok");
	});
});

describe("renderMarkdown", () => {
	it("escapes html the model prints instead of rendering it", () => {
		const html = renderMarkdown('<img src=x onerror="alert(1)">');
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img");
	});

	it("does not let a javascript: url through", () => {
		const html = renderMarkdown("[click](javascript:alert(1))");
		expect(html).not.toContain('href="javascript:');
	});

	it("turns a fenced block into a code header with a copy button", () => {
		const html = renderMarkdown("```sh\nuname -m\n```");
		expect(html).toContain('<div class="code">');
		expect(html).toContain('class="copy"');
		expect(html).toContain("data-code=\"uname -m\"");
		expect(html).toContain("<pre>");
	});

	it("keeps headings, lists, tables, links and emphasis", () => {
		const html = renderMarkdown(
			["## Result", "", "- one", "- two", "", "1. first", "2. second", "", "| a | b |", "|---|---|", "| 1 | 2 |", "", "**bold** and *em* and `code` and ~~gone~~", "", "See [unkernel](https://github.com/pithings/unkernel)."].join("\n"),
		);
		for (const want of ["<h2>Result</h2>", "<ul>", "<li>one</li>", "<ol>", "<table>", "<strong>bold</strong>", "<em>em</em>", "<code>code</code>", "<del>gone</del>", 'href="https://github.com/pithings/unkernel"']) {
			expect(html).toContain(want);
		}
	});

	it("keeps a code span from being re-parsed as emphasis", () => {
		const html = renderMarkdown("`a*b*c` then *em*");
		expect(html).toContain("<code>a*b*c</code>");
		expect(html).toContain("<em>em</em>");
	});

	it("renders an unterminated fence rather than dropping the text", () => {
		const html = renderMarkdown("```sh\nstill running");
		expect(html).toContain("still running");
	});

	it("survives an empty string", () => {
		expect(renderMarkdown("")).toBe("");
		expect(renderMarkdown(null as unknown as string)).toBe("");
	});
});

describe("highlight", () => {
	it("classifies keywords, strings, numbers and comments for sh", () => {
		const html = highlight("if [ -f x ]; then echo \"hi\" # note 42; fi", "bash");
		expect(html).toContain('class="tok-k">if');
		expect(html).toContain('class="tok-s"');
		expect(html).toContain('class="tok-c"');
	});

	it("escapes the code it highlights", () => {
		expect(highlight("echo '<b>'", "sh")).not.toContain("<b>");
	});

	it("falls back to plain escaped text for an unknown language", () => {
		expect(highlight("x < y", "brainfuck")).toBe("x &lt; y");
	});
});
