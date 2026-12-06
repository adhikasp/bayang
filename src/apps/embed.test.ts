import { describe, expect, it } from "vitest";
import {
	EMBED_MAX,
	embedRoom,
	INLINE_APP_MAX,
	INLINE_ATTR,
	SLOT_ATTR,
	STATE_ATTR,
	PENDING_STATE,
	failureHtml,
	fenceKind,
	frameHtml,
	isClosedFence,
	markerHtml,
	noticeHtml,
	parseAppHref,
	planEmbeds,
} from "./embed.ts";

const host = (html: string): HTMLElement => {
	const el = document.createElement("div");
	el.innerHTML = html;
	return el;
};

describe("parseAppHref", () => {
	it("reads the slug out of an app: href", () => {
		expect(parseAppHref("app:system-info")).toBe("system-info");
		expect(parseAppHref("app:demo")).toBe("demo");
	});
	it("refuses a slug that is not one, and any other scheme", () => {
		for (const bad of ["app:", "app:../etc", "app:Demo", "app:a/b", "app:.hidden", "appx:demo", "https://example.com/x.png", "", null]) {
			expect(parseAppHref(bad), String(bad)).toBeNull();
		}
	});
});

describe("fenceKind", () => {
	it("recognises the two app info strings", () => {
		expect(fenceKind("app system-info")).toEqual({ kind: "app", slug: "system-info" });
		expect(fenceKind("app: demo")).toEqual({ kind: "app", slug: "demo" });
		expect(fenceKind("html-app")).toEqual({ kind: "inline" });
		expect(fenceKind("html app")).toEqual({ kind: "inline" });
	});
	it("gives an app fence with a bad or missing slug no slug", () => {
		expect(fenceKind("app Bad Slug")).toEqual({ kind: "app", slug: null });
		expect(fenceKind("app")).toEqual({ kind: "app", slug: null });
	});
	it("leaves every other language alone", () => {
		for (const lang of ["html", "htmlx", "js", "app-ish", "", null, "application/json"]) expect(fenceKind(lang), String(lang)).toBeNull();
	});
});

describe("isClosedFence", () => {
	it("is true only once the closing ticks are there", () => {
		expect(isClosedFence("```app demo\nhi\n```\n")).toBe(true);
		expect(isClosedFence("```app demo\nhi")).toBe(false);
		expect(isClosedFence("```html-app\n<div>\n```")).toBe(true);
	});
	it("accepts a longer closing run, and nothing without an opening line", () => {
		expect(isClosedFence("````app demo\nhi\n````\n")).toBe(true);
		expect(isClosedFence("hi")).toBe(false);
		expect(isClosedFence(null)).toBe(false);
	});
});

describe("markerHtml", () => {
	it("is inert: a tag, a class, the id and a nonce", () => {
		const html = markerHtml("app", "demo", "n1");
		const el = host(html).firstElementChild as HTMLElement;
		expect(el.tagName).toBe("SPAN");
		expect(el.getAttribute(SLOT_ATTR)).toBe("demo");
		expect(el.hasAttribute(INLINE_ATTR)).toBe(false);
		expect(el.getAttribute("data-app-nonce")).toBe("n1");
		expect(el.children).toHaveLength(0);
	});
	it("marks the not-yet-saved kind as inline", () => {
		const el = host(markerHtml("inline", "inline-1", "n2")).firstElementChild as HTMLElement;
		expect(el.tagName).toBe("DIV");
		expect(el.getAttribute(INLINE_ATTR)).toBe("1");
	});
});

describe("embedRoom", () => {
	it("gives the cap to an empty view", () => {
		expect(embedRoom(0)).toBe(EMBED_MAX);
	});
	it("subtracts what the view already mounted", () => {
		expect(embedRoom(3)).toBe(1);
		expect(embedRoom(EMBED_MAX)).toBe(0);
		expect(embedRoom(EMBED_MAX + 2)).toBe(0); // never negative
	});
	it("subtracts the slots another pass has claimed but not filled", () => {
		// The race: two passes in one tick, both seeing 3 mounted and 4 allowed.
		// The first claims its slot before it awaits, so the second sees room 0.
		const mounted = 3;
		const first = embedRoom(mounted, 0);
		expect(first).toBe(1);
		const reservedAfterFirst = 1;
		expect(embedRoom(mounted, reservedAfterFirst)).toBe(0);
	});
	it("a claimed-then-failed mount returns its slot", () => {
		expect(embedRoom(1, 1)).toBe(EMBED_MAX - 2);
	});
});

