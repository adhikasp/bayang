// Bake the guest image: the stock unkernel Alpine + bash, git, curl, python3, pip and
// the static aarch64 kelir, plus kelir's base prompt and the guest's runtime
// facts at ~/.config/kelir/prompt.md (image/prompt.md).
//
//   npm run image            bakes only when an input changed
//   FORCE=1 npm run image    always re-bakes (needs Docker)
//
// Inputs live in vendor/ (gitignored): alpine.erofs from the unkernel release
// matching the SDK, and a static aarch64 kelir binary. Output: vendor/image.erofs,
// which `npm run build` copies into dist/assets/. The guest is ARM64: a host
// x86_64 kelir would boot and then fail every command, so it is refused here.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const VENDOR = path.join(ROOT, "vendor");
const OUT = path.join(VENDOR, "image.erofs");
const TAG =
	process.env.UNKERNEL_TAG ||
	JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/unkernel/package.json"), "utf8")).version.replace(/^0\.3\.0-/, "v0.3.0-");
const PACKAGES = process.env.IMAGE_PACKAGES || "bash git curl python3 py3-pip";
const mb = (p) => (fs.statSync(p).size / 1e6).toFixed(1) + " MB";
const mtime = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0);

function run(cmd, args) {
	const r = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
}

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
const elfMachine = (p) => {
	const b = fs.readFileSync(p);
	return b.length > 20 && b[0] === 0x7f && b[1] === 0x45 ? b.readUInt16LE(18) : 0;
};
if (process.env.KELIR_BIN) {
	if (elfMachine(process.env.KELIR_BIN) !== 183)
		throw new Error(`KELIR_BIN=${process.env.KELIR_BIN} is not an aarch64 ELF (the guest is ARM64; see README "Getting a kelir binary")`);
	fs.copyFileSync(process.env.KELIR_BIN, kelir);
	fs.chmodSync(kelir, 0o755);
} else if (process.env.ALLOW_HOST_KELIR !== "1" && fs.existsSync(kelir) && elfMachine(kelir) !== 183) {
	throw new Error(
		"vendor/kelir is not an aarch64 ELF: the guest would boot and every command would fail. Rebuild with KELIR_BIN=/path/to/static-aarch64-kelir.",
	);
}
if (!fs.existsSync(kelir)) throw new Error("vendor/kelir is missing: set KELIR_BIN=/path/to/static-aarch64-kelir (README: Getting a kelir binary)");

// ---- bake -----------------------------------------------------------------
const inputs = [
	stock,
	kelir,
	path.join(ROOT, "image/Dockerfile"),
	path.join(ROOT, "image/bake.sh"),
	path.join(ROOT, "image/prompt.md"),
	...fs.readdirSync(path.join(ROOT, "image/docs")).map((n) => path.join(ROOT, "image/docs", n)),
];
const stamp = path.join(VENDOR, "image.packages");
const samePackages = fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === PACKAGES;
if (!process.env.FORCE && samePackages && mtime(OUT) > Math.max(...inputs.map(mtime))) {
	console.log(`image: up to date (vendor/image.erofs, ${mb(OUT)})`);
	process.exit(0);
}
console.log(`image: baking [${PACKAGES}] + kelir into the stock image (docker)`);
run("docker", ["build", "-q", "-t", "bayang-bake", "image"]);
const out = fs.mkdtempSync(path.join(VENDOR, "out-"));
try {
	run("docker", [
		"run",
		"--rm",
		"-e",
		`PACKAGES=${PACKAGES}`,
		"-v",
		`${stock}:/in/alpine.erofs:ro`,
		"-v",
		`${kelir}:/in/kelir:ro`,
		"-v",
		`${path.join(ROOT, "image/prompt.md")}:/in/prompt.md:ro`,
		"-v",
		`${path.join(ROOT, "image/docs")}:/in/docs:ro`,
		"-v",
		`${out}:/out`,
		"bayang-bake",
	]);
	fs.copyFileSync(path.join(out, "image.erofs"), OUT);
} finally {
	fs.rmSync(out, { recursive: true, force: true });
}
fs.writeFileSync(stamp, PACKAGES);
console.log(`image: vendor/image.erofs ${mb(OUT)}`);
