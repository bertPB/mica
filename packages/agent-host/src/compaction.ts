import {
	buildSessionContext,
	type ContextEvent,
	compactionLimit,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type SessionBeforeCompactEvent,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { admissionGate, rootAdmissionGate } from "./admission.ts";
import {
	applyElision,
	cacheIsCold,
	ELIDED_ENTRY_TYPE,
	elidedIds,
	elisionCandidates,
	nextElision,
	PROTECT_RECENT_TOKENS,
	RECALL_TOOL,
	recalledPage,
} from "./pruning.ts";
import { requestUsageFromEntry } from "./request-usage.ts";
import { registerHistorySearch } from "./search-history.ts";

export type CompactionMethod = "checkpoint" | "summary";

type StoredArchive = { version: 1; text: string; truncatedChars: number };

/** Base Pi's own framing of a compaction summary, which is not exported. */
const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

type ContextMessages = ContextEvent["messages"];

const RecallParameters = Type.Object({
	id: Type.String({ description: "The tool call id quoted in the elision note." }),
	offset: Type.Optional(
		Type.Integer({ minimum: 0, description: "Character to start from, for a long output." }),
	),
});

/** What a text-only reader is given of an archive instead of its frames. */
const TEXT_EDGE_CHARS = 8_000;

/** Mica's stamp on a compaction entry. `archive` is present only for snapcompact. */
export type MicaCompactionDetails = {
	method: string;
	version: 1;
	frames?: number;
	archive?: StoredArchive;
};

/** A setting from Pi's settings files, project winning over global. */
export function readSetting(settings: SettingsManager | undefined, path: string): unknown {
	if (!settings) return undefined;
	const pick = (root: unknown): unknown =>
		path.split(".").reduce<unknown>((node, key) => {
			if (!node || typeof node !== "object") return undefined;
			return (node as Record<string, unknown>)[key];
		}, root);
	const project = pick(settings.getProjectSettings());
	return project !== undefined ? project : pick(settings.getGlobalSettings());
}

export function compactionMethod(settings: SettingsManager | undefined): CompactionMethod {
	const value = readSetting(settings, "mica.compaction.method");
	return value === "summary" ? "summary" : "checkpoint";
}

type Entry = { type?: unknown; id?: unknown; details?: unknown };

export function ourDetails(details: unknown): MicaCompactionDetails | undefined {
	if (!details || typeof details !== "object") return undefined;
	const ours = (details as { mica?: unknown }).mica;
	if (!ours || typeof ours !== "object") return undefined;
	const record = ours as Record<string, unknown>;
	if (typeof record.method !== "string") return undefined;
	return record as MicaCompactionDetails;
}

/** The newest compaction on a branch. Only it is in the model's context. */
export function latestCompaction(entries: readonly unknown[]): Entry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as Entry;
		if (entry?.type === "compaction") return entry;
	}
	return undefined;
}

function withoutArchivedThinking(text: string): string {
	return text
		.split(/(?=(?:█|\n\n)¶(?:user|think|ai|call):)/)
		.filter((section) => !/^(?:█|\n\n)?¶think:/.test(section))
		.join("");
}

function textOnlyContent(text: string) {
	const edges =
		text.length <= TEXT_EDGE_CHARS * 2
			? text
			: `${text.slice(0, TEXT_EDGE_CHARS)}\n[… ${(text.length - TEXT_EDGE_CHARS * 2).toLocaleString()} archived characters omitted …]\n${text.slice(-TEXT_EDGE_CHARS)}`;
	return [
		{
			type: "text" as const,
			text: `[Legacy archive. Use search_history to find the rest of the conversation.]\n${edges}`,
		},
	];
}

/** Whether to elide old tool output on every request. On unless turned off. */
function prunesToolOutputs(settings: SettingsManager | undefined): boolean {
	return readSetting(settings, "mica.compaction.pruneToolOutputs") !== false;
}

/** Whether a threshold compaction tries eliding output before summarising. Off unless on. */
function shakesFirst(settings: SettingsManager | undefined): boolean {
	return readSetting(settings, "mica.compaction.shakeFirst") === true;
}

/** The newest assistant entry on a branch: what Pi's token count was last measured from. */
function lastAssistantEntry(branch: readonly unknown[]): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index] as { type?: unknown; id?: unknown; message?: { role?: unknown } };
		if (
			entry?.type === "message" &&
			entry.message?.role === "assistant" &&
			typeof entry.id === "string"
		)
			return entry.id;
	}
	return undefined;
}