describe("planEmbeds", () => {
	it("takes an app marker, a valid slug and room", () => {
		const el = host(markerHtml("app", "demo", "n"));
		const plan = planEmbeds(el);
		expect(plan.live).toHaveLength(1);
		expect(plan.live[0]).toMatchObject({ kind: "app", slug: "demo", id: "demo" });
		expect(plan.overflow).toHaveLength(0);
		expect(plan.bad).toHaveLength(0);
	});
	it("refuses a slug that is not one, and reports it", () => {
		const el = host(`<span ${SLOT_ATTR}="../etc"></span><span ${SLOT_ATTR}="Bad Name"></span>`);
		const plan = planEmbeds(el);
		expect(plan.live).toHaveLength(0);
		expect(plan.bad).toHaveLength(2);
	});
	it("caps the live mounts and sends the rest to the fallback", () => {
		const many = host(Array.from({ length: EMBED_MAX + 2 }, (_, i) => markerHtml("app", `app-${i}`, "n")).join(""));
		const plan = planEmbeds(many);
		expect(plan.live).toHaveLength(EMBED_MAX);
		expect(plan.overflow).toHaveLength(2);
		expect(plan.overflow[0].reason).toContain(`${EMBED_MAX} apps`);
	});
	it("honours a lower limit (a view already holding live embeds)", () => {
		const el = host(markerHtml("app", "a", "n") + markerHtml("app", "b", "n"));
		expect(planEmbeds(el, { limit: 0 }).live).toHaveLength(0);
		expect(planEmbeds(el, { limit: 1 }).live).toHaveLength(1);
		expect(planEmbeds(el, { limit: 1 }).overflow).toHaveLength(1);
	});
	it("never takes a marker another pass already owns", () => {
		const el = host(markerHtml("app", "a", "n"));
		(el.firstElementChild as HTMLElement).setAttribute(STATE_ATTR, "mounted");
		expect(planEmbeds(el).live).toHaveLength(0);
		expect(planEmbeds(el).overflow).toHaveLength(0);
	});
	it("takes the `pending` a fresh render ships, but only once", () => {
		// markdown.ts stamps pending before the HTML is serialised into the bubble;
		// if the pass refused that too, no embed would ever mount.
		const el = host(markerHtml("app", "a", "n"));
		(el.firstElementChild as HTMLElement).setAttribute(STATE_ATTR, PENDING_STATE);
		expect(planEmbeds(el).live).toHaveLength(1);
		(el.firstElementChild as HTMLElement).setAttribute(STATE_ATTR, "loading");
		expect(planEmbeds(el).live).toHaveLength(0);
	});
	it("an inline marker needs the renderer's body, and reports a missing one", () => {
		const el = host(markerHtml("inline", "inline-1", "n"));
		const marker = el.firstElementChild as HTMLElement;
		const withBody = planEmbeds(el, { inlineHtml: () => "<h1>hi</h1>" });
		expect(withBody.live[0]).toMatchObject({ kind: "inline", html: "<h1>hi</h1>", slug: "" });
		const none = planEmbeds(el, { inlineHtml: () => null });
		expect(none.live).toHaveLength(0);
		expect(none.bad[0].el).toBe(marker);
		expect(planEmbeds(el, { inlineHtml: () => "   " }).bad[0].reason).toContain("no content");
	});
	it("refuses an inline app over the cap", () => {
		const el = host(markerHtml("inline", "inline-1", "n"));
		const plan = planEmbeds(el, { inlineHtml: () => "x".repeat(INLINE_APP_MAX + 1) });
		expect(plan.live).toHaveLength(0);
		expect(plan.bad[0].reason).toContain("MB");
	});
});

describe("the frames app.mjs puts around a mount", () => {
	it("names the app and offers the way out to the Apps view", () => {
		const box = host(frameHtml({ slug: "system-info", name: "Machine info", inline: false })).firstElementChild as HTMLElement;
		expect(box.classList.contains("md-app-frame")).toBe(true);
		expect(box.querySelector(".md-app-name")?.textContent).toBe("Machine info");
		expect(box.querySelector(".md-app-slug")?.textContent).toBe("~/apps/system-info");
		expect(box.querySelector("[data-app-open]")?.getAttribute("data-app-open")).toBe("system-info");
		expect(box.querySelector(".md-app-body")).not.toBeNull();
	});
	it("an inline app has no view to open, and says it is not saved", () => {
		const box = host(frameHtml({ slug: "", name: "Inline app", inline: true })).firstElementChild as HTMLElement;
		expect(box.querySelector(".md-app-slug")?.textContent).toBe("not saved yet");
		expect(box.querySelector("[data-app-open]")).toBeNull();
	});
	it("escapes the name and the slug", () => {
		const box = host(frameHtml({ slug: "a", name: '<img src=x onerror="1">', inline: false }));
		expect(box.querySelector("img")).toBeNull();
		expect(box.querySelector(".md-app-name")?.textContent).toBe('<img src=x onerror="1">');
	});
	it("the over-cap notice is one line with the way out", () => {
		const el = host(noticeHtml({ reason: "only 4 apps can run in one chat", slug: "demo" })).firstElementChild as HTMLElement;
		expect(el.textContent).toContain("only 4 apps can run in one chat");
		expect(el.querySelector("[data-app-open]")?.getAttribute("data-app-open")).toBe("demo");
	});
	it("a failure says so, in place, and never renders as blank", () => {
		const el = host(failureHtml({ slug: "gone", what: "~/apps/gone", message: "~/apps/gone is gone" })).firstElementChild as HTMLElement;
		expect(el.getAttribute("role")).toBe("alert");
		expect(el.textContent).toContain("could not be embedded");
		expect(el.textContent).toContain("is gone");
		expect(el.querySelector("code")?.textContent).toBe("~/apps/gone");
		expect(el.textContent.length).toBeGreaterThan(40);
	});
});
