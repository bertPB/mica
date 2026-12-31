import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	CancellationTokenSource,
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node.js";

const operations = [
	"definition",
	"references",
	"document_symbols",
	"workspace_symbols",
	"diagnostics",
] as const;
export type NavigationRequest = {
	operation: (typeof operations)[number];
	path: string;
	line?: number;
	character?: number;
	query?: string;
	content?: string;
	version?: number;
	limit?: number;
};
type Server = {
	process: ChildProcessWithoutNullStreams;
	connection: MessageConnection;
	diagnostics: Map<string, { version?: number; diagnostics: unknown[]; received: number }>;
	ready: Promise<void>;
	idleTimer?: ReturnType<typeof setTimeout>;
};

function within(root: string, path: string): boolean {
	const local = relative(root, path);
	return !isAbsolute(local) && local !== ".." && !local.startsWith("../");
}

export class CodeNavigation {
	#servers = new Map<string, Server>();
	#closed = false;
	#queue: Promise<unknown> = Promise.resolve();
	#version = 0;
	#requesters = new WeakMap<object, Map<string, { text: string; version: number }>>();
	constructor(
		readonly cwd: string,
		private readonly options: {
			idleReleaseMs?: number;
			/** Whether the folder's own TypeScript may run. */
			trusted?: () => boolean;
		} = {},
	) {}
	get pids(): number[] {
		return [...this.#servers.values()].flatMap((server) =>
			server.process.pid ? [server.process.pid] : [],
		);
	}

	async #server(language: string, signal?: AbortSignal): Promise<Server> {
		if (this.#closed) throw new Error("Code navigation host is closed");
		let server = this.#servers.get(language);
		if (server) {
			clearTimeout(server.idleTimer);
			server.idleTimer = undefined;
			await this.#wait(server.ready, signal);
			return server;
		}
		let executable: string;
		try {
			executable = Bun.resolveSync(
				language === "python"
					? "pyright/langserver.index.js"
					: "typescript-language-server/lib/cli.mjs",
				import.meta.dir,
			);
		} catch {
			throw new Error(
				`Code navigation unavailable: ${language === "python" ? "pyright" : "typescript-language-server"} is not installed`,
			);
		}
		const node = globalThis.process.env.PATH
			? Bun.which("node", { PATH: globalThis.process.env.PATH })
			: null;
		if (!node) throw new Error("Code navigation unavailable: Node.js runtime is missing");
		const process = spawn(node, [executable, "--stdio"], {
			cwd: this.cwd,
			stdio: "pipe",
			detached: true,
		});
		process.stderr.resume();
		const connection = createMessageConnection(
			new StreamMessageReader(process.stdout),
			new StreamMessageWriter(process.stdin),
		);
		server = {
			process,
			connection,
			diagnostics: new Map(),
			ready: Promise.resolve(),
		};
		const current = server;
		const remove = () => {
			clearTimeout(current.idleTimer);
			if (this.#servers.get(language) === current) this.#servers.delete(language);
			if (process.pid) {
				try {
					globalThis.process.kill(-process.pid, "SIGKILL");
				} catch {}
			}
			connection.dispose();
		};
		process.on("exit", remove);
		process.on("error", remove);
		connection.onRequest("workspace/configuration", (params: { items: unknown[] }) =>
			params.items.map(() => ({})),
		);
		connection.onRequest("client/registerCapability", () => null);
		connection.onNotification(
			"textDocument/publishDiagnostics",
			(params: { uri: string; version?: number; diagnostics: unknown[] }) =>
				current.diagnostics.set(params.uri, { ...params, received: Date.now() }),
		);
		connection.listen();
		this.#servers.set(language, server);
		server.ready = (async () => {
			let tsserver: string | undefined;
			if (language !== "python") {
				if (this.options.trusted?.() !== false) {
					try {
						tsserver = createRequire(resolve(this.cwd, "package.json")).resolve(
							"typescript/lib/tsserver.js",
						);
					} catch {}
				}
				tsserver ??= Bun.resolveSync("typescript/lib/tsserver.js", import.meta.dir);
			}
			await this.#request(
				current,
				"initialize",
				{
					processId: globalThis.process.pid,
					rootUri: pathToFileURL(this.cwd).href,
					workspaceFolders: [{ uri: pathToFileURL(this.cwd).href, name: "workspace" }],
					capabilities: { textDocument: { publishDiagnostics: { versionSupport: true } } },
					initializationOptions: tsserver
						? { disableAutomaticTypingAcquisition: true, tsserver: { path: tsserver } }
						: {},
				},
				signal,
			);
			await connection.sendNotification("initialized", {});
		})();
		try {
			await this.#wait(server.ready, signal);
		} catch (error) {
			await this.#stop(current);
			remove();
			throw error;
		}
		return server;
	}

