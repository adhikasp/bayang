import { describe, expect, it } from "vitest";
import { navEntries, navMarkup } from "./nav.ts";

const NAV = [
	{ id: "apps-btn", label: "Apps", icon: "apps", title: "Apps: pages kelir wrote", controls: "apps", needsBoot: true },
	{ id: "new-chat", label: "New chat", icon: "plus" },
	{ id: "settings-btn", label: "Settings", icon: "sliders", section: "footer" as const },
];

describe("navEntries", () => {
	it("defaults to the main section", () => {
		expect(navEntries(NAV).map((e) => e.id)).toEqual(["apps-btn", "new-chat"]);
	});
	it("selects the footer group", () => {
		expect(navEntries(NAV, "footer").map((e) => e.id)).toEqual(["settings-btn"]);
	});
	it("keeps registry order", () => {
		expect(navEntries([...NAV].reverse()).map((e) => e.id)).toEqual(["new-chat", "apps-btn"]);
	});
});

describe("navMarkup", () => {
	it("renders one button per entry, with its id and label", () => {
		const html = navMarkup(NAV);
		expect(html.match(/<button /g)?.length).toBe(2);
		expect(html).toContain('id="apps-btn"');
		expect(html).toContain("<span>Apps</span>");
		expect(html).toContain('href="#i-apps"');
	});
	it("disables a destination that needs the guest", () => {
		expect(navMarkup(NAV)).toContain(
			'id="apps-btn" class="nav-item" data-dest="apps-btn" title="Apps: pages kelir wrote" aria-controls="apps" aria-expanded="false" disabled',
		);
		expect(navMarkup(NAV)).toMatch(/id="new-chat"[^>]*>(?!.*disabled)/);
		expect(navMarkup(NAV).match(/disabled/g)?.length).toBe(1);
	});
	it("carries aria-controls and a collapsed expanded state", () => {
		const html = navMarkup(NAV);
		expect(html).toContain('aria-controls="apps"');
		expect(html).toContain('aria-expanded="false"');
	});
	it("falls back to the label as the tooltip", () => {
		expect(navMarkup(NAV)).toContain('title="New chat"');
	});
	it("renders nothing for an empty section", () => {
		expect(navMarkup([{ id: "a", label: "A", icon: "x" }], "footer")).toBe("");
	});
	it("escapes what a future entry might carry", () => {
		const html = navMarkup([{ id: 'a"b', label: "<b>x</b>", icon: "x", title: 'q"t' }]);
		expect(html).not.toContain("<b>");
		expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
		expect(html).toContain("&quot;");
	});
});
