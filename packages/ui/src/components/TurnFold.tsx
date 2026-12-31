import { clsx } from "clsx";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { memo, useEffect, useMemo, useState } from "react";
import { formatDurationMs, formatElapsed } from "../lib/active-work.ts";
import { trace } from "../lib/debug-flags.ts";
import { motionTransition } from "../lib/motion.ts";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import type { ToolActivity, ToolResultMessage } from "../lib/timeline.ts";
import { useTranscriptDisclosure } from "../lib/transcript-disclosure.ts";
import {
	commandPurpose,
	type FoldedRun,
	type FoldedStep,
	foldRun,
	outputPeek,
	type RunLabel,
	runLabel,
	type StepGlyph,
	stepGlyph,
	stepLocation,
	stepTarget,
	toolWords,
} from "../lib/turn-fold.ts";
import type { RunCall } from "../lib/turns.ts";
import {
	AskStepGlyph,
	CaretDownGlyph,
	CheckGlyph,
	DismissGlyph,
	EditGlyph,
	OtherStepGlyph,
	ReadStepGlyph,
	SearchGlyph,
	TerminalGlyph,
} from "./icons.tsx";
import { MachinePlace, useHomePc } from "./MachinePlace.tsx";
import { ToolCard } from "./ToolCard.tsx";

export function nextDisclosureChoice(expandAll: boolean, open: boolean): boolean | undefined {
	return expandAll ? undefined : !open;
}

const STEP_GLYPHS: Record<StepGlyph, typeof SearchGlyph> = {
	asked: AskStepGlyph,
	wrote: EditGlyph,
	ran: TerminalGlyph,
	searched: SearchGlyph,
	read: ReadStepGlyph,
	other: OtherStepGlyph,
};

/** The live row's verb, for the kinds of step whose target says the rest. */
const PRESENT: Partial<Record<StepGlyph, string>> = {
	asked: "Asking",
	wrote: "Editing",
	ran: "Running",
	searched: "Searching",
	read: "Reading",
};

/** The tools a run used, once each, for a run whose steps name nothing. */
function toolNames(run: FoldedRun): string {
	const names = run.hidden
		.concat(run.ledger)
		.flatMap((step) => (step.preparing ? [] : [toolWords(step.verb).past]));
	return [...new Set(names)].join(", ");
}

function LineCount({ added, removed }: { added: number; removed?: number | undefined }) {
	return (
		<span className="turn-fold__diff">
			<span className="turn-fold__added">+{added}</span>
			{removed ? (
				<>
					{" "}
					<span className="turn-fold__removed">−{removed}</span>
				</>
			) : null}
		</span>
	);
}

function RunLead({ run, live }: { run: FoldedRun; live: boolean }) {
	if (live) return <span className="live-row__mark status-dot--ambient" aria-hidden="true" />;
	const Glyph = run.endedOnFailure
		? DismissGlyph
		: run.done === run.total
			? CheckGlyph
			: OtherStepGlyph;
	return (
		<span className="work-row__glyph" aria-hidden="true">
			<Glyph size={14} />
		</span>
	);
}

function SettledCopy({ run, label }: { run: FoldedRun; label?: RunLabel }) {
	const last = run.latest;
	const purpose = last && commandPurpose(last);
	const target = last
		? purpose || (last.kind === "ran" && stepTarget(last)) || toolWords(last.verb).past
		: undefined;
	const failed = run.endedOnFailure === true && target !== undefined;
	/* The label of a run of one step already says what failed. */
	const named = run.total === 1 || target === label?.object || target === label?.verb;

	return (
		<>
			<span className="work-row__label">
				{label
					? [label.verb, label.object].filter(Boolean).join(" ")
					: toolNames(run) || "Tool activity"}
			</span>
			{label?.added !== undefined ? (
				<LineCount added={label.added} removed={label.removed} />
			) : null}
			{failed ? (
				<span className="turn-fold__failure">
					{named ? null : (
						<span className={purpose ? "turn-fold__failed-purpose" : "turn-fold__failed-target"}>
							{target}
						</span>
					)}
					<span>failed</span>
				</span>
			) : null}
		</>
	);
}

