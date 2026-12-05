// Fetch the two guest binaries into public/assets/:
//   alpine.erofs — the bootable Alpine image from the matching unkernel release
//   kelir        — a static aarch64 build of kelir, because the guest is ARM64
//
// The kelir binary is not on any release URL, so this script only copies it from
// a path you pass in (KELIR_BIN); build one with:
//   cargo +nightly zigbuild --release --target aarch64-unknown-linux-musl
// Override the places with UNKERNEL_TAG / ASSETS_DIR.
import fs from "node:fs";
import path from "node:path";

const TAG = process.env.UNKERNEL_TAG || "v0.3.0-261202-b033dc7";
const DIR = process.env.ASSETS_DIR || "public/assets";
const KELIR_BIN = process.env.KELIR_BIN || "";
const BASE = `https://github.com/pithings/unkernel/releases/download/${TAG}`;

fs.mkdirSync(DIR, { recursive: true });

async function fetchTo(url, dest) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
	const buf = Buffer.from(await res.arrayBuffer());
	fs.writeFileSync(dest, buf);
	console.log(`${path.relative(process.cwd(), dest)}  ${(buf.length / 1e6).toFixed(2)} MB`);
}

await fetchTo(`${BASE}/alpine.erofs`, path.join(DIR, "alpine.erofs"));

if (!KELIR_BIN) {
	console.log("\nkelir binary: skipped (set KELIR_BIN=/path/to/kelir to install one)");
} else {
	const buf = fs.readFileSync(KELIR_BIN);
	fs.writeFileSync(path.join(DIR, "kelir"), buf, { mode: 0o755 });
	console.log(`${path.join(DIR, "kelir")}  ${(buf.length / 1e6).toFixed(2)} MB`);
}
