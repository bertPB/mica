import type { ChatMessage, SubagentTranscript as SubagentTranscriptSlice } from "@mica/protocol";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../lib/active-work.ts";
import { nextFollowState, showJumpButton } from "../lib/follow.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import { readNotice } from "../lib/notices.ts";
import { usePhone } from "../lib/phone.ts";
import { helperName, type SubagentRun, subagentRuns } from "../lib/subagent-runs.ts";
import { resultsByCall, type ToolActivity, toolsFromHistory } from "../lib/timeline.ts";
import { movedPast } from "../lib/tool-output.ts";
import { TranscriptDisclosure } from "../lib/transcript-disclosure.ts";
import { foldOpenStateForCallIds } from "../lib/turn-fold.ts";
import { type TranscriptBlock, transcriptBlocks, transcriptItemKey } from "../lib/turns.ts";
import { useStore } from "../store.ts";
import { HelperMark, helperFailed } from "./HelperRow.tsx";
import { AheadGlyph, BackGlyph, CaretDownGlyph, CaretUpGlyph, CloseGlyph } from "./icons.tsx";
import { JumpButton } from "./JumpButton.tsx";
import { Markdown } from "./Markdown.tsx";
import { MessageView } from "./MessageView.tsx";
import { TranscriptViewport } from "./TranscriptViewport.tsx";
import { TurnFold } from "./TurnFold.tsx";
import { Modal } from "./ui/Modal.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const POLL_MS = 2_000;
const CLAMP_HEIGHT = 14 * 1.55 * 6;

function runSettled(run: SubagentRun): boolean {
	return (
		run.state === "completed" ||
		run.state === "error" ||
		run.state === "aborted" ||
		run.state === "interrupted" ||
		run.state === "stopped" ||
		run.state === "steered"
	);
}

/**
 * The helper's running time, on a clock of its own.
 *
 * It ticks five times a second while the helper works. When the clock lived in the
 * transcript component, every tick re-rendered every message and card in the modal
 * for one changing figure; here the tick reaches only the state phrase.
 *
 * A start time that arrives late resyncs the clock. A backgrounded helper has no
 * start until its spawn is read, so without this the first elapsed figure can be
 * up to a tick stale.
 */
function ElapsedReadout({ run, working }: { run: SubagentRun; working: boolean }) {
	const [now, setNow] = useState(() => Date.now());
	// biome-ignore lint/correctness/useExhaustiveDependencies: run.startedAt restarts the clock at a new origin
	useEffect(() => {
		if (!working) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 200);
		return () => clearInterval(timer);
	}, [working, run.startedAt]);
	const elapsed = runElapsed(run, now);
	return elapsed === undefined ? "Running" : formatDurationMs(elapsed);
}

function runElapsed(run: SubagentRun, now: number): number | undefined {
	if (run.state === "queued" || run.startedAt === undefined) return undefined;
	if (!Number.isFinite(run.startedAt) || now < run.startedAt) return undefined;
	return now - run.startedAt;
}

function terminalState(run: SubagentRun): string {
	if (run.state === "queued") return "Queued";
	const duration = run.durationMs === undefined ? undefined : formatDurationMs(run.durationMs);
	const state =
		run.state === "completed"
			? "Completed"
			: run.state === "error" || run.state === "interrupted"
				? "Failed"
				: "Stopped";
	return duration ? `${state} ${state === "Completed" ? "in" : "after"} ${duration}` : state;
}

function briefText(run: SubagentRun): string | undefined {
	return run.prompt?.trim() ? run.prompt : undefined;
}

