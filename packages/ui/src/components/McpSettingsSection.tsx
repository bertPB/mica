/**
 * MCP configuration is shared; connection status comes from the selected session.
 */
import type {
	ClientCommand,
	ConfiguredMcpServer,
	McpConfigContext,
	McpInventoryResult,
	McpListenState,
	McpLogEntry,
	McpServerStatus,
	McpStatus,
	SessionExperience,
	SettingScope,
} from "@mica/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CommandError, type MicaClient } from "../lib/client.ts";
import {
	AddInlineGlyph,
	CaretDownGlyph,
	CaretRightGlyph,
	DeleteGlyph,
	RefreshGlyph,
	SearchGlyph,
} from "./icons.tsx";
import { McpAddServerForm } from "./McpAddServerForm.tsx";
import { McpImportDialog } from "./McpImportDialog.tsx";
import { SettingsSectionHead } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const DISCARD = { title: "Discard unsaved MCP edits?", action: "Discard" };

/** How each state should read to someone deciding whether to act on it. */
const STATUS_LABEL: Record<McpServerStatus["status"], string> = {
	connected: "Connected",
	cached: "Cached",
	failed: "Failed",
	"needs-auth": "Needs sign-in",
	"not-connected": "Not connected",
	disabled: "Disabled",
};

/** What the state means, said once the row is open. */
const STATUS_MEANING: Record<McpServerStatus["status"], string> = {
	connected: "Connected and serving tools.",
	cached: "Tools are known from an earlier run. It connects again when one is used.",
	failed: "The last attempt to connect failed. It will not retry for a minute unless asked.",
	"needs-auth": "Waiting for a sign-in. Run /mcp-auth with this server's name.",
	"not-connected": "Not started yet. Lazy servers connect the first time a tool is used.",
	disabled: "Turned off in the MCP config.",
};

const LISTEN_LABEL: Record<McpListenState, string> = {
	active: "listening for tool changes",
	dropped: "listening dropped, tool list may be stale",
	"re-establishing": "re-establishing the listener",
	legacy: "legacy change notifications",
	"not-listening": "not listening for tool changes",
	disconnected: "disconnected",
};

/**
 * Which states are worth drawing attention to.
 *
 * `cached` is deliberately quiet: the tools are known and usable, the connection
 * simply is not up, and colouring it as trouble would cry wolf.
 */
const STATUS_TONE: Record<McpServerStatus["status"], "good" | "warn" | "bad" | "muted"> = {
	connected: "good",
	cached: "muted",
	failed: "bad",
	"needs-auth": "warn",
	"not-connected": "muted",
	disabled: "muted",
};

function count(value: number, noun: string): string {
	return `${value} ${value === 1 ? noun : `${noun}s`}`;
}

/** Said in whole minutes once it is past a minute, because seconds stop mattering. */
function failedAgo(seconds: number): string {
	if (seconds < 60) return `Failed ${Math.round(seconds)}s ago`;
	const minutes = Math.round(seconds / 60);
	return `Failed ${minutes}m ago`;
}

/** The one line under a server's name: why it is in trouble, or else what it serves. */
function serverLine(server: McpServerStatus): string | undefined {
	if (server.failedAgoSeconds !== undefined) return failedAgo(server.failedAgoSeconds);
	if (server.catalogStale) return "Tool list may be out of date";
	return server.toolCount > 0 ? count(server.toolCount, "tool") : undefined;
}

