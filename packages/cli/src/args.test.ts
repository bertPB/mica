import { describe, expect, test } from "bun:test";
import { ArgError, parseServeArgs } from "./args.ts";

const parse = (argv: readonly string[] = []) => parseServeArgs(argv, { allowOpen: true });

describe("defaults", () => {
	test("no arguments means every default applies", () => {
		expect(parse()).toEqual({
			allowedOrigins: [],
			open: false,
			help: false,
			version: false,
			quiet: false,
			noTerminal: false,
		});
	});

	test("--no-terminal disables server-side terminals", () => {
		expect(parse(["--no-terminal"]).noTerminal).toBe(true);
	});
});

describe("values", () => {
	test("reads paths and origins", () => {
		const parsed = parse([
			"--host",
			"0.0.0.0",
			"--state-dir",
			"/custom/state",
			"--pi-agent-dir",
			"/custom/pi-agent",
			"--sessions-root",
			"/custom/sessions",
			"--allow-origin",
			"https://tunnel.example",
			"--allow-origin",
			"http://box.local:3000",
		]);
		expect(parsed.host).toBe("0.0.0.0");
		expect(parsed.stateDir).toBe("/custom/state");
		expect(parsed.piAgentDir).toBe("/custom/pi-agent");
		expect(parsed.sessionsRoot).toBe("/custom/sessions");
		// Repeatable, because a tunnel and a LAN name are both real at once.
		expect(parsed.allowedOrigins).toEqual(["https://tunnel.example", "http://box.local:3000"]);
	});

	// Kept working for one release, so a launcher that was not updated still starts.
	test("--agent-dir is still accepted as the former name of --state-dir", () => {
		expect(parse(["--agent-dir", "/custom/state"]).stateDir).toBe("/custom/state");
	});

	test("port 0 is allowed, since it means pick a free one", () => {
		expect(parse(["--port", "0"]).port).toBe(0);
	});

	test("reads host caps", () => {
		const parsed = parse(["--max-hosts", "3", "--max-sessions-per-host", "12"]);
		expect(parsed.maxHosts).toBe(3);
		expect(parsed.maxSessionsPerHost).toBe(12);
	});

	test("a host cap of zero is refused", () => {
		// It would make every session refuse to attach, which reads as a broken install.
		expect(() => parse(["--max-hosts", "0"])).toThrow(/at least 1/);
		expect(() => parse(["--max-sessions-per-host", "0"])).toThrow(/at least 1/);
	});

	test("a non-numeric host cap is an error rather than a truncation", () => {
		expect(() => parse(["--max-hosts", "4.5"])).toThrow(/whole number/);
		expect(() => parse(["--max-sessions-per-host", "4.5"])).toThrow(/whole number/);
	});
});

describe("bad input is refused, not guessed at", () => {
	test("a flag with no value does not swallow the next flag", () => {
		// `--port --open` must not parse as port "--open" or silently drop --open.
		expect(() => parse(["--port", "--open"])).toThrow(ArgError);
	});

	test("a trailing flag with no value is an error", () => {
		expect(() => parse(["--host"])).toThrow(/needs a value/);
	});

	test("a non-numeric port is an error rather than a truncation", () => {
		// parseInt would read "8080abc" as 8080 and "80.5" as 80.
		for (const bad of ["8080abc", "80.5", "-1", "abc"]) {
			expect(() => parse(["--port", bad])).toThrow(ArgError);
		}
	});

	test("a port beyond the range is an error", () => {
		expect(() => parse(["--port", "70000"])).toThrow(/between 0 and 65535/);
	});

	test("an unknown flag is refused rather than ignored", () => {
		// Silently dropping a typo looks like the flag did not work.
		expect(() => parse(["--opne"])).toThrow(/unknown argument/);
	});

	test("the API-only launcher refuses --open", () => {
		expect(() => parseServeArgs(["--open"], { allowOpen: false })).toThrow(
			/only supported by mica/,
		);
	});
});

describe("switches", () => {
	test("short and long forms both work", () => {
		expect(parse(["-h"]).help).toBe(true);
		expect(parse(["--help"]).help).toBe(true);
		expect(parse(["-v"]).version).toBe(true);
		expect(parse(["--quiet"]).quiet).toBe(true);
		expect(parse(["--open"]).open).toBe(true);
	});
});
