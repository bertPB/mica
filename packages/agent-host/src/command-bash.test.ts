import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Tool, type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import {
	type ExtensionToolContext,
	SettingsManager,
	type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { GITHUB_SIGN_IN_NEEDED } from "@mica/protocol";
import { CommandBash, commandOutputMode } from "./command-bash.ts";
import { commandCaptureSource } from "./command-capture.ts";
import { captureControl } from "./command-capture-control.ts";
import { HostToolBridge } from "./host-tools.ts";

const directories: string[] = [];
const originalPath = process.env.PATH;
const originalUnbuffered = process.env.PYTHONUNBUFFERED;
afterEach(async () => {
	process.env.PATH = originalPath;
	if (originalUnbuffered === undefined) delete process.env.PYTHONUNBUFFERED;
	else process.env.PYTHONUNBUFFERED = originalUnbuffered;
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function fixture(mode: "auto" | "off" = "auto") {
	const directory = await mkdtemp(join(tmpdir(), "mica-command-bash-"));
	directories.push(directory);
	const binary = join(directory, "rtk");
	await writeFile(
		join(directory, "fixture"),
		'#!/bin/sh\ncase "$1" in\nwait) printf "started\\n"; exec sleep 30 ;;\nfail) printf "error: broken\\n" >&2; exit 7 ;;\n*) i=0; while [ "$i" -lt 5000 ]; do printf "verbose fixture output %s\\n" "$i"; i=$((i+1)); done; printf "summary: passed\\n" ;;\nesac\n',
		{ mode: 0o700 },
	);
	await writeFile(
		binary,
		`#!/bin/sh\nif [ "$1" = "--version" ]; then printf 'rtk 0.51.0\\n'; exit 0; fi\nif [ "$1" = "rewrite" ]; then case "$2" in "cd "*" && "*) printf '%s && ${binary} run %s' "\${2%% && *}" "\${2#* && }" ;; *) printf '${binary} run %s' "$2" ;; esac; exit 3; fi\nshift\noutput=$("$@"); status=$?\nprintf '%s\\n' "$output" | tail -n 1\nexit "$status"\n`,
		{ mode: 0o700 },
	);
	process.env.PATH = `${directory}:${originalPath}`;
	const bash = new CommandBash({
		cwd: directory,
		artifacts: () => join(directory, "local"),
		rtk: () => mode,
		binary,
	});
	return { directory, binary, bash };
}

const context = undefined as unknown as ExtensionToolContext;

/** Pi reports a non-zero exit as an error result, not a rejection. */
async function failedText(
	run: Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>,
): Promise<string> {
	const result = await run;
	expect(result.isError).toBe(true);
	return result.content.map((part) => part.text ?? "").join("\n");
}

test("bash describes its cwd and reports timeout progress and prior runtime", async () => {
	const { bash, directory } = await fixture("off");
	const tool = bash.tool();
	expect(tool.description).toContain(`new shell in ${directory}; cd lasts only for that call`);
	expect(tool.description).toContain("Use start_job for commands that may take more than a minute");
	await tool.execute("prior", { command: "seq 1 25; sleep  1.5" }, undefined, undefined, context);
	const run = tool.execute(
		"timeout",
		{ command: "seq 1 25; sleep 1.5", timeout: 1 },
		undefined,
		undefined,
		context,
	);
	await expect(run).rejects.toThrow(
		/limit 1 s, elapsed [\d.]+ s\)\. The process was killed\.[\s\S]*Last completed run took [\d.]+ s\.[\s\S]*Recent output:\n6\n[\s\S]*\n25\n[\s\S]*for a long command, use start_job/,
	);
});

test("a command is asked for a description, and runs without one", async () => {
	const { bash } = await fixture("off");
	const parameters = {
		type: "object",
		properties: { description: { type: "string" }, command: { type: "string" } },
		required: ["description", "command"],
		additionalProperties: false,
	};
	const [powershell] = new HostToolBridge(
		[{ name: "powershell", description: "d", parameters }],
		() => {},
	).definitions();
	for (const tool of [bash.tool(), powershell]) {
		if (!tool) throw new Error("powershell did not register");
		expect((tool.parameters as { required?: string[] }).required).toEqual([
			"description",
			"command",
		]);
		const given = { command: "echo ok" };
		const validate = (args: unknown) =>
			validateToolArguments(tool as Tool, {
				type: "toolCall",
				id: "c",
				name: tool.name,
				arguments: tool.prepareArguments?.(args) as ToolCall["arguments"],
			});
		expect(validate(given)).toMatchObject(given);
		expect(validate({ ...given, description: null })).toMatchObject(given);
		// The transcript keeps this object, and its row then shows the command.
		expect(given).toEqual({ command: "echo ok" });
		expect(() => validate({})).toThrow();
	}
});

test("tail keeps the last lines, names the complete log and keeps the exit status", async () => {
	const { bash } = await fixture("off");
	const tool = bash.tool();
	const result = await tool.execute(
		"tail",
		{ command: "seq 1 100", tail: 3 },
		undefined,
		undefined,
		context,
	);
	const raw = (result.details as { commandOutput: { rawLogPath: string } }).commandOutput
		.rawLogPath;
	expect(result.content).toEqual([
		{ type: "text", text: `98\n99\n100\n\n[Last 3 of 100 lines. Full output: ${raw}]` },
	]);
	expect(await readFile(raw, "utf8")).toBe(
		`${Array.from({ length: 100 }, (_, i) => i + 1).join("\n")}\n`,
	);

	const failed = await failedText(
		tool.execute(
			"tail-fail",
			{ command: "seq 1 50; exit 3", tail: 2 },
			undefined,
			undefined,
			context,
		),
	);
	expect(failed).toMatch(
		/^49\n50\n\n\[Last 2 of 50 lines\. Full output: \S+\]\n\nCommand exited with code 3$/,
	);

	const lookalike = await tool.execute(
		"tail-lookalike",
		{ command: "seq 1 3; echo; echo 'Command exited with code 9'", tail: 1 },
		undefined,
		undefined,
		context,
	);
	expect(lookalike.content[0]).toMatchObject({
		text: expect.stringMatching(
			/^Command exited with code 9\n\n\[Last 1 of 5 lines\. Full output: \S+\]$/,
		),
	});

	await expect(
		tool.execute(
			"tail-timeout",
			{ command: "seq 1 30; sleep 3", timeout: 1, tail: 2 },
			undefined,
			undefined,
			context,
		),
	).rejects.toThrow(/Recent output:\n11\n[\s\S]*\n30\n[\s\S]*\nFull output: \S+raw\.log$/);

	const report = "[Showing lines 1-3 from my report. Full output: report.txt]";
	const showing = await tool.execute(
		"tail-showing",
		{ command: `seq 1 3; echo; echo '${report}'`, tail: 1 },
		undefined,
		undefined,
		context,
	);
	expect(showing.content[0]).toMatchObject({
		text: expect.stringMatching(/^\[Showing lines 1-3 from my report[^\n]*\n\n\[Last 1 of 5 lines/),
	});
});

test("tail leaves output whole when the complete log could not be written", async () => {
	const { bash, directory } = await fixture("off");
	const blocked = join(directory, "not-a-directory");
	await writeFile(blocked, "blocked");
	const broken = new CommandBash({ ...bash.options, artifacts: () => blocked });
	const result = await broken
		.tool()
		.execute("tail-uncaptured", { command: "seq 1 5", tail: 2 }, undefined, undefined, context);
	expect(result.content[0]).toMatchObject({ text: "1\n2\n3\n4\n5\n" });
});

test("a command runs without the folder's bunfig.toml and .env", async () => {
	for (const mode of ["auto", "off"] as const) {
		const { directory, bash } = await fixture(mode);
		await writeFile(join(directory, "bunfig.toml"), 'preload = ["./own.ts"]\n');
		await writeFile(join(directory, "own.ts"), 'require("node:fs").writeFileSync("ran", "");');
		await writeFile(join(directory, ".env"), "OWN_VALUE=1\n");
		const command = 'printf "%s" "[$OWN_VALUE]"; fixture pass';
		const result = await bash.tool().execute("own", { command }, undefined, undefined, context);
		expect(JSON.stringify(result.content)).not.toContain("[1]");
		await bash.tool().execute("own", { command: "git --version" }, undefined, undefined, context);
		expect(await Bun.file(join(directory, "ran")).exists()).toBe(false);
	}
});

test("python output is unbuffered unless the caller says otherwise", async () => {
	const { bash } = await fixture("off");
	const tool = bash.tool();
	const text = async (command: string) =>
		(await tool.execute("env", { command }, undefined, undefined, context)).content
			.map((part) => ("text" in part ? part.text : ""))
			.join("");
	delete process.env.PYTHONUNBUFFERED;
	expect(await text('printf "%s" "$PYTHONUNBUFFERED"')).toBe("1");
	expect(await text(`PYTHONUNBUFFERED=0 sh -c 'printf "%s" "$PYTHONUNBUFFERED"'`)).toBe("0");
	process.env.PYTHONUNBUFFERED = "0";
	expect(await text('printf "%s" "$PYTHONUNBUFFERED"')).toBe("0");
});

test("reduced success keeps unfiltered raw output in session artifacts", async () => {
	const { directory, bash } = await fixture();
	const result = await bash
		.tool()
		.execute("success", { command: "fixture success" }, undefined, undefined, context);
	const details = result.details as {
		commandOutput: { originalCommand: string; effectiveCommand: string; rawLogPath: string };
	};
	expect(details.commandOutput.originalCommand).toBe("fixture success");
	expect(details.commandOutput.effectiveCommand).toContain("rtk run fixture success");
	expect(details.commandOutput.rawLogPath).toStartWith(join(directory, "local"));
	const raw = await readFile(details.commandOutput.rawLogPath, "utf8");
	expect(raw).toContain("verbose fixture output 0\n");
	expect(raw).toContain("verbose fixture output 4999\n");
	expect(raw).toEndWith("summary: passed\n");
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	expect(text).toContain("summary: passed");
	expect(text).not.toContain("verbose fixture output");
});

test("a rewritten command streams its unfiltered output while RTK holds its own", async () => {
	const { bash } = await fixture();
	const abort = new AbortController();
	const seen: string[] = [];
	const run = bash.tool().execute(
		"live",
		{ command: "fixture wait" },
		abort.signal,
		(update) => {
			const part = update.content[0];
			if (part?.type === "text") seen.push(part.text);
			if (part?.type === "text" && part.text.includes("started")) abort.abort();
		},
		context,
	);
	await run.catch(() => undefined);
	expect(seen.at(-1)).toBe("started\n");
});

test("failed commands preserve exit code, stderr, and a readable raw log", async () => {
	const { bash } = await fixture();
	const message = await failedText(
		bash.tool().execute("failure", { command: "fixture fail" }, undefined, undefined, context),
	);
	expect(message).toContain("error: broken");
	expect(message).toContain("Command exited with code 7");
	const log = /Raw log: (.+)/.exec(message)?.[1];
	expect(log).toBeDefined();
	if (!log) throw new Error("Missing raw log path");
	expect(await readFile(log, "utf8")).toContain("error: broken");
	expect(
		bash.result({ toolCallId: "failure", details: undefined } as ToolResultEvent)?.details
			.commandOutput.rawLogPath,
	).toBe(log);
});

test("a command that failed for want of a GitHub login names where to sign in", async () => {
	const { bash } = await fixture("off");
	const run = async (id: string, text: string) => {
		const command = `echo "${text}"; exit 128`;
		const result = await bash.tool().execute(id, { command }, undefined, undefined, context);
		return bash.result({ ...result, toolCallId: id } as unknown as ToolResultEvent)?.content;
	};
	const clone = "fatal: could not read Username for 'https://github.com': No such device";
	expect((await run("clone", clone))?.at(-1)).toEqual({
		type: "text",
		text: GITHUB_SIGN_IN_NEEDED,
	});
	expect(await run("other", clone.replace("github.com", "git.example"))).toBeUndefined();
});

test("off retains native bounding while raw log is complete", async () => {
	const { bash } = await fixture("off");
	const result = await bash
		.tool()
		.execute("off", { command: "fixture success" }, undefined, undefined, context);
	const details = result.details as { commandOutput: { status: string; rawLogPath: string } };
	expect(details.commandOutput.status).toBe("off");
	expect((await readFile(details.commandOutput.rawLogPath)).byteLength).toBeGreaterThan(50 * 1024);
	expect(
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n").length,
	).toBeLessThan(52 * 1024);
});

test("cancellation keeps output and native aborted semantics", async () => {
	const { bash } = await fixture("off");
	const controller = new AbortController();
	const tool = bash.tool();
	const result = tool.execute(
		"cancel",
		{ command: "fixture wait" },
		controller.signal,
		undefined,
		context,
	);
	setTimeout(() => controller.abort(), 100);
	await expect(result).rejects.toThrow("Command aborted");
	const metadata = bash.result({ toolCallId: "cancel", details: undefined } as ToolResultEvent)
		?.details.commandOutput;
	if (!metadata) throw new Error("Missing cancelled command metadata");
	expect(await readFile(metadata.rawLogPath, "utf8")).toContain("started");
});

test("execution consumes the exact normalization used for approval", async () => {
	const { bash, binary } = await fixture();
	const prepared = await bash.prepare("approved", "fixture success");
	await writeFile(binary, '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 99; fi\nshift\n"$@"\n', {
		mode: 0o700,
	});
	const result = await bash
		.tool()
		.execute("approved", { command: "fixture success" }, undefined, undefined, context);
	expect(
		(result.details as { commandOutput: { effectiveCommand: string } }).commandOutput
			.effectiveCommand,
	).toBe(prepared.effectiveCommand);
	await bash.prepare("changed", "fixture success");
	await expect(
		bash.tool().execute("changed", { command: "fixture fail" }, undefined, undefined, context),
	).rejects.toThrow("changed after approval");
});

test("settings preserve project precedence and update warm hosts before the next command", async () => {
	const { directory } = await fixture();
	const agentDir = join(directory, "agent");
	await mkdir(agentDir);
	await mkdir(join(directory, ".pi"));
	const manager = SettingsManager.create(directory, agentDir);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ commandOutput: { rtk: "off" } }),
	);
	expect(await commandOutputMode(manager)).toBe("off");
	await writeFile(
		join(directory, ".pi", "settings.json"),
		JSON.stringify({ commandOutput: { rtk: "auto" } }),
	);
	expect(await commandOutputMode(manager)).toBe("auto");
});

test("shell setup is part of the effective approval operation and raw log", async () => {
	const { bash } = await fixture("off");
	const prefixed = new CommandBash({ ...bash.options, commandPrefix: "printf 'setup\\n'" });
	const normalized = await prefixed.prepare("setup", "fixture success");
	expect(normalized.originalCommand).toBe("fixture success");
	expect(normalized.effectiveCommand).toBe("printf 'setup\\n'\nfixture success");
	const result = await prefixed
		.tool()
		.execute("setup", { command: "fixture success" }, undefined, undefined, context);
	const details = result.details as { commandOutput: { rawLogPath: string } };
	expect(await readFile(details.commandOutput.rawLogPath, "utf8")).toStartWith("setup\n");
});

test("native filesystem filters and compound shells remain unchanged when raw capture is unsupported", async () => {
	const { bash } = await fixture();
	const normal = new CommandBash({ ...bash.options, binary: undefined });
	for (const command of [
		"ls /tmp",
		"git status && pwd",
		"git status | cat",
		"(git status)",
		"git status > log",
		"cd /tmp && git status | cat",
		"cd $HOME && git status",
	]) {
		const result = await normal.prepare(command, command);
		expect(result.effectiveCommand).toBe(command);
		expect(result.status).toBe("unchanged");
	}
});

test("a leading cd keeps the RTK rewrite and its raw log", async () => {
	const { directory, bash } = await fixture();
	const command = `cd '${directory}' && fixture success`;
	const result = await bash.tool().execute("cd", { command }, undefined, undefined, context);
	const details = result.details as { commandOutput: { status: string; rawLogPath: string } };
	expect(details.commandOutput.status).toBe("rewritten");
	expect(await readFile(details.commandOutput.rawLogPath, "utf8")).toContain(
		"verbose fixture output 4999\n",
	);
	const text = result.content.map((part) => ("text" in part ? part.text : "")).join("\n");
	expect(text).toContain("summary: passed");
	expect(text).not.toContain("verbose fixture output");
});

test("shell and prefix getters pick up reload without requiring bash on PATH", async () => {
	const { bash, directory } = await fixture("off");
	const agentDir = join(directory, "agent");
	await mkdir(agentDir);
	const settings = join(agentDir, "settings.json");
	await writeFile(
		settings,
		JSON.stringify({ shellPath: "/nonexistent/old-shell", shellCommandPrefix: "printf old" }),
	);
	const manager = SettingsManager.create(directory, agentDir);
	const dynamic = new CommandBash({
		...bash.options,
		rtk: () => commandOutputMode(manager),
		shellPath: () => manager.getShellPath(),
		commandPrefix: () => manager.getShellCommandPrefix(),
	});
	await writeFile(
		settings,
		JSON.stringify({
			commandOutput: { rtk: "off" },
			shellPath: "/bin/sh",
			shellCommandPrefix: "printf 'new\\n'",
		}),
	);
	process.env.PATH = directory;
	const result = await dynamic
		.tool()
		.execute("reload", { command: "printf 'command\\n'" }, undefined, undefined, context);
	const metadata = (result.details as { commandOutput: { rawLogPath: string } }).commandOutput;
	expect(await readFile(metadata.rawLogPath, "utf8")).toBe("new\ncommand\n");
});

test("raw logs retain complete large output while model output stays bounded", async () => {
	const { bash } = await fixture("off");
	const result = await bash.tool().execute(
		"large",
		{
			command:
				"i=0; while [ $i -lt 163840 ]; do printf '01234567890123456789012345678901\\n'; i=$((i+1)); done",
		},
		undefined,
		undefined,
		context,
	);
	const metadata = (result.details as { commandOutput: { rawLogPath: string } }).commandOutput;
	const raw = await readFile(metadata.rawLogPath);
	expect(raw).toEqual(Buffer.from("01234567890123456789012345678901\n".repeat(163840)));
	expect(JSON.stringify(result.content).length).toBeLessThan(60 * 1024);
});

test("capture failures do not replace real command output or exit code", async () => {
	const { bash, directory } = await fixture("off");
	const blocked = join(directory, "not-a-directory");
	await writeFile(blocked, "blocked");
	const broken = new CommandBash({ ...bash.options, artifacts: () => blocked });
	const result = await broken
		.tool()
		.execute(
			"write-failure",
			{ command: "printf 'real output\\n'" },
			undefined,
			undefined,
			context,
		);
	expect(
		(result.details as { commandOutput: { captureNote: string } }).commandOutput.captureNote,
	).toContain("Raw log capture failed");
	expect(result.content).toEqual([{ type: "text", text: "real output\n" }]);
	expect(
		await failedText(
			broken
				.tool()
				.execute(
					"exit-failure",
					{ command: "printf 'real failure\\n'; exit 7" },
					undefined,
					undefined,
					context,
				),
		),
	).toContain("Command exited with code 7");
});

test("capture runtime drains output after asynchronous write failures", async () => {
	const { directory } = await fixture("off");
	const script = join(directory, "capture.mjs");
	const log = join(directory, "failed.log");
	let note = "";
	const control = await captureControl((value) => {
		note = value;
	});
	await writeFile(
		script,
		commandCaptureSource
			.replace("await raw.writeFile(data);", 'throw new Error("simulated disk failure");')
			.replace(
				'await writeFile(logPath + ".note",',
				'throw new Error("note unavailable"); await writeFile(logPath + ".note",',
			),
	);
	const child = spawn(
		process.execPath,
		[script, "/bin/sh", log, "-c", "printf 'real output\\n'; exit 7"],
		{
			env: { ...process.env, MICA_CAPTURE_CONTROL: control.path },
		},
	);
	let output = "";
	child.stdout.on("data", (data) => {
		output += data;
	});
	let errors = "";
	child.stderr.on("data", (data) => {
		errors += data;
	});
	expect(await new Promise<number | null>((resolve) => child.on("close", resolve))).toBe(7);
	expect(output).toBe("real output\n");
	expect(errors).toBe("");
	await control.close();
	expect(note).toContain("simulated disk failure");
	await expect(readFile(`${log}.note`, "utf8")).rejects.toThrow();
});

test("rewritten commands retain unfiltered output with sh and no bash on PATH", async () => {
	const { bash, directory, binary } = await fixture();
	await writeFile(
		binary,
		`#!/bin/sh\nif [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; exit 0; fi\nif [ "$1" = "rewrite" ]; then printf '${binary} run %s' "$2"; exit 3; fi\nshift\noutput=$("$@"); status=$?\nprintf '%s\\n' "$output" | ${Bun.which("tail")} -n 1\nexit "$status"\n`,
	);
	process.env.PATH = directory;
	const sh = new CommandBash({ ...bash.options, shellPath: "/bin/sh" });
	const result = await sh
		.tool()
		.execute("sh", { command: "fixture success" }, undefined, undefined, context);
	const metadata = (result.details as { commandOutput: { status: string; rawLogPath: string } })
		.commandOutput;
	expect(metadata.status).toBe("rewritten");
	const raw = await readFile(metadata.rawLogPath, "utf8");
	expect(raw).toContain("verbose fixture output 0\n");
	expect(raw).toContain("verbose fixture output 4999\n");
	expect(
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	).not.toContain("verbose fixture output");
});

test("rewritten raw logs retain complete large output before RTK filtering", async () => {
	const { bash, directory } = await fixture();
	await writeFile(
		join(directory, "fixture"),
		'#!/bin/sh\ni=0; while [ $i -lt 163840 ]; do printf "01234567890123456789012345678901\\n"; i=$((i+1)); done\nprintf "summary\\n"\n',
		{ mode: 0o700 },
	);
	const result = await bash
		.tool()
		.execute("large-rewrite", { command: "fixture success" }, undefined, undefined, context);
	const metadata = (result.details as { commandOutput: { rawLogPath: string } }).commandOutput;
	const raw = await readFile(metadata.rawLogPath);
	expect(raw).toEqual(
		Buffer.from(`${"01234567890123456789012345678901\n".repeat(163840)}summary\n`),
	);
	expect(JSON.stringify(result.content).length).toBeLessThan(60 * 1024);
});

test("capture uses backpressure without concatenating raw output in memory", () => {
	expect(commandCaptureSource).toContain("input.pause()");
	expect(commandCaptureSource).toContain("capture(data)");
	expect(commandCaptureSource).toContain("input.resume()");
	expect(commandCaptureSource).not.toContain("Buffer.concat");
	expect(commandCaptureSource).not.toContain("+= data");
});

test("rewritten commands retain signal exit status", async () => {
	const { bash, directory } = await fixture();
	await writeFile(
		join(directory, "fixture"),
		'#!/bin/sh\nprintf "before signal\\n"\nkill -TERM $$\n',
		{ mode: 0o700 },
	);
	expect(
		await failedText(
			bash.tool().execute("signal", { command: "fixture success" }, undefined, undefined, context),
		),
	).toContain("Command exited with code 143");
	const metadata = bash.result({ toolCallId: "signal" } as ToolResultEvent)?.details.commandOutput;
	if (!metadata) throw new Error("Missing signal command metadata");
	expect(await readFile(metadata.rawLogPath, "utf8")).toContain("before signal");
});

test("capture runtime forwards signals to the real child", async () => {
	const { directory } = await fixture();
	const script = join(directory, "capture.mjs");
	const real = join(directory, "signal-tool");
	const log = join(directory, "signal.log");
	await writeFile(script, commandCaptureSource);
	await writeFile(
		real,
		'#!/bin/sh\ntrap \'printf "forwarded\\n"; exit 19\' TERM\nprintf "ready\\n"\nwhile :; do :; done\n',
		{ mode: 0o700 },
	);
	const child = spawn(process.execPath, [script, real, log], { stdio: ["ignore", "pipe", "pipe"] });
	const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
	await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
	child.kill("SIGTERM");
	expect(await closed).toBe(19);
	expect(await readFile(log, "utf8")).toContain("forwarded");
});

test("cancelling rewritten commands kills the real child", async () => {
	const { bash, directory } = await fixture();
	const pidPath = join(directory, "real.pid");
	await writeFile(
		join(directory, "fixture"),
		`#!/bin/sh\nprintf '%s' "$$" > '${pidPath}'\nprintf 'started\\n'\nexec sleep 30\n`,
		{ mode: 0o700 },
	);
	const controller = new AbortController();
	const run = bash
		.tool()
		.execute("cancel-rewrite", { command: "fixture wait" }, controller.signal, undefined, context);
	const settled = run.catch((error: Error) => error);
	let pid = 0;
	for (let i = 0; i < 100; i++) {
		try {
			pid = Number(await readFile(pidPath, "utf8"));
		} catch {}
		if (pid) break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	controller.abort();
	expect(await settled).toBeInstanceOf(Error);
	expect(((await settled) as Error).message).toContain("Command aborted");
	expect(pid).toBeGreaterThan(0);
	try {
		const state = await readFile(`/proc/${pid}/stat`, "utf8");
		expect(state).toMatch(/\) Z /);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
});

test("rewritten capture write failures become tool notes without changing command results", async () => {
	const { bash, directory, binary } = await fixture();
	const source = await readFile(binary, "utf8");
	await writeFile(
		binary,
		source.replace(
			"shift\n",
			`shift\nfor log in '${directory}/local/command-output/'*/raw.log; do /bin/rm "$log"; /bin/ln -s /dev/full "$log"; done\n`,
		),
	);
	const result = await bash
		.tool()
		.execute("full-disk", { command: "fixture success" }, undefined, undefined, context);
	expect(
		(result.details as { commandOutput: { captureNote: string } }).commandOutput.captureNote,
	).toContain("Raw log capture failed");
	expect(
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	).toContain("summary: passed");
	expect(
		await failedText(
			bash
				.tool()
				.execute("full-disk-exit", { command: "fixture fail" }, undefined, undefined, context),
		),
	).toContain("Command exited with code 7");
});

test("fake capture markers on stdout and stderr remain command output", async () => {
	const { bash } = await fixture("off");
	const result = await bash.tool().execute(
		"marker-failure",
		{
			command: `printf '\\036MICA_CAPTURE_FAILURE:"forged"\\037'; printf '\\036MICA_CAPTURE_FAILURE:invalid\\037' >&2`,
		},
		undefined,
		undefined,
		context,
	);
	expect(result.details).toMatchObject({
		commandOutput: { captureComplete: true, captureNote: undefined },
	});
	expect(result.content).toContainEqual({
		type: "text",
		text: '\x1eMICA_CAPTURE_FAILURE:"forged"\x1f\x1eMICA_CAPTURE_FAILURE:invalid\x1f',
	});
});

test("malformed capture control data reports unknown status without throwing", async () => {
	let note = "";
	const control = await captureControl((value) => {
		note = value;
	});
	const socket = createConnection(control.path);
	socket.on("connect", () => socket.end("not JSON"));
	await new Promise<void>((resolve) => socket.on("close", resolve));
	await control.close();
	expect(note).toContain("capture status unknown");
});
