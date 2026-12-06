// An app is a directory under ~/apps on the machine's data disk:
//
//   ~/apps/<slug>/index.html        the app: one file, everything inline
//   ~/apps/<slug>/manifest.json     optional {name, description}
//   ~/apps/<slug>/<anything>        data the app's scripts read via bayang.*
//
// The page never trusts the guest for structure: the scan output is text and
// this module is the only thing that turns it into AppInfo. Slugs, names and
// descriptions are validated and length-capped here, so a directory the agent
// named `../etc` or a manifest with a 40 KB description cannot reach the DOM.
//
// Format (from test/apps-spike.mjs, verified in the guest with busybox sh):
//   a\t<name>\t<bytes>\t<mtime>      a directory with an index.html
//   x\t<name>                        a loose file in ~/apps (not an app)
// Missing ~/apps is exit 0 with no output; malformed lines are dropped.

export type AppInfo = {
	slug: string;
	name: string;
	description: string;
	/** index.html size in bytes. */
	size: number;
	/** index.html mtime, unix seconds (0 when the guest could not stat it). */
	mtime: number;
};

/** A scan line that is not an app: a stray file in ~/apps. */
export type StrayEntry = { name: string };
export type ScanResult = { apps: AppInfo[]; strays: StrayEntry[] };

export const APPS_DIR = "/home/user/apps";
export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
export const SLUG_MAX = 48;
export const NAME_MAX = 60;
export const DESC_MAX = 200;
/** The app's own HTML: read cap, checked in the guest before bytes cross. */
export const APP_HTML_MAX = 5 * 1024 * 1024;

/** `~/apps/.foo` is not an app: hidden directories are never listed or opened. */
export const isHidden = (name: string): boolean => name.startsWith(".");

/** One path segment, no separators, no `.`/`..`, no leading dash (mv/rm food). */
export function validSlug(s: unknown): string | null {
	const v = String(s ?? "");
	if (!v || v.length > SLUG_MAX) return null;
	if (!SLUG_RE.test(v)) return null;
	return v;
}

/** The directory an app lives in, from a validated slug. */
export const appDir = (slug: string): string => `${APPS_DIR}/${slug}`;
export const appHtmlPath = (slug: string): string => `${appDir(slug)}/index.html`;
export const appManifestPath = (slug: string): string => `${appDir(slug)}/manifest.json`;

/** A single-line, length-capped string for display; control chars stripped. */
export function cleanText(v: unknown, max: number): string {
	// A character-wise filter rather than a control-character regex: the class
	// is the point (a display string must not carry them), the lint is right
	// that such a literal is unusual, and this says it plainly.
	const kept = Array.from(String(v ?? ""), (c) => ((c.codePointAt(0) ?? 0) < 32 || c.codePointAt(0) === 127 ? " " : c)).join("");
	return kept.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * The manifest is the guest's JSON, so nothing in it is trusted: unknown keys
 * are dropped, name/description are cleaned and capped, and an absent or silly
 * one falls back to the <title>, then the slug.
 */
export function sanitizeManifest(raw: unknown, slug: string, title = ""): Pick<AppInfo, "name" | "description"> {
	const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const name = cleanText(o.name, NAME_MAX) || cleanText(title, NAME_MAX) || slug;
	const description = cleanText(o.description ?? o.desc, DESC_MAX);
	return { name, description };
}

/** What the page shows for an app whose manifest is missing or unreadable. */
export function infoFromTitle(slug: string, title: string, size: number, mtime: number): AppInfo {
	return { slug, ...sanitizeManifest(null, slug, title), size, mtime };
}

const toInt = (v: string): number => {
	const n = Number.parseInt(v, 10);
	return Number.isFinite(n) && n >= 0 ? n : 0;
};

/**
 * The scan command. Paths come from the environment; the output format is what
 * `parseScan` reads (both verified in the real guest, test/apps-spike.mjs).
 * Two passes: directories with an index.html, then loose files in ~/apps.
 */
export const SCAN_CMD = [
	"d=$BAYANG_APPS",
	'[ -d "$d" ] || exit 0',
	'for e in "$d"/* "$d"/.[!.]*; do',
	'  [ -e "$e" ] || [ -L "$e" ] || continue',
	"  i=$e/index.html",
	'  { [ -f "$i" ] || [ -L "$i" ]; } || continue',
	"  n=${e##*/}",
	'  s=0; [ -f "$i" ] && s=$(wc -c < "$i" 2>/dev/null | tr -d \' \')',
	'  m=$(date -r "$i" +%s 2>/dev/null || echo 0)',
	'  printf \'a\\t%s\\t%s\\t%s\\n\' "$n" "${s:-0}" "${m:-0}"',
	"done",
	'for e in "$d"/* "$d"/.[!.]*; do',
	'  [ -e "$e" ] && [ ! -d "$e" ] || continue',
	"  printf 'x\\t%s\\n' \"${e##*/}\"",
	"done",
	"exit 0",
].join("\n");

/**
 * The scan's stdout -> apps. Tolerant by design: a line without enough fields,
 * a name that is not a valid slug (the agent could name a directory anything),
 * or a duplicate is dropped rather than throwing, because this runs on the open
 * path and a broken listing must not take the Apps view down with it.
 *
 * Newest first: an app kelir just wrote is the one a person wants to open.
 */
export function parseScan(out: unknown): ScanResult {
	const apps: AppInfo[] = [];
	const strays: StrayEntry[] = [];
	const seen = new Set<string>();
	for (const line of String(out ?? "").split("\n")) {
		if (!line) continue;
		const f = line.split("\t");
		if (f[0] === "x") {
			const name = f[1] ?? "";
			if (name && !isHidden(name)) strays.push({ name: cleanText(name, SLUG_MAX) });
			continue;
		}
		if (f[0] !== "a" || f.length < 4) continue;
		const name = f[1] ?? "";
		if (!name || isHidden(name)) continue;
		const slug = validSlug(name);
		if (!slug || seen.has(slug)) continue;
		seen.add(slug);
		apps.push({ slug, name: slug, description: "", size: toInt(f[2]), mtime: toInt(f[3]) });
	}
	apps.sort((a, b) => b.mtime - a.mtime || a.slug.localeCompare(b.slug));
	return { apps, strays };
}

/** `mtime` as a short "3 h ago" / "12 Dec", in the page's locale. */
export function agoText(mtime: number, now = Date.now()): string {
	if (!mtime) return "";
	const s = Math.max(0, Math.round(now / 1000 - mtime));
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
	if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
	return new Date(mtime * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** "1.2 kB" — powers of 1000, one decimal under 10. */
export function sizeText(bytes: number): string {
	if (!bytes) return "";
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 10000) return `${(bytes / 1000).toFixed(1)} kB`;
	if (bytes < 1000000) return `${Math.round(bytes / 1000)} kB`;
	return `${(bytes / 1000000).toFixed(1)} MB`;
}

/** The <title> of an app's HTML, for the fallback name; cheap, not a parse. */
export function titleOf(html: unknown): string {
	const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(String(html ?? ""));
	return m ? m[1] : "";
}
