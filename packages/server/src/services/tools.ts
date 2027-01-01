import { createReadStream } from "node:fs";
import { createConnection, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { HostToolSpec } from "@mica/agent-host";
import { MicaError, ServiceLogQuerySchema, type ServiceLogsResult } from "@mica/protocol";
import type {
	HostToolExecutionContext,
	HostToolRegistration,
	HostToolResult,
} from "../agent/runner.ts";
import { appended } from "../append-queue.ts";
import type { GitHubWatches } from "../github/watches.ts";
import {
	MACHINE_PARAMETER,
	MAX_TIMEOUT_SECONDS as MAX_PC_TIMEOUT_SECONDS,
	type MachineOf,
	type PcPlace,
	placeOf,
	resolvePath,
} from "../pc/tools.ts";
import { requireDirectory } from "../sessions/git-exec.ts";
import type { ServiceManager } from "./manager.ts";
import { listenerOwnsHost, listeningProcess, type ServiceTarget } from "./ports.ts";

const START_SERVICE_TOOL_NAME = "start_service";
const LIST_SERVICES_TOOL_NAME = "list_services";
const STOP_SERVICE_TOOL_NAME = "stop_service";

const START_SERVICE_TOOL = {
	name: START_SERVICE_TOOL_NAME,
	label: "Start service",
	promptSnippet:
		"`start_service` runs a long-lived project command and returns its managed service card. It does not enable desktop forwarding.",
	description:
		"Start a managed development service. Optionally wait for an HTTP response, TCP connection, or log match. A matching service in the same project is reused if it already holds the readiness port; other holders cause an error.",
	parameters: {
		type: "object",
		properties: {
			name: { type: "string", description: "A short name for the service card." },
			command: { type: "string", description: "The shell command to keep running." },
			cwd: {
				type: "string",
				description:
					"Absolute directory or path relative to the session working directory (the default).",
			},
			ready: {
				description:
					"Wait for exactly one condition. HTTP accepts any status; TCP connects on localhost.",
				anyOf: ["url", "port", "log"].map((key) => ({
					type: "object",
					additionalProperties: false,
					required: [key],
					properties: {
						[key]:
							key === "port"
								? { type: "integer", minimum: 1, maximum: 65535 }
								: {
										type: "string",
										description: key === "log" ? "Match a regex against output." : "HTTP(S) URL.",
									},
						timeoutSeconds: { type: "number", exclusiveMinimum: 0, maximum: 300, default: 60 },
					},
				})),
			},
		},
		required: ["name", "command"],
	},
} satisfies HostToolSpec;

const LIST_SERVICES_TOOL: HostToolSpec = {
	name: LIST_SERVICES_TOOL_NAME,
	label: "List services",
	promptSnippet: "`list_services` shows your services and services in the current project.",
	description:
		"List active and recently finished services owned by you or in the current project. Set all to include older retained services.",
	parameters: { type: "object", properties: { all: { type: "boolean" } } },
};

const STOP_SERVICE_TOOL: HostToolSpec = {
	name: STOP_SERVICE_TOOL_NAME,
	label: "Stop service",
	promptSnippet:
		"`stop_service` stops one visible service by the id returned by `start_service` or `list_services`.",
	description:
		"Stop a service you own or one in the current project. Pass the service id returned by `start_service` or `list_services`.",
	parameters: {
		type: "object",
		properties: { serviceId: { type: "string", description: "The managed service id." } },
		required: ["serviceId"],
	},
};

type ServiceToolOptions = {
	/** The PC a session works on, whose jobs run there. */
	pc?: PcPlace;
	/** For a project's thread, whose jobs can also run on another machine. */
	machineOf?: MachineOf;
	sessionId: string;
	cwd: string;
	agentId?: string;
	watches?: GitHubWatches;
	ownerTitle?: (id: string) => Promise<string | undefined>;
};

type ServiceExecutionScope = {
	cwd: string;
	agentId?: string;
};

function executionScope(
	options: ServiceToolOptions,
	context: HostToolExecutionContext | undefined,
): ServiceExecutionScope {
	return {
		cwd: context?.cwd ?? options.cwd,
		agentId: context?.agentId ?? options.agentId,
	};
}

function record(params: unknown): Record<string, unknown> {
	return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}

function requiredString(params: unknown, key: string, max: number): string {
	const value = record(params)[key];
	if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
		throw new MicaError(
			"invalid_request",
			`${key} must be a non-empty string of at most ${max} characters`,
		);
	}
	return value;
}

