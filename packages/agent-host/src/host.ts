import { mkdirSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
	type AgentSessionServices,
	type CreateAgentSessionServicesOptions,
	createAgentSessionServices,
	createCodingTools,
	createEventBus,
	createPowerShellTool,
	createReadOnlyTools,
	type InlineExtension,
	ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ImagePart, McpStatus, SessionExperience } from "@mica/protocol";
import { type ApprovalTarget, createApprovalExtension } from "./approval.ts";
import { attachedImagesExtension } from "./attached-images.ts";
import { type BackgroundWork, backgroundWorkExtension } from "./background-work.ts";
import { CHAT_SYSTEM_PROMPT, type PcContext, pcSystemPrompt } from "./chat.ts";
import { compactionExtension } from "./compaction.ts";
import { HOUSE_RULES, HOUSE_RULES_EXTENSION_PATH } from "./house-rules.ts";
import { CodeNavigation, navigationExtension } from "./lsp.ts";
import { installMcpConfigBridge, MCP_CONFIG_EXTENSION_PATH } from "./mcp.ts";
import { createMcpStatusExtension } from "./mcp-status.ts";
import {
	createMemoryExtension,
	MEMORY_EXTENSION_PATH,
	memoryDatabasePath,
	memoryEnabled as memoryOn,
	personalMemoryStartupExtension,
} from "./memory.ts";
import { providePageReader } from "./page-reader.ts";
import { type ProjectContext, projectPaths, projectPromptExtension } from "./project.ts";
import { projectTrusted, setProjectTrusted, trustCommandExtension } from "./project-trust.ts";
import { createReloadExtension } from "./reload.ts";
import { AgentHostSession, type HostedSessionOptions } from "./session.ts";
import { subagentWatchdogExtension } from "./subagent-watchdog.ts";
import { writeWebAccessConfig } from "./web-access.ts";
import {
	HOST_PROTOCOL_VERSION,
	type HostHello,
	HostSessionError,
	type Push,
	type ResponseData,
	type SessionCommand,
	type SessionKey,
} from "./wire.ts";

export interface HostRuntime {
	hello(): HostHello;
	sessions(): Array<{ sessionKey: string; sessionPath?: string; streaming: boolean }>;
	handle(command: SessionCommand): Promise<ResponseData>;
	resolveToolCall(
		sessionKey: string,
		callId: string,
		output: string,
		isError?: boolean,
		details?: unknown,
		images?: ImagePart[],
		terminate?: boolean,
		handoff?: boolean,
	): void;
	resolveApproval(sessionKey: string, requestId: string, allow: boolean, reason?: string): void;
	updateToolCall?(sessionKey: string, callId: string, output: string): void;
	onPush(listener: (push: Push) => void): () => void;
	cancelHandoffs?(): void;
	shutdown(): Promise<void>;
}

export interface HostRuntimeOptions {
	cwd: string;
	/**
	 * Base Pi's agent directory: credentials, settings, and the model catalog.
	 *
	 * This is the user's real directory in normal use, because that is where
	 * `auth.json` lives. Pointing it at a scratch directory silently removes
	 * every provider credential, which reads as "no API key found" on the first
	 * turn while the model list still shows whatever resolves from ambient
	 * environment variables.
	 */
	agentDir: string;
	/**
	 * Where transcripts are written, if not under `agentDir`.
	 *
	 * Mica owns its session store and needs it separate from base Pi's
	 * agent directory, so a scratch or per-deployment transcript root does not
	 * mean a scratch credential store.
	 */
	sessionsRoot?: string;
	/** An exact session directory, overriding the per-cwd one derived above. */
	sessionDir?: string;
	settingsManager?: SettingsManager;
	modelRuntime?: ModelRuntime;
	resourceLoaderOptions?: CreateAgentSessionServicesOptions["resourceLoaderOptions"];
	/** Which bundled extensions to load. Each defaults to on. */
	extensions?: BundledExtensionOptions;
	/**
	 * How long a `session_shutdown` handler may take before a close continues.
	 *
	 * Defaults to `SHUTDOWN_GRACE_MS`. Set in tests, so one that never settles
	 * can be proven harmless without waiting the real grace.
	 */
	shutdownGraceMs?: number;
}

