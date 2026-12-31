/**
 * The dialog, sheet or menu standing over everything else. Each portals into the body as
 * it opens, so the last open one there is on top, and only that one answers Escape.
 */
export function topLayer(): Element | undefined {
	return [
		...document.querySelectorAll(":is(.modal-root, .sheet-root, .popover):not([data-ghost])"),
	].at(-1);
}
