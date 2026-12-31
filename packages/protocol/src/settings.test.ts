import { expect, test } from "bun:test";
import { CommandOutputMetadataSchema } from "./settings.ts";

test("command output timeout metadata survives a JSON round trip", () => {
	const metadata = {
		originalCommand: "git status",
		effectiveCommand: "git status",
		rawLogPath: "/raw.log",
		status: "timeout" as const,
		reason: "RTK rewrite timed out",
	};
	expect(CommandOutputMetadataSchema.parse(JSON.parse(JSON.stringify(metadata)))).toEqual(metadata);
});
