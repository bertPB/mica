/**
 * Adapters for data the server still reads from OMP-compatible session files and catalogs.
 *
 * Live event, message, and state mapping belongs to the base Pi host. These functions are
 * limited to detached history, model/usage catalogs, session summaries, and slash commands.
 */
import { toChatMessage, toChatMessages, toContentParts } from "@mica/agent-host/messages";
import { type SessionSummary, type SlashCommand, SlashCommandSourceSchema } from "@mica/protocol";

/*
 * The message mapping lives in the agent host now, so the live page and the disk page
 * of one conversation are produced by the same code. Re-exported here because this is
 * where the server's readers have always found it.
 */
export { toChatMessage, toChatMessages, toContentParts };

/** Content shapes we read. Anything else is provider-private and dropped. */
/**
 * What a listing has to supply for one session.
 *
 * Declared here rather than imported, because the two worlds disagree about it.
 * omp's listing carries a title, a size and a status; base Pi's carries a name
 * and neither of the others. Naming the fields this mapper actually reads means
 * whichever listing supplies them satisfies the same contract, and the compiler
 * says so at the callsite instead of a type quietly widening.
 */
export type ListedSession = {
	id: string;
	path: string;
	cwd: string;
	experience?: SessionSummary["experience"];
	target?: SessionSummary["target"];
	created: Date;
	modified: Date;
	messageCount: number;
	size: number;
	title?: string;
	parentSessionPath?: string;
	status?: SessionSummary["status"];
	firstMessage?: string;
};

/**
 * Map a listing entry read off disk.
 *
 * `firstMessage` is used as the preview. A listing's full-text field, where it
 * has one, is deliberately NOT forwarded: it is the entire conversation
 * inlined, which would make a sidebar listing enormous.
 */
export function toSessionSummary(info: ListedSession): SessionSummary {
	return {
		id: info.id,
		path: info.path,
		cwd: info.cwd,
		...(info.experience === undefined ? {} : { experience: info.experience }),
		...(info.target === undefined ? {} : { target: info.target }),
		...(info.title ? { title: info.title } : {}),
		...(info.parentSessionPath ? { parentSessionPath: info.parentSessionPath } : {}),
		createdAt: info.created.getTime(),
		modifiedAt: info.modified.getTime(),
		messageCount: info.messageCount,
		sizeBytes: info.size,
		...(info.status ? { status: info.status } : {}),
		...(previewOf(info.firstMessage) ? { preview: previewOf(info.firstMessage) } : {}),
	};
}

/**
 * omp's placeholder for a session with nothing in it yet.
 *
 * `session-listing.ts` sets `firstMessage: firstMessage || "(no messages)"`, and omp
 * then guards against that exact string elsewhere — so it is a sentinel, not content.
 * Passing it through put UI placeholder text into a data field, leaving clients unable
 * to tell an empty session from one whose first message happens to read that way.
 */
const OMP_EMPTY_PREVIEW = "(no messages)";

function previewOf(firstMessage: string | undefined): string | undefined {
	if (!firstMessage) return undefined;
	const trimmed = firstMessage.trim();
	if (trimmed.length === 0 || trimmed === OMP_EMPTY_PREVIEW) return undefined;
	return firstMessage;
}

/**
 * Translate omp's advertised slash commands.
 *
 * omp has already done the hard filtering: `buildAvailableSlashCommands` skips any
 * builtin without a `handle`, so the TUI-only commands never reach us and mica
 * needs no allowlist of its own.
 *
 * `source` is carried through because it tells a client what to expect when the
 * command runs — a builtin answers as terminal text that RPC drops, while a skill or
 * custom command expands into a real turn. An unrecognized source from a newer omp is
 * dropped rather than guessed at, since the whole point of the field is to set
 * expectations and a wrong guess would set them wrongly.
 */
export function toSlashCommands(commands: readonly unknown[]): SlashCommand[] {
	const mapped: SlashCommand[] = [];

	for (const raw of commands) {
		if (!raw || typeof raw !== "object") continue;
		const record = raw as Record<string, unknown>;
		if (typeof record.name !== "string" || record.name.length === 0) continue;

		const source = SlashCommandSourceSchema.safeParse(record.source);
		if (!source.success) continue;

		const hint = (record.input as { hint?: unknown } | undefined)?.hint;
		const aliases = Array.isArray(record.aliases)
			? record.aliases.filter((alias): alias is string => typeof alias === "string")
			: [];

		mapped.push({
			name: record.name,
			source: source.data,
			...(typeof record.description === "string" ? { description: record.description } : {}),
			...(aliases.length > 0 ? { aliases } : {}),
			...(typeof hint === "string" && hint.length > 0 ? { hint } : {}),
			...(Array.isArray(record.subcommands)
				? { subcommands: toSubcommands(record.subcommands) }
				: {}),
		});
	}

	return mapped;
}

function toSubcommands(raw: readonly unknown[]): NonNullable<SlashCommand["subcommands"]> {
	const subcommands: NonNullable<SlashCommand["subcommands"]> = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.name !== "string") continue;
		subcommands.push({
			name: record.name,
			...(typeof record.description === "string" ? { description: record.description } : {}),
			...(typeof record.usage === "string" ? { usage: record.usage } : {}),
		});
	}
	return subcommands;
}
