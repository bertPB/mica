/**
 * Read what a session file says, without waking the agent that wrote it.
 *
 * Base Pi computes a session's figures from its entries: `getSessionStats()` walks
 * `sessionManager.getEntries()` and counts. Nothing about it needs a provider, a
 * tool, or a turn. It only needs a session object to hang off.
 *
 * So this builds one and throws it away. `noTools` is base Pi's own flag for a
 * session with no tool surface at all, services carry no extensions, and the model
 * runtime is told not to touch the network. What comes back is base Pi's own
 * arithmetic rather than a copy of it, which is the point: a reimplementation here
 * would drift from the live reading the moment upstream changed what it counts.
 *
 * Why this exists at all. `getStats` used to be reachable only through the live
 * agent, so reading a figure for an idle session meant subscribing to it, which
 * spawns a child holding roughly a gigabyte and leaves the next turn with a cold
 * prompt cache. The old harness gave no other route. This one does.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
	type FileEntry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { SessionStats } from "@mica/protocol";

/**
 * Base Pi leaves both figures null until a turn has run, and a percentage of an
 * unknown total says nothing. Absent is the honest answer for a session that has
 * never been loaded into a model's window.
 */
function protocolContextUsage(
	value: { tokens: number | null; contextWindow: number; percent: number | null } | undefined,
): SessionStats["contextUsage"] {
	if (!value || value.tokens === null || value.percent === null) return undefined;
	return { tokens: value.tokens, contextWindow: value.contextWindow, percent: value.percent };
}

/**
 * A session file's entries, as base Pi's own loader would read them.
 *
 * One JSON value per line, and a line that will not parse is skipped rather than
 * thrown: a transcript whose last line was cut short by a crash still has every
 * entry before it, and refusing the whole file would lose them.
 */
async function readEntries(sessionPath: string): Promise<FileEntry[]> {
	let raw: string;
	try {
		// Asynchronous: the old synchronous read held the event loop for the whole of
		// a file that can be tens of megabytes. The parse below is still on the loop.
		raw = await Bun.file(sessionPath).text();
	} catch {
		return [];
	}
	const entries: FileEntry[] = [];
	for (const line of raw.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			entries.push(JSON.parse(line) as FileEntry);
		} catch {
			/* A torn or malformed line is skipped, exactly as base Pi's loader does. */
		}
	}
	return entries;
}

export type ReadOnlySessionOptions = {
	/** Base Pi's directory, for the credential store and the model catalog. */
	agentDir: string;
	/** Where transcripts live, so an opened session reads from the right root. */
	sessionsRoot: string;
	onWarn?: (message: string, detail?: Record<string, string>) => void;
};

/**
 * Services for reading, one per working directory.
 *
 * Services are cwd-bound and base Pi builds them apart from sessions on purpose, so
 * one set serves every read for that directory. Held for the life of the server: it
 * holds no session and no agent, and rebuilding it per request would read the
 * settings and the catalog again for nothing.
 */
/** Transcripts whose figures are kept; the oldest goes when one more arrives. */
const STATS_CACHE_LIMIT = 256;

export class ReadOnlySessions {
	readonly #options: ReadOnlySessionOptions;
	readonly #services = new Map<string, Promise<AgentSessionServices>>();
	#runtime: Promise<ModelRuntime> | undefined;
	/**
	 * Figures by transcript, keyed on the file's size and mtime.
	 *
	 * This reader serves sessions with no host, and such a session's file does not
	 * change between requests. Every request used to parse the whole file and build
	 * a session around it again; now that happens once per version of the file, and
	 * a request for the same version costs a stat.
	 */
	readonly #stats = new Map<string, { key: string; stats: SessionStats }>();

	constructor(options: ReadOnlySessionOptions) {
		this.#options = options;
	}

