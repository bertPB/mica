import { describe, expect, test } from "bun:test";
import { parseUiServeArgs, UiServeArgError } from "./serve-args.ts";

describe("parseUiServeArgs", () => {
	test("uses the loopback UI defaults", () => {
		expect(parseUiServeArgs([])).toEqual({
			hostname: "127.0.0.1",
			port: 30142,
			open: false,
			quiet: false,
			help: false,
			version: false,
		});
	});

	test("reads host, port, and switches", () => {
		expect(parseUiServeArgs(["--hostname", "::1", "--port", "0", "--open", "--quiet"])).toEqual({
			hostname: "::1",
			port: 0,
			open: true,
			quiet: true,
			help: false,
			version: false,
		});
		expect(parseUiServeArgs(["--host", "localhost"]).hostname).toBe("localhost");
	});

	test("help and version are switches", () => {
		expect(parseUiServeArgs(["--help"]).help).toBe(true);
		expect(parseUiServeArgs(["-v"]).version).toBe(true);
	});

	test("rejects missing values, invalid ports, and unknown flags", () => {
		expect(() => parseUiServeArgs(["--port"])).toThrow(UiServeArgError);
		expect(() => parseUiServeArgs(["--port", "70000"])).toThrow(/between 0 and 65535/);
		expect(() => parseUiServeArgs(["--nope"])).toThrow(/unknown argument/);
	});
});