function RunCopy({ run, live, label }: { run: FoldedRun; live: boolean; label?: RunLabel }) {
	const latest = run.current ?? run.latest;
	const key = live ? `live:${latest?.toolCallId ?? "preparing"}` : "settled";
	const transition = typeof document !== "undefined" ? motionTransition("slide") : undefined;
	const preparing = latest?.preparing ?? true;
	const target = latest && !preparing ? stepTarget(latest) : undefined;
	// "Running the tests" stands after the row's own "Running".
	const summary =
		latest?.kind === "ran" ? latest.summary?.replace(/^running (?=\S)/i, "") : latest?.summary;

	return (
		<span className="turn-fold__copy-stack">
			<AnimatePresence initial={false} mode="sync">
				<m.span
					key={key}
					className="turn-fold__copy-layer"
					initial={{ opacity: 0, clipPath: "inset(0 100% 0 0)" }}
					animate={{ opacity: 1, clipPath: "inset(0)" }}
					exit={{ opacity: 0, clipPath: "inset(0 0 0 100%)" }}
					transition={transition}
				>
					{live ? (
						<>
							<span className="live-row__verb">
								{latest && !preparing
									? (PRESENT[stepGlyph(latest)] ?? toolWords(latest.verb).present)
									: "Preparing a tool call"}
							</span>
							{!preparing && (summary || target) ? (
								<span className={summary ? "live-row__intent" : "live-row__target"}>
									{summary ?? target}
								</span>
							) : null}
						</>
					) : (
						<SettledCopy run={run} {...(label ? { label } : {})} />
					)}
				</m.span>
			</AnimatePresence>
		</span>
	);
}

/** The newest output of a command that takes a while, in a fixed height so new lines move nothing. */
function OutputPeek({ text }: { text: string | undefined }) {
	return (
		<AnimatePresence initial={false}>
			{text === undefined ? null : (
				<m.div
					className="turn-fold__peek"
					initial={{ height: 0, opacity: 0 }}
					animate={{ height: "auto", opacity: 1 }}
					exit={{ height: 0, opacity: 0 }}
					transition={typeof document !== "undefined" ? motionTransition("move") : undefined}
				>
					<pre className="turn-fold__peek-lines">{text}</pre>
				</m.div>
			)}
		</AnimatePresence>
	);
}