type CompactionReason = SessionBeforeCompactEvent["reason"] | OwnTrigger;
type OwnTrigger = "idle";

/**
 * Compactions this extension started, by Pi session id.
 *
 * `ctx.compact()` is the only way an extension can start one, and Pi reports every
 * such compaction as `manual`. Without this the status row would say a person asked
 * for a compaction the idle timer started. The host reads it to relabel the events,
 * and shake reads it to treat ours as the automatic compaction it is.
 *
 * ponytail: one map for the process, keyed by session id, because one host process
 * owns its sessions; a per-session channel through `makeServices` if that changes.
 */
const ownTriggers = new Map<string, OwnTrigger>();

/** Give a compaction this extension started the reason it really had. */
export function relabelCompactionEvent<E extends { type: string }>(sessionId: string, event: E): E {
	if (event.type !== "compaction_start" && event.type !== "compaction_end") return event;
	const own = ownTriggers.get(sessionId);
	const reason = (event as { reason?: unknown }).reason;
	return own !== undefined && reason === "manual" ? { ...event, reason: own } : event;
}

function ownTrigger(ctx: ExtensionContext): OwnTrigger | undefined {
	try {
		return ownTriggers.get(ctx.sessionManager.getSessionId());
	} catch {
		return undefined;
	}
}

/** Test seam: mark a compaction as ours without a live session. */
export function markOwnTrigger(sessionId: string, reason: OwnTrigger | undefined): void {
	if (reason === undefined) ownTriggers.delete(sessionId);
	else ownTriggers.set(sessionId, reason);
}

function numberSetting(settings: SettingsManager | undefined, path: string): number {
	const value = readSetting(settings, path);
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Below this much context, an idle session is not worth a model call to shorten. */
const IDLE_MIN_PERCENT = 50;

/**
 * What the model is asked for when the method is `checkpoint`.
 *
 * A summary describes the past. A handoff is written for whoever picks the work up
 * next, by the model that has been doing it, while its whole context is still in view.
 */
const CHECKPOINT_PROMPT = `The older part of this conversation will be replaced by your checkpoint. The harness appends the user's typed messages verbatim and the file list. Do not reproduce either ledger.

Write in plain Markdown with these sections:

## Goal
What we are trying to achieve.

## Constraints
Every live requirement the user set, including reversals.

## Progress
What is done, what is in progress, and what is verified. Name exact files, functions, and commands.

## Decisions
Choices made and why, including approaches tried and rejected.

## Open problems
Anything broken, unverified, or unclear.

## Next steps
The concrete next actions, in order.

## Exact references
Copy relevant IDs, hashes, paths, branch names, URLs, and service or job IDs exactly.

Do not call tools. Do not continue the task. Write only the document.`;

function userLedger(event: SessionBeforeCompactEvent): string {
	const messages: { id: string; timestamp: string; text: string }[] = [];
	for (const entry of event.branchEntries) {
		if (entry.id === event.preparation.firstKeptEntryId) break;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		const text = (
			typeof content === "string"
				? content
				: content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n")
		).replace(/<skill\s+name="([^"]*)"[\s\S]*?<\/skill>/g, "[skill $1]");
		if (!text.trim() || text.trimStart().startsWith("<task-notification>")) continue;
		messages.push({ id: entry.id, timestamp: entry.timestamp, text });
	}
	const budget = 60_000;
	let chars = messages.reduce((total, message) => total + message.text.length, 0);
	for (const message of [...messages].sort((a, b) => b.text.length - a.text.length)) {
		if (chars <= budget || message.text.length <= 1_300) break;
		const shortened = `${message.text.slice(0, 600)}\n[Shortened. Call search_history with id "${message.id}" for the full text.]\n${message.text.slice(-600)}`;
		chars -= message.text.length - shortened.length;
		message.text = shortened;
	}
	let dropped = 0;
	while (chars > budget && dropped < messages.length) {
		chars -= messages[dropped]?.text.length ?? 0;
		dropped++;
	}
	const kept = messages.slice(dropped).map(({ timestamp, text }) => `### ${timestamp}\n${text}`);
	if (dropped > 0)
		kept.unshift(`[${dropped} earlier messages left out. Call search_history to find them.]`);
	return kept.join("\n\n");
}

