import type {
	AgentRun,
	ChatMessage,
	RequestUsageRecord,
	RootUsageAggregate,
	SubagentDetails,
	SubagentNotice,
	WorkflowRun,
} from "@mica/protocol";
import {
	SUBAGENT_NOTICE_TYPE,
	SUBAGENT_RESULT_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	SubagentDetailsSchema,
	SubagentNoticeSchema,
} from "@mica/protocol";
import type { ToolActivity } from "./timeline.ts";

export type SubagentRunState =
	| "queued"
	| "running"
	| "background"
	| "completed"
	| "error"
	| "aborted"
	| "interrupted"
	| "stopped"
	| "steered";

export type SubagentRun = {
	/** The extension's agent id once it is known, and the tool call id until then. */
	id: string;
	/**
	 * The extension's own id for this helper, absent until it reports one.
	 *
	 * A transcript is read by this id, and the server builds the path from it, so a
	 * row can offer one exactly when this is set. `id` alone is not enough, because
	 * it falls back to the tool call id, which names no file.
	 */
	agentId?: string;
	attempt?: number;
	toolCallId?: string;
	workflowId?: string;
	workflowIndex?: number;
	workflowName?: string;
	workflowToolCallId?: string;
	state: SubagentRunState;
	background: boolean;
	type?: string;
	displayName?: string;
	description?: string;
	prompt?: string;
	activity?: string;
	modelName?: string;
	routing?: AgentRun["routing"];
	tags?: readonly string[];
	toolUses?: number;
	turnCount?: number;
	maxTurns?: number;
	tokens?: string;
	totalTokens?: number;
	cost?: number;
	unknownUsage?: boolean;
	unknownCost?: boolean;
	durationMs?: number;
	startedAt?: number;
	completedAt?: number;
	result?: string;
	error?: string;
	outputFile?: string;
};

type MutableRun = SubagentRun;

type OrderedMessage = {
	message: ChatMessage;
	position: number;
};

type ToolResultMessage = Extract<ChatMessage, { role: "toolResult" }>;

