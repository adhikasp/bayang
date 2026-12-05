// `npm run test:local`: serve dist/ with the COOP/COEP headers the kernel needs, then
// drive the on-device path end to end (download, cache, boot, one turn, cached reload).
// Both die with the test, so a failed run leaves no listener behind.
import { spawn } from "node:child_process";
const port = process.env.PORT || "8792";
const server = spawn("python3", ["test/serve-coi.py", port], { stdio: ["ignore", "inherit", "inherit"] });
const test = spawn(process.execPath, ["test/e2e-local.mjs"], {
	stdio: "inherit",
	env: { ...process.env, APP_URL: process.env.APP_URL || `http://127.0.0.1:${port}/` },
});
test.on("exit", (code) => {
	server.kill();
	process.exit(code ?? 1);
});