async function checkpointResult(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
) {
	const model = ctx.model;
	if (!model || event.signal.aborted) return undefined;
	type Response = Awaited<ReturnType<typeof ctx.modelRegistry.complete>>;
	const prepare = (
		ctx.sessionManager as unknown as Record<
			symbol,
			(
				tail: { role: "user"; content: string; timestamp: number },
				maxTokens: number,
				signal: AbortSignal,
			) => Promise<(signal?: AbortSignal) => Promise<Response>>
		>
	)[Symbol.for("mica.checkpointRequest")];
	if (!prepare) return undefined;
	const prompt = event.customInstructions?.trim()
		? `${CHECKPOINT_PROMPT}\n\nAdditional instructions:\n${event.customInstructions}`
		: CHECKPOINT_PROMPT;
	const maxTokens = Math.floor(event.preparation.settings.reserveTokens * 0.8);
	const send = await prepare(
		{ role: "user", content: prompt, timestamp: Date.now() },
		maxTokens,
		event.signal,
	);
	const permit = await (
		rootAdmissionGate(ctx.sessionManager) ?? admissionGate(ctx.sessionManager.getSessionId())
	)({
		provider: model.provider,
		modelId: model.id,
		model,
		estimatedInputTokens: event.preparation.tokensBefore + Math.ceil(prompt.length / 4),
		kind: "compaction",
		sessionId: ctx.sessionManager.getSessionId(),
		maxOutputTokens: maxTokens,
		signal: event.signal,
	});
	let response: Response | undefined;
	try {
		response = await send(event.signal);
	} finally {
		permit.release(response);
	}
	const entryId = (response.usage as unknown as Record<symbol, string>)[
		Symbol.for("mica.admissionEntryId")
	];
	const document = response.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	const success =
		!event.signal.aborted &&
		response.stopReason === "stop" &&
		document.length > 0 &&
		!response.content.some((part) => part.type === "toolCall");
	const usage = requestUsageFromEntry(ctx.sessionManager.getSessionId(), {
		type: "usage",
		id: entryId,
		timestamp: new Date().toISOString(),
		kind: success ? "compaction" : "compaction_failed",
		provider: model.provider,
		model: model.id,
		responseModel: response.responseModel ?? response.model ?? model.id,
		usage: response.usage,
	});
	if (usage) pi.appendEntry("mica:requestUsage", usage);
	if (!success) return undefined;
	const { read, edited, written } = event.preparation.fileOps;
	const modifiedFiles = [...new Set([...edited, ...written])].sort();
	const readFiles = [...read].filter((file) => !edited.has(file) && !written.has(file)).sort();
	const files = [
		readFiles.length ? `<read-files>\n${readFiles.join("\n")}\n</read-files>` : "",
		modifiedFiles.length ? `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	const ledger = userLedger(event);
	const details: MicaCompactionDetails = { method: "checkpoint", version: 1 };
	return {
		compaction: {
			summary: [
				document,
				ledger && `## Your messages\n\n${ledger}`,
				files && `## Files\n\n${files}`,
			]
				.filter(Boolean)
				.join("\n\n"),
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: event.preparation.tokensBefore,
			usage: response.usage,
			details: {
				readFiles,
				modifiedFiles,
				mica: details,
				usageRequestIds: usage ? [usage.requestId] : [],
			},
		},
	};
}

/**
 * Windows shake tries, widest first. The newest output is what the agent is working
 * from, so it is only reached into when the wider window cannot free enough, and a
 * small tail is never touched at all.
 */
const SHAKE_WINDOWS = [PROTECT_RECENT_TOKENS, 8_000];

