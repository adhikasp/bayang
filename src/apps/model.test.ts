import { describe, expect, it } from "vitest";
import {
	APPS_DIR,
	APP_HTML_MAX,
	agoText,
	appDir,
	appHtmlPath,
	infoFromTitle,
	SCAN_CMD,
	isHidden,
	parseScan,
	sanitizeManifest,
	sizeText,
	titleOf,
	validSlug,
} from "./model.ts";

describe("slugs", () => {
	it("accepts what the convention allows", () => {
		expect(validSlug("demo")).toBe("demo");
		expect(validSlug("system-info")).toBe("system-info");
		expect(validSlug("a1-b2-c3")).toBe("a1-b2-c3");
		expect(validSlug("9lives")).toBe("9lives");
	});
	it("refuses anything that is not one safe path segment", () => {
		for (const bad of ["", "Demo", "with space", "../etc", "a/b", ".hidden", "-dash", "a.b", "ünicode", "a".repeat(49)]) {
			expect(validSlug(bad), bad).toBeNull();
		}
		expect(validSlug(null)).toBeNull();
		expect(validSlug(undefined)).toBeNull();
	});
	it("treats a leading dot as hidden, not as an app", () => {
		expect(isHidden(".cache")).toBe(true);
		expect(isHidden("cache")).toBe(false);
	});
	it("builds paths under the apps root", () => {
		expect(appDir("demo")).toBe(`${APPS_DIR}/demo`);
		expect(appHtmlPath("demo")).toBe("/home/user/apps/demo/index.html");
	});
});

describe("parseScan", () => {
	it("reads the guest's TSV", () => {
		const out = "a\tdemo\t1300\t1796542184\na\twith-dash\t99\t1796540000\n";
		const r = parseScan(out);
		expect(r.apps).toHaveLength(2);
		expect(r.apps.map((a) => a.slug)).toEqual(["demo", "with-dash"]); // newest first
		expect(r.apps[0]).toMatchObject({ slug: "demo", size: 1300, mtime: 1796542184 });
	});
	it("lists loose files separately", () => {
		const r = parseScan("a\tdemo\t10\t100\nx\tnotes.txt\nx\tdemo.tar\n");
		expect(r.strays).toEqual([{ name: "notes.txt" }, { name: "demo.tar" }]);
	});
	it("survives an empty scan, a missing dir or junk", () => {
		expect(parseScan("")).toEqual({ apps: [], strays: [] });
		expect(parseScan(null)).toEqual({ apps: [], strays: [] });
		expect(parseScan("garbage\nx\n\n a \tbad line\n")).toEqual({ apps: [], strays: [] });
	});
	it("drops hidden directories, invalid slugs and duplicates", () => {
		const out = ["a\t.hidden\t1\t1", "a\tNot A Slug\t1\t1", "a\tdemo\t1\t1", "a\tdemo\t2\t2", "a\t..\t1\t1"].join("\n");
		const r = parseScan(out);
		expect(r.apps.map((a) => a.slug)).toEqual(["demo"]);
		expect(r.apps[0].size).toBe(1); // first wins, not the duplicate
	});
	it("keeps a name with a space out of the apps but notes no crash", () => {
		expect(parseScan("a\twith space\t12\t1\n").apps).toEqual([]);
	});
	it("coerces a non-numeric size or mtime to 0 rather than NaN", () => {
		const [app] = parseScan("a\tdemo\t∞\tnope\n").apps;
		expect(app.size).toBe(0);
		expect(app.mtime).toBe(0);
	});
	it("a name that only needs display cleanup keeps its slug", () => {
		const r = parseScan("x\tweird\u0007name\n");
		expect(r.strays[0].name).toBe("weird name");
	});
});