type RuntimeConstructionOptions = {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	shutdownGraceMs?: number;
	/**
	 * Whether the memory extension was asked for, so a session can say when its
	 * tools did not arrive. The package returns quietly from its own startup
	 * failures when there is no terminal, and without this the difference between
	 * working memory and none at all is invisible.
	 */
	memoryExpected?: boolean;
	makeServices: HostedSessionOptions["makeServices"];
	builtInToolNames: readonly string[];
	readOnlyToolNames: readonly string[];
	approvalTargets: Map<string, ApprovalTarget>;
	/** Where each session's MCP snapshots are delivered, keyed by base Pi's session id. */
	mcpStatusListeners: Map<string, (status: McpStatus) => void>;
	trustProject: (trusted: boolean) => void;
	restoreSubagentExtensions?: () => void;
	closeNavigation?: () => Promise<void>;
};

/**
 * Where one project directory's transcripts live.
 *
 * The encoding matches base Pi's own, `--<cwd with separators as dashes>--`
 * from `session-manager.js:242-253`, so a directory written here is the one
 * base Pi's own listing would find. Only the root above it is ours to choose.
 */
function sessionDirFor(cwd: string, sessionsRoot: string): string {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(sessionsRoot, safePath);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const SUBAGENT_EXTENSION_PATHS_ENV = "PI_SUBAGENT_EXTENSION_PATHS";
export const MICA_SKILLS_PATH = join(import.meta.dir, "../skills");

/** Forward host extensions into subagents, which load their own from this variable. */
function configureSubagentExtensions(extra: readonly (string | undefined)[]): () => void {
	const previous = process.env[SUBAGENT_EXTENSION_PATHS_ENV];
	const paths = extra.filter((path): path is string => path !== undefined);
	for (const path of (previous ?? "").split(delimiter))
		if (path.length > 0 && !paths.includes(path)) paths.push(path);
	process.env[SUBAGENT_EXTENSION_PATHS_ENV] = paths.join(delimiter);
	return () => {
		if (previous === undefined) delete process.env[SUBAGENT_EXTENSION_PATHS_ENV];
		else process.env[SUBAGENT_EXTENSION_PATHS_ENV] = previous;
	};
}

function builtInToolNamesFor(cwd: string): string[] {
	const names = new Set<string>();
	for (const tool of [
		...createCodingTools(cwd),
		...createReadOnlyTools(cwd),
		createPowerShellTool(cwd),
	])
		names.add(tool.name);
	return [...names];
}

/**
 * The built-ins that cannot change anything.
 *
 * Taken from base Pi's own read-only factory rather than named here, so the set
 * follows base Pi if it adds one. A read-only session allows these and refuses
 * everything else, which is the only way to be sure about a tool an extension
 * registered after the session was built.
 */
function readOnlyToolNamesFor(cwd: string): string[] {
	return createReadOnlyTools(cwd).map((tool) => tool.name);
}

/**
 * Where a Pi package keeps its extension entry point.
 *
 * A package declares it in its own manifest under `pi.extensions`, and base Pi's
 * resource loader takes a path rather than a package name. Resolving it here means
 * a bundled extension is found the same way wherever the host is installed from.
 *
 * Returns undefined rather than throwing: a missing optional extension has to leave
 * the host able to start, because the alternative is a box that will not run at all
 * because one add-on was pruned.
 */
function resolveExtensionPath(packageName: string): string | undefined {
	try {
		const manifestPath = Bun.resolveSync(`${packageName}/package.json`, import.meta.dir);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			pi?: { extensions?: string[] };
		};
		const entry = manifest.pi?.extensions?.[0];
		return typeof entry === "string" && entry.length > 0
			? join(dirname(manifestPath), entry)
			: undefined;
	} catch {
		return undefined;
	}
}

/** Which bundled extensions to load. Each defaults to on. */
export type BundledExtensionOptions = {
	/** Delegation to helper agents, through `@tintinweb/pi-subagents`. */
	subagents?: boolean;
	/** MCP servers, through `pi-mcp-adapter`. Adds one `mcp` tool, not one per server. */
	mcp?: boolean;
	/** Claude Code marketplaces, plugins, skills and MCP servers. */
	marketplace?: boolean;
	/**
	 * Reading the web, through `pi-web-access`. Adds `web_search`, `fetch_content`
	 * and `get_search_content`.
	 *
	 * Base Pi cannot open a URL or run a search, so without this the agent can only
	 * see the files in front of it. What the package is allowed to do is decided in
	 * `web-access.ts` and written to disk before it loads.
	 */
	web?: boolean;
	/** Local in-process long-term memory. Adds `commit_memory` and `search_memory`. */
	memory?: boolean;
};

