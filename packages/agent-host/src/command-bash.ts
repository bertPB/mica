import { randomUUID } from "node:crypto";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
	createBashToolDefinition,
	createLocalBashOperations,
	type InlineExtension,
	type SettingsManager,
	type ToolDefinition,
	type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { COMMAND_DESCRIPTION, GITHUB_SIGN_IN_NEEDED, gitHubAsksForSignIn } from "@mica/protocol";
import { type TObject, Type } from "typebox";
import { BUN_IN_REPOSITORY } from "./bun-command.ts";
import { commandCaptureSource } from "./command-capture.ts";
import { captureControl } from "./command-capture-control.ts";
import { type CommandOutputNormalization, normalizeCommandOutput } from "./command-output.ts";
import { withDescription } from "./host-tools.ts";

// Native RTK filesystem filters have no subprocess output to intercept completely.
const CAPTURED_COMMANDS = new Set([
	"git",
	"bun",
	"cargo",
	"go",
	"npm",
	"pnpm",
	"yarn",
	"npx",
	"bunx",
	"eslint",
	"tsc",
	"pytest",
]);

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const CAPTURE_BUN = BUN_IN_REPOSITORY.map(quote).join(" ");

/*
 * The bash tool starts every call in the session cwd, so `cd dir && cmd` is the normal
 * way to run in a package. RTK rewrites it to `cd dir && rtk cmd`; the leading cd prints
 * nothing on success, so the capture shim still sees all of `cmd`'s output.
 */
const LEADING_CD = /^cd\s+(?:'[^']*'|"[^"$`\\]*"|[^\s|;&<>`$()'"]+)\s*&&\s*/;

