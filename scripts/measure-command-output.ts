import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCommandOutput } from "../packages/agent-host/src/command-output.ts";

const binary = process.argv[2] ?? Bun.which("rtk");
if (!binary) {
	console.error(
		"Blocked: RTK is not installed. Pass a verified RTK binary for isolated fixture measurement.",
	);
	process.exit(1);
}
const directory = await mkdtemp(join(tmpdir(), "mica-rtk-measure-"));
const previousPath = process.env.PATH;
const previousEnvironment = {
	HOME: process.env.HOME,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	XDG_DATA_HOME: process.env.XDG_DATA_HOME,
	RTK_NO_TOML: process.env.RTK_NO_TOML,
	RTK_RECALL: process.env.RTK_RECALL,
};
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const fixtures = [
	{
		command: "git status",
		output: `${Array.from({ length: 100 }, (_, i) => ` M src/file-${i}.ts`).join("\n")}\n`,
	},
	{
		command: "git log",
		output: `${Array.from(
			{ length: 100 },
			(_, i) => `${i.toString(16).padStart(40, "0")} fixed fixture commit ${i}`,
		).join("\n")}\n`,
	},
	{
		command: "bun test",
		output:
			"bun test v1.3.14\n" +
			Array.from({ length: 100 }, (_, i) => `(pass) fixed test ${i} [1.00ms]`).join("\n") +
			"\n 100 pass\n 0 fail\nRan 100 tests across 1 file. [100.00ms]\n",
	},
	{
		command: "bun test failing",
		output:
			"bun test v1.3.14\nerror: expected 2, got 3\n(fail) fixed failure [1.00ms]\n 0 pass\n 1 fail\nRan 1 test across 1 file. [1.00ms]\n",
		code: 1,
	},
	{
		command: "eslint src/",
		output: `${JSON.stringify(
			Array.from({ length: 40 }, (_, i) => ({
				filePath: `/fixture/src/file-${i}.ts`,
				messages: [
					{
						ruleId: "no-unused-vars",
						severity: 1,
						message: "Unused variable",
						line: 1,
						column: 1,
					},
				],
				errorCount: 0,
				warningCount: 1,
				fixableErrorCount: 0,
				fixableWarningCount: 0,
			})),
		)}\n`,
	},
	{
		command: "npm install",
		output:
			Array.from(
				{ length: 100 },
				(_, i) => `npm http fetch GET 200 https://registry.npmjs.org/fixed-${i} 10ms (cache hit)`,
			).join("\n") +
			"\nadded 100 packages, and audited 101 packages in 1s\nfound 0 vulnerabilities\n",
	},
];
try {
	await writeFile(join(directory, "rtk"), `#!/bin/sh\nexec ${quote(binary)} "$@"\n`, {
		mode: 0o700,
	});
	process.env.PATH = `${directory}:${previousPath}`;
	Object.assign(process.env, {
		HOME: directory,
		XDG_CONFIG_HOME: directory,
		XDG_DATA_HOME: directory,
		RTK_NO_TOML: "1",
		RTK_RECALL: "0",
	});
	console.log(
		"Isolated synthetic fixtures, not live commands or billed token savings. Bytes include stdout and stderr.",
	);
	for (const fixture of fixtures) {
		const executable = fixture.command.slice(0, fixture.command.indexOf(" "));
		await writeFile(
			join(directory, executable),
			`#!/bin/sh\nprintf '%s' ${quote(fixture.output)}\nexit ${fixture.code ?? 0}\n`,
			{ mode: 0o700 },
		);
		const normalized = await normalizeCommandOutput(fixture.command, {
			rtk: "auto",
			binary,
			cwd: directory,
		});
		const result = Bun.spawnSync(["/bin/sh", "-c", normalized.effectiveCommand], {
			cwd: directory,
			env: process.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== (fixture.code ?? 0))
			throw new Error(`Fixture exit code changed: ${fixture.command}`);
		const before = Buffer.byteLength(fixture.output);
		const after = result.stdout.byteLength + result.stderr.byteLength;
		console.log(
			JSON.stringify({
				fixture: fixture.command,
				before,
				after,
				exitCode: result.exitCode,
				effectiveCommand: normalized.effectiveCommand,
			}),
		);
	}
} finally {
	process.env.PATH = previousPath;
	for (const [key, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await rm(directory, { recursive: true, force: true });
}
