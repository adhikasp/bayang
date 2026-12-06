// Ship dist/ to gatotkaca (public edge, Caddy vhost bayang.adhikasp.id; see pi-life scripts/gatotkaca/Caddyfile).
// Usage: npm run deploy [-- --dry-run]   (run `npm run build` first)
// Adds .br/.gz sidecars for the compressible files (the erofs image is already zstd, so it is sent as is);
// Caddy's `precompressed br gzip` then serves them without compressing per request on the 1/8-OCPU box.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const HOST = process.env.DEPLOY_HOST || "ubuntu@100.102.17.27"; // gatotkaca over the tailnet
const DEST = process.env.DEPLOY_DEST || "/srv/www/bayang/";
const dry = process.argv.includes("--dry-run");
if (!fs.existsSync(path.join(DIST, "index.html"))) throw new Error("dist/ missing: run `npm run build` first");

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "bayang-deploy-"));
const sh = (cmd, args) => {
	const r = spawnSync(cmd, args, { stdio: "inherit" });
	if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`);
};
try {
	sh("cp", ["-a", `${DIST}/.`, stage]);
	const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
	for (const f of walk(stage).filter((f) => /\.(html|mjs|js|css|wasm|json|svg|txt)$/.test(f))) {
		sh("gzip", ["-9kf", f]);
		sh("brotli", ["-q", "11", "-kf", f]);
	}
	sh("rsync", ["-rlt", "--chmod=D755,F644", "--delete", ...(dry ? ["-n", "-v"] : []), `${stage}/`, `${HOST}:${DEST}`]);
	console.log(`${dry ? "dry run of " : ""}deploy: ${DEST} on ${HOST}`);
} finally {
	fs.rmSync(stage, { recursive: true, force: true });
}
