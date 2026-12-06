import { defineConfig, devices } from "@playwright/test";

// The smoke suite: what must hold for a page with no key and no model turn.
// The tests that DO spend a turn stay as the node scripts in test/ (npm run
// test:e2e and friends) because they need OPENROUTER_API_KEY and 5 s each.
export default defineConfig({
	testDir: "tests",
	timeout: 120_000,
	fullyParallel: false,
	workers: 1,
	reporter: process.env.CI ? [["github"], ["line"]] : [["list"]],
	use: {
		baseURL: process.env.APP_URL || "http://127.0.0.1:8791/",
		trace: "retain-on-failure",
	},
	projects: [
		{ name: "desktop", use: { ...devices["Desktop Chrome"] } },
		{ name: "phone", use: { ...devices["Pixel 7"] } },
	],
	webServer: process.env.APP_URL
		? undefined
		: {
				// The built site, exactly as a dumb static host serves it: this is the
				// path that exercises sw.js adding COOP/COEP and the no-Range image.
				command: "python3 -m http.server 8791 --bind 127.0.0.1 --directory dist",
				url: "http://127.0.0.1:8791/",
				reuseExistingServer: true,
				timeout: 30_000,
			},
});