function RecordFacts({ run }: { run: SubagentRun }) {
	const facts = [
		["Agent", run.type || run.displayName],
		["Model", (run.routing?.effective?.model || run.modelName)?.replace(/^[^/]+\//, "")],
		[
			"Effort",
			run.routing?.effective?.effort ??
				run.tags?.find((tag) => tag.startsWith("thinking: "))?.slice(10),
		],
		["Tools", run.toolUses],
	].filter(([, value]) => value !== undefined && value !== "" && value !== 0);
	return facts.length > 0 ? (
		<dl className="subagent-transcript__facts">
			{facts.map(([label, value]) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>{value}</dd>
				</div>
			))}
		</dl>
	) : null;
}

function messageText(message: ChatMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("");
}

function isBriefMessage(message: ChatMessage, run: SubagentRun): boolean {
	const prompt = briefText(run);
	return (
		message.role === "user" && prompt !== undefined && messageText(message).trim() === prompt.trim()
	);
}

function RecordBrief({
	run,
	parentToolCallId,
	expanded,
	onRevealToolCall,
	onExpandToggle,
}: {
	run: SubagentRun;
	parentToolCallId?: string;
	expanded: boolean;
	onRevealToolCall: (id: string) => void;
	onExpandToggle: () => void;
}) {
	const brief = briefText(run);
	const copyRef = useRef<HTMLDivElement>(null);
	const [contentHeight, setContentHeight] = useState<number | null>(null);
	const [clamped, setClamped] = useState(false);

	// The brief determines when the measured copy is mounted.
	// biome-ignore lint/correctness/useExhaustiveDependencies: dependencies trigger mounting, not reads.
	useEffect(() => {
		const element = copyRef.current;
		if (!element) return;
		const measure = (): void => {
			const height = element.scrollHeight;
			setContentHeight(height);
			setClamped(height > CLAMP_HEIGHT + 1);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [brief]);

	if (!brief && !parentToolCallId) return null;
	return (
		<section className="subagent-transcript__brief">
			<div className="subagent-transcript__brief-head">
				<span>Brief</span>
				{parentToolCallId ? (
					<button
						type="button"
						className="text-btn subagent-transcript__parent-link"
						title={parentToolCallId}
						onClick={() => onRevealToolCall(parentToolCallId)}
					>
						<AheadGlyph size={12} /> Show in chat
					</button>
				) : null}
			</div>
			{brief ? (
				<>
					<div
						className="subagent-transcript__brief-copy-shell"
						style={
							contentHeight !== null
								? {
										gridTemplateRows: `${expanded ? contentHeight : Math.min(contentHeight, CLAMP_HEIGHT)}px`,
									}
								: undefined
						}
					>
						<div
							ref={copyRef}
							className={`subagent-transcript__brief-copy${clamped && !expanded ? " subagent-transcript__brief-copy--clamped" : ""}`}
						>
							<Markdown text={brief} />
						</div>
					</div>
					{clamped ? (
						<button
							type="button"
							className="text-btn subagent-transcript__brief-toggle"
							onClick={onExpandToggle}
						>
							{expanded ? "Show less" : "Show all"}
						</button>
					) : null}
				</>
			) : null}
		</section>
	);
}

type TranscriptReadGeneration = { id: string };

export function nextTranscriptReadGeneration(
	current: TranscriptReadGeneration,
	id: string,
): TranscriptReadGeneration {
	return current.id === id ? current : { id };
}

export function mergeTranscriptSlice(
	held: ChatMessage[],
	slice: SubagentTranscriptSlice,
): ChatMessage[] {
	if (slice.reset) return slice.messages;
	if (slice.messages.length === 0) return held;
	// Incremental slices restart ids at zero, so offset them past held messages.
	return [
		...held,
		...slice.messages.map((message, offset) => ({
			...message,
			id: `msg:${held.length + offset}` as ChatMessage["id"],
			index: held.length + offset,
		})),
	];
}

export function mergeTranscriptSliceForGeneration(
	held: ChatMessage[],
	slice: SubagentTranscriptSlice,
	current: TranscriptReadGeneration,
	request: TranscriptReadGeneration,
): ChatMessage[] {
	return current === request ? mergeTranscriptSlice(held, slice) : held;
}

export function SubagentTranscriptBody({
	messages,
	tools,
	runs,
	settled,
	working,
	now,
	expandAll,
	openStep,
	foldOpenChoices,
	revealCallId,
	hideReasoning,
	onFoldOpenStateChange,
	onOpenStepChange,
	onOpenSubagent,
	scrollRef,
	viewId,
	onScrollAdjustment,
	disclosure,
}: {
	messages: ChatMessage[];
	tools: Record<string, ToolActivity>;
	runs: readonly SubagentRun[];
	settled: ReadonlySet<string>;
	working: boolean;
	now: number;
	expandAll: boolean;
	openStep: string | null | undefined;
	foldOpenChoices: Readonly<Record<string, boolean>>;
	revealCallId?: string;
	hideReasoning: boolean;
	onFoldOpenStateChange: (open: boolean, callIds: readonly string[]) => void;
	onOpenStepChange: (toolCallId: string, open: boolean) => void;
	onOpenSubagent: (run: SubagentRun) => void;
	scrollRef?: RefObject<HTMLDivElement | null>;
	viewId?: string;
	onScrollAdjustment?: (scrollTop: number) => void;
	disclosure?: TranscriptDisclosure;
}) {
	const blocks = useMemo(
		() => transcriptBlocks(messages, tools, hideReasoning),
		[hideReasoning, messages, tools],
	);
	const results = useMemo(() => resultsByCall(messages), [messages]);

	const renderBlock = (block: (typeof blocks)[number], index: number) => {
		if (block.kind === "message") {
			return (
				<MessageView
					key={`message:${block.message.id}`}
					message={block.message}
					tools={tools}
					runs={runs}
					onOpenSubagent={onOpenSubagent}
					foldsCalls={block.foldsCalls}
					expandAll={expandAll}
				/>
			);
		}

		const callIds = block.calls.map(({ part }) => part.id);
		const openState = foldOpenStateForCallIds(foldOpenChoices, callIds);
		const live = working && index === blocks.length - 1;
		return (
			<TurnFold
				key={`run:${block.id}`}
				calls={block.calls}
				results={results}
				tools={tools}
				runs={runs}
				onOpenSubagent={onOpenSubagent}
				settled={settled}
				live={live}
				now={live ? now : 0}
				expandAll={expandAll}
				openState={openState}
				onOpenStateChange={onFoldOpenStateChange}
				revealCallId={revealCallId}
				openStep={openStep}
				onOpenStepChange={onOpenStepChange}
			/>
		);
	};
	if (!scrollRef) return blocks.map(renderBlock);
	const target = blocks.find(
		(block) => block.kind === "run" && block.calls.some(({ part }) => part.id === revealCallId),
	);
	return (
		<TranscriptViewport
			key={viewId}
			viewId={viewId ?? "helper"}
			disclosure={disclosure}
			rows={blocks}
			rowKey={helperRowKey}
			scrollRef={scrollRef}
			onScrollAdjustment={onScrollAdjustment}
			target={target && { key: helperRowKey(target) }}
			renderRow={renderBlock}
		/>
	);
}

function helperRowKey(block: TranscriptBlock): string {
	return transcriptItemKey({ kind: "block", block });
}

export function emptyRecordMessage(
	loading: boolean,
	unavailable: boolean,
	running: boolean,
): string {
	if (loading) return "Loading transcript…";
	if (unavailable) return "The transcript file no longer exists.";
	return running ? "No work has been recorded yet." : "No transcript messages were recorded.";
}

/** A helper's own conversation, read from its output file. */
export function SubagentTranscript({
	run,
	onFetch,
	onClose,
	depth,
	onOpenSubagent,
	onRevealToolCall,
	revealCallId,
}: {
	run: SubagentRun;
	onFetch: (subagentId: string, fromByte?: number) => Promise<SubagentTranscriptSlice>;
	onClose: () => void;
	depth: number;
	onOpenSubagent: (run: SubagentRun) => void;
	onRevealToolCall: (toolCallId: string) => void;
	revealCallId?: string;
}) {
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [unavailable, setUnavailable] = useState(false);
	const [loading, setLoading] = useState(true);
	const [openStep, setOpenStep] = useState<string | null | undefined>(undefined);
	const [foldOpenChoices, setFoldOpenChoices] = useState<Record<string, boolean>>({});
	const [expandAll, setExpandAll] = useState(false);
	const phone = usePhone();
	const [briefExpanded, setBriefExpanded] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const scrollRef = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: choices expire when this helper view is discarded.
	const disclosure = useMemo(() => new TranscriptDisclosure(), [run.id]);
	const openSteps = useRef(new Map<string, string | null | undefined>());
	const following = useRef(true);
	const lastScrollTop = useRef(0);
	const [jumpVisible, setJumpVisible] = useState(false);
	const followAdjustment = useRef<() => void>(() => {});
	// biome-ignore lint/correctness/useExhaustiveDependencies: a different helper starts its own follow state.
	useEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		following.current = !revealCallId;
		lastScrollTop.current = scroller.scrollTop;
		let frame = 0;
		const follow = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (following.current) {
					lastScrollTop.current = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
					scroller.scrollTop = lastScrollTop.current;
				}
				setJumpVisible(showJumpButton(following.current, scroller));
			});
		};
		followAdjustment.current = follow;
		const scroll = () => {
			following.current = nextFollowState(following.current, scroller, lastScrollTop.current);
			lastScrollTop.current = scroller.scrollTop;
			setJumpVisible(showJumpButton(following.current, scroller));
		};
		const observer = new MutationObserver(follow);
		observer.observe(scroller, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ["style"],
		});
		scroller.addEventListener("scroll", scroll);
		scroller.addEventListener("load", follow, true);
		follow();
		return () => {
			observer.disconnect();
			scroller.removeEventListener("scroll", scroll);
			scroller.removeEventListener("load", follow, true);
			cancelAnimationFrame(frame);
		};
	}, [run.id, revealCallId]);
	const nextByte = useRef<number | undefined>(undefined);
	const reading = useRef<TranscriptReadGeneration>({ id: run.id });
	const loadedRun = useRef(run.id);
	const pulling = useRef(new Set<TranscriptReadGeneration>());
	const finalPull = useRef<TranscriptReadGeneration | null>(null);
	const wasWorking = useRef(!runSettled(run));
	const onFetchRef = useRef(onFetch);
	const pullRef = useRef<(final?: boolean) => Promise<void>>(() => Promise.resolve());
	reading.current = nextTranscriptReadGeneration(reading.current, run.id);
	onFetchRef.current = onFetch;
	const working = !runSettled(run);

	const pull = useCallback(
		async (final = false) => {
			const helperId = run.id;
			const generation = reading.current;
			if (generation.id !== helperId) return;
			if (pulling.current.has(generation)) {
				if (final) finalPull.current = generation;
				return;
			}
			pulling.current.add(generation);
			try {
				const slice = await onFetchRef.current(helperId, nextByte.current);
				if (reading.current !== generation) return;
				nextByte.current = slice.nextByte;
				setError(null);
				setUnavailable(slice.unavailable === true);
				setMessages((held) =>
					mergeTranscriptSliceForGeneration(held, slice, reading.current, generation),
				);
			} catch (cause) {
				if (reading.current !== generation) return;
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				pulling.current.delete(generation);
				if (reading.current === generation) setLoading(false);
				if (finalPull.current === generation) {
					finalPull.current = null;
					if (reading.current === generation) void pullRef.current(true);
				}
			}
		},
		[run.id],
	);
	pullRef.current = pull;

	// biome-ignore lint/correctness/useExhaustiveDependencies: the helper id resets its cursor and messages
	useEffect(() => {
		loadedRun.current = run.id;
		nextByte.current = undefined;
		finalPull.current = null;
		wasWorking.current = working;
		setMessages([]);
		setError(null);
		setUnavailable(false);
		setLoading(true);
		void pull();
	}, [pull, run.id]);

	const handledReveal = useRef<{ runId: string; callId: string } | null>(null);
	useEffect(() => {
		if (!revealCallId) handledReveal.current = null;
		if (
			!revealCallId ||
			(handledReveal.current?.runId === run.id && handledReveal.current.callId === revealCallId) ||
			!messages.some((message) =>
				message.content.some((part) => part.type === "toolCall" && part.id === revealCallId),
			)
		)
			return;
		handledReveal.current = { runId: run.id, callId: revealCallId };
		setOpenStep(revealCallId);
		setFoldOpenChoices((current) => ({ ...current, [revealCallId]: true }));
		const frame = window.requestAnimationFrame(() => {
			const target = [
				...(scrollRef.current?.querySelectorAll<HTMLElement>("[data-tool-call-id]") ?? []),
			].find((element) => element.dataset.toolCallId === revealCallId);
			target?.scrollIntoView({ block: "center", behavior: "smooth" });
		});
		return () => window.cancelAnimationFrame(frame);
	}, [messages, revealCallId, run.id]);

	useEffect(() => {
		if (working) {
			wasWorking.current = true;
			setNow(Date.now());
			const timer = setInterval(() => setNow(Date.now()), 1_000);
			return () => clearInterval(timer);
		}
		if (wasWorking.current) {
			wasWorking.current = false;
			void pull(true);
		}
	}, [working, pull]);

	useEffect(() => {
		if (!working) return;
		const timer = setInterval(() => void pull(), POLL_MS);
		return () => clearInterval(timer);
	}, [working, pull]);

	const shown = loadedRun.current === run.id ? messages : [];
	const currentError = loadedRun.current === run.id ? error : null;
	const currentUnavailable = loadedRun.current === run.id && unavailable && shown.length === 0;
	const currentLoading = loadedRun.current === run.id ? loading : true;
	const tools = useMemo<Record<string, ToolActivity>>(() => toolsFromHistory({}, shown), [shown]);
	const records = useStore((state) =>
		state.selectedSessionId ? state.states[state.selectedSessionId]?.usageRequests : undefined,
	);
	const aggregate = useStore((state) =>
		state.selectedSessionId ? state.states[state.selectedSessionId]?.usageAggregate : undefined,
	);
	const table = useStore((state) =>
		state.selectedSessionId
			? (state.states[state.selectedSessionId]?.agentRuns ??
				state.historyAgentRuns[state.selectedSessionId])
			: undefined,
	);
	const childRuns = useMemo(
		() =>
			subagentRuns({
				messages: shown,
				tools,
				usageRequests: records,
				usageAggregate: aggregate,
				...(table ? { table } : {}),
			}),
		[shown, tools, records, aggregate, table],
	);
	const settledCalls = useMemo(() => movedPast(shown, working), [shown, working]);
	const runMessages = useMemo(
		() =>
			shown.filter(
				(message) =>
					!isBriefMessage(message, run) &&
					!(message.role === "custom" && readNotice(message)?.kind === "helpers"),
			),
		[run, shown],
	);
	const hideReasoning = useGuiSettings((state) => state.hideReasoning);
	const unreadable = currentError !== null && shown.length === 0;
	const running = !runSettled(run);
	const live = running && run.state !== "queued" && !unreadable;
	const title = helperName(run);
	const close = (
		<Tooltip content="Close">
			<button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
				{phone ? <BackGlyph /> : <CloseGlyph />}
			</button>
		</Tooltip>
	);
	const parentToolCallId = run.workflowToolCallId || run.toolCallId;

	useEffect(() => {
		setOpenStep(openSteps.current.get(run.id));
		setFoldOpenChoices({});
		setExpandAll(false);
		setBriefExpanded(false);
		openSteps.current.clear();
	}, [run.id]);

	const onOpenStepChange = useCallback(
		(toolCallId: string, open: boolean) => {
			const current = openSteps.current.get(run.id);
			const next = open ? toolCallId : current === toolCallId ? null : current;
			if (open && current && current !== toolCallId) disclosure.set(`card:${current}`, false);
			openSteps.current.set(run.id, next);
			setOpenStep(next);
		},
		[run.id, disclosure],
	);
	const onFoldOpenStateChange = useCallback((open: boolean, callIds: readonly string[]) => {
		setFoldOpenChoices((current) => {
			let next: Record<string, boolean> | undefined;
			for (const callId of callIds) {
				if (current[callId] === open) continue;
				next ??= { ...current };
				next[callId] = open;
			}
			return next ?? current;
		});
	}, []);

	return (
		<Modal
			width="record"
			onClose={onClose}
			className="subagent-transcript"
			data-depth={depth}
			role="dialog"
			aria-modal="true"
			aria-label={`Transcript for ${title}`}
		>
			<header className="subagent-transcript__strip">
				{phone ? close : null}
				<div className="subagent-transcript__identity">
					<strong className="subagent-transcript__name">{title}</strong>
					<span
						className="subagent-transcript__state"
						data-failed={helperFailed(run.state) || undefined}
					>
						<HelperMark state={unreadable ? "unavailable" : run.state} />
						{unreadable ? (
							"No record"
						) : live ? (
							<ElapsedReadout run={run} working={live} />
						) : (
							terminalState(run)
						)}
					</span>
				</div>
				<Tooltip content={expandAll ? "Collapse all" : "Expand all"} delay={200}>
					<button
						type="button"
						className="icon-btn"
						aria-label={expandAll ? "Collapse all" : "Expand all"}
						aria-pressed={expandAll}
						onClick={() => setExpandAll((value) => !value)}
					>
						{expandAll ? <CaretUpGlyph /> : <CaretDownGlyph />}
					</button>
				</Tooltip>
				{phone ? null : close}
			</header>

			<div className="subagent-transcript__scroll" ref={scrollRef}>
				<RecordFacts run={run} />
				<RecordBrief
					run={run}
					parentToolCallId={parentToolCallId}
					expanded={briefExpanded}
					onRevealToolCall={onRevealToolCall}
					onExpandToggle={() => setBriefExpanded((value) => !value)}
				/>
				{unreadable ? (
					<p className="subagent-transcript__state-line subagent-transcript__state-line--error">
						The session file could not be read.
					</p>
				) : (
					<div className="subagent-transcript__run">
						{currentError !== null ? (
							<p className="subagent-transcript__state-line subagent-transcript__state-line--error">
								The last read failed: {currentError}
							</p>
						) : null}
						{run.state === "queued" ? (
							<p className="subagent-transcript__state-line">
								{currentUnavailable ? emptyRecordMessage(false, true, running) : "Not started."}
							</p>
						) : (
							<>
								{runMessages.length === 0 ? (
									<p className="subagent-transcript__state-line">
										{emptyRecordMessage(currentLoading, currentUnavailable, running)}
									</p>
								) : null}
								<SubagentTranscriptBody
									disclosure={disclosure}
									scrollRef={scrollRef}
									viewId={run.id}
									onScrollAdjustment={(top) => {
										lastScrollTop.current = top;
										followAdjustment.current();
									}}
									messages={runMessages}
									tools={tools}
									runs={childRuns}
									settled={settledCalls}
									working={working}
									now={now}
									expandAll={expandAll}
									openStep={openStep}
									foldOpenChoices={foldOpenChoices}
									revealCallId={revealCallId}
									hideReasoning={hideReasoning}
									onFoldOpenStateChange={onFoldOpenStateChange}
									onOpenStepChange={onOpenStepChange}
									onOpenSubagent={onOpenSubagent}
								/>
							</>
						)}
					</div>
				)}
			</div>

			{jumpVisible && working ? (
				<JumpButton
					className="subagent-transcript__jump"
					onClick={() => {
						following.current = true;
						setJumpVisible(false);
						const element = scrollRef.current;
						if (element) element.scrollTop = element.scrollHeight;
					}}
				/>
			) : null}
		</Modal>
	);
}
