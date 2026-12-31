/**
 * Reading omp's `hub` tool results.
 *
 * `hub` is omp's coordination tool: it waits on background jobs, cancels them, lists
 * them, and also messages peer agents and supervises long-running processes. Its text
 * output is a markdown report built for a model to read, and for the job ops that
 * report wraps each helper's answer in a `<task-result>` envelope.
 *
 * None of that has to be parsed out of the text, because the same result carries a
 * structured `details` payload — the one omp's own terminal UI renders from. This file
 * narrows that payload and unwraps the one envelope that is still text inside it.
 */

/** One background job — a helper agent or a backgrounded shell command. */
export type HubJob = {
	id: string;
	/** "task" for a helper agent, "bash" for a backgrounded command. */
	type?: string;
	/** running · completed · failed · cancelled */
	status: string;
	label?: string;
	durationMs?: number;
	/** The model the job actually ran on, reasoning suffix included. */
	resolvedModel?: string;
	resultText?: string;
	errorText?: string;
};

/**
 * A live helper with no job row of its own.
 *
 * omp reports these separately: an agent woken by a message, or one started by a
 * different agent, is running without being one of this caller's jobs. Left out, a
 * snapshot would claim the system is idle while work is going on.
 */
export type HubAgent = { id: string; parentId?: string; activity?: string; ageMs?: number };

/** The `details` payload of a `hub` job op. */
export type HubJobsDetails = {
	op: string;
	jobs: HubJob[];
	agents: HubAgent[];
	cancelled: { id: string; status: string }[];
};

/** The ops that report on jobs. The rest of `hub` — messaging, processes — is not this shape. */
const JOB_OPS = new Set(["wait", "cancel", "jobs"]);

const str = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

function readJob(value: unknown): HubJob | undefined {
	if (!value || typeof value !== "object") return undefined;
	const row = value as Record<string, unknown>;
	const id = str(row.id);
	if (!id) return undefined;
	const type = str(row.type);
	const label = str(row.label);
	const resolvedModel = str(row.resolvedModel);
	const resultText = str(row.resultText);
	const errorText = str(row.errorText);
	return {
		id,
		status: str(row.status) ?? "",
		...(type ? { type } : {}),
		...(label ? { label } : {}),
		...(typeof row.durationMs === "number" ? { durationMs: row.durationMs } : {}),
		...(resolvedModel ? { resolvedModel } : {}),
		...(resultText ? { resultText } : {}),
		...(errorText ? { errorText } : {}),
	};
}

/**
 * Narrow an unknown `hub` result payload to its job snapshot.
 *
 * Returns null for everything else — a `wait` that came back with a peer message, a
 * process op, an omp version that changes the shape — so those keep falling back to
 * the text report rather than being rendered as an empty list. An empty snapshot is
 * null for the same reason: "No background jobs." is a better line than no lines.
 */
export function asHubJobs(details: unknown): HubJobsDetails | null {
	if (!details || typeof details !== "object") return null;
	const record = details as Record<string, unknown>;
	const op = str(record.op);
	if (!op || !JOB_OPS.has(op)) return null;

	const jobs: HubJob[] = [];
	if (Array.isArray(record.jobs)) {
		for (const entry of record.jobs) {
			const job = readJob(entry);
			if (job) jobs.push(job);
		}
	}

	const agents: HubAgent[] = [];
	if (Array.isArray(record.agents)) {
		for (const entry of record.agents) {
			if (!entry || typeof entry !== "object") continue;
			const row = entry as Record<string, unknown>;
			const id = str(row.id);
			if (!id) continue;
			const parentId = str(row.parentId);
			const activity = str(row.activity);
			agents.push({
				id,
				...(parentId ? { parentId } : {}),
				...(activity ? { activity } : {}),
				...(typeof row.ageMs === "number" ? { ageMs: row.ageMs } : {}),
			});
		}
	}

	const cancelled: { id: string; status: string }[] = [];
	if (Array.isArray(record.cancelled)) {
		for (const entry of record.cancelled) {
			if (!entry || typeof entry !== "object") continue;
			const row = entry as Record<string, unknown>;
			const id = str(row.id);
			if (id) cancelled.push({ id, status: str(row.status) ?? "" });
		}
	}

	if (jobs.length === 0 && agents.length === 0 && cancelled.length === 0) return null;
	return { op, jobs, agents, cancelled };
}

const SECTION = /<(output|preview|abort-reason|merge-summary)(?:\s[^>]*)?>\n?([\s\S]*?)\n?<\/\1>/g;

/**
 * The answer inside a `<task-result>` envelope.
 *
 * When a helper finishes, omp wraps its answer in
 * `<task-result id=… agent=… status=… duration=…>` with a `<meta lines= size= />` tag,
 * the answer in `<output>` (or `<preview>` when it was too long to inline), and a
 * trailing sentence outside the envelope telling the model it may message the helper
 * again. All of that is addressed to the model: the id, status and duration are shown
 * on the row already, and this UI has a link into the helper's transcript, so the
 * follow-up instruction is advice a reader cannot act on.
 *
 * `<abort-reason>` and `<merge-summary>` are kept, unlike in omp's own terminal view
 * which takes only the output. For a job that stopped early the reason *is* the
 * result, and dropping it would leave an aborted job looking like it returned nothing.
 *
 * Text that is not an envelope is returned untouched, as is an envelope with no
 * section this recognises — better the raw thing than a blank.
 */
