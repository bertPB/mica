import {
	folderName,
	gitHubRefUrl,
	MESSAGE_THREAD_TOOL_NAME,
	START_THREAD_TOOL_NAME,
	type ThreadToolDetails,
	ThreadToolDetailsSchema,
} from "@mica/protocol";
import { clsx } from "clsx";
import type { ComponentProps, ReactNode } from "react";
import { useGitHubDetails } from "../lib/github-interactions";
import { type ThreadEntry, type ThreadGroup, threadEntry, threadsOf } from "../lib/projects.ts";
import { formatRelativeShort, projectLabel } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import { GitHubLink } from "./GitHubSession.tsx";
import { ForwardGlyph, NewGlyph, PcGlyph } from "./icons.tsx";
import { WorkRow } from "./WorkRow.tsx";

const DOTS: Record<ThreadGroup, string> = {
	waiting: "status-dot--blocked",
	review: "status-dot--finished",
	working: "status-dot--ambient",
	queued: "thread-row__dot--queued",
	done: "status-dot--idle",
};

export function ThreadRow({
	entry,
	selected = false,
	onOpen,
	action,
}: {
	entry: ThreadEntry;
	selected?: boolean;
	onOpen: (sessionId: string) => void;
	action?: ReactNode;
}) {
	const { thread, session, group, pull } = entry;
	const sessionId = thread.sessionId;
	const questions = useStore((state) =>
		sessionId ? (state.asks[sessionId]?.questions.length ?? 0) : 0,
	);
	return (
		<div
			className="pane-row pane-row--item thread-row"
			data-selected={selected || undefined}
			data-group={group}
		>
			<button
				type="button"
				className="thread-row__open"
				disabled={!sessionId}
				onClick={() => sessionId && onOpen(sessionId)}
			>
				<span className="thread-row__mark">
					<span className={clsx("status-dot", DOTS[group])} />
				</span>
				<span className="thread-row__main">
					<span className="thread-row__title">{thread.title}</span>
					{group === "waiting" && thread.detail ? (
						<span className="thread-row__detail">{thread.detail}</span>
					) : thread.waitsFor || thread.detail ? (
						<span className="thread-row__waits">
							{thread.waitsFor ? `Waiting for ${thread.waitsFor}` : thread.detail}
						</span>
					) : (
						<span
							className="thread-row__place"
							title={folderName(thread.target ?? thread.repoRoot)}
						>
							{thread.target ? <PcGlyph size={13} /> : null}
							{session?.target?.cwd.split("\\").at(-1) ??
								session?.worktree ??
								projectLabel(thread.repoRoot)}
						</span>
					)}
				</span>
			</button>
			{pull ? <GitHubLink href={gitHubRefUrl(pull)} compact sessionId={sessionId} /> : null}
			<span className="thread-row__tail">
				{questions > 0 ? (
					<span className="thread-row__asks">asks {questions}</span>
				) : session ? (
					<span className="thread-row__age">{formatRelativeShort(session.modifiedAt)}</span>
				) : null}
				{action}
			</span>
		</div>
	);
}

const openThread = (sessionId: string): void =>
	void useStore.getState().selectSession(sessionId, { attach: "deferred" });

type ThreadCall = ThreadToolDetails & { started: boolean };

/** What a finished call did to a thread, when it started or messaged one. */
export function threadCall(
	activity: { toolName: string; details?: unknown } | undefined,
): ThreadCall | undefined {
	if (
		activity?.toolName !== START_THREAD_TOOL_NAME &&
		activity?.toolName !== MESSAGE_THREAD_TOOL_NAME
	)
		return undefined;
	const parsed = ThreadToolDetailsSchema.safeParse(activity.details);
	return parsed.success
		? { ...parsed.data, started: activity.toolName === START_THREAD_TOOL_NAME }
		: undefined;
}

/** What the coordinator handed out in this stretch of its turn, each row live. */
export function ThreadReferences({ calls }: { calls: readonly ThreadCall[] }) {
	const projects = useStore((state) => state.projects);
	const sessions = useStore((state) => state.sessions);
	const github = useGitHubDetails((state) => state.items);
	const current = projects.flatMap(threadsOf);
	const threadOf = ({ threadId }: ThreadCall) => current.find(({ id }) => id === threadId);
	const rows = calls.flatMap((call) => {
		const thread = call.started && threadOf(call);
		return thread ? [threadEntry(thread, sessions, github)] : [];
	});
	// An archived thread has left the project, so what is left of its start is a line.
	const lines = calls.filter((call) => !call.started || !threadOf(call));
	return (
		<>
			{rows.length > 0 ? (
				<div className="thread-card">
					{rows.map((entry) => (
						<ThreadRow key={entry.thread.id} entry={entry} onOpen={openThread} />
					))}
				</div>
			) : null}
			{lines.map(({ started, threadId, title }, index) => (
				<ThreadLine
					// biome-ignore lint/suspicious/noArrayIndexKey: one thread can be messaged twice in a turn.
					key={index}
					glyph={started ? <NewGlyph size={14} /> : <ForwardGlyph size={14} />}
					label={started ? "Started a thread" : "Messaged"}
					threadId={threadId}
					title={title}
				/>
			))}
		</>
	);
}

/** One event about a thread in the coordinator's transcript. */
export function ThreadLine({
	threadId,
	title,
	...row
}: Pick<ComponentProps<typeof WorkRow>, "glyph" | "label" | "tone"> & {
	threadId: string;
	title: string;
}) {
	const thread = useStore((state) =>
		state.projects.flatMap(threadsOf).find((candidate) => candidate.id === threadId),
	);
	const sessionId = thread?.sessionId;
	return (
		<WorkRow {...row} onOpen={sessionId ? () => openThread(sessionId) : undefined}>
			{thread?.title ?? title}
		</WorkRow>
	);
}