export function compactionExtension(settings?: SettingsManager): ExtensionFactory {
	return (pi) => {
		/*
		 * The last shake, so the check after it is not fooled.
		 *
		 * Pi measures context from the last reply's usage, and no reply has been
		 * written since the shake, so its next check still sees the old, larger number
		 * and would compact straight away. Until a new reply lands, the shake's own
		 * projection is the better measure.
		 */
		let lastShake: { assistantEntry: string | undefined; fits: boolean } | undefined;

		const shake = (
			event: SessionBeforeCompactEvent,
			ctx: ExtensionContext,
			reason: CompactionReason,
		): boolean => {
			/*
			 * Automatic compactions only. A cancelled compaction is not retried, so
			 * cancelling an overflow would leave the failed turn failed, and a manual
			 * compaction is something a person asked for.
			 */
			if (!shakesFirst(settings) || (reason !== "threshold" && reason !== "idle")) return false;
			const window = ctx.model?.contextWindow;
			if (typeof window !== "number" || window <= 0) return false;
			const branch = event.branchEntries;
			const assistantEntry = lastAssistantEntry(branch);
			if (lastShake && lastShake.assistantEntry === assistantEntry) return lastShake.fits;
			const limit = compactionLimit(window, event.preparation.settings) * 0.9;
			const messages = buildSessionContext(branch as never).messages;
			const already = elidedIds(branch);
			for (const protectTokens of SHAKE_WINDOWS) {
				const next = nextElision(elisionCandidates(messages, { protectTokens }), already, 1);
				if (next.ids.length === 0) continue;
				if (event.preparation.tokensBefore - next.tokens > limit) continue;
				pi.appendEntry(ELIDED_ENTRY_TYPE, { ids: next.ids });
				lastShake = { assistantEntry, fits: true };
				ctx.ui.notify(
					`Freed about ${next.tokens.toLocaleString()} tokens by setting aside old tool output, so nothing was summarised.`,
					"info",
				);
				return true;
			}
			lastShake = { assistantEntry, fits: false };
			return false;
		};

		pi.on("session_before_compact", async (event, ctx) => {
			const reason = ownTrigger(ctx) ?? event.reason;
			try {
				if (shake(event, ctx, reason)) return { cancel: true };
			} catch {
				// Shaking is an optimisation. A fault falls through to compacting.
			}
			try {
				const method = compactionMethod(settings);
				if (method === "checkpoint" && reason !== "overflow") {
					return await checkpointResult(event, ctx, pi);
				}
				return undefined;
			} catch {
				// A fault here must never cost the turn. Pi's own summary runs instead.
				return undefined;
			}
		});

		/*
		 * The idle trigger, run once a turn has fully settled so it never races Pi's.
		 *
		 * The size limits are not here: Pi's own check applies them (see the
		 * pi-coding-agent patch), between tool calls and before a queued message is
		 * read, which a trigger after the run cannot. The idle timer starts now and is
		 * cleared by the next turn, so it only fires on a session nobody is using, and
		 * only when there is enough context for summarising to be worth a model call.
		 */
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		const clearIdle = () => {
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			idleTimer = undefined;
		};
		const trigger = (ctx: ExtensionContext, reason: OwnTrigger) => {
			const sessionId = ctx.sessionManager.getSessionId();
			ownTriggers.set(sessionId, reason);
			const done = () => ownTriggers.delete(sessionId);
			ctx.compact({ onComplete: done, onError: done });
		};

		pi.on("agent_settled", (_event, ctx) => {
			clearIdle();
			const usage = ctx.getContextUsage()?.percent;
			if (typeof usage !== "number") return;
			const minutes = numberSetting(settings, "mica.compaction.idleMinutes");
			if (minutes <= 0) return;
			idleTimer = setTimeout(() => {
				idleTimer = undefined;
				try {
					const now = ctx.getContextUsage()?.percent;
					if (ctx.isIdle() && typeof now === "number" && now >= IDLE_MIN_PERCENT)
						trigger(ctx, "idle");
				} catch {
					// The session was closed or replaced while the timer ran.
				}
			}, minutes * 60_000);
		});

		pi.on("agent_start", clearIdle);

		const elide = (
			messages: ContextMessages,
			ctx: ExtensionContext,
		): ContextMessages | undefined => {
			if (!prunesToolOutputs(settings)) return undefined;
			const branch = ctx.sessionManager.getBranch();
			const elided = elidedIds(branch);
			if (cacheIsCold(branch, Date.now())) {
				const next = nextElision(elisionCandidates(messages), elided);
				if (next.ids.length > 0) {
					pi.appendEntry(ELIDED_ENTRY_TYPE, { ids: next.ids });
					for (const id of next.ids) elided.add(id);
				}
			}
			return elided.size > 0 ? applyElision(messages, elided) : undefined;
		};

		const expand = async (
			messages: ContextMessages,
			ctx: ExtensionContext,
		): Promise<ContextMessages | undefined> => {
			const index = messages.findIndex(
				(message) => (message as { role?: unknown }).role === "compactionSummary",
			);
			if (index === -1) return undefined;
			const entry = latestCompaction(ctx.sessionManager.getBranch());
			const ours = ourDetails(entry?.details);
			const archive = ours?.archive;
			if (archive?.version !== 1 || typeof archive.text !== "string" || !archive.text) return;
			const model = ctx.model;
			const summary = messages[index] as { summary?: unknown; timestamp?: unknown };
			const summaryText = String(summary.summary ?? "");
			const summaryForReader =
				model?.provider === "anthropic"
					? summaryText.replace(
							"- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.",
							"- `¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.",
						)
					: summaryText;
			const body = textOnlyContent(
				model?.provider === "anthropic" ? withoutArchivedThinking(archive.text) : archive.text,
			);
			const next = [...messages];
			next[index] = {
				role: "user",
				content: [
					{ type: "text", text: SUMMARY_PREFIX + summaryForReader + SUMMARY_SUFFIX },
					...body,
				],
				timestamp: typeof summary.timestamp === "number" ? summary.timestamp : Date.now(),
			} as (typeof next)[number];
			return next;
		};

		pi.on("context", async (event, ctx) => {
			let messages = event.messages;
			let changed = false;
			try {
				const elided = elide(messages, ctx);
				if (elided) {
					messages = elided;
					changed = true;
				}
			} catch {
				// The full output is still there, which is exactly Pi's own behaviour.
			}
			try {
				const expanded = await expand(messages, ctx);
				if (expanded) {
					messages = expanded;
					changed = true;
				}
			} catch {
				// The plain summary is still there, which is exactly Pi's own behaviour.
			}
			return changed ? { messages } : undefined;
		});

		pi.registerTool({
			name: RECALL_TOOL,
			label: "Recall output",
			description:
				"Read again the full output of an earlier tool call that was elided from the conversation to save context. Pass the id quoted in the elision note.",
			promptSnippet: "Read an elided tool output again by its call id",
			parameters: RecallParameters,
			async execute(_toolCallId, params: Static<typeof RecallParameters>, _signal, _onUpdate, ctx) {
				const found = ctx.sessionManager
					.getBranch()
					.map((entry) => (entry as { type?: unknown; message?: unknown }).message)
					.find(
						(message) =>
							(message as { role?: unknown })?.role === "toolResult" &&
							(message as { toolCallId?: unknown }).toolCallId === params.id,
					) as { content?: unknown } | undefined;
				if (!found) {
					return {
						content: [
							{ type: "text", text: `No tool output with id "${params.id}" on this branch.` },
						],
						details: {},
					};
				}
				const parts = Array.isArray(found.content)
					? (found.content as { type?: unknown; text?: unknown }[])
					: [];
				const text = parts
					.filter((part) => part.type === "text" && typeof part.text === "string")
					.map((part) => part.text as string)
					.join("\n");
				const images = parts.filter((part) => part.type === "image") as never[];
				return {
					content: [
						{ type: "text", text: recalledPage(text, params.offset) },
						...((params.offset ?? 0) === 0 ? images : []),
					],
					details: {},
				};
			},
		});

		registerHistorySearch(pi);

		pi.on("session_shutdown", (_event, ctx) => {
			clearIdle();
			try {
				ownTriggers.delete(ctx.sessionManager.getSessionId());
			} catch {
				// Nothing to forget on a session that never opened.
			}
		});

		/*
		 * `/compact [instructions]`, from the palette or typed in the composer.
		 *
		 * Base Pi lists `compact` as a builtin, but only its terminal handles builtins,
		 * so over the host the word did nothing. The compaction reports itself through
		 * the ordinary compaction events, including a failure, so nothing is said here
		 * on success or error.
		 */
		pi.registerCommand("compact", {
			description: "Summarise the older messages, optionally saying what to keep",
			handler: async (args, ctx) => {
				if (!ctx.isIdle()) {
					ctx.ui.notify("Wait for the turn to finish before compacting.", "warning");
					return;
				}
				const instructions = args.trim();
				ctx.compact({
					...(instructions.length > 0 ? { customInstructions: instructions } : {}),
					onError: () => undefined,
				});
			},
		});
	};
}