export function unwrapTaskResult(text: string): string {
	if (!text.startsWith("<task-result")) return text;

	const parts: string[] = [];
	for (const match of text.matchAll(SECTION)) {
		const body = match[2]?.trim();
		if (body)
			parts.push(match[1] === "output" || match[1] === "preview" ? body : `${match[1]}: ${body}`);
	}
	return parts.length > 0 ? parts.join("\n\n") : text;
}

/**
 * Nothing has happened yet: every job is still running and nothing was cancelled.
 *
 * omp calls these results useless and elides them when it saves the session, and its
 * terminal view lets the next `hub` call take the same spot rather than stacking one
 * "still waiting" block per poll. A long wait can produce a lot of them.
 */
export function isWaitingPoll(details: HubJobsDetails): boolean {
	return (
		details.jobs.length > 0 &&
		details.cancelled.length === 0 &&
		details.jobs.every((job) => job.status === "running")
	);
}

/** A duration, in the same steps omp's own view uses. */
export function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1_000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/** One line saying what a folded `hub` card is holding. */
export function summarizeHubJobs(details: HubJobsDetails): string {
	const counts = new Map<string, number>();
	for (const job of details.jobs) counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
	const parts = [...counts].map(([status, count]) => `${count} ${status}`);
	if (details.cancelled.length > 0) parts.push(`${details.cancelled.length} cancelled`);
	if (details.agents.length > 0) parts.push(`${details.agents.length} other running`);
	return parts.length > 0 ? parts.join(", ") : "nothing to report";
}

/** What a `hub` call was asked to do, for the line under the tool name. */
export function summarizeHubCall(args: Record<string, unknown>): string | undefined {
	const op = str(args.op);
	if (!op) return undefined;
	const ids = Array.isArray(args.ids)
		? args.ids.filter((id): id is string => typeof id === "string")
		: [];

	switch (op) {
		case "wait":
			if (ids.length === 1) return `wait for ${ids[0]}`;
			if (ids.length > 1) return `wait for ${ids.length} jobs`;
			return "wait for anything to happen";
		case "cancel":
			if (ids.length === 1) return `cancel ${ids[0]}`;
			if (ids.length > 1) return `cancel ${ids.length} jobs`;
			return "cancel";
		case "jobs":
			return "list background jobs";
		default:
			// Messaging and process ops carry their own arguments; leaving them
			// unsummarised keeps the argument dump, which is all there is for them.
			return undefined;
	}
}

/**
 * One field of a helper's structured answer.
 *
 * Exactly one of `text`, `fields` or `code` is set: a leaf value, a nested object, or
 * something with no field structure of its own.
 */
export type YieldField = {
	key: string;
	/** A leaf value, shown with the line breaks inside it intact. */
	text?: string;
	/** A nested object, shown as its own field list rather than flattened away. */
	fields?: YieldField[];
	/** A list, or anything else with no fields, shown as JSON. */
	code?: string;
};

/**
 * An answer's fields, when it was written as an object rather than as prose.
 *
 * omp lets a subagent yield a structure — `{ summary, files, architecture }`, or a
 * `yield` call's `{ result: { data: { command, stdout } } }`. Serialized into a block
 * that is what you read: braces, quoted keys, and every newline inside a value written
 * out as a literal `\n`. It is a structure, so it is shown as one.
 *
 * Nesting is kept as nesting rather than dumped as JSON at the second level, because
 * where an agent puts its answer is its own choice and one wrapper deep is common.
 * Lists stay lists: running `["a.ts", "b.ts"]` together as text would read as a
 * sentence it never was.
 *
 * Returns nothing for anything that is not an object, so prose, a log or a diff is
 * left exactly as it arrived.
 */
export function fieldsOf(value: unknown): YieldField[] | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;

	const fields: YieldField[] = [];
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (item === null || item === undefined) continue;

		if (typeof item === "object" && !Array.isArray(item)) {
			const nested = fieldsOf(item);
			if (nested) fields.push({ key, fields: nested });
			continue;
		}
		if (Array.isArray(item)) {
			if (item.length === 0) continue;
			fields.push({ key, code: JSON.stringify(item, null, 2) });
			continue;
		}

		const rendered = String(item);
		if (rendered.trim().length === 0) continue;
		fields.push({ key, text: rendered });
	}

	return fields.length > 0 ? fields : null;
}

/** The same, for an answer that arrived as text. */
export function asYieldFields(text: string): YieldField[] | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		return fieldsOf(JSON.parse(trimmed));
	} catch {
		return null;
	}
}