	/**
	 * One model runtime for every read.
	 *
	 * Told not to reach the network and not to refresh on creation. A reader has no
	 * business renewing a credential, and a stats request must not block on a
	 * provider being reachable.
	 */
	#modelRuntime(): Promise<ModelRuntime> {
		this.#runtime ??= ModelRuntime.create({
			authPath: join(this.#options.agentDir, "auth.json"),
			modelsPath: join(this.#options.agentDir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		return this.#runtime;
	}

	#servicesFor(cwd: string): Promise<AgentSessionServices> {
		const existing = this.#services.get(cwd);
		if (existing) return existing;
		const created = this.#modelRuntime().then((modelRuntime) =>
			createAgentSessionServices({
				cwd,
				agentDir: this.#options.agentDir,
				modelRuntime,
				/*
				 * No resources and no settings, of the user or of the folder. A reader runs no
				 * turn for them to act on, and loading them would run extensions and install
				 * packages only to count tokens.
				 */
				settingsManager: SettingsManager.inMemory(),
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			}),
		);
		this.#services.set(cwd, created);
		/* A failed build must not be cached, or the directory never reads again. */
		created.catch(() => this.#services.delete(cwd));
		return created;
	}

	/**
	 * A session's figures, read from its file.
	 *
	 * `contextUsage` comes back too, because it is a method on the session rather than
	 * something derived from the transcript.
	 */
	async readStats(sessionPath: string, cwd: string): Promise<SessionStats> {
		const key = await stat(sessionPath)
			.then((info) => `${info.size}:${info.mtimeMs}`)
			.catch(() => undefined);
		const held = key === undefined ? undefined : this.#stats.get(sessionPath);
		if (held !== undefined && held.key === key) return held.stats;
		const stats = await this.#computeStats(sessionPath, cwd);
		if (key !== undefined) {
			if (this.#stats.size >= STATS_CACHE_LIMIT) {
				const oldest = this.#stats.keys().next().value;
				if (oldest !== undefined) this.#stats.delete(oldest);
			}
			this.#stats.delete(sessionPath);
			this.#stats.set(sessionPath, { key, stats });
		}
		return stats;
	}

	async #computeStats(sessionPath: string, cwd: string): Promise<SessionStats> {
		const services = await this.#servicesFor(cwd);
		/*
		 * In memory, never opened.
		 *
		 * `SessionManager.open` looks read-only and is not: loading entries runs base
		 * Pi's version migration, and a migration that changes anything rewrites the
		 * file. So asking an older transcript for its token count edited it and moved
		 * its modified time, which is what the session list sorts by.
		 *
		 * `inMemory` constructs with persistence off and takes the entries directly, so
		 * there is no path from here back to the file. Reading the lines is ours because
		 * base Pi does not export its loader; the counting still is not.
		 */
		const sessionManager = SessionManager.inMemory(cwd, undefined, await readEntries(sessionPath));
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager,
			/* Base Pi's own flag for a session with no tool surface at all. */
			noTools: "all",
		});
		try {
			const raw = session.getSessionStats();
			const context = protocolContextUsage(raw.contextUsage);
			return {
				sessionId: raw.sessionId,
				...(raw.sessionFile ? { sessionPath: raw.sessionFile } : {}),
				userMessages: raw.userMessages,
				assistantMessages: raw.assistantMessages,
				toolCalls: raw.toolCalls,
				toolResults: raw.toolResults,
				totalMessages: raw.totalMessages,
				tokens: {
					input: raw.tokens.input,
					output: raw.tokens.output,
					reasoning: 0,
					cacheRead: raw.tokens.cacheRead,
					cacheWrite: raw.tokens.cacheWrite,
					total: raw.tokens.total,
				},
				cost: raw.cost,
				premiumRequests: 0,
				...(context ? { contextUsage: context } : {}),
			};
		} finally {
			/*
			 * Disposed whatever happened. This session subscribed to nothing and holds no
			 * child, but it does hold the file's entries, and a reader that kept every
			 * session it had ever been asked about would grow without limit.
			 */
			try {
				session.dispose();
			} catch (error) {
				this.#options.onWarn?.("read-only session would not dispose", { error: String(error) });
			}
		}
	}
}
