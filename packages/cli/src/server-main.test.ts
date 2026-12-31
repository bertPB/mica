import { describe, expect, test } from "bun:test";
import { buildServerOptions, formatPairingNotice } from "./server-main.ts";

const serverArgs = {
	stateDir: "/state",
	piAgentDir: "/new-pi",
	allowedOrigins: [],
	open: false,
	help: false,
	version: false,
	quiet: true,
	noTerminal: false,
};

describe("server options", () => {
	test("leaves the sessions root unset so the server derives it from the agent dir", () => {
		expect(buildServerOptions(serverArgs).sessionsRoot).toBeUndefined();
	});

	test("keeps an explicitly selected sessions root", () => {
		expect(
			buildServerOptions({ ...serverArgs, sessionsRoot: "/scratch/sessions" }).sessionsRoot,
		).toBe("/scratch/sessions");
	});
});

describe("pairing notice", () => {
	test("groups the code and includes its ISO expiry", () => {
		const expiresAt = Date.parse("2026-08-19T12:34:56.000Z");

		expect(formatPairingNotice("ABCDEFGH", expiresAt)).toBe(
			"pairing code: ABCD-EFGH\nexpires: 2026-08-19T12:34:56.000Z",
		);
	});
});
