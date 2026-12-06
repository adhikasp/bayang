// Reaching a sidebar destination from a test driver.
//
// Apps and Settings live in the drawer now (the sidebar is the home of every
// feature entry point). At >= 761px the drawer is a persistent sidebar, so the
// button is simply there; below that it is an overlay that starts closed, and a
// person has to open it from ☰ first. Drivers that click `#apps-btn` or
// `#settings-btn` on a phone should go through `clickDest`, which does exactly
// that — and nothing at all on desktop.
export const DESKTOP_MQ = 761;

/** Open the phone overlay drawer if this viewport has one and it is closed. */
export async function openDrawer(page) {
	const narrow = await page.evaluate(() => !window.matchMedia("(min-width: 761px)").matches);
	if (!narrow) return false;
	if (await page.evaluate(() => document.body.classList.contains("drawer-open"))) return false;
	await page.click("#menu-btn");
	await page.waitForFunction(() => document.body.classList.contains("drawer-open"), null, { timeout: 5000 });
	return true;
}

/** Click a destination's sidebar entry, opening the overlay first when needed. */
export async function clickDest(page, id) {
	await openDrawer(page);
	await page.click(`#${id}`);
}
