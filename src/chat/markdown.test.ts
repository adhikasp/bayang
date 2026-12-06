import { describe, expect, it } from "vitest";
import { esc, highlight, renderMarkdown, upgradeCode } from "./markdown.ts";

describe("esc", () => {
	it("escapes every html-significant character", () => {
		expect(esc(`<b>&"`)).toBe("&lt;b&gt;&amp;&quot;");
	});
	it("leaves plain text alone", () => {
		expect(esc("aarch64, ok")).toBe("aarch64, ok");
	});
	it("never prints null or undefined", () => {
		expect(esc(null)).toBe("");
		expect(esc(undefined)).toBe("");
	});
});

describe("renderMarkdown", () => {
	it("does not let model html become markup", () => {
		const html = renderMarkdown('<img src=x onerror="alert(1)">');
		expect(html).not.toContain("<img");
		expect(html).not.toContain("onerror");
	});

	it("does not let a script tag through", () => {
		const html = renderMarkdown("<script>alert(1)</script>");
		expect(html).not.toContain("<script");
	});

	it("does not let an svg or an iframe through", () => {
		const html = renderMarkdown('<svg onload="alert(1)"></svg><iframe src="https://evil.example"></iframe>');
		expect(html).not.toContain("<svg");
		expect(html).not.toContain("<iframe");
	});

	it("drops a javascript: link but keeps its text", () => {
		const html = renderMarkdown("[click](javascript:alert(1))");
		expect(html).not.toContain("javascript:");
		expect(html).toContain("click");
	});

	it("sends links out of the page safely", () => {
		const html = renderMarkdown("[unkernel](https://github.com/pithings/unkernel)");
		expect(html).toContain('href="https://github.com/pithings/unkernel"');
		expect(html).toContain('rel="noreferrer noopener"');
		expect(html).toContain('target="_blank"');
	});

	it("renders a fenced block with a header and a copy button", () => {
		const html = renderMarkdown("```sh\nuname -m\n```");
		expect(html).toContain('<div class="code" data-lang="sh">');
		expect(html).toContain('class="copy"');
		expect(html).toContain('data-code="uname -m"');
		expect(html).toContain("<pre>uname -m</pre>");
	});

	it("keeps headings, lists, tables and emphasis", () => {
		const html = renderMarkdown(
			["## Result", "", "- one", "- two", "", "1. first", "", "| a | b |", "|---|---|", "| 1 | 2 |", "", "**bold** and *em* and `code` and ~~gone~~"].join(
				"\n",
			),
		);
		for (const want of ["<h2>Result</h2>", "<li>one</li>", "<table>", "<strong>bold</strong>", "<em>em</em>", "<code>code</code>", "<del>gone</del>"]) {
			expect(html).toContain(want);
		}
	});

	it("keeps a code span from being re-parsed as emphasis", () => {
		const html = renderMarkdown("`a*b*c` then *em*");
		expect(html).toContain("<code>a*b*c</code>");
		expect(html).toContain("<em>em</em>");
	});

	it("escapes html *inside* a fenced block instead of rendering it", () => {
		const html = renderMarkdown("```html\n<b>not bold</b>\n```");
		expect(html).toContain("&lt;b&gt;");
	});

	it("does not load a remote image the model prints", () => {
		const html = renderMarkdown("![x](https://evil.example/pixel.gif)");
		expect(html).not.toContain("<img");
		expect(html).not.toContain("evil.example/pixel.gif");
	});

	it("survives an empty or nullish message", () => {
		expect(renderMarkdown("")).toBe("");
		expect(renderMarkdown(null)).toBe("");
		expect(renderMarkdown(undefined)).toBe("");
	});

	it("renders a long message without dropping the tail", () => {
		const html = renderMarkdown(`${"para\n\n".repeat(400)}the end`);
		expect(html).toContain("the end");
	});
});

describe("highlight", () => {
	it("classifies shell keywords, strings and comments", async () => {
		const html = await highlight(`if [ -f x ]; then echo "hi" # note; fi`, "bash");
		expect(html).toContain('class="tok-k"');
		expect(html).toContain('class="tok-s"');
		expect(html).toContain('class="tok-c"');
	});

	it("escapes the code it highlights", async () => {
		expect(await highlight("echo '<b>'", "sh")).not.toContain("<b>");
	});

	it("falls back to escaped text for a language without a grammar", async () => {
		expect(await highlight("x < y", "brainfuck")).toBe("x &lt; y");
		expect(await highlight("x < y", "")).toBe("x &lt; y");
	});

	it("maps a python block through its grammar", async () => {
		const html = await highlight("def f():\n    return 1  # done", "py");
		expect(html).toContain('class="tok-k"');
	});
});

describe("upgradeCode", () => {
	it("replaces an escaped body with the highlighted one, in place", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("```sh\nif [ -f x ]; then echo hi; fi\n```");
		await upgradeCode(host);
		const pre = host.querySelector(".code pre") as HTMLElement;
		expect(pre.innerHTML).toContain("tok-k");
		expect(pre.textContent).toContain("if [ -f x ]");
	});

	it("only produces spans, whatever the grammar emits", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("```html\n<script>alert(1)</script>\n```");
		await upgradeCode(host);
		const pre = host.querySelector(".code pre") as HTMLElement;
		expect(pre.querySelector("script")).toBeNull();
		expect(pre.textContent).toContain("<script>");
	});

	it("is idempotent: a second call does not re-highlight", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("```sh\necho hi\n```");
		await upgradeCode(host);
		const first = host.querySelector("pre")?.innerHTML;
		await upgradeCode(host);
		expect(host.querySelector("pre")?.innerHTML).toBe(first);
	});

	it("does nothing when there is no code block", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("just prose");
		await expect(upgradeCode(host)).resolves.toBeUndefined();
	});
});
