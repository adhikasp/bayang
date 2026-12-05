// `npm run test:local`: serve dist/ with the COOP/COEP headers the kernel needs, then
// drive the on-device path end to end (download, cache, boot, one turn, cached reload).
// The server outlives the test so the failing page can still be opened by hand.
import { spawn } from "node:child_process";
const port = process.env.PORT || "8792";
const server = spawn("python3", ["test/serve-coi.py", port], { stdio: "inherit", detached: true });
const test = spawn(process.execPath, ["test/e2e-local.mjs"], {
	stdio: "inherit",
	env: { ...process.env, APP_URL: process.env.APP_URL || `http://127.0.0.1:${port}/` },
});
test.on("exit", (code) => process.exit(code ?? 1));