/**
 * The extensions this host ships with, in load order.
 *
 * Each is a real dependency of this package rather than something discovered on the
 * machine, so a session's tool surface is the same on every install. Each can be
 * turned off on its own, because they cost memory and startup and not every
 * deployment wants both.
 */
const BUNDLED_EXTENSIONS = [
	{ id: "subagents", packageName: "@tintinweb/pi-subagents" },
	{ id: "mcp", packageName: "pi-mcp-adapter" },
	{ id: "marketplace", packageName: "pi-claude-marketplace" },
	{ id: "web", packageName: "pi-web-access" },
] as const satisfies readonly { id: keyof BundledExtensionOptions; packageName: string }[];

function bundledExtensionPaths(options: BundledExtensionOptions): string[] {
	const paths: string[] = [];
	for (const extension of BUNDLED_EXTENSIONS) {
		if (options[extension.id] === false) continue;
		const path = resolveExtensionPath(extension.packageName);
		if (path !== undefined) paths.push(path);
	}
	paths.push(HOUSE_RULES_EXTENSION_PATH);
	return paths;
}

/** A host for all AgentSession objects belonging to one project directory. */
export class HostRuntimeImpl implements HostRuntime {
	#cwd: string;
	#agentDir: string;
	#sessionDir: string;
	#shutdownGraceMs: number | undefined;
	#memoryExpected: boolean;
	#makeServices: HostedSessionOptions["makeServices"];
	#builtInToolNames: readonly string[];
	#readOnlyToolNames: readonly string[];
	#approvalTargets: Map<string, ApprovalTarget>;
	#mcpStatusListeners: Map<string, (status: McpStatus) => void>;
	#sessions = new Map<SessionKey, AgentHostSession>();
	#eventSequences = new Map<SessionKey, number>();
	#pushListeners = new Set<(push: Push) => void>();
	#shuttingDown = false;
	#trustProject: (trusted: boolean) => void;
	#restoreSubagentExtensions: (() => void) | undefined;
	#closeNavigation: (() => Promise<void>) | undefined;

	constructor(options: RuntimeConstructionOptions) {
		this.#cwd = options.cwd;
		this.#agentDir = options.agentDir;
		this.#sessionDir = options.sessionDir;
		this.#shutdownGraceMs = options.shutdownGraceMs;
		this.#memoryExpected = options.memoryExpected ?? false;
		this.#makeServices = options.makeServices;
		this.#builtInToolNames = options.builtInToolNames;
		this.#readOnlyToolNames = options.readOnlyToolNames;
		this.#approvalTargets = options.approvalTargets;
		this.#mcpStatusListeners = options.mcpStatusListeners;
		this.#trustProject = options.trustProject;
		this.#restoreSubagentExtensions = options.restoreSubagentExtensions;
		this.#closeNavigation = options.closeNavigation;
	}

