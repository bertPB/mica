export function parseSessionRoute(hash: string): string | null {
	if (!hash.startsWith("#/s/")) return null;
	try {
		return decodeURIComponent(hash.slice(4)) || null;
	} catch {
		return null;
	}
}

export function formatSessionRoute(id: string | null): string {
	return id === null ? "" : `#/s/${encodeURIComponent(id)}`;
}

export function writeSessionRoute(id: string | null, replace = false): void {
	if (typeof window === "undefined") return;
	const hash = formatSessionRoute(id);
	if (window.location.hash === hash) return;
	window.history[replace ? "replaceState" : "pushState"](
		null,
		"",
		`${window.location.pathname}${window.location.search}${hash}`,
	);
}
