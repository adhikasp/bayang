// The SVG sprite lives in index.html; icons are one <use> each.
export const icon = (name: string, cls = ""): string =>
	`<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
	document.getElementById(id) as T | null;

/** getElementById that throws: for nodes the page always has. */
export const need = <T extends HTMLElement = HTMLElement>(id: string): T => {
	const el = document.getElementById(id) as T | null;
	if (!el) throw new Error(`#${id} is missing from index.html`);
	return el;
};