/** The executable the capture shim would wrap, or undefined when output cannot be captured whole. */
function capturedExecutable(command: string): string | undefined {
	const rest = command.replace(LEADING_CD, "");
	if (/[|;&<>`$\n()]/.test(rest)) return undefined;
	return /^([a-zA-Z0-9_-]+)(?:\s|$)/.exec(rest)?.[1];
}

export async function commandOutputMode(manager: SettingsManager): Promise<"auto" | "off"> {
	await manager.reload();
	const global = manager.getGlobalSettings() as { commandOutput?: { rtk?: "auto" | "off" } };
	const project = manager.getProjectSettings() as typeof global;
	return project.commandOutput?.rtk ?? global.commandOutput?.rtk ?? "auto";
}

const STATUS =
	/\n\n(Command (?:exited with code -?\d+|aborted|timed out after \d+ seconds[^\n]*|terminated without an exit code))$/;
const SHOWING =
	/\n\n(\[Showing (?:lines \d+-\d+ of \d+(?: \(\d+(?:\.\d+)?[KM]?B limit\))?|last \d+(?:\.\d+)?[KM]?B of line \d+ \(line is \d+(?:\.\d+)?[KM]?B\))\. Full output: [^\n]+\])$/;

/**
 * The last `count` lines of a bash result. Pi's own notes (its truncation, and for a
 * failed call the final status) stay after them, and the complete log is named.
 */
function lastLines(text: string, count: number, failed: boolean, fullOutput: string): string {
	const status = failed ? STATUS.exec(text) : null;
	let body = status ? text.slice(0, status.index) : text;
	const showing = SHOWING.exec(body);
	if (showing) body = body.slice(0, showing.index);
	const lines = body.replace(/\n$/, "").split("\n");
	if (lines.length <= count) return text;
	const total = Number(/ of (\d+)/.exec(showing?.[1] ?? "")?.[1] ?? lines.length);
	return [
		lines.slice(-count).join("\n"),
		`[Last ${count} of ${total} lines. Full output: ${fullOutput}]`,
		...(status?.[1] ? [status[1]] : []),
	].join("\n\n");
}

const LIVE_INTERVAL_MS = 1000;
const LIVE_TAIL_BYTES = 16 * 1024;

export class CommandBash {
	readonly #prepared = new Map<string, CommandOutputNormalization>();
	readonly #results = new Map<string, CommandOutputNormalization & { rawLogPath: string }>();
	readonly #completed = new Map<string, number>();
	constructor(
		readonly options: {
			cwd: string;
			artifacts: () => string;
			rtk: () => "auto" | "off" | Promise<"auto" | "off">;
			binary?: string;
			shellPath?: string | (() => string | undefined);
			commandPrefix?: string | (() => string | undefined);
		},
	) {}

	result(event: ToolResultEvent) {
		this.#prepared.delete(event.toolCallId);
		const commandOutput = this.#results.get(event.toolCallId);
		this.#results.delete(event.toolCallId);
		if (!commandOutput) return undefined;
		const signInNeeded =
			event.isError &&
			event.content.some((part) => part.type === "text" && gitHubAsksForSignIn(part.text));
		return {
			details: { ...(event.details as object), commandOutput },
			...(signInNeeded
				? { content: [...event.content, { type: "text" as const, text: GITHUB_SIGN_IN_NEEDED }] }
				: {}),
		};
	}

	extension(): InlineExtension {
		return {
			name: "mica-command-output",
			hidden: true,
			factory: (pi) => {
				pi.on("tool_result", (event) => this.result(event));
			},
		};
	}

	async prepare(id: string, command: string, signal?: AbortSignal) {
		const mode = await this.options.rtk();
		const prefix =
			typeof this.options.commandPrefix === "function"
				? this.options.commandPrefix()
				: this.options.commandPrefix;
		const resolved = prefix ? `${prefix}\n${command}` : command;
		const normalized = await normalizeCommandOutput(resolved, {
			rtk: mode,
			binary: this.options.binary,
			signal,
			cwd: this.options.cwd,
		});
		normalized.originalCommand = command;
		const executable = capturedExecutable(command);
		if (
			normalized.status === "rewritten" &&
			(!executable ||
				(!this.options.binary && !CAPTURED_COMMANDS.has(executable)) ||
				resolved !== command ||
				!Bun.which(executable, { PATH: process.env.PATH, cwd: this.options.cwd }))
		) {
			normalized.effectiveCommand = resolved;
			normalized.status = "unchanged";
			normalized.reason = "RTK reduction skipped: this command cannot be captured completely";
		}
		this.#prepared.set(id, normalized);
		return normalized;
	}

	tool(): ToolDefinition {
		const definition = createBashToolDefinition(this.options.cwd);
		return {
			name: "bash",
			label: "bash",
			description: `${definition.description}\nEach call starts a new shell in ${this.options.cwd}; cd lasts only for that call.\nUse start_service for servers and watchers. Use start_job for commands that may take more than a minute (tests, builds, migrations, applies): it runs in the background and wakes you with the result. Do not use & or nohup.\nTo keep only the end of the output, pass tail rather than piping into tail or head: a pipe shows nothing until the command exits and loses everything if it times out.`,
			parameters: Type.Object({
				description: Type.String({ description: COMMAND_DESCRIPTION }),
				...(definition.parameters as TObject).properties,
				tail: Type.Optional(
					Type.Integer({
						minimum: 1,
						description:
							"Return only the last N lines of output; the full output is kept in a file.",
					}),
				),
			}),
			prepareArguments: withDescription,
			promptSnippet: definition.promptSnippet,
			promptGuidelines: definition.promptGuidelines,
			constrainedSampling: definition.constrainedSampling,
			execute: async (id, input, signal, onUpdate, context) => {
				const params = input as { command: string; timeout?: number; tail?: number };
				const shorten = (text: string, failed: boolean) =>
					params.tail === undefined || !metadata.captureComplete
						? text
						: lastLines(text, params.tail, failed, rawLogPath);
				const normalized =
					this.#prepared.get(id) ?? (await this.prepare(id, params.command, signal));
				this.#prepared.delete(id);
				if (normalized.originalCommand !== params.command)
					throw new Error("Bash command changed after approval");
				const directory = join(this.options.artifacts(), "command-output", randomUUID());
				const rawLogPath = join(directory, "raw.log");
				const metadata = {
					...normalized,
					rawLogPath,
					captureNote: undefined as string | undefined,
					captureComplete: true,
				};
				let raw: Awaited<ReturnType<typeof open>> | undefined;
				const captureFailure = (error: unknown) => {
					metadata.captureNote = `Raw log capture failed: ${error instanceof Error ? error.message : String(error)}`;
					metadata.captureComplete = false;
				};
				try {
					await mkdir(directory, { recursive: true, mode: 0o700 });
					raw = await open(rawLogPath, "wx", 0o600);
				} catch (error) {
					captureFailure(error);
				}
				const shellPath =
					typeof this.options.shellPath === "function"
						? this.options.shellPath()
						: this.options.shellPath;
				const local = createLocalBashOperations({ shellPath });
				const executable = capturedExecutable(params.command);
				const real = executable
					? Bun.which(executable, { PATH: process.env.PATH, cwd: this.options.cwd })
					: null;
				const shim = join(directory, "bin");
				const script = join(directory, "capture.mjs");
				let captured = false;
				let rawStreams = false;
				let env: NodeJS.ProcessEnv | undefined;
				let control: Awaited<ReturnType<typeof captureControl>> | undefined;
				if (raw) {
					try {
						control = await captureControl((note) => {
							metadata.captureNote = note;
							metadata.captureComplete = false;
						});
						await writeFile(script, commandCaptureSource, { mode: 0o600 });
						captured = true;
						if (normalized.status === "rewritten" && executable && real) {
							await mkdir(shim, { mode: 0o700 });
							await writeFile(
								join(shim, executable),
								`#!/bin/sh\nexec ${CAPTURE_BUN} ${quote(script)} ${quote(real)} ${quote(rawLogPath)} "$@"\n`,
								{ mode: 0o700 },
							);
							env = { PATH: `${shim}${delimiter}${process.env.PATH ?? ""}` };
							rawStreams = true;
						}
					} catch (error) {
						captured = false;
						captureFailure(error);
					}
				}
				/*
				 * RTK holds a rewritten command's output until it exits, so a test run shows
				 * nothing while it runs. The shim writes the real output to the raw log as it
				 * arrives; its tail is the live view instead.
				 */
				const live = onUpdate && rawStreams ? onUpdate : undefined;
				let liveSize = 0;
				let liveDone = false;
				const liveTimer = live
					? setInterval(async () => {
							const file = Bun.file(rawLogPath);
							const size = file.size;
							if (size === liveSize) return;
							liveSize = size;
							const start = Math.max(0, size - LIVE_TAIL_BYTES);
							let text = await file
								.slice(start, size)
								.text()
								.catch(() => undefined);
							if (text === undefined || liveDone) return;
							if (start > 0) text = text.slice(text.indexOf("\n") + 1);
							live({ content: [{ type: "text", text }], details: { commandOutput: metadata } });
						}, LIVE_INTERVAL_MS)
					: undefined;
				const finish = async () => {
					liveDone = true;
					clearInterval(liveTimer);
					try {
						await raw?.close();
					} catch (error) {
						captureFailure(error);
					}
					await rm(shim, { recursive: true, force: true }).catch(captureFailure);
					await rm(script, { force: true }).catch(captureFailure);
					await control?.close();
				};
				this.#results.set(id, metadata);
				/*
				 * The model is pointed at the raw log only when RTK shortened what it saw.
				 * Otherwise it has already read everything the command printed, and base Pi
				 * names its own file when it truncates. Why RTK stood aside, and whether
				 * capture failed, stay in the details, which the tool card shows.
				 */
				const modelNote = () =>
					normalized.status === "rewritten"
						? `${metadata.captureNote ? `${metadata.captureNote}\n` : ""}Raw log: ${rawLogPath}`
						: undefined;
				let timeoutReport: string | undefined;
				const tool = createBashToolDefinition(this.options.cwd, {
					operations: {
						exec: async (command, cwd, options) => {
							const key = JSON.stringify([cwd, params.command.trim().replace(/\s+/g, " ")]);
							const started = performance.now();
							let tail = Buffer.alloc(0);
							try {
								const result = await local.exec(
									captured && normalized.status !== "rewritten"
										? `exec ${CAPTURE_BUN} ${quote(script)} "$0" ${quote(rawLogPath)} -c ${quote(command)}`
										: command,
									cwd,
									{
										...options,
										onData:
											options.timeout === undefined
												? options.onData
												: (data) => {
														tail = Buffer.concat([tail, data.subarray(-8192)]).subarray(-8192);
														options.onData(data);
													},
										env: {
											PYTHONUNBUFFERED: "1",
											...options.env,
											...env,
											MICA_CAPTURE_CONTROL: control?.path,
										},
									},
								);
								this.#completed.delete(key);
								this.#completed.set(key, performance.now() - started);
								const oldest = this.#completed.keys().next();
								if (this.#completed.size > 64 && !oldest.done) this.#completed.delete(oldest.value);
								return result;
							} catch (error) {
								if (
									options.timeout !== undefined &&
									error instanceof Error &&
									error.message.startsWith("timeout:")
								) {
									const previous = this.#completed.get(key);
									timeoutReport = [
										`Command timed out (limit ${options.timeout} s, elapsed ${((performance.now() - started) / 1000).toFixed(2)} s). The process was killed.`,
										...(previous === undefined
											? []
											: [`Last completed run took ${(previous / 1000).toFixed(2)} s.`]),
										`Recent output:\n${
											tail
												.toString()
												.trimEnd()
												.split("\n")
												.slice(-Math.max(20, params.tail ?? 0))
												.join("\n") || "(no output)"
										}`,
										"To finish, retry with a timeout above the expected duration; for a search, narrow the path; for a server, use start_service; for a long command, use start_job.",
									].join("\n");
								}
								throw error;
							}
						},
					},
				});
				try {
					const result = await tool.execute(
						id,
						{ command: normalized.effectiveCommand, timeout: params.timeout },
						signal,
						onUpdate && !live
							? (update) =>
									onUpdate({ ...update, details: { ...update.details, commandOutput: metadata } })
							: undefined,
						context,
					);
					await finish();
					const note = modelNote();
					const [output, ...rest] = result.content;
					const content =
						output?.type === "text"
							? [{ ...output, text: shorten(output.text, result.isError === true) }, ...rest]
							: result.content;
					return {
						...result,
						details: { ...result.details, commandOutput: metadata },
						content: note ? [...content, { type: "text", text: note }] : content,
					};
				} catch (error) {
					await finish();
					const note = modelNote();
					if (timeoutReport) {
						const full = !note && metadata.captureComplete ? `\nFull output: ${rawLogPath}` : "";
						throw new Error(note ? `${timeoutReport}\n\n${note}` : `${timeoutReport}${full}`);
					}
					if (!note && params.tail === undefined) throw error;
					const message = shorten(error instanceof Error ? error.message : String(error), true);
					throw new Error(note ? `${message}\n\n${note}` : message);
				}
			},
		};
	}
}