function textArgument(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const GENERIC_NAMES = new Set(["agent", "helper", "subagent", "task", "worker"]);

/** What to call a helper: what it was sent to do, before the kind of agent it is. */
export function helperName(run: SubagentRun): string {
	const type = run.type?.trim();
	const own = [run.description, run.displayName]
		.map((value) => value?.trim())
		.find(
			(value) =>
				value &&
				value.toLowerCase() !== type?.toLowerCase() &&
				!GENERIC_NAMES.has(value.toLowerCase()),
		);
	return own || type || run.displayName?.trim() || run.id;
}

export function runState(value: string | undefined): SubagentRunState | undefined {
	switch (value) {
		case "queued":
		case "running":
		case "background":
		case "completed":
		case "aborted":
		case "stopped":
		case "steered":
			return value;
		case "error":
		case "failed":
			return "error";
		default:
			return undefined;
	}
}

/** A state that will not change again. `background` is not one: it is still working. */
function isSettled(state: SubagentRunState): boolean {
	return (
		state === "completed" ||
		state === "error" ||
		state === "aborted" ||
		state === "interrupted" ||
		state === "stopped" ||
		state === "steered"
	);
}

function detailsFrom(value: unknown): SubagentDetails | undefined {
	const parsed = SubagentDetailsSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

function noticeFrom(value: unknown): SubagentNotice | undefined {
	const parsed = SubagentNoticeSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * What a collected result says about the helper it was collected for.
 *
 * `get_subagent_result` carries no structured payload at all, only text, and the
 * first two lines of that text are written by the extension rather than by a model:
 *
 *   Agent: <id>
 *   Type: <name> | Status: <status> | Tool uses: 2 | 7.3k token | Duration: 6s
 *
 * Only the id and the status word are taken. Both are exact, and a wording change
 * makes them absent rather than wrong, which leaves the row as it was. The numbers
 * on that line are deliberately ignored: they are rounded for reading, and a total
 * built from them would look measured without being so.
 */
function collectedResult(text: string): {
	agentId?: string;
	state?: SubagentRunState;
	answer?: string;
} {
	const agentId = /^Agent:[ \t]*(\S+)/m.exec(text)?.[1];
	const state = runState(/^Type:.*?\bStatus:[ \t]*([a-z]+)/m.exec(text)?.[1]);
	// The header is three lines and a blank one, then whatever the helper answered.
	const answer = text
		.split(/\n\s*\n/)
		.slice(1)
		.join("\n\n")
		.trim();
	return {
		...(agentId ? { agentId } : {}),
		...(state ? { state } : {}),
		...(answer.length > 0 ? { answer } : {}),
	};
}

function textFromMessage(message: ChatMessage): string {
	return message.content
		.filter(
			(part): part is Extract<ChatMessage["content"][number], { type: "text" }> =>
				part.type === "text",
		)
		.map((part) => part.text)
		.join("");
}

function backgroundIdFromText(text: string): string | undefined {
	const match = text.match(
		/^\s*Agent (?:started|queued|resumed) in background\.[\s\S]*?^Agent ID:\s*(\S+)/m,
	);
	return match?.[1];
}

function hasBackgroundStart(text: string): boolean {
	return /^\s*Agent (?:started|queued|resumed) in background\./m.test(text);
}

function answerFromToolText(text: string): string | undefined {
	if (!text || hasBackgroundStart(text)) return undefined;
	const completed = text.match(/^\s*Agent completed in [^\n]+\n\n([\s\S]*)$/);
	if (completed?.[1]) return completed[1];
	return text;
}

function setIfDefined<T extends keyof SubagentRun>(
	run: MutableRun,
	key: T,
	value: SubagentRun[T],
): void {
	if (value !== undefined) run[key] = value;
}

function applyDuration(run: MutableRun, durationMs: number | undefined, status?: string): void {
	if (durationMs === undefined) return;
	if (status === "background" && durationMs === 0) return;
	setIfDefined(run, "durationMs", durationMs);
}

function applyDetails(
	run: MutableRun,
	details: SubagentDetails,
	bind: (run: MutableRun, id: string) => void,
	spawnedAt?: number,
): void {
	if (details.agentId) bind(run, details.agentId);
	setIfDefined(run, "attempt", details.attempt);
	const state = runState(details.status);
	if (state === "running" && run.startedAt === undefined) {
		setIfDefined(run, "startedAt", finiteNumber(spawnedAt));
	}
	setIfDefined(run, "displayName", details.displayName);
	setIfDefined(run, "description", details.description);
	setIfDefined(run, "type", details.subagentType);
	setIfDefined(run, "activity", details.activity);
	setIfDefined(run, "modelName", details.modelName);
	setIfDefined(run, "tags", details.tags);
	if (details.toolUses !== undefined && (state !== "background" || details.toolUses > 0)) {
		setIfDefined(run, "toolUses", finiteNumber(details.toolUses));
	}
	setIfDefined(run, "turnCount", finiteNumber(details.turnCount));
	setIfDefined(run, "maxTurns", finiteNumber(details.maxTurns));
	if (details.tokens !== undefined && details.tokens.length > 0) {
		setIfDefined(run, "tokens", details.tokens);
	}
	if (details.cost !== undefined && (state !== "background" || details.cost > 0)) {
		setIfDefined(run, "cost", finiteNumber(details.cost));
	}
	applyDuration(run, finiteNumber(details.durationMs), details.status);
	setIfDefined(run, "error", details.error);
	if (state) run.state = state;
	if (state === "background") run.background = true;
}

function applyNotice(
	run: MutableRun,
	notice: SubagentNotice,
	bind: (run: MutableRun, id: string) => void,
	reportedAt?: number,
): void {
	bind(run, notice.id);
	setIfDefined(run, "attempt", notice.attempt);
	setIfDefined(run, "description", notice.description);
	const state = runState(notice.status);
	if (state) run.state = state;
	setIfDefined(run, "toolUses", finiteNumber(notice.toolUses));
	setIfDefined(run, "turnCount", finiteNumber(notice.turnCount));
	setIfDefined(run, "totalTokens", finiteNumber(notice.totalTokens));
	setIfDefined(run, "cost", finiteNumber(notice.totalCost));
	applyDuration(run, finiteNumber(notice.durationMs), notice.status);
	setIfDefined(run, "outputFile", notice.outputFile);
	if (run.result === undefined) setIfDefined(run, "result", notice.resultPreview);
	/*
	 * When it reported, which is the closest thing to when it finished. The notice
	 * carries how long the helper took but never says when it stopped, and a row
	 * with a duration and no end cannot be ordered against the conversation.
	 */
	if (run.completedAt === undefined) setIfDefined(run, "completedAt", reportedAt);
	if (state === "background") run.background = true;
}

/**
 * The messages in the order they were given, which is the conversation's order.
 *
 * Not by `index`. After a compaction the conversation is two halves numbered in
 * different spaces (see `mergeTranscript`): the archive counts from the start of the
 * branch, the live half from the compaction divider, so a live message at index 5 is
 * newer than an archived one at 3442. Sorting by index put a helper's collected
 * result before its own spawn, the check that an answer follows its spawn rejected
 * it, and a helper finished before the compaction read "background" for good.
 */
function orderedMessages(messages: readonly ChatMessage[]): OrderedMessage[] {
	return messages.map((message, position) => ({ message, position }));
}

function latestResults(messages: readonly OrderedMessage[]): Map<string, ToolResultMessage> {
	const results = new Map<string, ToolResultMessage>();
	for (const { message } of messages) {
		if (message.role === "toolResult") results.set(message.toolCallId, message);
	}
	return results;
}

export function subagentRuns(input: {
	messages: readonly ChatMessage[];
	tools: Readonly<Record<string, ToolActivity>>;
	runtimeStartedAt?: number;
	/**
	 * The host's table of helpers, by agent id, when a host is attached. See
	 * `SessionState.agentRuns`. It is the authority on a helper's state; everything
	 * read from the conversation above is what a session with no host has instead.
	 */
	table?: Readonly<Record<string, AgentRun>>;
	workflowRuns?: Readonly<Record<string, WorkflowRun>>;
	usageRequests?: readonly RequestUsageRecord[];
	usageAggregate?: RootUsageAggregate;
}): SubagentRun[] {
	const ordered = orderedMessages(input.messages);
	const results = latestResults(ordered);
	const rows: MutableRun[] = [];
	const spawnTimes = new Map<string, number | undefined>();
	const spawnPositions = new Map<string, number>();
	// Resume reuses the extension ID. Resolve notices to the invocation that existed
	// when they were emitted, not the first invocation ever bound to that ID.
	const runAt = (id: string, position: number): MutableRun | undefined =>
		rows.findLast(
			(run) =>
				(run.agentId === id || run.toolCallId === id) &&
				(run.toolCallId === undefined ||
					(spawnPositions.get(run.toolCallId) ?? Infinity) <= position),
		);

	const bind = (run: MutableRun, id: string): void => {
		run.id = rows.some((other) => other !== run && other.agentId === id)
			? (run.toolCallId ?? id)
			: id;
		// Only the extension supplies an id, so this also says a transcript exists.
		run.agentId = id;
	};

	for (const entry of ordered) {
		if (entry.message.role !== "assistant") continue;
		for (const part of entry.message.content) {
			if (part.type !== "toolCall" || part.name !== SUBAGENT_TOOL_NAME) continue;
			const args = part.arguments;
			const background = args.run_in_background === true;
			const run: MutableRun = {
				id: part.id,
				toolCallId: part.id,
				state: background ? "background" : "queued",
				background,
			};
			setIfDefined(run, "type", textArgument(args, "subagent_type"));
			setIfDefined(run, "displayName", textArgument(args, "name"));
			setIfDefined(run, "description", textArgument(args, "description"));
			setIfDefined(run, "prompt", textArgument(args, "prompt"));
			rows.push(run);
			const timestamp = finiteNumber(entry.message.timestamp);
			spawnTimes.set(part.id, timestamp !== undefined && timestamp > 0 ? timestamp : undefined);
			spawnPositions.set(part.id, entry.position);
		}
	}

	for (const run of rows) {
		const toolCallId = run.toolCallId;
		if (!toolCallId) continue;
		const activity = input.tools[toolCallId];
		const result = results.get(toolCallId);
		if (activity) {
			if (activity.status === "running" && run.state === "queued") {
				run.state = "running";
				setIfDefined(run, "startedAt", spawnTimes.get(toolCallId));
			}
			if (typeof activity.partialResult === "object" && activity.partialResult !== null) {
				if ("details" in activity.partialResult) {
					const details = detailsFrom(activity.partialResult.details);
					if (details) applyDetails(run, details, bind, spawnTimes.get(toolCallId));
				}
			}
			const details = detailsFrom(activity.details);
			if (details) applyDetails(run, details, bind, spawnTimes.get(toolCallId));
			if (activity.status === "error" && runState(details?.status) === undefined) {
				run.state = "error";
				setIfDefined(run, "error", activity.output);
			}
		}
		if (!result) continue;
		const resultText = textFromMessage(result) || activity?.output || "";
		const resultDetails = detailsFrom(result.details);
		if (resultDetails) applyDetails(run, resultDetails, bind, spawnTimes.get(toolCallId));
		const resultAgentId = resultDetails?.agentId ?? backgroundIdFromText(resultText);
		if (resultAgentId) bind(run, resultAgentId);
		if (hasBackgroundStart(resultText) || run.state === "background") {
			run.background = true;
			/*
			 * A backgrounded helper reports nothing at all until it settles, so this
			 * is the only start time there will be. It is the turn that spawned it,
			 * which is honest, and without it a running helper shows no elapsed time.
			 */
			if (run.startedAt === undefined) {
				setIfDefined(run, "startedAt", spawnTimes.get(toolCallId));
			}
			if (
				run.state !== "completed" &&
				run.state !== "error" &&
				run.state !== "aborted" &&
				run.state !== "stopped" &&
				run.state !== "steered"
			) {
				run.state = "background";
			}
		} else if (result.isError) {
			run.state = "error";
			setIfDefined(run, "error", resultText);
		} else if (run.state === "queued" || run.state === "running") {
			run.state = "completed";
		}
		if (result.isError) {
			setIfDefined(run, "error", run.error ?? resultText);
		} else if (run.result === undefined) {
			setIfDefined(run, "result", answerFromToolText(resultText));
		}
	}

	for (const entry of ordered) {
		if (entry.message.role !== "custom") continue;
		if (entry.message.customType !== SUBAGENT_NOTICE_TYPE) continue;
		const notice = noticeFrom(entry.message.details);
		if (!notice) continue;
		const reportedAt = finiteNumber(entry.message.timestamp);
		/*
		 * A grouped notice settles several helpers at once, so every one of them is
		 * applied. Reading only the first left the rest showing as still working.
		 */
		for (const settled of [notice, ...(notice.others ?? [])]) {
			const candidate = runAt(settled.id, entry.position);
			const run =
				settled.attempt === undefined
					? candidate
					: (rows.findLast(
							(row) => row.agentId === settled.id && row.attempt === settled.attempt,
						) ?? (candidate?.attempt === undefined ? candidate : undefined));
			if (run) applyNotice(run, settled, bind, reportedAt);
		}
	}

	/*
	 * A helper whose result the model went and fetched sends no notice: collecting it
	 * suppresses one, by design in the extension. So this call is the only thing that
	 * ever says such a helper finished, and without it a fan-out of three sat at
	 * "background" for the rest of the conversation.
	 */
	for (const entry of ordered) {
		if (entry.message.role !== "assistant") continue;
		for (const part of entry.message.content) {
			if (part.type !== "toolCall" || part.name !== SUBAGENT_RESULT_TOOL_NAME) continue;
			const result = results.get(part.id);
			if (!result || result.isError) continue;
			const collected = collectedResult(textFromMessage(result));
			const asked = textArgument(part.arguments, "agent_id");
			// The id in the answer is exact; the argument may be a handle like "explore".
			const run =
				(collected.agentId ? runAt(collected.agentId, entry.position) : undefined) ??
				(asked ? runAt(asked, entry.position) : undefined);
			if (!run || collected.state === undefined) continue;
			/*
			 * A poll taken while the helper still worked is not news once it has settled.
			 * This pass runs after the notices, so without this an early `wait: false`
			 * check-in would overwrite "completed" with the "running" it saw minutes
			 * earlier, and the row claimed to be working for the rest of the session.
			 */
			if (isSettled(run.state)) continue;
			run.state = collected.state;
			/*
			 * The model can ask before the helper is done, and then this answer says so.
			 * Only a state that will not change again brings an answer and an end time.
			 */
			if (!isSettled(collected.state)) continue;
			setIfDefined(run, "result", run.result ?? collected.answer);
			setIfDefined(run, "completedAt", run.completedAt ?? finiteNumber(result.timestamp));
		}
	}

	/*
	 * The host's table, where there is one. It saw each helper start and end, so it
	 * overrules the conversation on state; the conversation still places the row and
	 * fills anything the table does not carry. Only the latest row for an id takes
	 * it, because a resume reuses the id and the table describes the current run.
	 */
	const covered = new Set<MutableRun>();
	if (input.table) {
		const workflowByChild = new Map<string, WorkflowRun>();
		for (const workflow of Object.values(input.workflowRuns ?? {})) {
			for (const id of workflow.childAgentIds) workflowByChild.set(id, workflow);
		}
		for (const [id, entry] of Object.entries(input.table)) {
			let run = rows.findLast((candidate) => candidate.agentId === id);
			const workflow =
				(entry.workflowId ? input.workflowRuns?.[entry.workflowId] : undefined) ??
				workflowByChild.get(id);
			if (!run && (entry.workflowId || workflow)) {
				run = {
					id,
					agentId: id,
					state: entry.state,
					background: entry.background ?? false,
					...(entry.type ? { type: entry.type } : {}),
					...(entry.description ? { description: entry.description } : {}),
					...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
					...((entry.workflowId ?? workflow?.id)
						? { workflowId: entry.workflowId ?? workflow?.id }
						: {}),
					...(entry.workflowIndex !== undefined ? { workflowIndex: entry.workflowIndex } : {}),
					...(workflow?.name ? { workflowName: workflow.name } : {}),
					...(workflow?.toolCallId ? { workflowToolCallId: workflow.toolCallId } : {}),
				};
				rows.push(run);
			}
			if (!run) continue;
			/*
			 * A run that started before this row was spawned is an earlier run under the
			 * same id. A foreground resume reports nothing to the table, so without this
			 * the previous run's ending would be written over the resumed one's.
			 */
			const spawnedAt = run.toolCallId ? spawnTimes.get(run.toolCallId) : undefined;
			if (entry.startedAt !== undefined && spawnedAt !== undefined && entry.startedAt < spawnedAt) {
				continue;
			}
			covered.add(run);
			run.state = entry.state === "running" && run.background ? "background" : entry.state;
			if (entry.background) run.background = true;
			setIfDefined(run, "workflowId", entry.workflowId ?? workflow?.id ?? run.workflowId);
			setIfDefined(run, "workflowIndex", entry.workflowIndex ?? run.workflowIndex);
			setIfDefined(run, "workflowName", workflow?.name ?? run.workflowName);
			setIfDefined(run, "workflowToolCallId", workflow?.toolCallId ?? run.workflowToolCallId);
			setIfDefined(run, "startedAt", entry.startedAt ?? run.startedAt);
			setIfDefined(run, "completedAt", entry.completedAt ?? run.completedAt);
			setIfDefined(run, "durationMs", entry.durationMs ?? run.durationMs);
			setIfDefined(run, "toolUses", entry.toolUses ?? run.toolUses);
			setIfDefined(run, "routing", entry.routing);
			setIfDefined(run, "totalTokens", entry.totalTokens ?? run.totalTokens);
			setIfDefined(run, "result", run.result ?? entry.resultPreview);
			setIfDefined(run, "error", entry.error ?? run.error);
			if (!isSettled(run.state) && entry.checkin) run.activity = entry.checkin;
		}
	}

	for (const run of rows) {
		const startedAt =
			run.startedAt ?? (run.toolCallId ? spawnTimes.get(run.toolCallId) : undefined);
		if (
			!covered.has(run) &&
			!isSettled(run.state) &&
			startedAt !== undefined &&
			input.runtimeStartedAt !== undefined &&
			startedAt < input.runtimeStartedAt
		) {
			run.state = "interrupted";
			run.activity = "Agent runtime restarted; no completion was recorded.";
			// We know it no longer runs, not the exact instant it stopped.
			run.durationMs = undefined;
			run.completedAt = undefined;
		}
	}

	const rowsPerAgent = new Map<string, number>();
	for (const run of rows)
		if (run.agentId) rowsPerAgent.set(run.agentId, (rowsPerAgent.get(run.agentId) ?? 0) + 1);
	for (const run of rows) {
		if (!run.agentId) continue;
		if (input.usageRequests === undefined) {
			// Without request records, the extension's figures are lifetime totals, which repeat across a resumed agent's rows.
			if (run.attempt === undefined && (rowsPerAgent.get(run.agentId) ?? 0) > 1) {
				run.tokens = undefined;
				run.totalTokens = undefined;
				run.cost = undefined;
				run.unknownUsage = true;
				run.unknownCost = true;
			}
			continue;
		}
		const records = input.usageRequests.filter(
			(record) => record.childAgentId === run.agentId && record.attempt === run.attempt,
		);
		if (run.attempt === undefined || !records.length) {
			run.tokens = undefined;
			run.totalTokens = undefined;
			run.cost = undefined;
			run.unknownUsage = true;
			run.unknownCost = true;
			continue;
		}
		const incomplete =
			input.usageRequests.length >= 256 ||
			(input.usageAggregate?.requests ?? 0) > input.usageRequests.length;
		const unique = [...new Map(records.map((record) => [record.requestId, record])).values()];
		run.tokens = undefined;
		run.totalTokens = unique.reduce((total, record) => total + (record.tokens?.total ?? 0), 0);
		run.unknownUsage = incomplete || unique.some((record) => record.tokens === undefined);
		run.unknownCost = incomplete || unique.some((record) => record.cost === undefined);
		run.cost = run.unknownCost
			? undefined
			: unique.reduce((total, record) => total + (record.cost ?? 0), 0);
	}

	return rows.map(({ ...run }) => run);
}
