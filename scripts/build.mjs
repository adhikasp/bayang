// Build the static site into dist/ — everything a plain web server needs:
//
//   dist/index.html, app.mjs, …   the page (from public/)
//   dist/sdk/                     the unkernel SDK + wasm (from node_modules)
//   dist/assets/image.erofs       OUR guest image: the stock unkernel Alpine with
//                                 bash, git, curl and kelir baked in (image/)
//
// Inputs, cached in vendor/ (gitignored):
//   vendor/alpine.erofs   the stock image from the unkernel release matching the SDK
//   vendor/kelir          a static aarch64 kelir build (KELIR_BIN=/path copies one in;
//                         the guest is ARM64): see README "Getting a kelir binary"
//
// The image bake needs Docker (image/Dockerfile: erofs-utils with zstd + apk).
// It is skipped when image.erofs is newer than every input; FORCE=1 redoes it.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = path.join(ROOT, "vendor");
const DIST = path.join(ROOT, "dist");
const TAG = process.env.UNKERNEL_TAG || JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/unkernel/package.json"), "utf8")).version.replace(/^0\.3\.0-/, "v0.3.0-");
const PACKAGES = process.env.IMAGE_PACKAGES || "bash git curl";
const rel = (p) => path.relative(ROOT, p);

function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
}
const mtime = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0);
const mb = (p) => (fs.statSync(p).size / 1e6).toFixed(1) + " MB";

fs.mkdirSync(VENDOR, { recursive: true });

// ---- inputs ---------------------------------------------------------------
const stock = path.join(VENDOR, "alpine.erofs");
if (!fs.existsSync(stock)) {
	const url = `https://github.com/pithings/unkernel/releases/download/${TAG}/alpine.erofs`;
	console.log(`fetching ${url}`);
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${res.status} for ${url}`);
	fs.writeFileSync(stock, Buffer.from(await res.arrayBuffer()));
}
const kelir = path.join(VENDOR, "kelir");
if (process.env.KELIR_BIN) {
	fs.copyFileSync(process.env.KELIR_BIN, kelir);
	fs.chmodSync(kelir, 0o755);
}
if (!fs.existsSync(kelir)) {
	throw new Error("vendor/kelir is missing: set KELIR_BIN=/path/to/static-aarch64-kelir (README: Getting a kelir binary)");
}

// ---- image ----------------------------------------------------------------
const image = path.join(DIST, "assets", "image.erofs");
fs.mkdirSync(path.dirname(image), { recursive: true });
const inputs = [stock, kelir, path.join(ROOT, "image/Dockerfile"), path.join(ROOT, "image/bake.sh")];
const stamp = path.join(VENDOR, "image.packages");
const samePackages = fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === PACKAGES;
if (!process.env.FORCE && samePackages && mtime(image) > Math.max(...inputs.map(mtime))) {
	console.log(`image: up to date (${rel(image)}, ${mb(image)})`);
} else {
	console.log(`image: baking [${PACKAGES}] + kelir into the stock image (docker)`);
	run("docker", ["build", "-q", "-t", "unkernel-kelir-bake", "image"]);
	const out = fs.mkdtempSync(path.join(VENDOR, "out-"));
	try {
		run("docker", [
			"run", "--rm", "-e", `PACKAGES=${PACKAGES}`,
			"-v", `${stock}:/in/alpine.erofs:ro`, "-v", `${kelir}:/in/kelir:ro`, "-v", `${out}:/out`,
			"unkernel-kelir-bake",
		], { stdio: ["ignore", "ignore", "inherit"] });
		fs.copyFileSync(path.join(out, "image.erofs"), image);
	} finally {
		fs.rmSync(out, { recursive: true, force: true });
	}
	fs.writeFileSync(stamp, PACKAGES);
	console.log(`image: ${rel(image)} ${mb(image)}`);
}

// ---- site -----------------------------------------------------------------
function copyDir(from, to, skip = () => false, top = true) {
	fs.mkdirSync(to, { recursive: true });
	for (const e of fs.readdirSync(from, { withFileTypes: true })) {
		if (skip(e.name, top)) continue;
		const a = path.join(from, e.name), b = path.join(to, e.name);
		if (e.isDirectory()) copyDir(a, b, skip, false);
		else fs.copyFileSync(a, b);
	}
}
// the page itself (never overwrite the baked assets/)
copyDir(path.join(ROOT, "public"), DIST, (n, top) => top && n === "assets");
// the SDK: the browser entry, its chunks and the wasm; not the CLI or the Node entry
copyDir(path.join(ROOT, "node_modules/unkernel/dist"), path.join(DIST, "sdk"), (n, top) => (top && /^(cli|node)\./.test(n)) || n.endsWith(".d.mts"));
console.log(`site: ${rel(DIST)}/ ready — serve it with any static server (see README)`);
