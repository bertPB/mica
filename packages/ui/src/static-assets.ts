/**
 * Serving the built UI.
 *
 * Only used when a `uiRoot` is configured — that is, by the `mica` binary. The dev
 * setup keeps vite in front and never reaches this.
 *
 * Serving the UI from the same origin as the API is not just convenience: it means the
 * browser's `Origin` is the server's own, which the control-channel guard already
 * trusts, so a packaged run needs no extra origin configuration.
 */
import { join, normalize, resolve, sep } from "node:path";

/** Everything the API owns. A request under these is never a UI asset. */
const RESERVED_PREFIXES = ["/api", "/ws", "/bridge", "/s"];

export function isReservedPath(pathname: string): boolean {
	return RESERVED_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}

/**
 * Turn a request path into a file inside the UI root, or nothing.
 *
 * The whole job is refusing to escape the root, and it is done twice on purpose.
 *
 * A `..` segment is **refused outright** rather than normalized away. Normalizing first
 * is safe — Node clamps `..` at an absolute root, so `/../../../etc/passwd` collapses
 * to `/etc/passwd` and lands back inside the root — but it silently answers a traversal
 * attempt with a different file instead of saying no, which is a confusing thing to
 * find in a log. Encoded forms are covered because `new URL` has already decoded the
 * pathname before this sees it.
 *
 * The containment check afterwards is the backstop that does not depend on having
 * enumerated every way to write "up one level".
 */
export function resolveAssetPath(uiRoot: string, pathname: string): string | undefined {
	if (isReservedPath(pathname)) return undefined;

	const segments = pathname.split(/[/\\]+/).filter((segment) => segment.length > 0);
	if (segments.some((segment) => segment === "..")) return undefined;

	const root = resolve(uiRoot);
	// A leading slash would make `join` treat the rest as absolute on some platforms.
	const relative = normalize(segments.join("/")).replace(/^[/\\]+/, "");
	if (relative.length === 0 || relative === ".") return join(root, "index.html");

	const candidate = resolve(join(root, relative));
	// Checked with a separator so a sibling like `/srv/ui-secrets` cannot pass as
	// being under `/srv/ui`.
	if (candidate !== root && !candidate.startsWith(root + sep)) return undefined;
	return candidate;
}

export type StaticAssetOptions = {
	uiRoot: string;
	/** Injected in tests. Defaults to the real filesystem. */
	readFile?: (path: string) => Promise<{ exists: boolean; response?: Response }>;
};

async function readFromDisk(path: string): Promise<{ exists: boolean; response?: Response }> {
	const file = Bun.file(path);
	if (!(await file.exists())) return { exists: false };
	return { exists: true, response: new Response(file) };
}

/**
 * How long a browser may keep a file without asking again.
 *
 * The build gives every asset a name containing a hash of its contents, so a file under
 * `/assets/` can never change meaning — a new build is a new name. Those are safe to
 * keep forever.
 *
 * `index.html` is the opposite: its name never changes and its whole job is to name the
 * current bundle. Left to guess, a browser will hold on to it, and the page then loads
 * an old bundle from a build that is otherwise long gone — the app looks like it ignored
 * the last few changes, with nothing on the server to point at. `no-cache` still lets
 * the file be reused; it only requires asking first.
 */
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

function cacheControlFor(pathname: string): string {
	return /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i.test(pathname) ? IMMUTABLE : REVALIDATE;
}

/**
 * The same response with its caching rule, and never inside another page.
 *
 * `X-Frame-Options` rather than a content policy, because the frames that show artifacts
 * and previews inherit the policy of the app.
 */
function withHeaders(response: Response, pathname: string): Response {
	const headers = new Headers(response.headers);
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cache-Control", cacheControlFor(pathname));
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * Serve a UI asset, falling back to `index.html`.
 *
 * The fallback is what makes client-side routing work: a deep link the server knows
 * nothing about should load the app, not 404. It deliberately does **not** apply to
 * paths that look like files — returning HTML for a missing `.js` turns a build problem
 * into a confusing syntax error in the console.
 */
export async function serveStaticAsset(
	pathname: string,
	options: StaticAssetOptions,
): Promise<Response | undefined> {
	const read = options.readFile ?? readFromDisk;
	const path = resolveAssetPath(options.uiRoot, pathname);
	if (!path) return undefined;

	const direct = await read(path);
	if (direct.exists)
		return direct.response ? withHeaders(direct.response, pathname) : direct.response;

	// Looks like a file request; a miss is a miss.
	if (/\.[a-z0-9]+$/i.test(pathname)) return undefined;

	const fallback = await read(join(resolve(options.uiRoot), "index.html"));
	// The fallback is index.html whatever was asked for, so it revalidates like one.
	return fallback.exists && fallback.response
		? withHeaders(fallback.response, "/index.html")
		: undefined;
}
