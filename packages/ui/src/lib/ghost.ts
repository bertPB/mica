/** What finds an element, and would find its copy as well. */
const FOUND_BY = ["id", "data-moves", "data-session-id"];

/** A copy to look at, for as long as the real one is gone or on its way. */
export function ghostOf(element: HTMLElement): HTMLElement {
	const ghost = element.cloneNode(true) as HTMLElement;
	ghost.inert = true;
	// What looks for a role, as Playwright does, does not know `inert`.
	ghost.setAttribute("aria-hidden", "true");
	ghost.dataset.ghost = "";
	for (const name of FOUND_BY)
		for (const part of [ghost, ...ghost.querySelectorAll(`[${name}]`)]) part.removeAttribute(name);
	return ghost;
}
