import type { ReactNode } from "react";
import { formatDurationMs } from "../lib/active-work.ts";
import type { SubagentRunState } from "../lib/subagent-runs.ts";
import { CheckGlyph, DismissGlyph, StopGlyph } from "./icons.tsx";
import { WorkRow } from "./WorkRow.tsx";

export function helperFailed(state: SubagentRunState | "unavailable"): boolean {
	return state === "error" || state === "aborted" || state === "interrupted";
}

export function HelperMark({ state }: { state: SubagentRunState | "unavailable" }) {
	if (state === "queued" || state === "unavailable")
		return <span className="status-dot status-dot--idle" />;
	if (helperFailed(state)) return <DismissGlyph size={14} />;
	if (state === "stopped") return <StopGlyph size={11} />;
	if (state === "completed" || state === "steered") return <CheckGlyph size={14} />;
	return <span className="status-dot status-dot--ambient" />;
}

/** One helper as a line of work, wherever the transcript names it. */
export function HelperRow({
	state,
	label,
	children,
	durationMs,
	onOpen,
}: {
	state: SubagentRunState;
	label: string;
	children?: ReactNode;
	durationMs?: number | undefined;
	onOpen?: (() => void) | undefined;
}) {
	return (
		<WorkRow
			glyph={<HelperMark state={state} />}
			label={label}
			tone={helperFailed(state) ? "failed" : undefined}
			time={formatDurationMs(durationMs)}
			onOpen={onOpen}
		>
			{children}
		</WorkRow>
	);
}
