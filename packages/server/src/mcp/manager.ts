import { statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveMcpConfig } from "@mica/agent-host/mcp-config";
import { MicaError } from "@mica/protocol";
import {
	completeAuthFromInput,
	createOAuthRuntime,
	McpServerManager,
	resolveConfigPath,
	shutdownOAuth,
	startAuth,
} from "pi-mcp-adapter/management";

const adapterAuth = { createOAuthRuntime, startAuth, completeAuthFromInput, shutdownOAuth };
type Entry = {
	owner: object;
	cwd: string;
	name: string;
	revision: string;
	abort: AbortController;
	auth: boolean;
	runtime?: ReturnType<typeof createOAuthRuntime>;
	oauthState?: string;
	timer: ReturnType<typeof setTimeout>;
	cleanup?: () => Promise<void>;
	releasing?: Promise<void>;
};
export class McpManagement {
	private entries = new Map<string, Entry>();
	private stopped = false;
	private poll?: ReturnType<typeof setInterval>;
	constructor(
		private agentDir: string,
		private timeoutMs = 20_000,
		private expiryMs = 600_000,
		private auth = adapterAuth,
	) {}
	private config(cwd: string, name: string, revision?: string) {
		const result = resolveMcpConfig({
			cwd,
			agentDir: this.agentDir,
			globalOnly: cwd === resolve(this.agentDir, ".mica", "chat"),
		});
		if (revision && revision !== result.revision)
			throw new MicaError("invalid_state", "MCP configuration changed");
		return { definition: result.config.mcpServers[name], revision: result.revision };
	}
	private reserve(
		owner: object,
		cwd: string,
		name: string,
		revision: string,
		duration: number,
		id: string = crypto.randomUUID(),
		auth = false,
	) {
		if (
			this.stopped ||
			this.entries.has(id) ||
			[...this.entries.values()].filter((e) => e.owner === owner).length >= 4 ||
			[...this.entries.values()].some((e) => e.owner === owner && e.cwd === cwd && e.name === name)
		)
			throw new MicaError("invalid_state", "MCP operation unavailable or already active");
		const entry: Entry = {
			owner,
			cwd,
			name,
			revision,
			auth,
			abort: new AbortController(),
			timer: setTimeout(() => {
				void this.release(id, auth ? "expired" : "timeout");
			}, duration),
		};
		this.entries.set(id, entry);
		return { id, entry };
	}
	private async release(id: string, reason = "cancelled") {
		const entry = this.entries.get(id);
		if (!entry) return false;
		if (!entry.releasing) {
			clearTimeout(entry.timer);
			entry.abort.abort(reason);
			entry.releasing = Promise.resolve()
				.then(() => entry.cleanup?.())
				.finally(() => {
					this.entries.delete(id);
				});
		}
		await entry.releasing;
		return true;
	}
	async check(
		cwd: string,
		name: string,
		revision: string | undefined,
		owner: object,
		checkId: string = crypto.randomUUID(),
	) {
		const config = this.config(cwd, name, revision);
		const result = (
			code: string,
			message: string,
			action: "edit-config" | "sign-in" | "retry",
			status: "failed" | "needs-auth" | "cancelled" = "failed",
			field?: string,
		) => ({
			checkId,
			revision: config.revision,
			checkedRevision: config.revision,
			scope: "directory" as const,
			status,
			diagnostics: [{ code, message, action, ...(field ? { field } : {}) }],
		});
		const definition = config.definition;
		const invalid = (field: string) =>
			result(
				"invalid-config",
				"Edit the invalid server configuration",
				"edit-config",
				"failed",
				field,
			);
		if (!definition) return invalid("mcpServers");
		const transports = [definition.command, definition.url, definition.socket].filter(
			(v) => v !== undefined,
		);
		if (transports.length !== 1) return invalid("command/url/socket");
		for (const field of ["command", "url", "socket", "cwd"] as const)
			if (
				definition[field] !== undefined &&
				(typeof definition[field] !== "string" || !definition[field])
			)
				return invalid(field);
		if (
			definition.args !== undefined &&
			(!Array.isArray(definition.args) || !definition.args.every((v) => typeof v === "string"))
		)
			return invalid("args");
		for (const field of ["env", "headers"] as const) {
			const value = definition[field];
			if (
				value !== undefined &&
				(!value ||
					typeof value !== "object" ||
					Array.isArray(value) ||
					!Object.values(value).every((v) => typeof v === "string"))
			)
				return invalid(field);
		}
		if (definition.url) {
			try {
				if (!["http:", "https:"].includes(new URL(definition.url).protocol)) return invalid("url");
			} catch {
				return invalid("url");
			}
		}
		if (definition.disabled) return invalid("disabled");
		const { id, entry } = this.reserve(owner, cwd, name, config.revision, this.timeoutMs, checkId);
		const manager = new McpServerManager(cwd);
		entry.cleanup = () => manager.closeAll();
		manager.setAuthStorageOptions({ baseDir: resolve(this.agentDir, "mcp-oauth") });
		try {
			const references = JSON.stringify(definition).matchAll(
				/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/g,
			);
			for (const match of references)
				if (process.env[match[1] ?? match[2] ?? ""] === undefined)
					return result(
						"missing-env",
						"A referenced environment variable is missing",
						"edit-config",
					);
			const serverCwd = resolveConfigPath(definition.cwd) ?? cwd;
			if (definition.cwd) {
				try {
					if (!statSync(serverCwd).isDirectory())
						return result(
							"cwd-not-found",
							"Server working directory does not exist",
							"edit-config",
						);
				} catch {
					return result("cwd-not-found", "Server working directory does not exist", "edit-config");
				}
			}
			if (
				definition.command &&
				!Bun.which(definition.command, {
					cwd: serverCwd,
					PATH: definition.env?.PATH ?? process.env.PATH,
				})
			)
				return result("executable-not-found", "Server executable was not found", "edit-config");
			const connection = await manager.connect(
				name,
				{ ...definition, debug: false },
				entry.abort.signal,
			);
			if (entry.abort.signal.aborted) throw new Error("Check aborted");
			if (connection.status === "needs-auth")
				return result("auth-required", "Sign in to check this server", "sign-in", "needs-auth");
			return {
				checkId: id,
				revision: config.revision,
				checkedRevision: config.revision,
				scope: "directory" as const,
				status: "connected" as const,
				toolCount: connection.tools.length,
				diagnostics: [{ code: "ok", message: "Directory connection check succeeded" }],
			};
		} catch {
			if (entry.abort.signal.aborted)
				return entry.abort.signal.reason === "timeout"
					? result("timeout", "Directory connection check timed out", "retry")
					: result("cancelled", "Directory connection check was cancelled", "retry", "cancelled");
			return result("connection-failed", "Directory connection check failed", "retry");
		} finally {
			await this.release(id);
		}
	}
	async cancel(id: string, owner: object) {
		return { cancelled: this.entries.get(id)?.owner === owner ? await this.release(id) : false };
	}
	async start(cwd: string, name: string, revision: string | undefined, owner: object) {
		const config = this.config(cwd, name, revision);
		if (!config.definition?.url || config.definition.oauth === false)
			throw new MicaError("invalid_request", "Server does not support sign in");
		const { id, entry } = this.reserve(
			owner,
			cwd,
			name,
			config.revision,
			this.expiryMs,
			undefined,
			true,
		);
		const runtime = this.auth.createOAuthRuntime(entry.abort.signal);
		entry.runtime = runtime;
		entry.cleanup = () => this.auth.shutdownOAuth(runtime);
		if (!this.poll) {
			this.poll = setInterval(() => {
				for (const [flowId, flow] of this.entries) {
					if (!flow.auth || flow.releasing) continue;
					try {
						this.config(flow.cwd, flow.name, flow.revision);
					} catch {
						void this.release(flowId, "configuration-changed");
					}
				}
			}, 250);
			this.poll.unref();
		}
		try {
			const auth = await this.auth.startAuth(name, config.definition.url, config.definition, {
				runtime,
				signal: entry.abort.signal,
				authStorageOptions: { baseDir: resolve(this.agentDir, "mcp-oauth") },
			});
			if (entry.abort.signal.aborted) throw new Error("expired");
			if (!auth.authorizationUrl) {
				await this.release(id);
				return { flowId: id, revision: config.revision, status: "complete" as const };
			}
			entry.oauthState = new URL(auth.authorizationUrl).searchParams.get("state") ?? undefined;
			return {
				flowId: id,
				revision: config.revision,
				status: "pending" as const,
				authorizationUrl: auth.authorizationUrl,
				instructions:
					"Open this link and sign in. Paste the entire address you are redirected to, including code and state, even if the localhost page cannot load.",
			};
		} catch (error) {
			await this.release(id);
			const registrationUnsupported =
				error instanceof Error &&
				error.message === "Incompatible auth server: does not support dynamic client registration";
			throw new MicaError(
				"invalid_state",
				registrationUnsupported
					? "This server does not support automatic OAuth client registration. Configure an OAuth client ID or a bearer token in Edit configuration."
					: "MCP sign in could not start",
				{ cause: error },
			);
		}
	}
	async submit(id: string, callbackUrl: string, owner: object) {
		const entry = this.entries.get(id);
		if (!entry || entry.owner !== owner || !entry.runtime || entry.releasing)
			throw new MicaError("invalid_state", "MCP sign in is no longer active");
		let url: URL;
		try {
			url = new URL(callbackUrl.trim());
		} catch {
			throw new MicaError(
				"invalid_request",
				"Paste the full callback URL from the browser address bar, including code and state.",
			);
		}
		if (!url.searchParams.get("code") || !url.searchParams.get("state"))
			throw new MicaError(
				"invalid_request",
				"The callback URL is missing code or state. Paste the entire address after signing in, not the configured redirect address.",
			);
		if (entry.oauthState && url.searchParams.get("state") !== entry.oauthState)
			throw new MicaError(
				"invalid_request",
				"This callback belongs to a different sign-in attempt. Open the current authorization link and paste the address it redirects to.",
			);
		try {
			this.config(entry.cwd, entry.name, entry.revision);
			const status = await this.auth.completeAuthFromInput(entry.name, callbackUrl, {
				runtime: entry.runtime,
				signal: entry.abort.signal,
				authStorageOptions: { baseDir: resolve(this.agentDir, "mcp-oauth") },
			});
			if (status !== "authenticated" || entry.abort.signal.aborted)
				throw new Error("Not authenticated");
			return { flowId: id, revision: entry.revision, status: "complete" as const };
		} catch (error) {
			if (error instanceof MicaError) throw error;
			const rejectedCode =
				error instanceof Error && "code" in error && error.code === "invalid_grant";
			throw new MicaError(
				"invalid_state",
				rejectedCode
					? "The authorization code was rejected or expired. Start sign-in again to get a new code."
					: "MCP sign in could not finish. Start sign-in again.",
				{ cause: error },
			);
		} finally {
			await this.release(id);
		}
	}
	async cancelForOwner(owner: object) {
		await Promise.all(
			[...this.entries].filter(([, e]) => e.owner === owner).map(([id]) => this.release(id)),
		);
	}
	async stop() {
		this.stopped = true;
		clearInterval(this.poll);
		const results = await Promise.allSettled(
			[...this.entries.keys()].map((id) => this.release(id)),
		);
		const errors = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (errors.length) throw new AggregateError(errors, "MCP management cleanup failed");
	}
}