	async #wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		const interrupted = Promise.withResolvers<never>();
		const abort = () =>
			interrupted.reject(
				new Error(
					signal?.reason?.name === "TimeoutError"
						? "Code navigation timed out after 15 seconds"
						: "Code navigation cancelled",
				),
			);
		signal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(
			() => interrupted.reject(new Error("Code navigation timed out after 15 seconds")),
			15_000,
		);
		try {
			return await Promise.race([promise, interrupted.promise]);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
	}

	async #request(
		server: Server,
		method: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		const cancellation = new CancellationTokenSource();
		try {
			return await this.#wait(
				server.connection.sendRequest(method, params, cancellation.token),
				signal,
			);
		} catch (error) {
			cancellation.cancel();
			throw new Error(
				`Code navigation ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			cancellation.dispose();
		}
	}

	navigate(
		input: NavigationRequest,
		signal?: AbortSignal,
		scope = this.cwd,
		requester: object = this,
	): Promise<{ items: unknown[]; truncated: boolean; version: number }> {
		const deadline = AbortSignal.timeout(15_000);
		const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const result = this.#queue
			.then(() => this.#navigate(input, bounded, scope, requester))
			.finally(() => this.#armIdleRelease());
		this.#queue = result.catch(() => {});
		return this.#wait(result, bounded);
	}

	/*
	 * A language server can hold over a gigabyte on a large repo, and a host lives
	 * for hours. Requests run one at a time through the queue, so a server whose
	 * timer is unset is the one the request just used; the others keep counting.
	 */
	#armIdleRelease(): void {
		for (const [language, server] of this.#servers) {
			if (server.idleTimer) continue;
			server.idleTimer = setTimeout(
				() => {
					if (this.#servers.get(language) !== server) return;
					this.#servers.delete(language);
					void this.#stop(server);
				},
				this.options.idleReleaseMs ?? 10 * 60_000,
			);
			server.idleTimer.unref();
		}
	}

	async #navigate(
		input: NavigationRequest,
		signal: AbortSignal | undefined,
		scope: string,
		requester: object,
	): Promise<{ items: unknown[]; truncated: boolean; version: number }> {
		signal?.throwIfAborted();
		if (!operations.includes(input.operation))
			throw new Error("Unsupported code navigation operation");
		if (
			typeof input.path !== "string" ||
			!input.path ||
			input.path.includes("\0") ||
			input.path.includes("://")
		)
			throw new Error("Malformed navigation path");
		const root = await realpath(scope);
		if (!within(await realpath(this.cwd), root))
			throw new Error("Navigation scope is outside workspace");
		const candidate = resolve(root, input.path);
		if (!within(root, candidate)) throw new Error("Navigation path is outside workspace");
		const path = await realpath(candidate);
		if (!within(root, path)) throw new Error("Navigation path is outside workspace");
		if ((await stat(path)).size > 1_000_000) throw new Error("Navigation file exceeds 1 MB");
		const extension = extname(path);
		const language =
			extension === ".py" || extension === ".pyi"
				? "python"
				: /\.[cm]?[jt]sx?$/.test(extension)
					? "typescript"
					: undefined;
		if (!language)
			throw new Error("Code navigation supports only TypeScript, JavaScript and Python files");
		const limit = input.limit ?? 100;
		if (!Number.isInteger(limit) || limit < 1 || limit > 200)
			throw new Error("Navigation limit must be an integer from 1 to 200");
		if (input.version !== undefined && (!Number.isSafeInteger(input.version) || input.version < 1))
			throw new Error("Navigation version must be a positive integer");
		if (input.operation === "definition" || input.operation === "references") {
			if (
				!Number.isInteger(input.line) ||
				(input.line ?? 0) < 1 ||
				!Number.isInteger(input.character) ||
				(input.character ?? 0) < 1
			)
				throw new Error("Navigation line and character must be positive integers (1-based UTF-16)");
		}
		const text = input.content ?? (await readFile(path, "utf8"));
		if (Buffer.byteLength(text) > 1_000_000) throw new Error("Navigation content exceeds 1 MB");
		const server = await this.#server(language, signal);
		const uri = pathToFileURL(path).href;
		const versions = this.#requesters.get(requester) ?? new Map();
		this.#requesters.set(requester, versions);
		const previous = versions.get(uri);
		const version =
			input.version ?? (previous ? previous.version + (previous.text !== text ? 1 : 0) : 1);
		if (
			previous &&
			(version < previous.version || (text !== previous.text && version <= previous.version))
		)
			throw new Error("Navigation version is stale");
		versions.set(uri, { text, version });
		const protocolVersion = ++this.#version;
		server.diagnostics.delete(uri);
		await server.connection.sendNotification("textDocument/didOpen", {
			textDocument: {
				uri,
				version: protocolVersion,
				languageId:
					language === "python"
						? "python"
						: extension === ".tsx"
							? "typescriptreact"
							: extension === ".jsx"
								? "javascriptreact"
								: extension.includes("j")
									? "javascript"
									: "typescript",
				text,
			},
		});
		try {
			if (language === "typescript" && input.operation !== "document_symbols") {
				// Loading progress is optional and may end before all projects finish loading.
				// projectInfo runs on the semantic server after the file-open update.
				await this.#request(
					server,
					"workspace/executeCommand",
					{ command: "typescript.tsserverRequest", arguments: ["projectInfo", { file: path }] },
					signal,
				);
			}
			let result: unknown;
			if (input.operation === "diagnostics") {
				let timer: ReturnType<typeof setInterval> | undefined;
				try {
					result = await this.#wait(
						new Promise<unknown[]>((done, reject) => {
							timer = setInterval(() => {
								if (server.process.exitCode !== null || server.process.signalCode !== null) {
									reject(new Error("Language server exited while awaiting diagnostics"));
									return;
								}
								const published = server.diagnostics.get(uri);
								if (
									published &&
									(published.version === undefined || published.version === protocolVersion) &&
									Date.now() - published.received > 500
								)
									done(published.diagnostics);
							}, 20);
						}),
						signal,
					);
				} finally {
					clearInterval(timer);
				}
			} else {
				const methods = {
					definition: "textDocument/definition",
					references: "textDocument/references",
					document_symbols: "textDocument/documentSymbol",
					workspace_symbols: "workspace/symbol",
				};
				result = await this.#request(
					server,
					methods[input.operation],
					input.operation === "workspace_symbols"
						? { query: input.query ?? "" }
						: {
								textDocument: { uri },
								position: { line: (input.line ?? 1) - 1, character: (input.character ?? 1) - 1 },
								context: { includeDeclaration: true },
							},
					signal,
				);
			}
			const items: unknown[] = [];
			let truncated = false;
			let bytes = 0;
			const normalize = async (value: unknown): Promise<unknown> => {
				if (Array.isArray(value))
					return (await Promise.all(value.map(normalize))).filter((item) => item !== undefined);
				if (value && typeof value === "object") {
					const entries: [string, unknown][] = [];
					for (const [key, val] of Object.entries(value)) {
						if ((key === "uri" || key === "targetUri") && typeof val === "string") {
							try {
								const file = await realpath(fileURLToPath(val));
								if (!within(root, file)) return undefined;
								entries.push([key, relative(root, file)]);
							} catch {
								return undefined;
							}
						} else {
							const normalized = await normalize(val);
							if (normalized === undefined) return undefined;
							entries.push([key, normalized]);
						}
					}
					return Object.fromEntries(entries);
				}
				return value;
			};
			for (const entry of Array.isArray(result) ? result : result ? [result] : []) {
				const value = await normalize(entry);
				if (value === undefined) continue;
				const size = Buffer.byteLength(JSON.stringify(value));
				if (items.length >= limit || bytes + size > 31_000) {
					truncated = true;
					break;
				}
				items.push(value);
				bytes += size;
			}
			return { items, truncated, version };
		} finally {
			server.diagnostics.delete(uri);
			try {
				await server.connection.sendNotification("textDocument/didClose", {
					textDocument: { uri },
				});
			} catch {}
		}
	}

	async #stop(server: Server): Promise<void> {
		clearTimeout(server.idleTimer);
		try {
			await Promise.race([
				server.connection
					.sendRequest("shutdown")
					.then(() => server.connection.sendNotification("exit")),
				Bun.sleep(200),
			]);
		} catch {}
		if (server.process.pid) {
			try {
				globalThis.process.kill(-server.process.pid, "SIGKILL");
			} catch {}
		}
		server.connection.dispose();
		if (server.process.exitCode === null && server.process.signalCode === null)
			await new Promise<void>((done) => server.process.once("exit", () => done()));
	}
	async close(): Promise<void> {
		this.#closed = true;
		const servers = [...this.#servers.values()];
		this.#servers.clear();
		await Promise.all(servers.map((server) => this.#stop(server)));
	}
}

export function navigationTool(navigation: CodeNavigation, scope = navigation.cwd): ToolDefinition {
	const requester = {};
	return {
		name: "lsp",
		label: "Code navigation",
		executionMode: "sequential",
		description:
			"Read-only semantic TypeScript/JavaScript/Python navigation. Definition, references, document/workspace symbols and diagnostics. Prefer references or definition over grep for TypeScript, JavaScript and Python symbols: they follow imports and re-exports across packages without matching unrelated text. Paths must be workspace files. Line/character are 1-based UTF-16. Optional content/version represents an unsaved file without writing it. Maximum 200 items and 32 KB; 15-second timeout. Missing runtime support is an explicit error.",
		parameters: Type.Object({
			operation: Type.Union(operations.map((op) => Type.Literal(op))),
			path: Type.String(),
			line: Type.Optional(Type.Integer({ minimum: 1 })),
			character: Type.Optional(Type.Integer({ minimum: 1 })),
			query: Type.Optional(Type.String()),
			content: Type.Optional(Type.String()),
			version: Type.Optional(Type.Integer({ minimum: 1 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
		}),
		execute: async (_id, args, signal) => {
			const result = await navigation.navigate(args as NavigationRequest, signal, scope, requester);
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	};
}

export function navigationExtension(
	navigation: CodeNavigation,
): Extract<InlineExtension, { factory: unknown }> {
	return {
		name: "mica-code-navigation",
		factory: (pi) => {
			pi.registerTool(navigationTool(navigation));
			const unsubscribe = pi.events.on("mica:subagent-tools", (value) => {
				const request = value as { cwd: string; register: (tools: ToolDefinition[]) => void };
				if (within(navigation.cwd, resolve(request.cwd)))
					request.register([navigationTool(navigation, request.cwd)]);
			});
			pi.on("session_shutdown", () => unsubscribe());
		},
	};
}