/** A turn's tool calls, folded to one row. */
export const TurnFold = memo(function TurnFold({
	calls,
	results,
	tools,
	runs = [],
	onOpenSubagent,
	settled,
	live,
	now,
	revealCallId,
	openState,
	onOpenStateChange,
	flashedMessageId,
	expandAll = false,
	openStep,
	onOpenStepChange,
	entering = false,
}: {
	/** The run's calls, in the order they were made. */
	calls: readonly RunCall[];
	results: ReadonlyMap<string, ToolResultMessage>;
	tools: Record<string, ToolActivity>;
	runs?: readonly SubagentRun[];
	onOpenSubagent?: (run: SubagentRun) => void;
	/** Tool calls the agent has already carried on past. Their failures fold away. */
	settled?: ReadonlySet<string>;
	/** This run is the newest thing in a turn the agent has not finished. */
	live: boolean;
	/** Ticks once a second while the run is live, so the elapsed field moves. */
	now: number;
	/** A call the reader was sent back to, which opens the fold and its card. */
	revealCallId?: string | null;
	/** The message that reveal marked, so its ledger row is marked too. */
	flashedMessageId?: string | null;
	/** Open every step and held-back row without saving a fold choice. */
	expandAll?: boolean;
	/** A single step the transcript has chosen to open across all folds. */
	openStep?: string | null;
	onOpenStepChange?: (toolCallId: string, open: boolean) => void;
	/** A choice saved above this component, so a transient remount keeps it. */
	openState?: boolean;
	/** Told which calls this fold holds, so a caller can share one callback across folds. */
	onOpenStateChange?: (open: boolean, callIds: readonly string[]) => void;
	/** Animate only a fold that arrived after persisted history became the baseline. */
	entering?: boolean;
}) {
	useState(() => {
		if (entering) trace("enter.fold", { first: calls[0]?.part.id, calls: calls.length });
		return null;
	});
	const home = useHomePc()?.deviceName;
	const run = useMemo(
		() => foldRun({ calls, results, tools, live, now, home }),
		[calls, results, tools, live, now, home],
	);
	const [choice, setChoice] = useState<boolean | null>(null);
	const [hiddenChoice, setHiddenChoice] = useState<boolean | null>(null);
	const [savedHidden, saveHidden] = useTranscriptDisclosure(`held:${calls[0]?.part.id}`);
	const [openCards, setOpenCards] = useState<Record<string, boolean>>({});
	const revealed =
		revealCallId !== null && revealCallId !== undefined
			? run.hidden.concat(run.ledger).find((step) => step.toolCallId === revealCallId)
			: undefined;
	const heldBackReveal =
		revealed !== undefined && run.hidden.some((step) => step.toolCallId === revealed.toolCallId);

	/* A new reveal must open this fold and clear an earlier card choice. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the reveal, not on state.
	useEffect(() => {
		setChoice(null);
		setHiddenChoice(null);
		setOpenCards({});
	}, [revealCallId]);

	if (run.total === 0) return null;

	const open = expandAll || (openState ?? choice ?? revealed !== undefined);
	const showHidden = expandAll || heldBackReveal || (savedHidden ?? hiddenChoice ?? false);
	const rows = showHidden ? run.hidden.concat(run.ledger) : run.ledger;
	const heldBack = showHidden ? 0 : run.hidden.length;
	const label = live ? undefined : runLabel(run);
	const place = live ? (run.current ?? run.latest)?.place : label?.place;
	const time = live ? formatDurationMs(run.elapsedMs) : formatElapsed(run.elapsedMs);

	return (
		<m.div
			className="turn-fold"
			initial={entering ? { opacity: 0 } : false}
			animate={{ opacity: 1 }}
			transition={typeof document !== "undefined" ? motionTransition("pop") : undefined}
		>
			<button
				type="button"
				className={clsx(
					"turn-fold__row",
					live ? "live-row" : "work-row",
					run.endedOnFailure === true && "work-row--failed",
				)}
				aria-expanded={open}
				onClick={() => {
					const next = nextDisclosureChoice(expandAll, open);
					if (next === undefined) return;
					onOpenStateChange?.(
						next,
						calls.map(({ part }) => part.id),
					);
					if (!onOpenStateChange) setChoice(next);
				}}
			>
				<RunLead run={run} live={live} />
				<RunCopy run={run} live={live} {...(label ? { label } : {})} />
				{place ? <MachinePlace name={place} className="machinery-row__provenance" /> : null}
				{time ? <span className={live ? "live-row__time" : "work-row__time"}>{time}</span> : null}
				<CaretDownGlyph className="turn-fold__caret" size={10} />
			</button>
			{/* An open list has the lines under the steps themselves. */}
			<OutputPeek
				text={open || !run.current ? undefined : outputPeek(tools[run.current.toolCallId], now)}
			/>

			<AnimatePresence initial={false} mode="sync">
				{open ? (
					<m.div
						key="ledger"
						className="turn-fold__disclosure"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{
							height: 0,
							opacity: 0,
							transition: typeof document !== "undefined" ? motionTransition("pop") : undefined,
						}}
						transition={typeof document !== "undefined" ? motionTransition("move") : undefined}
					>
						<div className="turn-fold__ledger">
							{heldBack > 0 ? (
								<button
									type="button"
									className="turn-fold__more"
									aria-expanded={false}
									onClick={() => {
										setHiddenChoice(true);
										saveHidden(true);
									}}
								>
									{heldBack} more
								</button>
							) : null}
							{rows.map((step) => (
								<LedgerRow
									key={step.toolCallId}
									step={step}
									args={
										calls.find((call) => call.part.id === step.toolCallId)?.part.arguments ?? {}
									}
									tools={tools}
									now={now}
									run={runs.find((candidate) => candidate.toolCallId === step.toolCallId)}
									settled={settled?.has(step.toolCallId) === true}
									flashed={flashedMessageId === step.messageId}
									open={
										expandAll ||
										(openStep !== undefined
											? openStep === step.toolCallId
											: (openCards[step.toolCallId] ??
												(revealed ? revealed.toolCallId === step.toolCallId : undefined)))
									}
									onOpenChange={(next) => {
										setOpenCards((current) => ({ ...current, [step.toolCallId]: next }));
										onOpenStepChange?.(step.toolCallId, next);
									}}
									{...(onOpenSubagent ? { onOpenSubagent } : {})}
								/>
							))}
						</div>
					</m.div>
				) : null}
			</AnimatePresence>
		</m.div>
	);
});