describe("the scan command and its parser agree", () => {
	// The literal output below is what test/apps-spike.mjs got from the real
	// guest for this exact command. If either side of the format changes, this
	// test is the one that says so.
	const GUEST_OUTPUT = [
		"a\t-dash\t14\t1796542759",
		"a\t9lives\t15\t1796542759",
		"a\tUPPER\t14\t1796542759",
		"a\tdemo\t13\t1796542759",
		"a\twith space\t19\t1796542759",
		"a\t.hidden\t16\t1796542759",
		"x\tloose-file",
	].join("\n");
	it("parses the guest's own output", () => {
		const r = parseScan(GUEST_OUTPUT);
		expect(r.apps.map((a) => a.slug)).toEqual(["9lives", "demo"]); // UPPER/spaced/hidden are not slugs
		expect(r.apps.find((a) => a.slug === "demo")).toMatchObject({ size: 13, mtime: 1796542759 });
		expect(r.strays).toEqual([{ name: "loose-file" }]);
	});
	it("reads its paths from the environment, never from interpolation", () => {
		expect(SCAN_CMD).toContain("d=$BAYANG_APPS");
		expect(SCAN_CMD).not.toContain("/home/user");
		expect(SCAN_CMD).toMatch(/^for e in "\$d"\/\* "\$d"\/\.\[!\.\]\*; do$/m);
		expect(SCAN_CMD.trimEnd().endsWith("exit 0")).toBe(true);
	});
	it("uses printf with a literal tab, not a shell escape the guest might not have", () => {
		expect(SCAN_CMD).toContain("printf 'a\\t%s\\t%s\\t%s\\n'");
	});
});

describe("manifest", () => {
	it("takes name and description", () => {
		expect(sanitizeManifest({ name: "System info", description: "uname and disk" }, "system-info")).toEqual({
			name: "System info",
			description: "uname and disk",
		});
	});
	it("drops unknown fields and caps lengths", () => {
		const m = sanitizeManifest({ name: "x".repeat(500), description: "y".repeat(500), evil: "<script>", icon: "a.png" }, "demo");
		expect(m.name).toHaveLength(60);
		expect(m.description).toHaveLength(200);
		expect(Object.keys(m).sort()).toEqual(["description", "name"]);
	});
	it("falls back to the title, then the slug", () => {
		expect(sanitizeManifest({}, "demo", "Machine info").name).toBe("Machine info");
		expect(sanitizeManifest({}, "demo", "").name).toBe("demo");
		expect(sanitizeManifest(null, "demo").name).toBe("demo");
		expect(sanitizeManifest("a string", "demo").name).toBe("demo");
	});
	it("collapses control characters and newlines out of a display string", () => {
		expect(sanitizeManifest({ name: "a\n\tb\u0000c", description: "d\r\ne" }, "x")).toEqual({ name: "a b c", description: "d e" });
	});
	it("accepts a description under its short alias", () => {
		expect(sanitizeManifest({ desc: "short" }, "demo").description).toBe("short");
	});
	it("infoFromTitle builds a whole AppInfo", () => {
		expect(infoFromTitle("demo", "Demo", 42, 1700000000)).toEqual({ slug: "demo", name: "Demo", description: "", size: 42, mtime: 1700000000 });
	});
});

describe("display helpers", () => {
	it("agoText covers each bucket", () => {
		const now = 1796542184 * 1000;
		expect(agoText(0, now)).toBe("");
		expect(agoText(1796542184 - 10, now)).toBe("just now");
		expect(agoText(1796542184 - 600, now)).toBe("10 min ago");
		expect(agoText(1796542184 - 7200, now)).toBe("2 h ago");
		expect(agoText(1796542184 - 3 * 86400, now)).toBe("3 d ago");
		expect(agoText(1796542184 - 30 * 86400, now)).toMatch(/\d/);
	});
	it("sizeText", () => {
		expect(sizeText(0)).toBe("");
		expect(sizeText(940)).toBe("940 B");
		expect(sizeText(1300)).toBe("1.3 kB");
		expect(sizeText(52000)).toBe("52 kB");
		expect(sizeText(2_400_000)).toBe("2.4 MB");
	});
	it("titleOf reads a title, and nothing else", () => {
		expect(titleOf("<html><head><title> Hi </title></head></html>")).toBe(" Hi ");
		expect(titleOf("<title class='x'>A &amp; B</title>")).toBe("A &amp; B");
		expect(titleOf("<div>no title</div>")).toBe("");
		expect(titleOf(null)).toBe("");
	});
	it("the HTML cap is 5 MB", () => {
		expect(APP_HTML_MAX).toBe(5 * 1024 * 1024);
	});
});
