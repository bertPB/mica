/**
 * What a helper reported spending, taken from the conversation it reported into.
 *
 * A helper runs in a session of its own, so nothing it spends reaches the totals the
 * agent keeps for the conversation that started it. It does say what it spent, in one
 * of two places depending on how it ran, and both are ordinary session events:
 *
 *  - a helper that ran in the foreground puts its figures on the finished tool call;
 *  - a helper that was backgrounded sends a notice when it settles, and one notice can
 *    settle a group of them.
 *
 * Every figure here is the extension's own. Nothing is inferred and nothing is parsed
 * out of wording: a foreground helper reports its tokens as text like "7.3k token", so
 * its tokens are left out rather than guessed at. Cost is a number in both shapes.
 *
 * A helper whose result the model collects with `get_subagent_result` reports nothing
 * here at all, because collecting suppresses its notice and that tool answers in text
 * with rounded figures. Its state is settled from that text where the interface reads
 * it; its cost is left out for the same reason its tokens are.
 *
 * One assumption, worth knowing if a figure ever looks doubled: the extension can also
 * report a helper's spend into the parent's own totals, by hanging usage on the tool
 * result, which base Pi folds into `getSessionStats()`. Then the turn's own cost would
 * already include the helper and this figure would repeat it. It is off by default
 * (`let reportUsage = false`) and it is set in the extension's own settings file, which
 * our panel does not read, so today the two never overlap.
 */
import {
	type SessionEvent,
	SUBAGENT_NOTICE_TYPE,
	SUBAGENT_TOOL_NAME,
	SubagentDetailsSchema,
	SubagentNoticeSchema,
} from "@mica/protocol";

/**
 * One helper's report.
 *
 * `tokens` is absent when it only ever gave wording. `cost` is absent when the
 * report carried none, which is not the same as costing nothing: an absent figure
 * used to be read as zero, and since a later report replaces an earlier one, a
 * notice with tokens but no cost could erase a cost already collected.
 */
export type HelperSpend = {
	/** The extension's id for the helper, which is what stops it being counted twice. */
	agentId: string;
	cost?: number;
	tokens?: number;
};

function finite(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A settled helper has a status that will not change again.
 *
 * `background` is the one to skip: it means the call returned and the helper carried
 * on, so its figures are not final and its notice is still to come.
 */
function settled(status: string | undefined): boolean {
	return (
		status === "completed" ||
		status === "error" ||
		status === "aborted" ||
		status === "stopped" ||
		status === "steered"
	);
}

/**
 * The helpers this event reports, which is usually none.
 *
 * Called for every session event, so it answers on the event's own type before it
 * parses anything.
 */
export function helperSpendFrom(event: SessionEvent): HelperSpend[] {
	if (event.type === "tool.end") {
		/*
		 * A failed call still spent money, and often the most of it: a helper that ran
		 * a long time before erroring is an expensive one. `settled` below already
		 * accepts `error`, `aborted` and `stopped`, so refusing the event on `isError`
		 * contradicted it and dropped exactly those from the record while the fleet bar
		 * went on counting them.
		 */
		if (event.toolName !== SUBAGENT_TOOL_NAME) return [];
		const parsed = SubagentDetailsSchema.safeParse(event.details);
		if (!parsed.success) return [];
		const details = parsed.data;
		const cost = finite(details.cost);
		if (details.agentId === undefined || cost === undefined || !settled(details.status)) return [];
		// Tokens are wording here, so only the cost is carried.
		return [{ agentId: details.agentId, cost }];
	}

	if (event.type === "message.end" && event.message.role === "custom") {
		if (event.message.customType !== SUBAGENT_NOTICE_TYPE) return [];
		const parsed = SubagentNoticeSchema.safeParse(event.message.details);
		if (!parsed.success) return [];
		const notice = parsed.data;
		const reported = [notice, ...(notice.others ?? [])];
		const spends: HelperSpend[] = [];
		for (const entry of reported) {
			/*
			 * Absent is not zero. `totalCost` is optional in the extension's payload, and
			 * reading a missing one as nothing meant a notice could overwrite a cost the
			 * settled call had already reported.
			 */
			const cost = finite(entry.totalCost);
			const tokens = finite(entry.totalTokens);
			spends.push({
				agentId: entry.id,
				...(cost !== undefined ? { cost } : {}),
				...(tokens !== undefined ? { tokens } : {}),
			});
		}
		return spends;
	}

	return [];
}
