import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { isReservedPath, resolveAssetPath, serveStaticAsset } from "./static-assets.ts";

const ROOT = "/srv/mica/ui";

describe("staying inside the UI root", () => {
	test("a normal asset resolves under the root", () => {
		expect(resolveAssetPath(ROOT, "/assets/app.js")).toBe(join(resolve(ROOT), "assets/app.js"));
	});

	test("the root itself serves index.html", () => {
		expect(resolveAssetPath(ROOT, "/")).toBe(join(resolve(ROOT), "index.html"));
	});

	test("traversal is refused", () => {
		/*
		 * `new URL` has already decoded the pathname by the time this sees it, so the
		 * encoded forms arrive here as plain `..` and are covered by the same check.
		 */
		for (const attempt of [
			"/../../../etc/passwd",
			"/assets/../../../../etc/passwd",
			"/./../../secret",
			"/..",
		]) {
			expect(resolveAssetPath(ROOT, attempt)).toBeUndefined();
		}
	});

	test("a sibling directory sharing the root's prefix is refused", () => {
		// The reason containment is checked with a separator rather than a bare prefix.
		expect(resolveAssetPath("/srv/ui", "/../ui-secrets/keys.txt")).toBeUndefined();
	});

	test("API paths are never treated as assets", () => {
		for (const path of ["/api", "/api/sessions", "/ws", "/bridge/approval", "/s", "/s/token/0"]) {
			expect(isReservedPath(path)).toBe(true);
			expect(resolveAssetPath(ROOT, path)).toBeUndefined();
		}
	});

	test("a path merely starting with the same letters is not reserved", () => {
		// `/apidocs` is not under `/api`.
		expect(isReservedPath("/apidocs")).toBe(false);
	});
});

describe("serving", () => {
	/** A fake filesystem, so these tests need no build output. */
	function fs(files: Record<string, string>) {
		return async (path: string) => {
			const body = files[path];
			if (body === undefined) return { exists: false };
			return { exists: true, response: new Response(body) };
		};
	}

	const root = resolve(ROOT);
	const readFile = fs({
		[join(root, "index.html")]: "<html>app</html>",
		[join(root, "assets/app.js")]: "console.log(1)",
	});

	test("serves a real asset", async () => {
		const response = await serveStaticAsset("/assets/app.js", { uiRoot: ROOT, readFile });
		expect(await response?.text()).toBe("console.log(1)");
	});

	test("an unknown route falls back to the app, so deep links work", async () => {
		const response = await serveStaticAsset("/sessions/abc123", { uiRoot: ROOT, readFile });
		expect(await response?.text()).toBe("<html>app</html>");
	});

	test("no other page may show the app in a frame", async () => {
		for (const path of ["/", "/sessions/abc123", "/assets/app.js"]) {
			const response = await serveStaticAsset(path, { uiRoot: ROOT, readFile });
			expect(response?.headers.get("X-Frame-Options")).toBe("DENY");
		}
	});

	test("public shares never fall back to the app", async () => {
		for (const path of ["/s", "/s/token", "/s/token/invalid"]) {
			expect(await serveStaticAsset(path, { uiRoot: ROOT, readFile })).toBeUndefined();
		}
		expect(isReservedPath("/settings")).toBe(false);
	});

	test("a missing file keeps its 404 instead of being handed HTML", async () => {
		/*
		 * Falling back for asset requests turns a broken build into a syntax error in
		 * the console, which is a much worse thing to debug than a 404.
		 */
		expect(
			await serveStaticAsset("/assets/missing.js", { uiRoot: ROOT, readFile }),
		).toBeUndefined();
	});

	test("traversal gets nothing, even for a file that exists", async () => {
		const withSecret = fs({ "/etc/passwd": "root:x:0:0" });
		expect(
			await serveStaticAsset("/../../../etc/passwd", { uiRoot: ROOT, readFile: withSecret }),
		).toBeUndefined();
	});

	test("no build output means no response, rather than an empty page", async () => {
		expect(await serveStaticAsset("/", { uiRoot: ROOT, readFile: fs({}) })).toBeUndefined();
	});
});

/**
 * A browser holding index.html is how a finished change stops reaching the screen.
 *
 * It happened: three fixes were live on the server and none of them were on screen,
 * because the page was still loading the bundle an older index.html named. Nothing was
 * wrong with the build, so there was nothing on the server to look at.
 */
describe("what a browser is allowed to keep", () => {
	const root = resolve(ROOT);
	const readFile = async (path: string) => {
		const files: Record<string, string> = {
			[join(root, "index.html")]: "<html>app</html>",
			[join(root, "assets/index-NRJxWx36.js")]: "console.log(1)",
			[join(root, "assets/logo.svg")]: "<svg/>",
			[join(root, "favicon.ico")]: "icon",
		};
		const body = files[path];
		return body === undefined ? { exists: false } : { exists: true, response: new Response(body) };
	};

	const cacheControl = async (pathname: string) =>
		(await serveStaticAsset(pathname, { uiRoot: ROOT, readFile }))?.headers.get("Cache-Control");

	test("index.html must be asked about every time", async () => {
		expect(await cacheControl("/")).toBe("no-cache");
	});

	test("a deep link gets the same rule, since it is index.html too", async () => {
		expect(await cacheControl("/sessions/abc123")).toBe("no-cache");
	});

	test("a hashed bundle can be kept forever, because its name changes when it does", async () => {
		expect(await cacheControl("/assets/index-NRJxWx36.js")).toBe(
			"public, max-age=31536000, immutable",
		);
	});

	test("an unhashed asset revalidates, because its name says nothing about its contents", async () => {
		expect(await cacheControl("/assets/logo.svg")).toBe("no-cache");
		expect(await cacheControl("/favicon.ico")).toBe("no-cache");
	});

	test("the file itself still arrives intact", async () => {
		const response = await serveStaticAsset("/assets/index-NRJxWx36.js", {
			uiRoot: ROOT,
			readFile,
		});
		expect(await response?.text()).toBe("console.log(1)");
		expect(response?.status).toBe(200);
	});
});
