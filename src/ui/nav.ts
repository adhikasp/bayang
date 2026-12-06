// The sidebar is the home of every feature entry point, so the drawer's
// destinations are described as data and rendered from that list: adding a
// feature means one entry in app.mjs's NAV (id, label, icon, needsBoot,
// isOpen/open) and nothing else — no markup in index.html, no bespoke CSS, no
// header button.
//
// This module owns the markup half only, so it stays pure and unit-tested:
// `navMarkup` turns descriptors into the buttons of one section, and
// `navEntries` filters a registry by section. app.mjs supplies the handlers (it
// is the only place that can open a view) and paints the live state
// (aria-current, aria-expanded, disabled) on the nodes it mounted.

/** The drawer's two nav groups: under New chat, and the footer. */
export type NavSection = "main" | "footer";

/** What a destination looks like. app.mjs's entries carry handlers as well;
 *  this type is structural, so extra fields pass through untouched. */
export type NavDesc = {
	/** DOM id of the nav button; also the destination key (tests use both). */
	id: string;
	label: string;
	/** Sprite name: `#i-<icon>` (see src/ui/icon.ts). */
	icon: string;
	/** Tooltip; the label when omitted. */
	title?: string;
	/** Group in the drawer: `main` (above the chats) unless said otherwise. */
	section?: NavSection;
	/** Disabled until the guest has booted (the page paints this), e.g. Apps. */
	needsBoot?: boolean;
	/** The element this destination opens, for aria-controls. */
	controls?: string;
};

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The entries of one section, in registry order. */
export const navEntries = <T extends NavDesc>(list: readonly T[], section: NavSection = "main"): T[] => list.filter((e) => (e.section || "main") === section);

/** One `<button>` per entry of a section, for `navEl.innerHTML`. */
export const navMarkup = <T extends NavDesc>(list: readonly T[], section: NavSection = "main"): string =>
	navEntries(list, section)
		.map((e) => {
			const attrs = [
				'type="button"',
				`id="${escapeHtml(e.id)}"`,
				'class="nav-item"',
				`data-dest="${escapeHtml(e.id)}"`,
				`title="${escapeHtml(e.title || e.label)}"`,
				e.controls ? `aria-controls="${escapeHtml(e.controls)}" aria-expanded="false"` : "",
				e.needsBoot ? "disabled" : "",
			]
				.filter(Boolean)
				.join(" ");
			const inner = `<svg class="icon" aria-hidden="true"><use href="#i-${escapeHtml(e.icon)}"/></svg><span>${escapeHtml(e.label)}</span>`;
			return `<button ${attrs}>${inner}</button>`;
		})
		.join("\n\t\t");
