// Copy the things vite must not touch: the unkernel worker set (it resolves its
// own .wasm and chunk files relative to import.meta.url, so it has to stay a
// verbatim directory), wllama, and the baked guest image.
import fs from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const DIST = path.join(ROOT, "dist");

function copyDir(from, to, skip = () => false, top = true) {
	fs.mkdirSync(to, { recursive: true });
	for (const e of fs.readdirSync(from, { withFileTypes: true })) {
		if (skip(e.name, top)) continue;
		const a = path.join(from, e.name),
			b = path.join(to, e.name);
		if (e.isDirectory()) copyDir(a, b, skip, false);
		else fs.copyFileSync(a, b);
	}
}

/** Emit vm/, llm/ and assets/image.erofs into dist/ exactly as build-image.mjs left them. */
export function copyVendor() {
	const vm = path.join(ROOT, "node_modules/unkernel/dist");
	if (!fs.existsSync(vm)) throw new Error("node_modules/unkernel is missing: run npm install");
	copyDir(vm, path.join(DIST, "vm"), (n, top) => (top && /^(cli|node)\./.test(n)) || n.endsWith(".d.mts"));

	const llmSrc = path.join(ROOT, "node_modules/@wllama/wllama/esm");
	fs.mkdirSync(path.join(DIST, "llm", "wasm"), { recursive: true });
	fs.copyFileSync(path.join(llmSrc, "index.js"), path.join(DIST, "llm", "index.js"));
	fs.copyFileSync(path.join(llmSrc, "wasm", "wllama.wasm"), path.join(DIST, "llm", "wasm", "wllama.wasm"));

	const image = path.join(ROOT, "vendor/image.erofs");
	if (!fs.existsSync(image)) throw new Error("vendor/image.erofs is missing: run `npm run image`");
	fs.mkdirSync(path.join(DIST, "assets"), { recursive: true });
	fs.copyFileSync(image, path.join(DIST, "assets", "image.erofs"));
	console.log("vendor: vm/, llm/, assets/image.erofs");
}
