import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		// markdown.ts sanitises with DOMPurify, which needs a DOM.
		environment: "jsdom",
	},
});