	hello(): HostHello {
		return {
			protocolVersion: HOST_PROTOCOL_VERSION,
			capabilities: ["workflow-recovery"],
			pid: process.pid,
			cwd: this.#cwd,
			sessions: [...this.#sessions.keys()],
		};
	}

	sessions(): Array<{ sessionKey: string; sessionPath?: string; streaming: boolean }> {
		return [...this.#sessions.values()].map((session) => ({
			sessionKey: session.sessionKey,
			...(session.sessionPath ? { sessionPath: session.sessionPath } : {}),
			streaming: session.streaming,
		}));
	}

	async handle(command: SessionCommand): Promise<ResponseData> {
		if (this.#shuttingDown) throw new HostSessionError("internal", "host is shutting down");
		if (command.type === "session.open") return this.#open(command);

		const session = this.#sessions.get(command.sessionKey);
		if (!session)
			throw new HostSessionError("unknown_session", `unknown session key: ${command.sessionKey}`);
		if (command.type === "session.close") {
			const result = await session.handle(command);
			this.#sessions.delete(command.sessionKey);
			this.#eventSequences.delete(command.sessionKey);
			return result;
		}
		if (command.type === "session.reloadTools" && command.projectTrusted !== undefined)
			this.#trustProject(command.projectTrusted);
		return session.handle(command);
	}

	resolveToolCall(
		sessionKey: string,
		callId: string,
		output: string,
		isError = false,
		details?: unknown,
		images?: ImagePart[],
		terminate?: boolean,
		handoff?: boolean,
	): void {
		this.#sessions
			.get(sessionKey)
			?.resolveToolCall(callId, output, isError, details, images, terminate, handoff);
	}

	updateToolCall(sessionKey: string, callId: string, output: string): void {
		this.#sessions.get(sessionKey)?.updateToolCall(callId, output);
	}

	resolveApproval(sessionKey: string, requestId: string, allow: boolean, reason?: string): void {
		this.#sessions.get(sessionKey)?.resolveApproval(requestId, allow, reason);
	}

	cancelHandoffs(): void {
		for (const session of this.#sessions.values()) session.cancelHandoff();
	}

	onPush(listener: (push: Push) => void): () => void {
		this.#pushListeners.add(listener);
		return () => this.#pushListeners.delete(listener);
	}

	async shutdown(): Promise<void> {
		if (this.#shuttingDown) return;
		this.#shuttingDown = true;
		const sessions = [...this.#sessions.values()];
		try {
			await Promise.all(sessions.map((session) => session.close()));
		} finally {
			this.#sessions.clear();
			await this.#closeNavigation?.();
			this.#eventSequences.clear();
			this.#approvalTargets.clear();
			this.#mcpStatusListeners.clear();
			this.#restoreSubagentExtensions?.();
			this.#restoreSubagentExtensions = undefined;
			setProjectTrusted(undefined);
		}
	}

	async #open(command: Extract<SessionCommand, { type: "session.open" }>): Promise<ResponseData> {
		if (!command.sessionKey)
			throw new HostSessionError("bad_request", "session key must not be empty");
		if (this.#sessions.has(command.sessionKey)) {
			throw new HostSessionError("session_exists", `session ${command.sessionKey} is already open`);
		}
		this.#trustProject(command.projectTrusted === true);
		const sessionOptions: HostedSessionOptions = {
			sessionKey: command.sessionKey,
			cwd: this.#cwd,
			sessionDir: this.#sessionDir,
			makeServices: this.#makeServices,
			builtInToolNames: this.#builtInToolNames,
			readOnlyToolNames: this.#readOnlyToolNames,
			sinkEvent: (event) => this.#emitEvent(command.sessionKey, event),
			sinkPush: (push) => this.#emitPush(push),
			registerApproval: (sessionId, target) => this.#approvalTargets.set(sessionId, target),
			unregisterApproval: (sessionId) => this.#approvalTargets.delete(sessionId),
			registerMcpStatus: (sessionId, listen) => this.#mcpStatusListeners.set(sessionId, listen),
			unregisterMcpStatus: (sessionId) => this.#mcpStatusListeners.delete(sessionId),
			memoryExpected: this.#memoryExpected,
			memoryDatabasePath: memoryDatabasePath(this.#agentDir, command.experience ?? "code"),
			...(this.#shutdownGraceMs === undefined ? {} : { shutdownGraceMs: this.#shutdownGraceMs }),
		};
		const session = new AgentHostSession(sessionOptions);
		try {
			const result = await session.open(command);
			this.#sessions.set(command.sessionKey, session);
			return { kind: "opened", sessionKey: command.sessionKey, ...result };
		} catch (error) {
			await session.close();
			if (error instanceof HostSessionError) throw error;
			throw new HostSessionError("internal", errorText(error));
		}
	}

	#emitEvent(
		sessionKey: SessionKey,
		event: Parameters<HostedSessionOptions["sinkEvent"]>[0],
	): void {
		const seq = this.#eventSequences.get(sessionKey) ?? 0;
		this.#eventSequences.set(sessionKey, seq + 1);
		this.#emitPush({ type: "event", sessionKey, seq, event });
	}

	#emitPush(push: Push): void {
		for (const listener of this.#pushListeners) {
			try {
				listener(push);
			} catch {
				// One disconnected transport listener must not take down the host.
			}
		}
	}
}

export async function createHostRuntime(options: HostRuntimeOptions): Promise<HostRuntime> {
	if (!options.agentDir) throw new HostSessionError("bad_request", "agentDir is required");
	const cwd = resolve(options.cwd);
	const navigation = new CodeNavigation(cwd, { trusted: projectTrusted });
	const agentDir = resolve(options.agentDir);
	const sessionsRoot = resolve(options.sessionsRoot ?? join(agentDir, "sessions"));
	const sessionDir = resolve(options.sessionDir ?? sessionDirFor(cwd, sessionsRoot));
	const modelRuntime =
		options.modelRuntime ??
		(await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		}));
	const settingsManager =
		options.settingsManager ?? SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	setProjectTrusted(false);
	const approvalTargets = new Map<string, ApprovalTarget>();
	const mcpStatusListeners = new Map<string, (status: McpStatus) => void>();
	const resourceLoaderOptions = options.resourceLoaderOptions;
	const extensionFactories = [
		createApprovalExtension((sessionManager) => approvalTargets.get(sessionManager.getSessionId())),
		createMcpStatusExtension((sessionId) => mcpStatusListeners.get(sessionId)),
		createReloadExtension(),
		trustCommandExtension(),
		// Save delivered images before compaction inserts synthetic archive frames.
		attachedImagesExtension(),
		compactionExtension(settingsManager),
		navigationExtension(navigation),
		...(resourceLoaderOptions?.extensionFactories ?? []),
	];
	const memoryEnabled = memoryOn() && options.extensions?.memory !== false;
	if (options.extensions?.web !== false || memoryEnabled)
		process.env.PI_CODING_AGENT_DIR = agentDir;
	if (options.extensions?.web !== false) {
		await writeWebAccessConfig(agentDir);
		providePageReader();
	}
	const bundledOptions: BundledExtensionOptions = {
		...(options.extensions ?? {}),
		memory: memoryEnabled,
	};
	const bundled = bundledExtensionPaths(bundledOptions);
	const restoreSubagentExtensions =
		bundledOptions.subagents === false
			? undefined
			: configureSubagentExtensions([
					MCP_CONFIG_EXTENSION_PATH,
					HOUSE_RULES_EXTENSION_PATH,
					memoryEnabled ? MEMORY_EXTENSION_PATH : undefined,
				]);
	/*
	 * One of these per session, not one per host.
	 *
	 * A `services` owns a `resourceLoader`, and its extension result holds a single
	 * runtime that every extension's `pi` API goes through. Sharing one across the
	 * sessions of a project broke them two ways. `ExtensionRunner.bindCore` writes
	 * its action delegates on construction with no later rebind, so the session that
	 * opened first was permanently routed to the one that opened last. And
	 * `AgentSession.dispose` calls `invalidate` on it, so closing any session left
	 * every other session's extensions throwing "this extension ctx is stale":
	 * delegation stopped working and so did MCP.
	 *
	 * Base Pi's own CLI never shares one either. `switchSession` tears the session
	 * down and builds services again.
	 *
	 * The model runtime and the settings manager are still shared, because they are
	 * expensive, hold credentials, and have no per-session state. What repeats is
	 * the resource load, measured at about 7 ms and 1 MB once the extension modules
	 * are in the process: the loader caches modules, so only instances are new.
	 */
	const additionalSkillPaths = [
		...(resourceLoaderOptions?.additionalSkillPaths ?? []),
		MICA_SKILLS_PATH,
	];
	const makeServices = (
		report: (work: BackgroundWork) => void,
		inline: { subagentTools: InlineExtension; mcpTaskActivity: InlineExtension },
		experience: SessionExperience = "code",
		pc?: PcContext,
		project?: ProjectContext,
	): Promise<AgentSessionServices> => {
		const eventBus = resourceLoaderOptions?.eventBus ?? createEventBus();
		const sharedExtensions = [
			...(memoryEnabled
				? [
						createMemoryExtension({
							agentDir,
							experience,
							...(project ? { projectDatabasePath: projectPaths(project.dir).memory } : {}),
						}),
					]
				: []),
			...(project ? [projectPromptExtension(project, pc)] : []),
		];
		// Path factories run before inline factories, and the adapter resolves at factory time.
		installMcpConfigBridge(eventBus, { configCwd: cwd, agentDir, experience });
		if (experience === "chat") {
			// Chat loads only its own skills. The folder must exist or Pi reports the path as an error.
			const chatSkillsPath = join(cwd, ".pi", "skills");
			mkdirSync(chatSkillsPath, { recursive: true });
			return createAgentSessionServices({
				cwd,
				agentDir,
				settingsManager,
				modelRuntime,
				resourceLoaderOptions: {
					...resourceLoaderOptions,
					eventBus,
					noExtensions: true,
					noContextFiles: true,
					noSkills: true,
					noPromptTemplates: true,
					systemPrompt: CHAT_SYSTEM_PROMPT,
					appendSystemPrompt: [],
					additionalSkillPaths: [chatSkillsPath],
					additionalPromptTemplatePaths: [],
					additionalExtensionPaths: [
						...(resourceLoaderOptions?.additionalExtensionPaths ?? []),
						...BUNDLED_EXTENSIONS.filter(
							(extension) =>
								(extension.id === "web" || extension.id === "mcp") &&
								bundledOptions[extension.id] !== false,
						).flatMap((extension) => {
							const path = resolveExtensionPath(extension.packageName);
							return path ? [path] : [];
						}),
					],
					extensionFactories: [
						createApprovalExtension((manager) => approvalTargets.get(manager.getSessionId())),
						createMcpStatusExtension((id) => mcpStatusListeners.get(id)),
						inline.mcpTaskActivity,
						createReloadExtension(),
						attachedImagesExtension(),
						compactionExtension(settingsManager),
						personalMemoryStartupExtension(agentDir, memoryEnabled),
						...sharedExtensions,
						...(resourceLoaderOptions?.extensionFactories ?? []),
					],
				},
			});
		}
		return createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntime,
			resourceLoaderOptions: {
				...resourceLoaderOptions,
				eventBus,
				// The host's working directory is a scratch folder, and its context files describe another machine.
				...(pc ? { noContextFiles: true } : {}),
				additionalSkillPaths,
				appendSystemPrompt: [
					...(resourceLoaderOptions?.appendSystemPrompt ?? []),
					...HOUSE_RULES,
					...(pc ? [pcSystemPrompt(pc)] : []),
					...(memoryEnabled
						? [
								"Use search_memory when a request may depend on durable context from earlier sessions. It searches only explicitly saved memories.",
								"Save verified durable reusable facts autonomously with commit_memory, without asking for confirmation. Never save secrets, private keys, guesses, transient task details, raw outputs, or timestamps. Successful saves produce a user notification.",
							]
						: []),
				],
				...(bundled.length > 0
					? {
							additionalExtensionPaths: [
								...(resourceLoaderOptions?.additionalExtensionPaths ?? []),
								...bundled,
							],
						}
					: {}),
				extensionFactories: [
					...extensionFactories,
					...sharedExtensions,
					inline.subagentTools,
					inline.mcpTaskActivity,
					{
						name: "mica-subagent-skills",
						hidden: true,
						factory: (pi) => {
							const unsubscribe = pi.events.on("mica:subagent-skills", (value) => {
								(value as { register(paths: string[]): void }).register(additionalSkillPaths);
							});
							pi.on("session_shutdown", () => unsubscribe());
						},
					},
					backgroundWorkExtension(report),
					subagentWatchdogExtension(),
				],
			},
		});
	};
	const builtInToolNames = builtInToolNamesFor(cwd);
	const readOnlyToolNames = [...readOnlyToolNamesFor(cwd), "lsp"];
	return new HostRuntimeImpl({
		cwd,
		agentDir,
		sessionDir,
		makeServices,
		builtInToolNames,
		readOnlyToolNames,
		approvalTargets,
		mcpStatusListeners,
		trustProject: (trusted) => {
			setProjectTrusted(trusted);
			settingsManager.setProjectTrusted(trusted);
		},
		closeNavigation: () => navigation.close(),
		memoryExpected: memoryEnabled,
		...(options.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: options.shutdownGraceMs }),
		...(restoreSubagentExtensions === undefined ? {} : { restoreSubagentExtensions }),
	});
}