async function serviceCwd(boundCwd: string, params: unknown): Promise<string> {
	const value = record(params).cwd;
	if (value === undefined) return requireDirectory(boundCwd);
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new MicaError("invalid_request", "cwd must be a non-empty directory path");
	}
	return requireDirectory(resolve(boundCwd, value.trim()));
}

function serviceResult(service: Awaited<ReturnType<ServiceManager["get"]>>): HostToolResult {
	if (!service) throw new MicaError("invalid_state", "service was not found");
	return {
		output: `${service.name}: ${service.status} (${service.id})`,
		details: service,
	};
}

const loopbackHosts = ["127.0.0.1", "::1"];

function localHosts(hostname: string): string[] {
	// `localhost.` and `*.localhost` resolve to loopback too (RFC 6761).
	if (/(?:^|\.)localhost\.?$/i.test(hostname)) return loopbackHosts;
	const host = hostname.replace(/^\[|\]$/g, "");
	if (host === "0.0.0.0") return ["127.0.0.1"];
	if (host === "::") return ["::1"];
	if ((isIPv4(host) && host.startsWith("127.")) || host === "::1") return [host];
	return Object.values(networkInterfaces())
		.flat()
		.some((entry) => {
			if (!entry) return false;
			const address =
				entry.family === "IPv6"
					? new URL(`http://[${entry.address.split("%")[0]}]`).hostname.slice(1, -1)
					: entry.address;
			return address === host;
		})
		? [host]
		: [];
}

function ownsEndpoint(targets: readonly ServiceTarget[], host: string, port: number): boolean {
	return targets.some((target) => target.port === port && listenerOwnsHost(target.host, host));
}

export function readiness(value: unknown) {
	const { url, port, log, timeoutSeconds = 60 } = record(value);
	if (
		[url, port, log].filter((item) => item !== undefined).length !== 1 ||
		typeof timeoutSeconds !== "number" ||
		!(timeoutSeconds > 0 && timeoutSeconds <= 300)
	) {
		throw new MicaError(
			"invalid_request",
			"ready requires one of url, port, or log and a timeoutSeconds greater than 0 and at most 300",
		);
	}
	if (typeof url === "string" && /^https?:\/\//i.test(url) && URL.canParse(url)) {
		const target = new URL(url);
		const hosts = localHosts(target.hostname);
		const ownedPort = hosts.length
			? Number(target.port || (target.protocol === "https:" ? 443 : 80))
			: undefined;
		return {
			timeoutSeconds,
			ownedPort,
			hosts,
			probe: async (_output: string, signal: AbortSignal, host?: string) => {
				try {
					const endpoint = new URL(target);
					if (host) endpoint.hostname = host.includes(":") ? `[${host}]` : host;
					const response = await fetch(endpoint, {
						signal,
						redirect: "manual",
						...(endpoint.hostname !== target.hostname && {
							headers: { Host: target.host },
							tls: { serverName: target.hostname },
						}),
					});
					void response.body?.cancel().catch(() => undefined);
					return true;
				} catch {
					return false;
				}
			},
		};
	}
	if (typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535) {
		return {
			timeoutSeconds,
			ownedPort: port,
			hosts: loopbackHosts,
			probe: (_output: string, signal: AbortSignal, host = "localhost") =>
				portOpen(port, host, signal),
		};
	}
	if (typeof log === "string") {
		try {
			const regex = new RegExp(log);
			return {
				timeoutSeconds,
				ownedPort: undefined,
				probe: (output: string) => regex.test(output),
			};
		} catch {
			throw new MicaError("invalid_request", "ready.log must be a valid regular expression");
		}
	}
	throw new MicaError(
		"invalid_request",
		"ready requires an HTTP(S) URL, a TCP port from 1 to 65535, or a log regex",
	);
}

