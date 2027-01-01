import type { SubagentNotice } from "@mica/protocol";
import type { ReactNode } from "react";
import type { Notice } from "../lib/notices.ts";
import { helperName, runState, type SubagentRun } from "../lib/subagent-runs.ts";
import { HelperRow, helperFailed } from "./HelperRow.tsx";
import { AskStepGlyph, CaretDownGlyph, CheckGlyph, DismissGlyph, ServicesGlyph } from "./icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { ThreadLine } from "./ProjectThreads.tsx";
import { TranscriptDetails } from "./TranscriptDetails.tsx";
import { watchFailed } from "./WatchRow.tsx";
import { WorkRow } from "./WorkRow.tsx";

type OpenRun = ((run: SubagentRun) => void) | undefined;

function HelperNotice({
	details,
	runs,
	onOpen,
}: {
	details: SubagentNotice;
	runs: readonly SubagentRun[];
	onOpen: OpenRun;
}) {
	const state = runState(details.status) ?? "completed";
	const run =
		runs.find((candidate) => candidate.id === details.id) ??
		({
			id: details.id,
			toolCallId: details.id,
			state,
			background: false,
			...(details.description ? { description: details.description } : {}),
			...(details.durationMs !== undefined ? { durationMs: details.durationMs } : {}),
			...(details.outputFile ? { outputFile: details.outputFile } : {}),
		} satisfies SubagentRun);
	return (
		<HelperRow
			state={state}
			label={
				helperFailed(state)
					? "Helper failed"
					: state === "stopped"
						? "Helper stopped"
						: "Helper finished"
			}
			durationMs={details.durationMs}
			onOpen={onOpen && (() => onOpen(run))}
		>
			{helperName(run)}
		</HelperRow>
	);
}

/** Something that applies to everything below it, set into a hairline across the column. */
export function TurnRule({ title, children }: { title?: string | undefined; children: ReactNode }) {
	return (
		<p className="turn-rule" title={title}>
			<span className="turn-rule__copy">{children}</span>
		</p>
	);
}

function CompactionRule({
	id,
	summary,
	revealed,
}: {
	id: string;
	summary: string;
	revealed: boolean;
}) {
	const label = "Older messages compacted";
	if (summary.trim() === "") return <TurnRule>{label}</TurnRule>;
	return (
		<TranscriptDetails disclosureKey={`compaction:${id}`} open={revealed || undefined}>
			<summary className="turn-rule">
				<span className="turn-rule__copy">
					{label}
					<CaretDownGlyph className="turn-rule__caret" size={10} />
				</span>
			</summary>
			<div className="turn-rule__body">
				<Markdown text={summary} />
			</div>
		</TranscriptDetails>
	);
}

/** What an extension wrote into the conversation, as one line. */
export function NoticeView({
	id,
	notice,
	runs = [],
	revealed = false,
	onOpenSubagent,
}: {
	/** The message the notice came from. */
	id: string;
	notice: Notice;
	runs?: readonly SubagentRun[];
	/** Something was found in it, so what it folds is shown. */
	revealed?: boolean;
	onOpenSubagent?: OpenRun;
}) {
	switch (notice.kind) {
		case "compaction":
			return <CompactionRule id={id} summary={notice.details.summary} revealed={revealed} />;
		case "thread": {
			const { failed, threadId, title } = notice.report;
			return (
				<ThreadLine
					glyph={failed ? <DismissGlyph size={14} /> : <CheckGlyph size={14} />}
					label={failed ? "Thread failed" : "Thread finished"}
					tone={failed ? "failed" : undefined}
					threadId={threadId}
					title={title}
				/>
			);
		}
		case "helpers":
			return notice.helpers.map((details) => (
				<HelperNotice key={details.id} details={details} runs={runs} onOpen={onOpenSubagent} />
			));
		case "checkin": {
			const run = notice.agentId
				? runs.find((candidate) => candidate.agentId === notice.agentId)
				: undefined;
			return (
				<WorkRow
					glyph={<AskStepGlyph size={15} />}
					label={notice.name ? `Check on ${notice.name}` : "Check on a helper"}
					tone="waiting"
					onOpen={run && onOpenSubagent && (() => onOpenSubagent(run))}
				>
					{notice.verdict}
				</WorkRow>
			);
		}
		case "watch": {
			const { label, status, job } = notice.watch;
			if (notice.silentMinutes !== undefined)
				return (
					<WorkRow
						glyph={<AskStepGlyph size={15} />}
						label={`Job silent for ${notice.silentMinutes} minutes`}
						tone="waiting"
					>
						{label}
					</WorkRow>
				);
			const failed = watchFailed(notice.watch);
			const outcome = status === "passed" ? "finished" : status.replace("_", " ");
			return (
				<WorkRow
					glyph={status === "passed" ? <CheckGlyph size={14} /> : <DismissGlyph size={14} />}
					label={`${job ? "Job" : "Watch"} ${outcome}`}
					tone={failed ? "failed" : undefined}
				>
					{label}
				</WorkRow>
			);
		}
		case "event":
			return <WorkRow glyph={<ServicesGlyph size={15} />} label={notice.text} />;
	}
}
