/**
 * Who is allowed to open the control channel.
 *
 * A WebSocket is not covered by the browser same-origin policy, so every browser
 * origin must be explicitly allowlisted. Originless native and script clients are
 * allowed to upgrade and authenticate in their first frame.
 */

export type OriginGuardOptions = {
	/** Origins allowed to connect, e.g. the server's own and a dev server's. */
	allowedOrigins: readonly string[];
};

export type GuardVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Normalize an origin for comparison.
 *
 * A scheme the URL standard does not know, such as the desktop app's `tauri:`, has no
 * origin of its own, so `URL.origin` reads it as the string `null`. Every such scheme
 * would then look like every other one. Spell the origin out instead, so `tauri:` can
 * be named without admitting some other scheme along with it.
 */
function canonicalOrigin(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.origin !== "null") return url.origin;
	// No host means there is nothing to name, as with `file:` and `data:`.
	if (!url.hostname) return undefined;
	const port = url.port ? `:${url.port}` : "";
	return `${url.protocol}//${url.hostname}${port}`;
}

export function normalizeAllowedOrigins(origins: readonly string[]): Set<string> {
	const set = new Set<string>();
	for (const origin of origins) {
		const canonical = canonicalOrigin(origin);
		if (canonical) set.add(canonical);
	}
	return set;
}

/** Decide whether a request may open the control channel. */
export function checkOrigin(
	headers: { get(name: string): string | null },
	options: { allowed: ReadonlySet<string> },
): GuardVerdict {
	const origin = headers.get("origin");

	if (origin === null) {
		// Originless native and script clients authenticate in their first WebSocket frame.
		return { ok: true };
	}
	if (origin === "null") {
		return { ok: false, reason: "opaque origin" };
	}
	const canonical = canonicalOrigin(origin);
	if (!canonical || !options.allowed.has(canonical)) {
		return { ok: false, reason: `origin ${origin} is not allowed` };
	}
	return { ok: true };
}

/**
 * The origins the mica desktop app loads its page from.
 *
 * The page is not served over the network, so it has an origin of its own, and the
 * spelling is fixed by the platform. macOS and Linux use the custom `tauri:` scheme.
 * Windows and Android use `http://tauri.localhost`.
 *
 * Naming these adds very little. `tauri.localhost` only ever resolves to the machine
 * itself, so no site on the internet can claim it, and a client that sends no `Origin`
 * header at all is already let in above. Anything that could serve `tauri.localhost`
 * is already on the machine and could take the originless route instead.
 */
export const desktopAppOrigins: readonly string[] = ["tauri://localhost", "http://tauri.localhost"];

/**
 * The origins a server should trust by default. Wildcard binds additionally include
 * loopback origins so the combined local browser remains usable. The desktop app
 * origins are always included.
 */
export function defaultAllowedOrigins(hostname: string, port: number): string[] {
	const hosts =
		hostname === "127.0.0.1" ||
		hostname === "localhost" ||
		hostname === "::1" ||
		hostname === "0.0.0.0" ||
		hostname === "::"
			? [hostname, "127.0.0.1", "localhost", "::1"]
			: [hostname];
	const hostOrigins = [...new Set(hosts)].flatMap((rawHost) => {
		const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
		return [`http://${host}:${port}`, `https://${host}:${port}`];
	});
	return [...hostOrigins, ...desktopAppOrigins];
}
