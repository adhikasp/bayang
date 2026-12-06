import { describe, expect, it } from "vitest";
import { embedInfo, classifyImageHref, esc, highlight, renderMarkdown, sniffImageMime, upgradeCode, upgradeImages } from "./markdown.ts";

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

	it("puts a table in the .tbl scroll box so a wide one scrolls, not the page", () => {
		const html = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |");
		const host = document.createElement("div");
		host.innerHTML = html;
		const box = host.querySelector("div.tbl");
		expect(box).not.toBeNull();
		expect(box?.querySelector("table")).not.toBeNull();
		expect(host.querySelector("table")?.parentElement?.className).toBe("tbl");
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

	it("renders a hotlinked remote image, lazy and referrer-free", () => {
		const html = renderMarkdown("![chart](https://example.com/chart.png?size=2)");
		const host = document.createElement("div");
		// The src is a URL the test never fetches.
		host.innerHTML = html.replace("https://example.com/chart.png?size=2", "about:blank");
		const img = host.querySelector("img") as HTMLImageElement;
		expect(img).not.toBeNull();
		expect(img.getAttribute("alt")).toBe("chart");
		expect(img.getAttribute("loading")).toBe("lazy");
		expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(img.closest("figure.md-img")).not.toBeNull();
		expect(html).toContain('href="https://example.com/chart.png?size=2"');
		expect(html).toContain("example.com/chart.png");
	});

	it("renders an inline data: image", () => {
		const png = "data:image/png;base64,iVBORw0KGgo=";
		const html = renderMarkdown(`![dot](${png})`);
		expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
		expect(html).not.toContain("<a ");
	});

	it("renders a guest-local image as a caption until the loader answers", () => {
		const html = renderMarkdown("![shot](/home/user/uploads/shot.png)");
		expect(html).toContain('data-guest-src="/home/user/uploads/shot.png"');
		expect(html).toContain("<figcaption>/home/user/uploads/shot.png</figcaption>");
		const host = document.createElement("div");
		host.innerHTML = html;
		expect(host.querySelector("img")?.getAttribute("src")).toBeNull();
	});

	it("rejects image schemes and non-image files to alt text", () => {
		for (const src of ["javascript:alert(1)", "file:///etc/passwd.png", "blob:https://x/1", "shot.txt", "../secret.key"]) {
			expect(renderMarkdown(`![nope](${src})`), src).not.toContain("<img");
		}
	});

	it("escapes image alt, title and href", () => {
		const html = renderMarkdown('![a"b](https://e.example/x.png "t<t")');
		const host = document.createElement("div");
		host.innerHTML = html;
		const img = host.querySelector("img") as HTMLImageElement;
		expect(img.getAttribute("alt")).toBe('a"b');
		expect(img.getAttribute("title")).toBe("t<t");
		expect(host.querySelectorAll("img").length).toBe(1);
	});

	it("keeps a raw html <img> dead even though markdown images render", () => {
		const html = renderMarkdown('<img src="https://evil.example/x.png" onerror="alert(1)">');
		const host = document.createElement("div");
		host.innerHTML = html;
		expect(host.querySelector("img")).toBeNull();
		expect(html).not.toContain("evil.example");
	});

	it("re-validates a forged figure instead of trusting its src", () => {
		// Raw HTML that mimics a renderer-made figure: javascript: is refused,
		// an unnormalised guest path is normalised away, and a forged remote
		// src only ever gets what a real markdown image could carry.
		const html = renderMarkdown(
			'<figure class="md-img"><img src="javascript:alert(1)" onerror="alert(1)"></figure>' +
				'<figure class="md-img is-local"><img data-guest-src="uploads/../shot.png"></figure>' +
				'<figure class="md-img"><img src="https://e.example/ok.png"></figure>',
		);
		const host = document.createElement("div");
		host.innerHTML = html;
		const srcs = [...host.querySelectorAll("img")].map((i) => i.getAttribute("src"));
		expect(srcs).toEqual(["https://e.example/ok.png"]);
		expect(html).not.toContain("alert");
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

describe("classifyImageHref", () => {
	it("hotlinks http and https, with or without a file extension", () => {
		expect(classifyImageHref("https://e.example/a/b")?.kind).toBe("remote");
		expect(classifyImageHref("http://e.example/a.png?x=1")?.kind).toBe("remote");
		expect(classifyImageHref("//e.example/a.png")).toEqual({ kind: "remote", src: "https://e.example/a.png" });
	});

	it("normalises guest paths against the guest home", () => {
		expect(classifyImageHref("uploads/shot.png")).toEqual({ kind: "local", path: "/home/user/uploads/shot.png" });
		expect(classifyImageHref("./uploads/../shot.jpg")?.path).toBe("/home/user/shot.jpg");
		expect(classifyImageHref("../shot.png")?.path).toBe("/home/shot.png");
		expect(classifyImageHref("~/pics/a.JPEG")?.path).toBe("/home/user/pics/a.JPEG");
		expect(classifyImageHref("/tmp/x.webp?v=2#f")?.path).toBe("/tmp/x.webp");
		expect(classifyImageHref("my%20shot.png")?.path).toBe("/home/user/my shot.png");
	});

	it("accepts only base64 data:image payloads", () => {
		expect(classifyImageHref("data:image/gif;base64,R0lGODlh")?.kind).toBe("data");
		expect(classifyImageHref("data:image/svg+xml;base64,PHN2Zz4=")?.kind).toBe("data");
		expect(classifyImageHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
		expect(classifyImageHref("data:image/png,<script>")).toBeNull();
	});

	it("rejects other schemes, credentials, backslashes and non-images", () => {
		for (const bad of [
			"javascript:alert(1)",
			"file:///home/user/shot.png",
			"blob:https://e.example/1",
			"https://user:pass@e.example/a.png",
			"C:\\\\shot.png",
			"uploads/shot",
			"",
			null,
			undefined,
		]) {
			expect(classifyImageHref(bad), String(bad)).toBeNull();
		}
	});
});

describe("sniffImageMime", () => {
	const bytes = (s: string) => new TextEncoder().encode(s);

	it("sniffs the raster formats by magic bytes", () => {
		expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))).toBe("image/png");
		expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
		expect(sniffImageMime(bytes("GIF89a"))).toBe("image/gif");
		expect(sniffImageMime(bytes("RIFFxxxxWEBP"))).toBe("image/webp");
		expect(sniffImageMime(bytes("BMxxxx"))).toBe("image/bmp");
	});

	it("accepts a quiet SVG and refuses a scripted one", () => {
		expect(sniffImageMime(bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe("image/svg+xml");
		expect(sniffImageMime(bytes('<svg onload="alert(1)"></svg>'))).toBeNull();
		expect(sniffImageMime(bytes("<svg><script>alert(1)</script></svg>"))).toBeNull();
	});

	it("refuses text dressed as an image, and empties", () => {
		expect(sniffImageMime(bytes("hello, definitely not a png"))).toBeNull();
		expect(sniffImageMime(new Uint8Array(0))).toBeNull();
		expect(sniffImageMime(null)).toBeNull();
	});
});

describe("upgradeImages", () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const opts = (load: (p: string) => Promise<Uint8Array | null>) => {
		let n = 0;
		return {
			loadGuestImage: load,
			cacheKey: "test-machine",
			createObjectURL: () => `blob:test-${++n}`,
			revokeObjectURL: () => {},
		};
	};

	it("swaps a local figure for a blob URL once the guest answers", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("![s](uploads/shot.png)");
		const seen: string[] = [];
		await upgradeImages(
			host,
			opts(async (p) => {
				seen.push(p);
				return PNG;
			}),
		);
		const img = host.querySelector("img") as HTMLImageElement;
		expect(seen).toEqual(["/home/user/uploads/shot.png"]);
		expect(img.getAttribute("src")).toMatch(/^blob:test-/);
		expect(host.querySelector("figure")?.classList.contains("is-broken")).toBe(false);
	});

	it("marks a missing or non-image guest file broken, caption intact", async () => {
		for (const body of [null, new TextEncoder().encode("not a picture")]) {
			const host = document.createElement("div");
			host.innerHTML = renderMarkdown("![s](missing.png)");
			await upgradeImages(
				host,
				opts(async () => body),
			);
			expect(host.querySelector("img")?.getAttribute("src")).toBeNull();
			expect(host.querySelector("figure")?.classList.contains("is-broken")).toBe(true);
			expect(host.querySelector("figcaption")?.textContent).toContain("missing.png");
		}
	});

	it("without a loader leaves the caption and stays retryable", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("![s](uploads/later.png)");
		await upgradeImages(host, {});
		await upgradeImages(
			host,
			opts(async () => PNG),
		);
		expect(host.querySelector("img")?.getAttribute("src")).toMatch(/^blob:test-/);
	});

	it("loads a path referenced twice only once", async () => {
		let calls = 0;
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("![a](dedupe.png) ![b](dedupe.png)");
		await upgradeImages(
			host,
			opts(async () => {
				calls++;
				return PNG;
			}),
		);
		expect(calls).toBe(1);
		const srcs = [...host.querySelectorAll("img")].map((i) => i.getAttribute("src"));
		expect(srcs[0]).toBe(srcs[1]);
	});

	it("does nothing when there is no image", async () => {
		const host = document.createElement("div");
		host.innerHTML = renderMarkdown("just prose");
		await expect(
			upgradeImages(
				host,
				opts(async () => PNG),
			),
		).resolves.toBeUndefined();
	});
});

describe("app embeds", () => {
	const box = (text: string): HTMLElement => {
		const el = document.createElement("div");
		el.innerHTML = renderMarkdown(text);
		return el;
	};
	const markers = (el: ParentNode) => [...el.querySelectorAll("[data-app-embed]")] as HTMLElement[];

	it("renders ![](app:slug) as an inert block marker", () => {
		const el = box("Here you go:\n\n![](app:system-info)\n");
		const [m] = markers(el);
		expect(markers(el)).toHaveLength(1);
		expect(m.getAttribute("data-app-embed")).toBe("system-info");
		expect(m.classList.contains("md-app")).toBe(true);
		expect(m.hasAttribute("data-app-inline")).toBe(false);
		expect(m.hasAttribute("data-app-nonce")).toBe(true); // kept for the embed lookup
		expect(m.children).toHaveLength(0);
		// lifted out of the paragraph the image syntax put it in
		expect(m.parentElement).toBe(el);
		expect(el.querySelector("p")?.textContent).toContain("Here you go");
	});

	it("renders an ```app <slug>``` fence as the same marker", () => {
		const el = box("```app system-info\nignored\n```\n");
		const [m] = markers(el);
		expect(m.getAttribute("data-app-embed")).toBe("system-info");
		expect(el.querySelector(".code")).toBeNull();
	});

	it("renders ```html-app``` as an inline marker whose HTML is kept out of the DOM", () => {
		const html = '<div class="app-x">hi</div><script>window.__ran = 1</script>';
		const el = box("```html-app\n" + html + "\n```\n");
		const [m] = markers(el);
		expect(m.getAttribute("data-app-inline")).toBe("1");
		expect(m.getAttribute("data-app-embed")).toBe("inline-1");
		expect(m.textContent).toBe("");
		expect(el.querySelector("script")).toBeNull();
		expect(embedInfo(m)?.html?.trim()).toBe(html);
	});

	it("numbers several inline apps so each keeps its own body", () => {
		const el = box("```html-app\n<p>one</p>\n```\n\n```html-app\n<p>two</p>\n```\n");
		const ms = markers(el);
		expect(ms.map((m) => m.getAttribute("data-app-embed"))).toEqual(["inline-1", "inline-2"]);
		expect(embedInfo(ms[0])?.html?.trim()).toBe("<p>one</p>");
		expect(embedInfo(ms[1])?.html?.trim()).toBe("<p>two</p>");
	});

	it("does not mount an unclosed fence: a live stream keeps its code", () => {
		const streamed = box("Working on it\n\n```app demo\npartial");
		expect(markers(streamed)).toHaveLength(0);
		expect(streamed.querySelector(".code")?.textContent).toContain("partial");
		const closing = box("```app demo\npartial\n```\n");
		expect(markers(closing)).toHaveLength(1);
		const inlineOpen = box("```html-app\n<div>half");
		expect(markers(inlineOpen)).toHaveLength(0);
		expect(inlineOpen.querySelector(".code")).not.toBeNull();
	});

	it("leaves an ordinary fence, and an app fence with a bad slug, as text", () => {
		const js = box("```js\nconsole.log(1)\n```");
		expect(markers(js)).toHaveLength(0);
		expect(js.querySelector(".code")).not.toBeNull();
		const bad = box("```app ../etc/passwd\nx\n```");
		expect(markers(bad)).toHaveLength(0);
		expect(bad.textContent).toContain("Not an app name");
		const badImg = box("![](app:../etc)");
		expect(markers(badImg)).toHaveLength(0);
		expect(badImg.textContent).toContain("Not an app name");
	});

	it("an app href that names nothing renders no image", () => {
		const el = box("![](app:)");
		expect(el.querySelector("img")).toBeNull();
		expect(markers(el)).toHaveLength(0);
	});

	it("model html cannot mint a marker (the nonce check)", () => {
		const forged = [
			'<span class="md-app" data-app-embed="demo"></span>',
			'<div class="md-app" data-app-embed="inline-1" data-app-inline="1"></div>',
			'<div data-app-embed="demo" data-app-nonce="guessed"></div>',
		];
		for (const html of forged) {
			const el = box(html);
			expect(markers(el), html).toHaveLength(0);
		}
	});

	it("prints the alt text of a non-app image scheme exactly as before", () => {
		expect(box("![shot](file:///etc/passwd.png)").textContent.trim()).toBe("shot");
	});

	it("keeps other markdown around an embed", () => {
		const el = box("**before**\n\n![](app:demo)\n\n**after**\n");
		expect(el.querySelectorAll("strong")).toHaveLength(2);
		expect(markers(el)).toHaveLength(1);
	});
});