export function portOpen(port: number, host: string, signal: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ port, host, signal });
		socket.once("connect", () => {
			resolve(true);
			socket.destroy();
		});
		socket.once("error", () => resolve(false));
	});
}
export function serviceToolsFor(
	manager: ServiceManager,
	options: ServiceToolOptions,
): HostToolRegistration[] {
	const { watches, pc: home, machineOf } = options;
	// The server directory of a session on a PC says nothing about what it works on.
	const visible = async (context?: HostToolExecutionContext) =>
		home
			? manager.list(options.sessionId)
			: manager.listVisible(options.sessionId, executionScope(options, context).cwd);
	const find = async (params: unknown, context?: HostToolExecutionContext) => {
		const id = requiredString(params, "serviceId", 200);
		const service = (await visible(context)).find((entry) => entry.id === id);
		if (!service) throw new MicaError("invalid_state", `no visible service with id ${id}`);
		return service;
	};
	const tools: HostToolRegistration[] = [
		{
			...START_SERVICE_TOOL,
			execute: async (params, signal, context) => {
				const scope = executionScope(options, context);
				const name = requiredString(params, "name", 200);
				const command = requiredString(params, "command", 128 * 1024);
				const cwd = await serviceCwd(scope.cwd, params);
				const readyValue = record(params).ready;
				const ready = readyValue === undefined ? undefined : readiness(readyValue);
				signal.throwIfAborted();
				const port = ready?.ownedPort;
				if (ready && port !== undefined) {
					const projectId = await manager.projectId(cwd);
					signal.throwIfAborted();
					const hosts = ready.hosts ?? [];
					const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(250)]);
					const open = await Promise.all(hosts.map((host) => portOpen(port, host, probeSignal)));
					signal.throwIfAborted();
					if (open.some(Boolean)) {
						const holder = manager.list().find(({ id }) => {
							const targets = manager.listeningTargets(id, true) ?? [];
							return hosts.some((host, index) => open[index] && ownsEndpoint(targets, host, port));
						});
						if (holder?.command === command && holder.projectId === projectId) {
							return {
								output: `Reused ${holder.name} (${holder.id}), owned by session ${holder.sessionId}.`,
								details: holder,
							};
						}
						const process = holder
							? undefined
							: listeningProcess(
									port,
									hosts.filter((_, index) => open[index]),
								);
						const title = holder
							? await options.ownerTitle?.(holder.sessionId).catch(() => undefined)
							: undefined;
						const owner = holder
							? ` by ${holder.name} (session ${holder.sessionId}${title ? `: ${title}` : ""}, uptime ${Math.floor((manager.now() - holder.startedAt) / 1000)} s)`
							: process
								? ` by PID ${process.pid} (${process.command})`
								: "";
						throw new MicaError("invalid_state", `port ${port} is already in use${owner}`);
					}
				}
				const service = await manager.start({
					sessionId: options.sessionId,
					agentId: scope.agentId,
					boundCwd: scope.cwd,
					name,
					command,
					cwd,
					ready: readyValue,
				});
				if (!ready) return serviceResult(service);
				const deadline = performance.now() + ready.timeoutSeconds * 1000;
				let snapshot = service;
				let status: string;
				let isError = false;
				for (;;) {
					signal.throwIfAborted();
					snapshot = manager.get(service.id) ?? snapshot;
					if (snapshot.status !== "running" && snapshot.status !== "starting") {
						status = `exited before ready${snapshot.exitCode === undefined ? "" : ` with code ${snapshot.exitCode}`}`;
						isError = true;
						break;
					}
					const remaining = deadline - performance.now();
					if (remaining <= 0) {
						status = `not ready after ${ready.timeoutSeconds} s`;
						break;
					}
					const port = ready.ownedPort;
					const targets =
						port === undefined ? undefined : manager.listeningTargets(service.id, true);
					const hosts =
						port === undefined || targets === undefined
							? [undefined]
							: (ready.hosts?.filter((host) => ownsEndpoint(targets, host, port)) ?? []);
					const probeSignal = AbortSignal.any([
						signal,
						AbortSignal.timeout(Math.ceil(Math.min(250, remaining))),
					]);
					const results = await Promise.all(
						hosts.map(async (host) => ({
							host,
							matched: await ready.probe(snapshot.output, probeSignal, host),
						})),
					);
					signal.throwIfAborted();
					const current =
						port === undefined || !results.some(({ matched }) => matched)
							? undefined
							: manager.listeningTargets(service.id, true);
					snapshot = manager.get(service.id) ?? snapshot;
					if (
						snapshot.status === "running" &&
						results.some(
							({ host, matched }) =>
								matched &&
								(port === undefined ||
									(host === undefined
										? current === undefined
										: current !== undefined && ownsEndpoint(current, host, port))),
						)
					) {
						status =
							port !== undefined && current === undefined
								? "ready (ownership not verified)"
								: "ready";
						break;
					}
					await delay(Math.max(0, Math.min(50, deadline - performance.now())), undefined, {
						signal,
					});
				}
				snapshot = manager.get(service.id, true) ?? snapshot;
				return {
					output: `${snapshot.name}: ${status} (${snapshot.id})\nDetected ports: ${snapshot.ports.join(", ") || "none"}\nRecent output:\n${snapshot.output.trimEnd().split("\n").slice(-30).join("\n") || "(no output)"}`,
					details: snapshot,
					isError,
				};
			},
		},
		{
			...LIST_SERVICES_TOOL,
			execute: async (params, _signal, context) => {
				const services = await visible(context);
				const now = manager.now();
				const result = {
					services: services
						.filter(
							({ finishedAt }) =>
								record(params).all === true ||
								finishedAt === undefined ||
								now - finishedAt <= 3_600_000,
						)
						.map(
							({
								id,
								kind,
								name,
								pc,
								status,
								ports,
								sessionId,
								stoppedBy,
								startedAt,
								exitCode,
							}) => ({
								id,
								kind,
								name,
								machine: pc?.deviceName,
								status,
								ports,
								sessionId,
								stoppedBy,
								ageSeconds: Math.floor((now - startedAt) / 1000),
								exitCode,
							}),
						),
				};
				return { output: JSON.stringify(result), details: result };
			},
		},
		{
			...STOP_SERVICE_TOOL,
			execute: async (params, _signal, context) => {
				const service = await find(params, context);
				return serviceResult(
					await manager.stop(service.id, { by: "session", sessionId: options.sessionId }),
				);
			},
		},
		{
			...STOP_SERVICE_TOOL,
			name: "restart_service",
			label: "Restart service",
			promptSnippet: "`restart_service` stops a visible service if it runs, then starts it again.",
			description:
				"Stop a service you own or one in the current project if it is running, then start it again with the same id, log and owner.",
			execute: async (params, _signal, context) => {
				const service = await find(params, context);
				return serviceResult(
					await manager.restart(service.id, { by: "session", sessionId: options.sessionId }),
				);
			},
		},
		{
			name: "service_logs",
			label: "Service logs",
			description:
				"Read logs from a visible service. Read the last 80 lines by default, or search for a JavaScript regex with line numbers.",
			parameters: {
				type: "object",
				required: ["serviceId"],
				properties: {
					serviceId: { type: "string" },
					tail: { type: "integer", minimum: 1, maximum: 2000 },
					pattern: { type: "string" },
				},
			},
			execute: async (params, _signal, context) => {
				return readServiceLogs(await find(params, context), params);
			},
		},
	];
	if (!watches) return tools;
	const maxSeconds = home ? MAX_PC_TIMEOUT_SECONDS : 86400;
	tools.splice(1, 0, {
		name: "start_job",
		label: "Start job",
		description: `${
			home
				? `Run a long Windows PowerShell 5.1 command on ${home.target.deviceName} in the background, as the user's Windows account, and wake this session with the result when it finishes. It ends when that PC disconnects or mica closes there.`
				: `Run a long command in the background and wake this session with the result when it finishes.${machineOf ? " With machine it is a Windows PowerShell 5.1 command on that PC, and ends when the PC disconnects." : ""}`
		} A server it starts can hold its output open and keep it from ending, so stop that server or give it its own output.`,
		parameters: {
			type: "object",
			required: ["name", "command"],
			properties: {
				name: START_SERVICE_TOOL.parameters.properties.name,
				command: {
					type: "string",
					description: `The ${home ? "PowerShell" : "shell"} command to run.`,
				},
				...(machineOf ? { machine: MACHINE_PARAMETER } : {}),
				cwd: {
					type: "string",
					description: `${home ? `Folder on the PC, absolute or relative to ${home.target.cwd} (the default).` : START_SERVICE_TOOL.parameters.properties.cwd.description}${machineOf ? " On another machine the default is this thread's own work folder there." : ""}`,
				},
				timeout: {
					type: "number",
					exclusiveMinimum: 0,
					maximum: maxSeconds,
					default: 3600,
					description: `Timeout in seconds.${machineOf && !home ? ` At most ${MAX_PC_TIMEOUT_SECONDS} on a PC.` : ""}`,
				},
			},
		},
		execute: async (params, signal, context) => {
			const scope = executionScope(options, context);
			const pc = placeOf(record(params).machine, home, machineOf);
			const maxJobSeconds = pc ? MAX_PC_TIMEOUT_SECONDS : maxSeconds;
			const name = requiredString(params, "name", 200);
			const command = requiredString(params, "command", (pc ? 64 : 128) * 1024);
			const { timeout = 3600 } = record(params);
			if (typeof timeout !== "number" || !(timeout > 0 && timeout <= maxJobSeconds))
				throw new MicaError(
					"invalid_request",
					`timeout must be greater than 0 and at most ${maxJobSeconds} seconds`,
				);
			const start = await pc?.prepare(signal);
			const cwd = start
				? resolvePath(start, record(params).cwd ?? start)
				: await serviceCwd(scope.cwd, params);
			if (!cwd) throw new MicaError("invalid_request", "cwd must be a folder on the PC");
			const timeoutMs = pc ? Math.max(1_000, Math.round(timeout * 1000)) : timeout * 1000;
			signal.throwIfAborted();
			const job = await manager.start({
				sessionId: options.sessionId,
				agentId: scope.agentId,
				boundCwd: scope.cwd,
				name,
				command,
				cwd,
				jobTimeoutMs: timeoutMs,
				...(pc && {
					pc: {
						deviceId: pc.target.deviceId,
						deviceName: pc.target.deviceName,
						run: (id, signal, output) =>
							pc.run({ op: "shell", command, cwd, timeoutMs }, signal, { id, output }),
					},
				}),
			});
			try {
				// Until it is registered, nobody who ends the session's work can find this job.
				signal.throwIfAborted();
				await watches.register(options.sessionId, {
					target: { kind: "job", serviceId: job.id, command },
					label: job.name,
				});
			} catch (error) {
				await manager.stop(job.id);
				throw error;
			}
			return {
				output: `${job.name} (${job.id})\n${pc ? "Read its output so far with service_logs." : `Log: ${job.logPath}`}\nYou will be woken with the result.`,
				details: job,
			};
		},
	});
	return tools;
}

export async function readServiceLogs(
	service: { logPath?: string },
	params: unknown,
): Promise<ServiceLogsResult> {
	const query = ServiceLogQuerySchema.safeParse(record(params));
	if (!query.success)
		throw new MicaError("invalid_request", "specify either tail (1 to 2000) or pattern");
	const { tail = 80, pattern } = query.data;
	let regex: RegExp | undefined;
	try {
		if (pattern !== undefined) regex = new RegExp(pattern);
	} catch {
		throw new MicaError("invalid_request", "pattern must be a valid regular expression");
	}
	if (!service.logPath) return { output: "" };
	await appended(service.logPath);
	const cap = 64 * 1024;
	if (!regex) {
		const file = Bun.file(service.logPath);
		const start = Math.max(0, file.size - 1024 * 1024);
		const suffix = await file.slice(Math.max(0, start - 1)).text();
		const boundary = start > 0 ? suffix.slice(0, -1).indexOf("\n") : -1;
		const text = suffix.slice(boundary + 1);
		return {
			output: text.replace(/\n$/, "").split("\n").slice(-tail).join("\n").slice(-cap),
		};
	}
	const input = createReadStream(service.logPath);
	const lines = createInterface({ input, crlfDelay: Infinity });
	let output = "";
	let number = 0;
	let matches = 0;
	try {
		for await (const line of lines) {
			number++;
			if (!regex.test(line)) continue;
			output = `${output}${matches ? "\n" : ""}${number}: ${line}`.slice(0, cap);
			if (++matches === 2000 || output.length === cap) break;
		}
	} finally {
		lines.close();
		input.destroy();
	}
	return { output };
}