function mentions(message: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`).test(message);
}

/**
 * The lines about this server, plus the ones about no server in particular
 * ("MCP initialization failed"), which explain every row at once.
 */
export function logFor(log: readonly McpLogEntry[], name: string, all: readonly string[]) {
	return log.filter(
		(entry) =>
			mentions(entry.message, name) || !all.some((other) => mentions(entry.message, other)),
	);
}

const time = (at: number) =>
	new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

type Props = {
	status: McpStatus | undefined;
	configured?: readonly ConfiguredMcpServer[];
	log?: readonly McpLogEntry[];
	/** The session is mid-turn, and the host takes no command until it ends. */
	running?: boolean;
	onReconnect?: (name: string) => Promise<void>;
	client?: MicaClient | null;
	cwd?: string;
	experience?: SessionExperience;
	scope?: SettingScope;
	sessionId?: string | null;
	onDirtyChange?: (dirty: boolean) => void;
};

export function McpSettingsSection({
	status,
	configured = [],
	log = [],
	running = false,
	onReconnect,
	client,
	cwd,
	experience,
	scope = "project",
	sessionId,
	onDirtyChange,
}: Props) {
	const [open, setOpen] = useState<string | null>(null);
	const [reconnecting, setReconnecting] = useState<string | null>(null);
	const [error, setError] = useState<{ name: string; message: string } | null>(null);
	const [inventory, setInventory] = useState<McpInventoryResult>();
	const [loadingError, setLoadingError] = useState("");
	const [query, setQuery] = useState("");
	const [setup, setSetup] = useState<"add" | "import" | null>(null);
	const generation = useRef(0);
	const [ask, confirmation] = useConfirm();
	const context = useMemo<McpConfigContext>(
		() => (experience === "chat" ? { experience } : { cwd }),
		[cwd, experience],
	);
	const contextKey = experience === "chat" ? "chat" : `${cwd}-${sessionId}`;
	const dirtyServers = useRef(new Set<string>());
	const trackDirty = useCallback(
		(name: string, dirty: boolean) => {
			if (dirty) dirtyServers.current.add(name);
			else dirtyServers.current.delete(name);
			onDirtyChange?.(dirtyServers.current.size > 0);
		},
		[onDirtyChange],
	);
	useEffect(() => {
		const current = ++generation.current;
		setInventory(undefined);
		setLoadingError("");
		if (client && (context.cwd || context.experience === "chat"))
			void client
				.send<McpInventoryResult>({ command: "getMcpInventory", ...context })
				.then((value) => {
					if (generation.current === current) setInventory(value);
				})
				.catch((cause) => {
					if (generation.current === current) setLoadingError(String(cause));
				});
		return () => {
			generation.current++;
		};
	}, [client, context]);
	if (client && (context.cwd || context.experience === "chat"))
		return (
			<div className="mcp-settings">
				{confirmation}
				<SettingsSectionHead
					title="MCP servers"
					actions={
						setup === "add" ? undefined : (
							<>
								<Button
									size="sm"
									variant="dismiss"
									aria-pressed={setup === "import"}
									disabled={!inventory}
									onClick={() => setSetup("import")}
								>
									Import servers
								</Button>
								<Tooltip content="Refresh inventory" delay={200}>
									<Button
										size="icon"
										variant="dismiss"
										aria-label="Refresh inventory"
										onClick={() => {
											const current = generation.current;
											void client
												.send<McpInventoryResult>({ command: "getMcpInventory", ...context })
												.then((value) => {
													if (generation.current === current) {
														setInventory(value);
														setLoadingError("");
													}
												})
												.catch((cause) => {
													if (generation.current === current) setLoadingError(String(cause));
												});
										}}
									>
										<RefreshGlyph />
									</Button>
								</Tooltip>
								<Button
									size="sm"
									disabled={!inventory || setup === "import"}
									onClick={() => setSetup("add")}
								>
									<AddInlineGlyph />
									Add server
								</Button>
							</>
						)
					}
				/>
				{setup === "add" ? null : (
					<label className="field mcp-settings__search">
						<SearchGlyph />
						<input
							aria-label="Search MCP servers"
							placeholder="Search servers and sources"
							value={query}
							onChange={async (event) => {
								const next = event.target.value;
								if (!dirtyServers.current.size || (await ask(DISCARD))) setQuery(next);
							}}
						/>
					</label>
				)}
				{loadingError ? <p className="settings-dialog__error">{loadingError}</p> : null}
				{!inventory ? (
					<LoadingLine />
				) : (
					<>
						{setup === "add" ? (
							<McpAddServerForm
								key={`${contextKey}-${scope}`}
								client={client}
								context={context}
								scope={scope}
								onAdded={(value) => {
									setInventory(value);
									setQuery("");
									setSetup(null);
								}}
								onClose={() => setSetup(null)}
							/>
						) : null}
						{inventory.problems.length ? (
							<div className="mcp-settings__problems">
								<h3>Problems</h3>
								<ul>
									{inventory.problems.map((problem) => (
										<li key={`${problem.path}-${problem.message}`}>
											<code className="mcp-settings__path">{problem.path}</code>
											<span className="settings-dialog__error">{problem.message}</span>
										</li>
									))}
								</ul>
							</div>
						) : null}
						{sessionId && status?.configRevision !== inventory.revision ? (
							<p className="settings-notice">
								<span>Changes not yet loaded in this conversation.</span>
								<Button
									size="xs"
									disabled={running}
									onClick={() => {
										const current = generation.current;
										void client
											.send({ command: "applyMcpConfig", ...context, sessionId })
											.catch((cause) => {
												if (current === generation.current) setLoadingError(String(cause));
											});
									}}
								>
									Reload conversation tools
								</Button>
								{running ? <span>Available when the current turn ends.</span> : null}
							</p>
						) : null}
						{setup === "import" ? (
							<McpImportDialog
								key={contextKey}
								client={client}
								context={context}
								scope={scope}
								inventory={inventory}
								onImported={setInventory}
								onClose={() => setSetup(null)}
							/>
						) : null}
						<ul className="mcp-settings__list">
							{[
								...inventory.entries,
								...(status?.servers ?? [])
									.filter(
										(server) => !inventory.entries.some((entry) => entry.name === server.name),
									)
									.map((server) => ({ name: server.name, status: "ok" as const, occurrences: [] })),
							]
								.filter((entry) =>
									`${entry.name} ${entry.status} ${entry.occurrences.map((value) => `${value.path} ${value.scope}`).join(" ")}`
										.toLowerCase()
										.includes(query.toLowerCase()),
								)
								.map((entry) => (
									<ManagedServer
										key={`${contextKey}-${entry.name}`}
										entry={entry}
										inventory={inventory}
										client={client}
										context={context}
										scope={scope}
										runtime={status?.servers.find((server) => server.name === entry.name)}
										running={running}
										onInventory={setInventory}
										onReconnect={onReconnect}
										log={log}
										onDirtyChange={trackDirty}
									/>
								))}
						</ul>
						{!setup && !inventory.entries.length && !status?.servers.length ? (
							<p className="settings-dialog__empty">No MCP servers configured.</p>
						) : null}
					</>
				)}
			</div>
		);

	if (!status && configured.length > 0) {
		return (
			<div className="mcp-settings">
				<SettingsSectionHead
					title="MCP servers"
					description="Status shown once a conversation starts."
				/>
				<ul className="mcp-settings__list">
					{configured.map((server) => (
						<li className="mcp-settings__server" key={server.name}>
							<div className="settings-item">
								<span className="settings-item__main">
									<span className="settings-item__title">{server.name}</span>
									{server.command || server.url ? (
										<span className="settings-item__sub settings-item__sub--machine">
											{server.command ?? server.url}
										</span>
									) : null}
								</span>
								<span className="settings-item__side">
									<span className="settings-badge">{server.source}</span>
								</span>
							</div>
						</li>
					))}
				</ul>
			</div>
		);
	}
	if (!status || status.servers.length === 0) {
		return (
			<>
				<SettingsSectionHead title="MCP servers" />
				<p className="settings-dialog__empty">
					{status
						? "No MCP servers are configured for this conversation."
						: "Open a conversation to see the MCP servers it can reach."}
				</p>
			</>
		);
	}

	const names = status.servers.map((server) => server.name);
	const reconnect = async (name: string) => {
		if (!onReconnect) return;
		setReconnecting(name);
		setError(null);
		try {
			await onReconnect(name);
		} catch (cause) {
			setError({ name, message: cause instanceof Error ? cause.message : String(cause) });
		} finally {
			setReconnecting(null);
		}
	};

	return (
		<div className="mcp-settings">
			<SettingsSectionHead title="MCP servers" />
			<ul className="mcp-settings__list">
				{status.servers.map((server) => {
					const expanded = open === server.name;
					const lines = expanded ? logFor(log, server.name, names) : [];
					return (
						<li className="mcp-settings__server" key={server.name}>
							<button
								type="button"
								className="settings-item settings-item--button"
								aria-expanded={expanded}
								onClick={() => setOpen(expanded ? null : server.name)}
							>
								<span className="settings-item__main">
									<span className="settings-item__title">{server.name}</span>
									{serverLine(server) ? (
										<span className="settings-item__sub">{serverLine(server)}</span>
									) : null}
								</span>
								<span className="settings-item__side">
									<span className="settings-badge" data-tone={STATUS_TONE[server.status]}>
										{STATUS_LABEL[server.status]}
									</span>
									{expanded ? <CaretDownGlyph size={14} /> : <CaretRightGlyph size={14} />}
								</span>
							</button>
							{expanded ? (
								<div className="settings-well">
									<p className="mcp-settings__meaning">
										{STATUS_MEANING[server.status]}
										{server.status === "connected"
											? ` Currently ${LISTEN_LABEL[server.listenState]}.`
											: ""}
									</p>
									{lines.length > 0 ? (
										<ol className="mcp-settings__log">
											{lines.map((entry) => (
												<li
													key={`${entry.at}-${entry.message}`}
													className={`mcp-settings__log-line mcp-settings__log-line--${entry.level}`}
												>
													<time>{time(entry.at)}</time>
													<span>{entry.message}</span>
												</li>
											))}
										</ol>
									) : (
										<p className="mcp-settings__log-empty">
											Nothing logged for this server in this conversation.
										</p>
									)}
									{error?.name === server.name ? (
										<p className="settings-dialog__error">{error.message}</p>
									) : null}
									{server.disabled || !onReconnect ? null : (
										<div className="mcp-settings__actions">
											<Button
												size="sm"
												disabled={running || reconnecting !== null}
												onClick={() => void reconnect(server.name)}
											>
												{reconnecting === server.name ? "Reconnecting…" : "Reconnect"}
											</Button>
											{running ? (
												<span className="mcp-settings__hint">
													Available when the current turn ends.
												</span>
											) : null}
										</div>
									)}
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function redacted(value: unknown): string {
	return JSON.stringify(
		value,
		(_key, item) => (item && typeof item === "object" && item.present === true ? "set" : item),
		2,
	);
}

function ManagedServer({
	entry,
	inventory,
	client,
	context,
	scope,
	runtime,
	running,
	onInventory,
	onReconnect,
	log,
	onDirtyChange,
}: {
	entry: McpInventoryResult["entries"][number];
	inventory: McpInventoryResult;
	client: MicaClient;
	context: McpConfigContext;
	scope: SettingScope;
	runtime?: McpServerStatus;
	running: boolean;
	onInventory: (value: McpInventoryResult) => void;
	onReconnect?: (name: string) => Promise<void>;
	log: readonly McpLogEntry[];
	onDirtyChange: (name: string, dirty: boolean) => void;
}) {
	const [open, setOpen] = useState(false);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState<Record<string, string>>({});
	const [advanced, setAdvanced] = useState("{}");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [checkId, setCheckId] = useState<string>();
	const [check, setCheck] = useState<{ status: string; diagnostics: { message: string }[] }>();
	const [auth, setAuth] = useState<{
		flowId: string;
		authorizationUrl?: string;
		instructions?: string;
		status: string;
	}>();
	const latestRevision = useRef(inventory.revision);
	latestRevision.current = inventory.revision;
	const [callback, setCallback] = useState("");
	const alive = useRef(true);
	const request = useRef(0);
	const resources = useRef<{ checkId?: string; flowId?: string }>({});
	const [ask, confirmation] = useConfirm();
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			request.current++;
			if (resources.current.checkId)
				void client
					.send({ command: "cancelMcpCheck", checkId: resources.current.checkId })
					.catch(() => undefined);
			if (resources.current.flowId)
				void client
					.send({ command: "cancelMcpAuth", flowId: resources.current.flowId })
					.catch(() => undefined);
		};
	}, [client]);
	async function run(
		command: ClientCommand,
		kind: "inventory" | "save" | "check" | "auth" | "other" = "other",
	) {
		if (kind === "inventory" && dirty && !(await ask(DISCARD))) return;
		const id = ++request.current;
		const revision = inventory.revision;
		setBusy(true);
		setError("");
		try {
			const result = await client.send(command);
			if (!alive.current || id !== request.current || revision !== latestRevision.current) {
				if (kind === "auth") {
					const value = result as NonNullable<typeof auth>;
					if (value.status === "pending")
						void client
							.send({ command: "cancelMcpAuth", flowId: value.flowId })
							.catch(() => undefined);
				}
				return;
			}
			if (kind === "inventory" || kind === "save") {
				onInventory(result as McpInventoryResult);
				if (kind === "save" || dirty) {
					setEditing(false);
					setDraft({});
					setAdvanced("{}");
				}
			}
			if (kind === "check") {
				setCheck(result as NonNullable<typeof check>);
				setCheckId(undefined);
				resources.current.checkId = undefined;
			}
			if (kind === "auth") {
				const value = result as NonNullable<typeof auth>;
				setCallback("");
				setAuth(value);
				resources.current.flowId = value.status === "pending" ? value.flowId : undefined;
			}
		} catch (cause) {
			if (
				command.command === "submitMcpAuth" &&
				cause instanceof CommandError &&
				cause.protocolError.code !== "invalid_request" &&
				alive.current &&
				id === request.current
			) {
				setAuth(undefined);
				setCallback("");
				resources.current.flowId = undefined;
			}
			if (alive.current && id === request.current)
				setError(cause instanceof CommandError ? cause.message : String(cause));
		} finally {
			if (alive.current && id === request.current) setBusy(false);
		}
	}
	const mutation = { ...context, scope, name: entry.name, expectedRevision: inventory.revision };
	const target = { ...context, name: entry.name, revision: inventory.revision };
	const dirty = Object.keys(draft).length > 0 || advanced !== "{}";
	const chat = context.experience === "chat";
	const chatTools = inventory.chatMcpTools?.[entry.name] ?? [];
	const chatEnabled = chatTools.length > 0;
	useEffect(() => {
		onDirtyChange(entry.name, dirty);
		return () => onDirtyChange(entry.name, false);
	}, [entry.name, dirty, onDirtyChange]);
	const fields = ["command", "args", "url", "cwd", "bearerToken", "clientSecret", "env", "headers"];
	const winner = entry.occurrences.find((value) => value.winner) ?? entry.occurrences[0];
	const override = entry.occurrences.filter((value) => value.layer === "managed-override");
	const scopedOverride = override.find((value) => value.scope === scope)?.raw as
		| Record<string, unknown>
		| undefined;
	const remote = typeof entry.effective?.url === "string" && !entry.effective.command;
	async function save() {
		try {
			const patch = JSON.parse(advanced);
			if (!patch || Array.isArray(patch) || typeof patch !== "object")
				throw new Error("Advanced JSON must be an object");
			for (const [key, value] of Object.entries(draft)) {
				const parsed =
					value === "$remove"
						? null
						: value === "$inherit"
							? { $inherit: true }
							: key === "args"
								? value.split("\n").filter(Boolean)
								: ["env", "headers"].includes(key)
									? JSON.parse(value)
									: value;
				if (key === "clientSecret") patch.oauth = { ...patch.oauth, clientSecret: parsed };
				else patch[key] = parsed;
			}
			await run({ command: "saveMcpOverride", ...mutation, patch }, "save");
		} catch (cause) {
			setError(String(cause));
		}
	}
	return (
		<li className="mcp-settings__server">
			{confirmation}
			<button
				type="button"
				className="settings-item settings-item--button"
				aria-expanded={open}
				onClick={async () => {
					if (open && dirty && !(await ask(DISCARD))) return;
					setOpen(!open);
					setEditing(false);
					setDraft({});
					setAdvanced("{}");
				}}
			>
				<span className="settings-item__main">
					<span className="settings-item__title">{entry.name}</span>
					<span
						className={
							winner ? "settings-item__sub settings-item__sub--machine" : "settings-item__sub"
						}
					>
						{winner ? winner.path : "Conversation only"}
					</span>
					{entry.status === "invalid" ? (
						<span className="settings-item__sub">
							Edit configuration to supply a valid command, URL or socket.
						</span>
					) : null}
					{check?.status === "failed" ? (
						<span className="settings-item__sub">The directory check failed.</span>
					) : null}
				</span>
				<span className="settings-item__side">
					{chat ? (
						<span className="settings-badge">
							{chatEnabled ? "Enabled for Chat" : "Not enabled for Chat"}
						</span>
					) : null}
					<span
						className="settings-badge"
						data-tone={entry.status === "invalid" ? "bad" : undefined}
					>
						{entry.status === "ok"
							? "Configured"
							: entry.status === "invalid"
								? "Invalid configuration"
								: "Disabled"}
					</span>
					{open ? <CaretDownGlyph size={14} /> : <CaretRightGlyph size={14} />}
				</span>
			</button>
			{open ? (
				<div className="settings-well">
					<dl className="settings-facts">
						<dt>Configuration</dt>
						<dd
							className={`mcp-settings__status mcp-settings__status--${entry.status === "invalid" ? "bad" : "muted"}`}
						>
							{entry.status === "ok"
								? "Configured"
								: entry.status === "invalid"
									? "Invalid configuration"
									: "Disabled"}
						</dd>
						{chat ? (
							<>
								<dt>Chat access</dt>
								<dd>
									{chatEnabled
										? chatTools.includes("*")
											? "Enabled for all Chat conversations"
											: `Selected tools: ${chatTools.join(", ")}`
										: "Not enabled for Chat"}
								</dd>
							</>
						) : null}
						<dt>Selected conversation</dt>
						<dd
							className={`mcp-settings__status mcp-settings__status--${runtime ? STATUS_TONE[runtime.status] : "muted"}`}
						>
							{runtime ? STATUS_LABEL[runtime.status] : "Not loaded"}
						</dd>
						{runtime && serverLine(runtime) ? (
							<>
								<dt>Tools</dt>
								<dd>{serverLine(runtime)}</dd>
							</>
						) : null}
						<dt>Directory check</dt>
						<dd
							className={`mcp-settings__status mcp-settings__status--${check?.status === "failed" ? "bad" : "muted"}`}
						>
							{check?.status ?? "Not checked"}
						</dd>
					</dl>
					{check?.diagnostics.map((value) => (
						<p key={value.message}>{value.message}</p>
					))}
					{chat ? (
						<div className="mcp-settings__actions">
							<Button
								size="sm"
								disabled={busy}
								onClick={() =>
									void run(
										{
											command: "setChatMcpTools",
											name: entry.name,
											tools: chatEnabled ? [] : ["*"],
											expectedRevision: inventory.revision,
										},
										"inventory",
									)
								}
							>
								{chatEnabled ? "Disable for Chat" : "Enable for Chat"}
							</Button>
							<span className="mcp-settings__hint">
								Shared across all Chat conversations. Server tool restrictions still apply.
							</span>
						</div>
					) : null}
					{entry.occurrences.length ? <h3 className="mcp-settings__subheading">Sources</h3> : null}
					{entry.occurrences.map((value) => (
						<div
							className="mcp-settings__source"
							key={`${value.path}-${value.layer}-${value.projectSelector ?? ""}`}
						>
							<p className="mcp-settings__source-head">
								<code className="mcp-settings__path">{value.path}</code>
								{value.winner ? <span className="mcp-settings__wins">Wins</span> : null}
							</p>
							{value.projectSelector ? (
								<code className="mcp-settings__path">{value.projectSelector}</code>
							) : null}
							<p className="mcp-settings__hint">
								{value.layer === value.scope
									? "Native configuration"
									: value.layer.startsWith("snapshot:")
										? "Imported snapshot"
										: value.layer.startsWith("pi-")
											? "Pi override"
											: value.layer.startsWith("shared-")
												? "Standard MCP"
												: value.layer.replaceAll("-", " ")}
							</p>
							<p className="mcp-settings__hint">{value.reason}</p>
							<details>
								<summary>Source configuration</summary>
								<pre>{redacted(value.raw)}</pre>
							</details>
							{value.layer === "managed-link" ? (
								<Button
									size="sm"
									className="mcp-settings__unlink"
									disabled={busy}
									onClick={() =>
										void run(
											{
												command: "unlinkMcpSource",
												...context,
												scope: value.scope,
												expectedRevision: inventory.revision,
												source: { path: value.path, projectSelector: value.projectSelector },
											},
											"inventory",
										)
									}
								>
									Unlink source
								</Button>
							) : null}
						</div>
					))}
					<details>
						<summary>Managed override</summary>
						<pre>{redacted(override.map((value) => value.raw))}</pre>
					</details>
					<details>
						<summary>Effective configuration</summary>
						<pre>{redacted(entry.effective ?? {})}</pre>
					</details>
					<dl className="settings-facts">
						<dt>Saves to</dt>
						<dd>
							<code>
								{scope === "project"
									? `${context.cwd}/.pi/settings.json`
									: (override.find((value) => value.scope === "global")?.path ??
										"Global agent settings.json")}
							</code>
						</dd>
					</dl>
					<div className="mcp-settings__actions">
						<Button
							size="sm"
							disabled={busy}
							onClick={() => {
								const id = crypto.randomUUID();
								setCheckId(id);
								resources.current.checkId = id;
								void run({ command: "checkMcpServer", ...target, checkId: id }, "check");
							}}
						>
							{check?.status === "failed" ? "Retry" : "Check connection"}
						</Button>
						<Button size="sm" disabled={busy || editing} onClick={() => setEditing(true)}>
							Edit configuration
						</Button>
						<Button
							size="sm"
							disabled={busy}
							onClick={() =>
								void run(
									{
										command: "saveMcpOverride",
										...mutation,
										patch: { disabled: entry.status !== "disabled" },
									},
									"inventory",
								)
							}
						>
							{entry.status === "disabled" ? "Enable" : "Disable"}
						</Button>
						{scopedOverride ? (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => void run({ command: "resetMcpOverride", ...mutation }, "inventory")}
							>
								Reset override
							</Button>
						) : null}
						{remote ? (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => void run({ command: "startMcpAuth", ...target }, "auth")}
							>
								Sign in
							</Button>
						) : null}
						{onReconnect ? (
							<Button
								size="sm"
								disabled={running || busy || (chat && !chatEnabled)}
								onClick={() => {
									setError("");
									void onReconnect(entry.name).catch((cause) => {
										if (alive.current) setError(String(cause));
									});
								}}
							>
								Reconnect
							</Button>
						) : null}
						{checkId ? (
							<Button
								size="sm"
								variant="dismiss"
								onClick={() => {
									void client
										.send({ command: "cancelMcpCheck", checkId })
										.catch((cause) => setError(String(cause)));
								}}
							>
								Cancel check
							</Button>
						) : null}
					</div>
					{editing ? (
						<div className="mcp-settings__editor">
							{fields.map((field) => {
								const secret = ["env", "headers", "bearerToken", "clientSecret"].includes(field);
								const effective =
									field === "clientSecret"
										? (entry.effective?.oauth as Record<string, unknown> | undefined)?.clientSecret
										: entry.effective?.[field];
								const hasValue = effective !== undefined && effective !== null;
								const update = (text: string) =>
									setDraft((previous) => {
										const next = { ...previous };
										if (text) next[field] = text;
										else delete next[field];
										return next;
									});
								const value = draft[field]?.startsWith("$") ? "" : (draft[field] ?? "");
								const placeholder = typeof effective === "string" ? effective : "";
								return (
									<div key={field}>
										{field === "bearerToken" ? (
											<>
												<h3 className="mcp-settings__subheading">Secrets</h3>
												<p className="mcp-settings__hint">
													Write-only. Blank keeps the stored value. Env and headers accept JSON
													objects.
												</p>
											</>
										) : null}
										<div className="mcp-settings__field">
											<label htmlFor={`${entry.name}-${field}`}>{field}</label>
											<div className="mcp-settings__field-control">
												{field === "args" ? (
													<span className="field field--area settings-field__machine">
														<textarea
															id={`${entry.name}-${field}`}
															aria-label={field}
															rows={2}
															placeholder={Array.isArray(effective) ? effective.join("\n") : ""}
															value={value}
															onChange={(event) => update(event.target.value)}
														/>
													</span>
												) : (
													<span className="field settings-field__machine">
														<input
															id={`${entry.name}-${field}`}
															aria-label={field}
															type={secret ? "password" : "text"}
															placeholder={secret ? "" : placeholder}
															value={value}
															onChange={(event) => update(event.target.value)}
														/>
													</span>
												)}
												{field === "args" ? (
													<span className="mcp-settings__hint">One argument per line.</span>
												) : null}
												<div className="mcp-settings__field-actions">
													{secret ? (
														<span className="mcp-settings__hint">
															{hasValue ? "Set" : "Not set"}
														</span>
													) : null}
													{hasValue ? (
														<Tooltip content="Remove" delay={200}>
															<button
																type="button"
																className="icon-btn"
																aria-label="Remove"
																onClick={() =>
																	setDraft((previous) => ({ ...previous, [field]: "$remove" }))
																}
															>
																<DeleteGlyph />
															</button>
														</Tooltip>
													) : null}
													{(
														field === "clientSecret"
															? Object.hasOwn(
																	(scopedOverride?.oauth as Record<string, unknown>) ?? {},
																	"clientSecret",
																)
															: scopedOverride && Object.hasOwn(scopedOverride, field)
													) ? (
														<button
															className="text-btn"
															type="button"
															onClick={() =>
																setDraft((previous) => ({ ...previous, [field]: "$inherit" }))
															}
														>
															Inherit
														</button>
													) : null}
													{draft[field]?.startsWith("$") ? (
														<span className="mcp-settings__hint">
															{draft[field] === "$remove" ? "Will remove" : "Will inherit"}
														</span>
													) : null}
												</div>
											</div>
										</div>
									</div>
								);
							})}
							<label className="settings-field">
								<span>Advanced JSON patch</span>
								<span className="field field--area settings-field__machine">
									<textarea
										rows={4}
										value={advanced}
										onChange={(event) => setAdvanced(event.target.value)}
									/>
								</span>
							</label>
							<div className="settings-editor__actions">
								<Button
									size="sm"
									variant="dismiss"
									onClick={async () => {
										if (dirty && !(await ask(DISCARD))) return;
										setEditing(false);
										setDraft({});
										setAdvanced("{}");
									}}
								>
									Cancel editing
								</Button>
								<Button size="sm" variant="commit" disabled={busy} onClick={() => void save()}>
									Save override
								</Button>
							</div>
						</div>
					) : null}
					{auth?.status === "pending" ? (
						<div className="mcp-settings__editor">
							{auth.authorizationUrl ? (
								<a href={auth.authorizationUrl} target="_blank" rel="noreferrer">
									Open authorization link
								</a>
							) : null}
							<p>{auth.instructions}</p>
							<label className="settings-field">
								<span>Full callback URL</span>
								<span className="field settings-field__machine">
									<input
										value={callback}
										placeholder="Paste the full address, including code and state"
										onChange={(event) => setCallback(event.target.value)}
									/>
								</span>
							</label>
							<div className="settings-editor__actions">
								<Button
									size="sm"
									variant="dismiss"
									onClick={() => {
										void run({ command: "cancelMcpAuth", flowId: auth.flowId });
										setAuth(undefined);
										resources.current.flowId = undefined;
										setCallback("");
									}}
								>
									Cancel sign in
								</Button>
								<Button
									size="sm"
									variant="commit"
									disabled={busy}
									onClick={() =>
										void run(
											{ command: "submitMcpAuth", flowId: auth.flowId, callbackUrl: callback },
											"auth",
										)
									}
								>
									Complete sign in
								</Button>
							</div>
						</div>
					) : null}
					{auth?.status === "complete" ? <p>Signed in.</p> : null}
					{logFor(
						log,
						entry.name,
						inventory.entries.map((value) => value.name),
					).map((value) => (
						<p key={`${value.at}-${value.message}`}>{value.message}</p>
					))}
					{error ? <p className="settings-dialog__error">{error}</p> : null}
				</div>
			) : null}
		</li>
	);
}
