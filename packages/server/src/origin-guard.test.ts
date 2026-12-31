import { describe, expect, test } from "bun:test";
import {
	checkOrigin,
	defaultAllowedOrigins,
	desktopAppOrigins,
	normalizeAllowedOrigins,
} from "./origin-guard.ts";

const headers = (entries: Record<string, string>) => new Headers(entries);
const allowed = normalizeAllowedOrigins(["http://localhost:30142", "http://127.0.0.1:30141"]);
const options = { allowed };

describe("browsers are judged by origin", () => {
	test("an allowed origin gets in", () => {
		expect(checkOrigin(headers({ origin: "http://localhost:30142" }), options)).toEqual({
			ok: true,
		});
	});

	test("an unknown origin is refused", () => {
		const verdict = checkOrigin(headers({ origin: "https://evil.example" }), options);
		expect(verdict.ok).toBe(false);
	});

	test("a known origin on a different port is still a different origin", () => {
		expect(checkOrigin(headers({ origin: "http://localhost:31000" }), options).ok).toBe(false);
	});

	test("an unknown origin is refused even with an authorization header", () => {
		const verdict = checkOrigin(
			headers({ origin: "https://evil.example", authorization: "Bearer credential" }),
			options,
		);
		expect(verdict.ok).toBe(false);
	});

	test("an opaque origin is refused", () => {
		expect(checkOrigin(headers({ origin: "null" }), options).ok).toBe(false);
	});

	test("a trailing slash does not make an allowed origin unrecognizable", () => {
		expect(checkOrigin(headers({ origin: "http://localhost:30142/" }), options)).toEqual({
			ok: true,
		});
	});
});

describe("originless callers authenticate after upgrade", () => {
	test("no origin is allowed to upgrade", () => {
		expect(checkOrigin(headers({}), options)).toEqual({ ok: true });
	});

	test("authorization does not alter originless upgrade admission", () => {
		expect(checkOrigin(headers({ authorization: "Bearer credential" }), options)).toEqual({
			ok: true,
		});
	});
});

describe("the server's own origins", () => {
	test("loopback covers both spellings, since a browser treats them as different", () => {
		const origins = defaultAllowedOrigins("127.0.0.1", 30_141);
		expect(origins).toContain("http://127.0.0.1:30141");
		expect(origins).toContain("http://localhost:30141");
	});

	test("wildcard binds include loopback browser origins", () => {
		const origins = defaultAllowedOrigins("0.0.0.0", 30_141);
		expect(origins).toContain("http://127.0.0.1:30141");
		expect(origins).toContain("http://localhost:30141");
	});

	test("a non-loopback bind allows only what it was given", () => {
		const origins = defaultAllowedOrigins("192.168.1.10", 8080);
		expect(origins).toContain("http://192.168.1.10:8080");
		expect(origins).not.toContain("http://localhost:8080");
	});
});

describe("the desktop app", () => {
	test("every page origin it may use is trusted on every bind", () => {
		const origins = defaultAllowedOrigins("192.168.1.10", 8080);
		for (const origin of desktopAppOrigins) expect(origins).toContain(origin);
	});

	test("both spellings of its page origin get in once the defaults are applied", () => {
		const allowed = normalizeAllowedOrigins(defaultAllowedOrigins("0.0.0.0", 30_141));
		// Windows spells it as http. macOS and Linux use the custom scheme.
		expect(checkOrigin(headers({ origin: "http://tauri.localhost" }), { allowed })).toEqual({
			ok: true,
		});
		expect(checkOrigin(headers({ origin: "tauri://localhost" }), { allowed })).toEqual({
			ok: true,
		});
	});

	test("a lookalike host is still a different origin", () => {
		const allowed = normalizeAllowedOrigins(defaultAllowedOrigins("0.0.0.0", 30_141));
		expect(
			checkOrigin(headers({ origin: "http://tauri.localhost.evil.example" }), { allowed }).ok,
		).toBe(false);
	});

	test("naming one custom scheme does not admit another", () => {
		const allowed = normalizeAllowedOrigins(defaultAllowedOrigins("0.0.0.0", 30_141));
		// Both of these have no origin of their own, so both read as `null` unless the
		// guard spells the scheme out.
		expect(checkOrigin(headers({ origin: "someapp://localhost" }), { allowed }).ok).toBe(false);
		expect(checkOrigin(headers({ origin: "tauri://evil.example" }), { allowed }).ok).toBe(false);
	});

	test("a page with no host to name is refused", () => {
		const allowed = normalizeAllowedOrigins(defaultAllowedOrigins("0.0.0.0", 30_141));
		expect(checkOrigin(headers({ origin: "file:///tmp/page.html" }), { allowed }).ok).toBe(false);
	});
});

describe("normalizing configured origins", () => {
	test("junk is dropped rather than becoming an allowed entry", () => {
		expect(normalizeAllowedOrigins(["not a url", "http://ok.example"])).toEqual(
			new Set(["http://ok.example"]),
		);
	});
});
