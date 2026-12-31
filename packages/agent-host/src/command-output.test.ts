import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCommandOutput } from "./command-output.ts";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function fakeRtk(body: string) {
	const directory = await mkdtemp(join(tmpdir(), "mica-rtk-"));
	directories.push(directory);
	const binary = join(directory, "rtk");
	await writeFile(binary, `#!/bin/sh\n${body}\n`);
	await chmod(binary, 0o755);
	return binary;
}

test("off does not require a binary", async () => {
	expect(await normalizeCommandOutput("git status", { rtk: "off" })).toEqual({
		originalCommand: "git status",
		effectiveCommand: "git status",
		status: "off",
	});
});

test("native help and version flags bypass RTK", async () => {
	for (const command of [
		"bun test --help",
		"bun --version",
		"git -h",
		"node -V",
		"bun test '--help'",
		'bun "--version"',
		"git '-h'",
		'node "-V"',
	]) {
		expect(
			await normalizeCommandOutput(command, {
				rtk: "auto",
				binary: "/nonexistent/mica-rtk",
			}),
		).toEqual({ originalCommand: command, effectiveCommand: command, status: "unchanged" });
	}
});

test("flag substrings still defer to RTK", async () => {
	const binary = await fakeRtk(
		'if [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; else printf "rewritten"; fi',
	);
	for (const command of ["bun --helpful", "bun --versioned", "git -hello", "node -Verbose"]) {
		expect(await normalizeCommandOutput(command, { rtk: "auto", binary })).toEqual({
			originalCommand: command,
			effectiveCommand: "rewritten",
			status: "rewritten",
		});
	}
});

test("cancelled diagnostic normalization rejects", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		normalizeCommandOutput("bun test --help", {
			rtk: "auto",
			binary: "/nonexistent/mica-rtk",
			signal: controller.signal,
		}),
	).rejects.toThrow();
});

test("missing binary is reported without changing the command", async () => {
	const result = await normalizeCommandOutput("git status", {
		rtk: "auto",
		binary: "/nonexistent/mica-rtk",
	});
	expect(result.status).toBe("missing");
	expect(result.effectiveCommand).toBe("git status");
});

test("old binary is disabled", async () => {
	const binary = await fakeRtk('printf "rtk 0.50.0\\n"');
	expect((await normalizeCommandOutput("git status", { rtk: "auto", binary })).status).toBe(
		"incompatible",
	);
});

test("upstream rewrite exit 3 preserves original and effective operations", async () => {
	const binary = await fakeRtk(
		'if [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; else printf "rtk git status"; exit 3; fi',
	);
	expect(await normalizeCommandOutput("git status", { rtk: "auto", binary })).toEqual({
		originalCommand: "git status",
		effectiveCommand: "rtk git status",
		status: "rewritten",
	});
});

test("unsupported shell constructs defer to upstream", async () => {
	const binary = await fakeRtk(
		'if [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; else exit 1; fi',
	);
	for (const command of [
		"git status | cat",
		"git status && pwd",
		"(git status)",
		"git status > log",
	]) {
		const result = await normalizeCommandOutput(command, { rtk: "auto", binary });
		expect(result.effectiveCommand).toBe(command);
		expect(result.status).toBe("unchanged");
	}
});

test("upstream deny cannot fall through to execution", async () => {
	const binary = await fakeRtk(
		'if [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; else exit 2; fi',
	);
	await expect(normalizeCommandOutput("git status", { rtk: "auto", binary })).rejects.toThrow(
		"RTK rewrite denied",
	);
});

test("cancelled normalization rejects", async () => {
	const binary = await fakeRtk("exec sleep 30");
	const controller = new AbortController();
	const result = normalizeCommandOutput("git status", {
		rtk: "auto",
		binary,
		signal: controller.signal,
	});
	controller.abort();
	await expect(result).rejects.toThrow();
});

test("version and rewrite hangs pass through within a bounded deadline", async () => {
	for (const body of [
		"sleep 30",
		'if [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; else sleep 30; fi',
	]) {
		const binary = await fakeRtk(body);
		const start = Date.now();
		const result = await normalizeCommandOutput("git status", { rtk: "auto", binary });
		expect(result).toMatchObject({
			effectiveCommand: "git status",
			status: "timeout",
			reason: "rtk rewrite timed out",
		});
		expect(Date.now() - start).toBeLessThan(3000);
	}
}, 7000);

test("compatibility is cached until binary metadata changes", async () => {
	const binary = await fakeRtk(
		'if [ "$1" = "--version" ]; then printf "probe\\n" >> "$0.probes"; printf "rtk 0.51.0\\n"; else exit 1; fi',
	);
	await normalizeCommandOutput("git status", { rtk: "auto", binary });
	await normalizeCommandOutput("git diff", { rtk: "auto", binary });
	expect(await readFile(`${binary}.probes`, "utf8")).toBe("probe\n");
	await writeFile(binary, '#!/bin/sh\nprintf "rtk 0.50.0\\n"\n');
	expect((await normalizeCommandOutput("git status", { rtk: "auto", binary })).status).toBe(
		"incompatible",
	);
});
