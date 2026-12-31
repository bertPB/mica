import { expect, test } from "bun:test";
import { formatSessionRoute, parseSessionRoute } from "./route.ts";

test("session routes round trip encoded ids", () => {
	for (const id of ["session-1", "a/b #?%&=", "日本語", "x\ny"]) {
		expect(parseSessionRoute(formatSessionRoute(id))).toBe(id);
	}
	expect(formatSessionRoute("a/b")).toBe("#/s/a%2Fb");
	expect(formatSessionRoute(null)).toBe("");
});

test("non-routes and malformed encodings return null", () => {
	for (const hash of ["", "#pair=X", "#other", "#/s/", "#/s/%ZZ"]) {
		expect(parseSessionRoute(hash)).toBeNull();
	}
});
