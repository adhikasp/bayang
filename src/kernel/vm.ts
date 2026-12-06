// The unkernel SDK stays a verbatim directory (dist/vm/, copied by
// scripts/vendor.mjs): it resolves unkernel.wasm, virgl.wasm and its own chunks
// through `new URL(…, import.meta.url)`, which a bundler would rewrite into
// dist/assets/ and break. So it is loaded at runtime by URL, never bundled.
// document.baseURI is the page, so this works at the web root, under a subpath,
// and in vite's dev server alike.
export type Kernel = {
	spawn(cmd: string, args: string[], opts?: Record<string, unknown>): Promise<any>;
	exec(cmd: string, args: string[], opts?: Record<string, unknown>): Promise<any>;
	sync(opts?: { timeout?: number }): Promise<void>;
};

export type VirglMod = { NetStack: any; resetDataDisk(o: Record<string, unknown>): Promise<void> };

const vmUrl = (file: string) => new URL(`vm/${file}`, document.baseURI).href;

let mod: (VirglMod & { createKernel(o: Record<string, unknown>): Promise<Kernel> }) | null = null;

export async function loadVm() {
	if (!mod) mod = await import(/* @vite-ignore */ vmUrl("web.mjs"));
	return mod as NonNullable<typeof mod>;
}
