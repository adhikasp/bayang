import { defineConfig } from "vite";
import { copyVendor } from "./scripts/vendor.mjs";

// A fully static page: relative URLs everywhere, so it works from a tailnet
// root, /srv/www/bayang, or any subpath.
export default defineConfig({
	base: "./",
	plugins: [
		{
			name: "bayang-vendor",
			apply: "build",
			closeBundle: { sequential: true, order: "post", handler: () => copyVendor() },
		},
	],
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "es2022",
		assetsInlineLimit: 0,
		rollupOptions: {
			input: "index.html",
			output: {
				entryFileNames: "assets/[name]-[hash].js",
				chunkFileNames: "assets/[name]-[hash].js",
				assetFileNames: "assets/[name]-[hash][extname]",
			},
		},
	},
	server: {
		host: "127.0.0.1",
		port: 8792,
		// The kernel needs cross-origin isolation. Caddy and sw.js handle the
		// built site; the dev server sends the headers itself.
		headers: {
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
			"Cross-Origin-Resource-Policy": "same-origin",
		},
	},
});