/** One call in the open ledger. */
function LedgerRow({
	step,
	args,
	tools,
	now,
	run,
	settled,
	open,
	flashed,
	onOpenChange,
	onOpenSubagent,
}: {
	step: FoldedStep;
	args: Record<string, unknown>;
	tools: Record<string, ToolActivity>;
	now: number;
	run?: SubagentRun;
	settled: boolean;
	open: boolean | undefined;
	flashed: boolean;
	onOpenChange: (open: boolean) => void;
	onOpenSubagent?: (run: SubagentRun) => void;
}) {
	const location = step.preparing ? undefined : stepLocation(step);
	const Glyph = step.failed ? DismissGlyph : STEP_GLYPHS[stepGlyph(step)];
	const purpose = commandPurpose(step);
	const target = location ? undefined : purpose || stepTarget(step) || step.summary;
	/* With nothing else to show, the tool's own name is what tells the rows apart. */
	const named = !location && (stepGlyph(step) === "other" || !target);
	const openPath =
		!step.failed && step.paths.length === 1 && step.paths[0]?.startsWith("/")
			? step.paths[0]
			: undefined;
	const title = step.preparing ? undefined : (
		<span className="turn-fold__step-title">
			{named ? <span className="turn-fold__step-tool">{step.verb}</span> : null}
			{location ? (
				<>
					<span className="turn-fold__step-file">{location.file}</span>
					{location.lines ? <span className="turn-fold__step-lines">{location.lines}</span> : null}
				</>
			) : target ? (
				<span className={purpose ? "turn-fold__step-purpose" : "turn-fold__step-target"}>
					{target}
				</span>
			) : null}
			{step.changed ? (
				<LineCount added={step.changed.added} removed={step.changed.removed} />
			) : null}
			{step.failed ? <span className="turn-fold__step-failed">failed</span> : null}
			{location?.directory ? (
				<span className="turn-fold__step-directory">{location.directory}</span>
			) : null}
		</span>
	);
	return (
		<div
			className={clsx(
				"turn-fold__step",
				step.failed && "turn-fold__step--failed",
				flashed && "turn-fold__step--flashed",
			)}
		>
			<ToolCard
				callId={step.toolCallId}
				name={step.preparing ? "" : step.verb}
				args={args}
				activity={tools[step.toolCallId]}
				{...(run ? { run } : {})}
				settled={settled}
				open={open}
				onOpenChange={onOpenChange}
				lead={
					<span className="turn-fold__node">
						<Glyph size={13} />
					</span>
				}
				{...(title ? { title } : {})}
				{...(openPath ? { openPath } : {})}
				{...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {})}
				{...(onOpenSubagent ? { onOpenSubagent } : {})}
			/>
			<OutputPeek text={outputPeek(tools[step.toolCallId], now)} />
		</div>
	);
}
