import {
	type AgentRun,
	type AskAnswer,
	type BranchPoint,
	type ChatMessage,
	type CompactionReason,
	type ImagePart,
	type ModelInfo,
	type ModelRef,
	type PendingAsk,
	type PlanMode,
	type PromptFile,
	type ProtocolError,
	type ResolvedHistoryAnchor,
	type SessionExperience,
	type SessionState,
	type SlashCommand,
	type SubagentTranscript as SubagentTranscriptSlice,
	startsTurn,
	type ToolCallPart,
	type TurnUsageRecord,
	type WorkflowRun,
} from "@mica/protocol";
import {
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { formatDurationMs, isRecoverableWorkflow } from "../lib/active-work.ts";
import { turnArtifacts } from "../lib/artifact-output.ts";
import { useBackClose } from "../lib/back-close.ts";
import { forceLoadingTranscript, trace } from "../lib/debug-flags.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import {
	latestModelForChanges,
	type ModelPickOptions,
	thinkingLevelForModel,
} from "../lib/models.ts";
import { motionTiming } from "../lib/motion.ts";
import { usePhone } from "../lib/phone.ts";
import { useStable, useStableList } from "../lib/stable.ts";
import { type SubagentRun, subagentRuns } from "../lib/subagent-runs.ts";
import {
	mergeTranscript,
	resultsByCall,
	type Timeline,
	timelineMessages,
	toolsFromHistory,
} from "../lib/timeline.ts";
import { chatToolActivity, movedPast } from "../lib/tool-output.ts";
import { TranscriptDisclosure } from "../lib/transcript-disclosure.ts";
import {
	chatVisibleMessages,
	findTranscriptMatches,
	revealHistoryTarget,
	type TranscriptSearchMatch,
} from "../lib/transcript-search.ts";
import { foldOpenStateForCallIds } from "../lib/turn-fold.ts";
import {
	DESKTOP_TURNS,
	estimateRow,
	layoutTurns,
	NO_FOLDS,
	PHONE_TURNS,
	type TranscriptRow,
} from "../lib/turn-layout.ts";
import { canRevert, turnRecordStartedBy } from "../lib/turn-records.ts";
import {
	drawsMessage,
	groupTurns,
	interleaveModelChanges,
	type TranscriptBlock,
	type TranscriptItem,
	transcriptBlocks,
	transcriptItemKey,
} from "../lib/turns.ts";
import { useTranscriptPosition } from "../lib/use-transcript-position.ts";
import { useTurnLayout } from "../lib/use-turn-layout.ts";
import type {
	ExtensionNotice,
	ModelLoadState,
	OutgoingMessage,
	SessionLoadState,
} from "../store.ts";
import { useStore } from "../store.ts";
import { ActiveWork, type ActiveWorkTarget, WorkflowMark, workflowState } from "./ActiveWork.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { AskCard } from "./AskCard.tsx";
import { useGitHubWatches } from "./GitHubSession.tsx";
import { CaretDownGlyph, CaretUpGlyph, CloseGlyph, SearchGlyph } from "./icons.tsx";
import { JumpButton } from "./JumpButton.tsx";
import { MessageView, PendingMessage } from "./MessageView.tsx";
import { ThreadReferences, threadCall } from "./ProjectThreads.tsx";
import { ProjectTrustCard } from "./ProjectTrustCard.tsx";
import { SessionComposer } from "./SessionComposer.tsx";
import { SubagentTranscript } from "./SubagentTranscript.tsx";
import { Toasts } from "./Toasts.tsx";
import { TranscriptViewport, type TranscriptViewportHandle } from "./TranscriptViewport.tsx";
import { TurnArtifactCard } from "./TurnArtifactCard.tsx";
import { TurnFold } from "./TurnFold.tsx";
import {
	FoldRow,
	ModelChangeRule,
	OlderTurns,
	PendingTurn,
	TurnRow,
	TurnSummary,
} from "./TurnRows.tsx";
import { TurnStack } from "./TurnStack.tsx";
import { Banner } from "./ui/Banner.tsx";
import { Button } from "./ui/button.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";
import { LiveRow, WorkRow } from "./WorkRow.tsx";

type Props = {
	experience?: SessionExperience;
	searchRef?: Ref<() => void>;
	sessionId: string | null;
	resolvedHistory?: ResolvedHistoryAnchor;
	onCloseHistory?: () => void;
	/** Finished turns, so a run can offer to put its own turn back. */
	turnRecords?: readonly TurnUsageRecord[];
	onRevertTurn?: (turnId: string) => void;
	timeline: Timeline;
	compactedMessages: ChatMessage[];
	branchPoints?: readonly BranchPoint[];
	branching?: boolean;
	onBranch?: (entryId: string) => void;
	state: SessionState | undefined;
	persistedModel: ModelRef | undefined;
	/** Settled helpers read from the file, for a session with no host. `state.agentRuns` wins. */
	historyAgentRuns?: Readonly<Record<string, AgentRun>> | undefined;
	error: ProtocolError | undefined;
	sessionLoadState: SessionLoadState;
	pending: boolean;
	/** True after the first persisted history read settled. */
	historyLoaded: boolean;
	outgoing: readonly OutgoingMessage[];
	extensionNotices: readonly ExtensionNotice[];
	/** Messages that wait for the agent, in the order it takes them. */
	queued: readonly OutgoingMessage[];
	onRemoveQueued?: (message: OutgoingMessage) => void;
	/** The question this session is waiting on, if it is waiting on one. */
	ask: PendingAsk | null;
	onAnswerAsk: (askId: string, answers: AskAnswer[], note?: string) => void | Promise<void>;
	onChatAboutAsk: (askId: string) => void;
	onSend: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	onAbort: () => void;
	onDismissError: () => void;
	onDismissExtensionNotices: (ids: string[]) => void;
	/** Draft saved by a branch or a revert, for the composer to collect. */
	restoredDraft?: string | null;
	consumeRestoredDraft: () => string | null;
	/** Older history exists on the server beyond what this timeline holds. */
	hasOlder: boolean;
	loadingOlder: boolean;
	onLoadOlder: () => Promise<void>;
	/** Refetch this session's history from scratch. Used to recover from desync. */
	onReload: () => Promise<void>;
	/** `remember` stops this exact call being asked about again for the rest of the session. */
	onResolveApproval: (approvalId: string, allow: boolean, remember?: boolean) => void;
	onDecideProjectTrust: (trusted: boolean) => Promise<void>;

	models: ModelInfo[];
	/** Lifecycle of this session's model catalog request. */
	modelLoadState: ModelLoadState;
	/** True while an authoritative model mutation is in flight. */
	modelSwitching: boolean;
	onLoadModels: () => void;
	onPickModel: (provider: string, modelId: string, options: ModelPickOptions) => void;
	composerFocusToken?: number;
	/** Changes when the reader asks to reply, which folds an open question. */
	replyToken?: number;
	/** Optional workspace readouts used by the shared session composer. */
	branchLabel?: string;
	onSteer: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	/** Queue a message for after the current turn. */
	onFollowUp: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	/** Start attaching the session after the user begins a draft. */
	onDraftInput?: () => void;
	/** Enter or leave plan mode. Absent only where there is no session to plan for. */
	onTogglePlanMode?: () => void;
	/** Which way the plan control points. */
	planMode?: PlanMode;
	planModeBusy?: boolean;

	commands: SlashCommand[];
	onFetchSubagentTranscript: (
		subagentId: string,
		fromByte?: number,
	) => Promise<SubagentTranscriptSlice>;
	onLoadCommands?: () => void | Promise<void>;
};

export function nestedRevealForStack(
	openSubagents: readonly SubagentRun[],
	toolCallId: string,
): { stack: SubagentRun[]; runId: string; toolCallId: string } | undefined {
	if (openSubagents.length < 2) return undefined;
	const parent = openSubagents.at(-2);
	if (!parent) return undefined;
	return { stack: openSubagents.slice(0, -1), runId: parent.id, toolCallId };
}

function branchMessageText(message: ChatMessage): string {
	return message.role === "user"
		? message.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("")
		: "";
}

function branchPointsForMessages(
	messages: readonly ChatMessage[],
	points: readonly BranchPoint[],
): Map<string, BranchPoint> {
	const result = new Map<string, BranchPoint>();
	let pointIndex = points.length - 1;
	for (
		let messageIndex = messages.length - 1;
		messageIndex >= 0 && pointIndex >= 0;
		messageIndex -= 1
	) {
		const message = messages[messageIndex];
		if (message?.role !== "user") continue;
		const text = branchMessageText(message);
		if (text.length === 0) continue;
		while (pointIndex >= 0 && points[pointIndex]?.text !== text) pointIndex -= 1;
		const point = pointIndex >= 0 ? points[pointIndex] : undefined;
		if (!point) break;
		result.set(message.id, point);
		pointIndex -= 1;
	}
	return result;
}

function hasFinalAssistantReply(message: ChatMessage): boolean {
	if (message.role !== "assistant") return false;
	if (message.errorMessage?.trim()) return true;
	return message.content.some(
		(part) => (part.type === "text" && part.text.trim().length > 0) || part.type === "image",
	);
}

/**
 * What a running compaction says about itself.
 *
 * The reason is the whole point of the line. A compaction someone asked for needs no
 * explanation, while one the context window forced is the answer to "why has the
 * conversation stopped", and an overflow recovery is why the last answer never came.
 *
 * "Compacting", not "summarising": the method is chosen after this line is shown,
 * and the usual one archives the older messages as images rather than summarising.
 */
function compactingCopy(reason: CompactionReason): string {
	switch (reason) {
		case "manual":
			return "Compacting the conversation";
		case "threshold":
			return "The context is nearly full, so the older messages are being compacted";
		case "overflow":
			return "The context overflowed; compacting before trying that turn again";
		case "idle":
			return "Compacting the conversation while the session is idle";
	}
}

function structuredTaskId(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.taskId === "string" && record.taskId.trim()) return record.taskId;
	if (typeof record.details === "object" && record.details !== null) {
		const details = record.details as Record<string, unknown>;
		if (typeof details.taskId === "string" && details.taskId.trim()) return details.taskId;
	}
	return undefined;
}

function workflowReferencesForCalls(
	calls: readonly { id: string; arguments: Record<string, unknown> }[],
	tools: Readonly<Record<string, { details?: unknown; partialResult?: unknown }>>,
	workflowRuns: Readonly<Record<string, WorkflowRun>> | undefined,
): WorkflowRun[] {
	const workflows = Object.values(workflowRuns ?? {});
	const references = new Map<string, WorkflowRun>();
	for (const call of calls) {
		const activity = tools[call.id];
		const taskId =
			structuredTaskId(call.arguments) ??
			structuredTaskId(activity?.details) ??
			structuredTaskId(activity?.partialResult);
		const workflow =
			(taskId
				? (workflowRuns?.[taskId] ?? workflows.find((run) => run.id === taskId))
				: undefined) ?? workflows.find((run) => run.toolCallId === call.id);
		if (workflow) references.set(workflow.id, workflow);
	}
	return [...references.values()];
}

function WorkflowRunReference({
	workflow,
	onOpen,
}: {
	workflow: WorkflowRun;
	onOpen: (workflowId: string) => void;
}) {
	const state = workflowState(workflow);
	return (
		<WorkRow
			glyph={<WorkflowMark run={workflow} />}
			label={workflow.name}
			tone={workflow.status === "failed" && !isRecoverableWorkflow(workflow) ? "failed" : undefined}
			onOpen={() => onOpen(workflow.id)}
		>
			{state}
		</WorkRow>
	);
}

function DismissBanner({ onDismiss }: { onDismiss: () => void }) {
	return (
		<Tooltip content="Dismiss" delay={200}>
			<button type="button" className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
				<CloseGlyph />
			</button>
		</Tooltip>
	);
}

const NO_RUNS: readonly SubagentRun[] = [];
const NO_REVERT: { onRevert?: () => void; revertAvailable?: boolean } = {};

function rowKey(row: TranscriptRow): string {
	return row.key;
}
function outgoingKey(message: OutgoingMessage): string {
	return message.localId ?? `${message.mode ?? "prompt"}:${message.text}`;
}

function HistoryWindow({
	result,
	experience,
	onClose,
}: {
	result: ResolvedHistoryAnchor;
	experience?: SessionExperience;
	onClose?: () => void;
}) {
	const root = useRef<HTMLDivElement>(null);
	const phone = usePhone();
	const tools = useMemo(() => toolsFromHistory({}, result.page.messages), [result]);
	const rows = useMemo(() => {
		const { messages } = result.page;
		const items = (experience === "chat" ? chatVisibleMessages(messages) : messages)
			.filter(
				(message) =>
					result.messageIds.includes(message.id) ||
					drawsMessage(message, tools, false) ||
					message.content.some((part) => part.type === "toolCall"),
			)
			.map(
				(message): TranscriptItem => ({
					kind: "block",
					block: { kind: "message", message, foldsCalls: false },
				}),
			);
		return layoutTurns({
			turns: groupTurns(items),
			folded: NO_FOLDS,
			pending: false,
			activity: false,
			geometry: phone ? PHONE_TURNS : DESKTOP_TURNS,
		}).rows;
	}, [experience, phone, result, tools]);
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			if (root.current) revealHistoryTarget(root.current, result.messageIds);
		});
		return () => cancelAnimationFrame(frame);
	}, [result]);
	return (
		<section className="chat-view">
			<div className="chat-view__notices">
				<div className="chat-view__notices-stack">
					<Banner
						mark="idle"
						action={
							<Button size="sm" onClick={onClose}>
								Back to the session
							</Button>
						}
					>
						{result.onSelectedBranch ? "Read-only history" : "Read-only history of another branch"}
					</Banner>
				</div>
			</div>
			<div ref={root} className="chat-view__reader">
				<div className="chat-view__reading-column">
					<TranscriptViewport
						viewId="history"
						rows={rows}
						rowKey={rowKey}
						scrollRef={root}
						target={result.messageIds[0] ? { key: `message:${result.messageIds[0]}` } : undefined}
						renderRow={(row) => {
							if (row.kind !== "item" || row.item.kind !== "block") return null;
							if (row.item.block.kind !== "message") return null;
							const { message } = row.item.block;
							const found = result.messageIds.includes(message.id);
							return (
								<TurnRow gap={row.gap} sheet={row.sheet} chat={experience === "chat"}>
									<div data-message-id={message.id}>
										<MessageView
											message={message}
											experience={experience}
											tools={message.role === "toolResult" ? {} : tools}
											expandAll={found || undefined}
											highlighted={found}
										/>
									</div>
								</TurnRow>
							);
						}}
					/>
				</div>
			</div>
		</section>
	);
}

export function ChatView({
	experience,
	sessionId,
	resolvedHistory,
	onCloseHistory,
	searchRef,
	turnRecords,
	onRevertTurn,
	timeline,
	compactedMessages,
	branchPoints = [],
	branching = false,
	state,
	onBranch,
	persistedModel,
	historyAgentRuns,
	error,
	historyLoaded,
	sessionLoadState,
	outgoing,
	extensionNotices,
	onDismissExtensionNotices,
	queued,
	onRemoveQueued,
	ask,
	onAnswerAsk,
	onChatAboutAsk,
	pending,
	onSend,
	onAbort,
	onDismissError,
	restoredDraft,
	consumeRestoredDraft,
	hasOlder,
	loadingOlder,
	onLoadOlder,
	onReload,
	onResolveApproval,
	onDecideProjectTrust,
	models,
	modelLoadState,
	modelSwitching,
	onLoadModels,
	onPickModel,
	branchLabel,
	composerFocusToken,
	replyToken = 0,
	onSteer,
	onFollowUp,
	onDraftInput,
	onTogglePlanMode,
	planMode,
	planModeBusy,
	commands,
	onLoadCommands,
	onFetchSubagentTranscript,
}: Props) {
	const githubWatches = useGitHubWatches(experience === "chat" ? null : sessionId);
	const stopWorkflow = useStore((store) => store.stopWorkflow);
	const mcpServers = useStore((store) =>
		sessionId ? store.mcpStatus[sessionId]?.servers : undefined,
	);
	let chatActivity = "Thinking";
	if (experience === "chat" && timeline.streaming) {
		const completed = new Set<string>();
		let found = false;
		for (const id of [...timeline.order].reverse()) {
			const message = timeline.byId[id];
			if (!message || message.role === "user") break;
			if (message.role === "toolResult") completed.add(message.toolCallId);
			if (message.role !== "assistant") continue;
			if (message.stopReason === "aborted" || message.errorMessage) break;
			for (const part of [...message.content].reverse()) {
				if (
					part.type !== "toolCall" ||
					completed.has(part.id) ||
					timeline.tools[part.id]?.status !== "running"
				)
					continue;
				chatActivity = chatToolActivity(
					timeline.tools[part.id]?.toolName || part.name,
					timeline.tools[part.id]?.arguments ?? part.arguments,
					(mcpServers ?? []).map((server) => server.name),
				);
				found = true;
				break;
			}
			if (found) break;
		}
	}
	const stopWorkflowWorker = useStore((store) => store.stopWorkflowWorker);
	const stopWorkflowForSession = useCallback(
		(workflowId: string) => {
			if (!sessionId) return Promise.reject(new Error("no session selected"));
			return stopWorkflow(sessionId, workflowId);
		},
		[sessionId, stopWorkflow],
	);
	const stopWorkflowWorkerForSession = useCallback(
		(workflowId: string, workerIndex: number) => {
			if (!sessionId) return Promise.reject(new Error("no session selected"));
			return stopWorkflowWorker(sessionId, workflowId, workerIndex);
		},
		[sessionId, stopWorkflowWorker],
	);
	const composerModel =
		state?.model ?? latestModelForChanges(timeline.modelChanges) ?? persistedModel;
	const composerThinkingLevel =
		state?.thinkingLevel ?? thinkingLevelForModel(composerModel, timeline.modelChanges);
	/** The subagent transcript records open as a stack, if any. */
	const [openSubagents, setOpenSubagents] = useState<SubagentRun[]>([]);
	const [subagentReveal, setSubagentReveal] = useState<{
		runId: string;
		toolCallId: string;
	} | null>(null);
	const openSubagent = openSubagents[openSubagents.length - 1];
	const openSubagentRecord = useCallback((run: SubagentRun) => {
		setOpenSubagents((current) =>
			current.some((entry) => entry.id === run.id) ? current : [...current, run],
		);
	}, []);
	/** Close the top record, which reveals the one it was opened from. */
	const closeSubagent = useCallback(() => {
		setOpenSubagents((current) => current.slice(0, -1));
	}, []);
	/**
	 * The call being looked for, with a nonce so asking twice for the same one works.
	 * Without it the second click sets the same value, React skips the render, and the
	 * reader is left where they were.
	 */
	const [revealRequest, setRevealRequest] = useState<{
		toolCallId: string;
		nonce: number;
	} | null>(null);
	/**
	 * The call the reader was last sent to. This keeps its fold open until the next
	 * reveal or another session. `flashedMessageId` is the brief mark that says
	 * "this one", and it clears itself.
	 */
	const [revealed, setRevealed] = useState<typeof revealRequest>(null);
	const [flashedMessageId, setFlashedMessageId] = useState<string | null>(null);
	const revealTimer = useRef<number | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: disclosure choices belong to the selected session view.
	const transcriptDisclosure = useMemo(() => new TranscriptDisclosure(), [sessionId]);
	/** History length at the last older-page request, so a page that adds nothing stops it. */
	const revealLoadLength = useRef<number | null>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const [foldOpenChoices, setFoldOpenChoices] = useState<Record<string, boolean>>({});
	const onFoldOpenChange = useCallback((callIds: readonly string[], open: boolean) => {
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
	// The fold reports which calls it holds, so one callback serves every fold.
	const onFoldOpenStateChange = useCallback(
		(open: boolean, callIds: readonly string[]) => onFoldOpenChange(callIds, open),
		[onFoldOpenChange],
	);
	const [activeWorkTarget, setActiveWorkTarget] = useState<ActiveWorkTarget | undefined>();
	const [activeWorkOpenings, setActiveWorkOpenings] = useState(0);
	// Clear overlays when the selected session changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the session, not on state.
	useEffect(() => {
		setOpenSubagents([]);
		setSubagentReveal(null);
		setActiveWorkTarget(undefined);
		setRevealed(null);
		setFlashedMessageId(null);
		setRevealRequest(null);
		setFoldOpenChoices({});
		if (revealTimer.current !== null) {
			window.clearTimeout(revealTimer.current);
			revealTimer.current = null;
		}
	}, [sessionId]);
	const composerRef = useRef<HTMLElement>(null);
	/** No reader is on screen while a point in the history is. */
	const readerKey = resolvedHistory === undefined ? sessionId : null;
	const viewport = useRef<TranscriptViewportHandle | null>(null);
	const paintStack = useRef<(flush: boolean) => void>(() => {});
	const phone = usePhone();
	const geometry = phone ? PHONE_TURNS : DESKTOP_TURNS;
	const { position, jumpVisible } = useTranscriptPosition({
		readerKey,
		historyLoaded,
		ready: historyLoaded && sessionLoadState === "ready",
		lead: geometry.turn,
		viewport,
		paint: paintStack,
	});
	const { scrollRef, pinned } = position;
	const searchLoadLength = useRef<number | null>(null);
	const previousTailId = useRef<string | undefined>(undefined);
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [searchMatchIndex, setSearchMatchIndex] = useState(0);
	const [searchLoading, setSearchLoading] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const [newMessageCount, setNewMessageCount] = useState(0);
	/*
	 * Memoised on the timeline, which the store replaces only when an event lands.
	 * Everything below derives from this list, so a new array on every render meant
	 * every derivation ran again for a scroll, a tick or a keystroke.
	 */
	const liveMessages = useMemo(() => timelineMessages(timeline), [timeline]);
	/* One message, once. See `mergeTranscript` for why identity and not index. */
	const all = useMemo(
		() => mergeTranscript(compactedMessages, liveMessages),
		[compactedMessages, liveMessages],
	);
	const transcriptTools = useMemo(
		() => toolsFromHistory(timeline.tools, compactedMessages),
		[compactedMessages, timeline.tools],
	);
	/*
	 * Held by structure, not by identity. A streamed token changes one message, and
	 * these are rebuilt from the whole list; the rebuilt value is nearly always equal
	 * to the last one. Handing back the same reference in that case is what lets a
	 * memoised message or fold row skip the render.
	 */
	const runs = useStable(
		useMemo(
			() =>
				subagentRuns({
					messages: all,
					tools: transcriptTools,
					runtimeStartedAt: state?.runtimeStartedAt,
					workflowRuns: state?.workflowRuns,
					usageRequests: state?.usageRequests,
					usageAggregate: state?.usageAggregate,
					...((state?.agentRuns ?? historyAgentRuns)
						? { table: state?.agentRuns ?? historyAgentRuns }
						: {}),
				}),
			[
				all,
				transcriptTools,
				state?.runtimeStartedAt,
				state?.workflowRuns,
				state?.usageRequests,
				state?.usageAggregate,
				state?.agentRuns,
				historyAgentRuns,
			],
		),
	);
	const branchPointByMessage = useStable(
		useMemo(() => branchPointsForMessages(all, branchPoints), [all, branchPoints]),
	);
	const revealedToolCallId = revealRequest?.toolCallId ?? null;
	const revealTarget = revealedToolCallId
		? (all.find(
				(candidate) =>
					candidate.content.some(
						(part) => part.type === "toolCall" && part.id === revealedToolCallId,
					) ||
					(candidate.role === "toolResult" && candidate.toolCallId === revealedToolCallId),
			) ?? null)
		: null;

	const onRevealToolCall = useCallback(
		(toolCallId: string) => {
			const nested = nestedRevealForStack(openSubagents, toolCallId);
			if (nested) {
				setOpenSubagents(nested.stack);
				setSubagentReveal({ runId: nested.runId, toolCallId: nested.toolCallId });
				return;
			}
			setOpenSubagents([]);
			setSubagentReveal(null);
			setSearchOpen(false);
			setNewMessageCount(0);
			revealLoadLength.current = null;
			setRevealed(null);
			setFlashedMessageId(null);
			setRevealRequest({ toolCallId, nonce: Date.now() });
		},
		[openSubagents],
	);

	/*
	 * Reach the spawning call, then mark it.
	 *
	 * The call can be older than what this timeline holds, so older history is pulled a
	 * page at a time until it turns up. A page that adds nothing new ends the attempt, the
	 * same guard the search uses, and the reader is left where they were rather than
	 * waiting on a loop.
	 */
	useEffect(() => {
		const wanted = revealRequest?.toolCallId;
		if (!wanted) return;
		if (!revealTarget) {
			if (loadingOlder || !hasOlder) return;
			if (revealLoadLength.current === all.length) {
				setRevealRequest(null);
				return;
			}
			revealLoadLength.current = all.length;
			void onLoadOlder().catch(() => setRevealRequest(null));
			return;
		}

		/*
		 * The request is spent here.
		 *
		 * The effect also watches the history length, so leaving it set would replay the
		 * flash and drag the reader back to this call every time a new message arrived.
		 */
		setRevealRequest(null);
		setRevealed(revealRequest);
		onFoldOpenChange([wanted], true);
		setFlashedMessageId(revealTarget.id);
		if (revealTimer.current !== null) window.clearTimeout(revealTimer.current);
		revealTimer.current = window.setTimeout(() => {
			setFlashedMessageId((current) => (current === revealTarget.id ? null : current));
			revealTimer.current = null;
		}, 2_000);

		/*
		 * Scrolled on the frame after the render that put the card there. A revealed
		 * message behind the render cap only joins the page on this render, so looking for
		 * the card any earlier finds nothing.
		 */
		const target = wanted;
		window.requestAnimationFrame(() => {
			scrollRef.current
				?.querySelector<HTMLElement>(`[data-tool-call-id="${target}"]`)
				?.scrollIntoView({ block: "center", behavior: "smooth" });
		});
	}, [
		all.length,
		hasOlder,
		loadingOlder,
		onLoadOlder,
		revealTarget,
		revealRequest,
		onFoldOpenChange,
		scrollRef,
	]);

	const messages = useMemo(
		() => (experience === "chat" ? chatVisibleMessages(all) : all),
		[all, experience],
	);
	const searchMatches = useMemo(
		() => findTranscriptMatches(messages, searchQuery),
		[messages, searchQuery],
	);
	const activeSearchMatch: TranscriptSearchMatch | null =
		searchMatches.length > 0
			? (searchMatches[Math.min(searchMatchIndex, searchMatches.length - 1)] ?? null)
			: null;
	const renderMessages = messages;

	/*
	 * What to draw, in the order it happened: runs of tool calls folded together, and each
	 * model change at its own point rather than after the newest message, where it would
	 * describe the wrong turn.
	 */
	const hideReasoning = useGuiSettings((state) => state.hideReasoning);
	const items = useStableList(
		useMemo(
			() =>
				interleaveModelChanges(
					transcriptBlocks(
						renderMessages,
						transcriptTools,
						hideReasoning,
						searchOpen ? activeSearchMatch?.messageId : undefined,
					),
					experience === "chat" ? [] : timeline.modelChanges,
				),
			[
				experience,
				hideReasoning,
				renderMessages,
				timeline.modelChanges,
				transcriptTools,
				searchOpen,
				activeSearchMatch?.messageId,
			],
		),
		transcriptItemKey,
	);
	const navigationMessageId = searchOpen ? activeSearchMatch?.messageId : revealTarget?.id;
	const navigationMessage = all.find((message) => message.id === navigationMessageId);
	const navigationCallId =
		navigationMessage?.role === "toolResult"
			? navigationMessage.toolCallId
			: searchOpen
				? undefined
				: revealed?.toolCallId;
	const navigationItem = items.find(
		(item) =>
			item.kind === "block" &&
			(item.block.kind === "message"
				? item.block.message.id === navigationMessageId
				: item.block.calls.some(
						({ message, part }) =>
							message.id === navigationMessageId || part.id === navigationCallId,
					)),
	);
	const navigationTarget = navigationItem && {
		key: transcriptItemKey(navigationItem),
		nonce: searchOpen ? undefined : (revealRequest ?? revealed)?.nonce,
	};
	const turns = useStableList(
		useMemo(() => groupTurns(items), [items]),
		(turn) => turn.key,
	);
	// A steer joins the turn that is running, and anything else starts one.
	const opensTurn = outgoing.some((message) => message.mode !== "steer");
	// A change of model or effort during a run does not end the call that is running.
	const newestItem = items.findLast((item) => item.kind === "block");
	const newestPart = all.at(-1)?.role === "assistant" ? all.at(-1)?.content.at(-1) : undefined;
	/*
	 * The live row stands in for work nothing else shows: a run has its own, and an answer
	 * being written is there to read.
	 */
	const activity =
		(timeline.streaming || pending) &&
		!opensTurn &&
		items.length > 0 &&
		!(newestPart?.type === "text" && newestPart.text.trim() !== "") &&
		!(
			newestItem?.block.kind === "run" &&
			newestItem.block.calls.some(({ part }) => !threadCall(transcriptTools[part.id]))
		);
	const {
		layout,
		settle: settleTurns,
		openTurn,
		foldTurn,
	} = useTurnLayout({
		readerKey,
		turns,
		pending: opensTurn,
		activity,
		geometry,
		target: navigationTarget,
		position,
		paint: paintStack,
	});
	const loadOlder = useCallback(() => void onLoadOlder(), [onLoadOlder]);
	/*
	 * Scrolling back runs on into the turns the server still holds. A page that did not come
	 * is asked for again by its own row, not by every move of the scroller.
	 */
	const oldestId = all[0]?.id;
	const olderAskedFrom = useRef<string | undefined>(undefined);
	useEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller || !readerKey || !hasOlder || loadingOlder) return;
		const ask = (): void => {
			if (pinned.current || scroller.scrollTop > scroller.clientHeight) return;
			if (olderAskedFrom.current === oldestId) return;
			olderAskedFrom.current = oldestId;
			loadOlder();
		};
		scroller.addEventListener("scroll", ask);
		return () => scroller.removeEventListener("scroll", ask);
	}, [readerKey, hasOlder, loadingOlder, oldestId, loadOlder, scrollRef, pinned]);
	const tracedKeys = useRef<string[]>([]);
	useEffect(() => {
		const next = items.map(transcriptItemKey);
		const previous = tracedKeys.current;
		tracedKeys.current = next;
		const nextSet = new Set(next);
		const previousSet = new Set(previous);
		const unmounted = previous.filter((key) => !nextSet.has(key));
		const mounted = next.filter((key) => !previousSet.has(key));
		if (unmounted.length > 0 || mounted.length > 0)
			trace("rows", {
				sessionId: sessionId?.slice(0, 8),
				rows: next.length,
				unmounted,
				mounted,
				historyLoaded,
				loadState: sessionLoadState,
				streaming: timeline.streaming,
				compacted: compactedMessages.length,
			});
	}, [
		items,
		sessionId,
		historyLoaded,
		sessionLoadState,
		timeline.streaming,
		compactedMessages.length,
	]);

	/*
	 * A message already on its way when a session opens is already on screen: the first
	 * message of a new session was drawn by the start view, in the same place.
	 */
	const [outgoingAtOpen, setOutgoingAtOpen] = useState(() => ({
		sessionId,
		keys: new Set(outgoing.map(outgoingKey)),
	}));
	if (outgoingAtOpen.sessionId !== sessionId) {
		setOutgoingAtOpen({ sessionId, keys: new Set(outgoing.map(outgoingKey)) });
	}

	/* Establish history as the baseline; only a later, newest assistant block enters. */
	const [seenAssistantMessages, setSeenAssistantMessages] = useState<{
		sessionId: string | null;
		ready: boolean;
		ids: Set<string>;
	}>({ sessionId, ready: false, ids: new Set() });
	let latestAssistantId: string | undefined;
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index];
		if (
			item === undefined ||
			item.kind !== "block" ||
			item.block.kind !== "message" ||
			item.block.message.role !== "assistant"
		)
			continue;
		latestAssistantId = item.block.message.id;
		break;
	}
	useEffect(() => {
		setSeenAssistantMessages((current) => {
			if (!historyLoaded) {
				if (current.sessionId === sessionId && !current.ready && current.ids.size === 0)
					return current;
				return { sessionId, ready: false, ids: new Set() };
			}
			if (current.sessionId !== sessionId || !current.ready) {
				return { sessionId, ready: true, ids: new Set(messages.map((message) => message.id)) };
			}
			const ids = new Set(current.ids);
			for (const message of messages) ids.add(message.id);
			if (ids.size === current.ids.size) return current;
			return { sessionId, ready: true, ids };
		});
	}, [historyLoaded, messages, sessionId]);

	/*
	 * Undoing a turn is offered on the message that began it, beside branching.
	 *
	 * The two are the same shape and opposite intents: branch asks the question again
	 * differently and keeps both answers, revert takes the turn back. One entry point
	 * each, on the anchor they both act on.
	 *
	 * A turn that called no tools still has a message, so it is revertable here where
	 * it never was from the run summary below it.
	 */
	/*
	 * The bounds change only when a prompt is added, so they are held by structure;
	 * the closures handed out are cached per message while the inputs stand, so a
	 * user message's props are the same objects from one render to the next.
	 */
	const revertBounds = useStable(
		useMemo(() => {
			const prompts = messages.filter((message) => message.role === "user");
			return prompts.map((message, index) => [message.id, prompts[index + 1]?.timestamp] as const);
		}, [messages]),
	);
	const revertPropsFor = useMemo(() => {
		const bounds = new Map<string, number | undefined>(revertBounds);
		const cache = new Map<string, { onRevert?: () => void; revertAvailable?: boolean }>();
		return (message: ChatMessage): { onRevert?: () => void; revertAvailable?: boolean } => {
			if (experience === "chat" || message.role !== "user" || onRevertTurn === undefined)
				return NO_REVERT;
			if (message.timestamp === undefined) return NO_REVERT;
			const held = cache.get(message.id);
			if (held) return held;
			const record = turnRecordStartedBy(
				turnRecords ?? [],
				message.timestamp,
				bounds.get(message.id),
			);
			const props =
				record === undefined
					? NO_REVERT
					: { onRevert: () => onRevertTurn(record.turnId), revertAvailable: canRevert(record) };
			cache.set(message.id, props);
			return props;
		};
	}, [experience, revertBounds, onRevertTurn, turnRecords]);

	/*
	 * A settled run with no assistant reply needs an action, not an empty page. The
	 * reload can recover a final message that did not reach the live stream.
	 *
	 * The message's id comes back rather than a flag, because that id is what tells a
	 * gap the reader has already waved away from the next one.
	 */
	const terminalRunNeedsReply = useMemo(() => {
		if (timeline.streaming) return null;
		const lastBlock =
			experience === "chat"
				? transcriptBlocks(all, transcriptTools, hideReasoning).at(-1)
				: [...items].reverse().find((item) => item.kind === "block")?.block;
		if (lastBlock?.kind !== "run") return null;
		const lastAssistant = [...all].reverse().find((message) => message.role === "assistant");
		if (!lastAssistant?.content.some((part) => part.type === "toolCall")) return null;
		return hasFinalAssistantReply(lastAssistant) ? null : lastAssistant.id;
	}, [all, experience, hideReasoning, items, timeline.streaming, transcriptTools]);
	/*
	 * A reload is offered once, and only once.
	 *
	 * It can only return what is on disk. When the turn really did end on a tool call
	 * with nothing after it, which is what an abort leaves behind, the page that comes
	 * back is the page already on screen and the button does nothing at all — it has
	 * been offered forever and has never once helped. So the first click spends it,
	 * and if the gap survives, the banner says what happened instead of offering the
	 * same dead action again.
	 */
	const [replyReloadTried, setReplyReloadTried] = useState(false);
	/* The retry offer is per gap, so its own state intentionally is not a dependency. */
	useEffect(() => {
		if (terminalRunNeedsReply === null) setReplyReloadTried(false);
	}, [terminalRunNeedsReply]);
	/*
	 * Notices the reader has waved away.
	 *
	 * Keyed by what the notice is about, so dismissing one gap does not hide the next
	 * one. A notice with no dismissal of its own has to go away on its own, and these
	 * do not: a turn that ended on a tool call ends that way forever.
	 */
	const [dismissedNotices, setDismissedNotices] = useState<Record<string, string>>({});
	const dismissNotice = (key: string, about: string) =>
		setDismissedNotices((current) => ({ ...current, [key]: about }));
	const noticeDismissed = (key: string, about: string) => dismissedNotices[key] === about;

	/*
	 * Tool calls the agent has carried on past, so their failures can fold to one line.
	 * Computed here because it is a property of the conversation rather than of any one
	 * message: it depends on what came after.
	 */
	const settledCalls = useStable(
		useMemo(() => movedPast(messages, timeline.streaming), [messages, timeline.streaming]),
	);
	/**
	 * When each call came back, so a folded run can state how long its steps took.
	 *
	 * A result is its own message and the transcript drops it once a card has shown it, so
	 * this reads the whole drawn window rather than any one run's steps.
	 */
	const artifactsByReply = useMemo(
		() => turnArtifacts(renderMessages, transcriptTools, timeline.streaming),
		[renderMessages, transcriptTools, timeline.streaming],
	);
	const results = useStable(useMemo(() => resultsByCall(renderMessages), [renderMessages]));
	/**
	 * The clock behind a running fold's elapsed field, ticking only while a turn runs.
	 *
	 * One timer for the transcript rather than one per row: only the newest run is live,
	 * and a finished run reads its span off its own messages.
	 */
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!timeline.streaming) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, [timeline.streaming]);
	/*
	 * History has its own readiness signal. A timeline can be empty while its disk
	 * read is still in flight, and a fresh read must not make an already visible
	 * conversation look empty.
	 */
	// The forced loader wants the empty column it normally fills, messages or not.
	const hasRetainedMessages = messages.length > 0 && !forceLoadingTranscript;
	const historyError = sessionLoadState === "error";
	const connecting = sessionLoadState === "connecting";
	const loadingHistory = sessionLoadState === "loading" || !historyLoaded;

	/*
	 * Another session's words fade in. They do not travel: every row is measured against the
	 * page while a session opens. What the reader just sent from the start view is already on
	 * screen when its session opens, so that one stays as it is.
	 */
	const openedSession = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (openedSession.current === sessionId) return;
		if (!hasRetainedMessages && outgoing.length === 0) return;
		openedSession.current = sessionId;
		if (hasRetainedMessages) scrollRef.current?.animate({ opacity: [0, 1] }, motionTiming("slide"));
	}, [sessionId, hasRetainedMessages, outgoing.length, scrollRef]);

	/*
	 * One way in, so a reopened search never shows the last attempt's error or its
	 * stale match position.
	 */
	const openSearch = useCallback((): void => {
		searchLoadLength.current = null;
		setSearchError(null);
		setSearchMatchIndex(0);
		setSearchOpen(true);
		requestAnimationFrame(() => searchInputRef.current?.focus());
	}, []);
	useImperativeHandle(searchRef, () => openSearch, [openSearch]);
	useBackClose(searchOpen, () => setSearchOpen(false));

	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
				event.preventDefault();
				openSearch();
				return;
			}
			if (!searchOpen || event.key !== "Escape") return;
			event.preventDefault();
			setSearchOpen(false);
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [openSearch, searchOpen]);

	useEffect(() => {
		if (
			!searchOpen ||
			!searchQuery.trim() ||
			searchMatches.length > 0 ||
			!hasOlder ||
			searchError ||
			searchLoading
		)
			return;
		if (searchLoadLength.current === all.length) {
			setSearchError("History unavailable: older messages did not load.");
			return;
		}
		searchLoadLength.current = all.length;
		setSearchLoading(true);
		void onLoadOlder().then(
			() => setSearchLoading(false),
			(loadError: unknown) => {
				setSearchLoading(false);
				setSearchError(
					loadError instanceof Error
						? `History unavailable: ${loadError.message}`
						: "History unavailable.",
				);
			},
		);
	}, [
		all.length,
		hasOlder,
		onLoadOlder,
		searchError,
		searchLoading,
		searchMatches.length,
		searchOpen,
		searchQuery,
	]);

	useEffect(() => {
		if (
			searchOpen &&
			searchQuery.trim() &&
			error &&
			!searchLoading &&
			searchMatches.length === 0 &&
			searchLoadLength.current !== null
		) {
			setSearchError(`History unavailable: ${error.message}`);
		}
	}, [error, searchLoading, searchMatches.length, searchOpen, searchQuery]);

	useEffect(() => {
		if (!searchOpen || !activeSearchMatch) return;
		const frame = window.requestAnimationFrame(() => {
			// What a tool returned is drawn in the card of its call, not as a message.
			scrollRef.current
				?.querySelector<HTMLElement>(
					`[data-message-id="${activeSearchMatch.messageId}"], [data-tool-call-id="${navigationCallId}"]`,
				)
				?.scrollIntoView({ block: "center", behavior: "smooth" });
		});
		return () => window.cancelAnimationFrame(frame);
	}, [activeSearchMatch, navigationCallId, searchOpen, scrollRef]);

	useEffect(() => {
		if (searchMatchIndex < searchMatches.length) return;
		setSearchMatchIndex(Math.max(0, searchMatches.length - 1));
	}, [searchMatchIndex, searchMatches.length]);

	const tailId = all.length > 0 ? all[all.length - 1]?.id : undefined;
	useEffect(() => {
		const previous = previousTailId.current;
		if (previous && tailId && previous !== tailId && !pinned.current && !loadingOlder) {
			setNewMessageCount((count) => count + 1);
		}
		previousTailId.current = tailId;
	}, [loadingOlder, tailId, pinned]);
	// A message on its way is what the transcript has to show, and it must not move down.
	const sendingFirst = outgoing.length > 0;
	const showHistoryLoadingLine =
		forceLoadingTranscript || (loadingHistory && !historyError && !connecting && !sendingFirst);
	const showEmptyHistory =
		historyLoaded &&
		!hasRetainedMessages &&
		!loadingHistory &&
		!connecting &&
		!historyError &&
		!sendingFirst;

	/*
	 * Reload a desynced timeline instead of telling the user to do it.
	 *
	 * Desync means deltas arrived for a message we never saw start, so what is on
	 * screen may be incomplete. Refetching is the fix; the banner only appears if the
	 * refetch does not clear it.
	 *
	 * Never while the turn is still running. A read can only return what is saved on
	 * disk, and the message being written is not saved yet, so refetching mid-turn
	 * cannot fill this gap. This effect reads once the turn ends, and that page is
	 * whole. Reloading mid-turn put the two in a cycle: the banner and
	 * "Loading session history…" alternated for as long as the agent kept working.
	 */
	const desyncHandled = useRef(false);
	useEffect(() => {
		if (!timeline.desynced) {
			desyncHandled.current = false;
			return;
		}
		if (timeline.streaming || desyncHandled.current) return;
		desyncHandled.current = true;
		void onReload();
	}, [timeline.desynced, timeline.streaming, onReload]);
	if (!sessionId) {
		return (
			<section className="chat-view__empty">
				<p className="chat-view__empty-copy">Pick a session to get started.</p>
			</section>
		);
	}
	if (resolvedHistory)
		return (
			<HistoryWindow experience={experience} result={resolvedHistory} onClose={onCloseHistory} />
		);

	const closeSearch = (): void => {
		setSearchOpen(false);
		setSearchError(null);
	};

	/**
	 * Follow the tail again from here on.
	 *
	 * Sending is the one action that says, without ambiguity, that the reader is done
	 * reading back: they have just written the newest thing in the conversation and want
	 * to see what it does. So it goes to the end, exactly as `jump to live` does.
	 */
	const followFromNow = (): void => {
		position.toEnd();
		setNewMessageCount(0);
	};

	const jumpToLive = (): void => {
		followFromNow();
		setSearchOpen(false);
	};

	const chat = experience === "chat";
	const projectTrust = state?.projectTrust;
	const hasTail =
		outgoing.length > 0 ||
		queued.length > 0 ||
		timeline.approvals.length > 0 ||
		projectTrust !== undefined;
	const entersNow = (message: OutgoingMessage): boolean =>
		outgoingAtOpen.sessionId !== sessionId || !outgoingAtOpen.keys.has(outgoingKey(message));
	const workflowRows = (calls: readonly ToolCallPart[]) =>
		chat
			? null
			: workflowReferencesForCalls(calls, transcriptTools, state?.workflowRuns).map((workflow) => (
					<WorkflowRunReference
						key={workflow.id}
						workflow={workflow}
						onOpen={(workflowId) => setActiveWorkTarget({ workflowId })}
					/>
				));
	const renderMessage = ({
		message,
		foldsCalls,
	}: Extract<TranscriptBlock, { kind: "message" }>) => {
		const found = searchOpen && activeSearchMatch?.messageId === message.id;
		return (
			<>
				<MessageView
					{...revertPropsFor(message)}
					message={message}
					experience={experience}
					branchPoint={branchPointByMessage.get(message.id)}
					onBranch={onBranch}
					branching={branching}
					{...(startsTurn(message) && message.id !== turns.at(-1)?.prompt?.id
						? { onFold: foldTurn }
						: {})}
					tools={transcriptTools}
					runs={runs}
					onOpenSubagent={openSubagentRecord}
					foldsCalls={foldsCalls}
					expandAll={found || undefined}
					entering={
						historyLoaded &&
						timeline.streaming &&
						latestAssistantId === message.id &&
						seenAssistantMessages.sessionId === sessionId &&
						seenAssistantMessages.ready &&
						!seenAssistantMessages.ids.has(message.id)
					}
					highlighted={flashedMessageId === message.id || found}
				/>
				{artifactsByReply.get(message.id)?.map((details) => (
					<TurnArtifactCard
						key={`${details.artifactId}:${details.version}`}
						sessionId={sessionId}
						details={details}
					/>
				))}
				{workflowRows(message.content.filter((part) => part.type === "toolCall"))}
			</>
		);
	};
	/** `live` while the run is the newest thing on the page and the agent still works. */
	const renderRun = ({ calls }: Extract<TranscriptBlock, { kind: "run" }>, live: boolean) => {
		const callIds = calls.map(({ part }) => part.id);
		const foldedCalls = calls.filter(({ part }) => !threadCall(transcriptTools[part.id]));
		return (
			<>
				{foldedCalls.length > 0 ? (
					<TurnFold
						calls={foldedCalls}
						results={results}
						tools={transcriptTools}
						runs={runs}
						onOpenSubagent={openSubagentRecord}
						settled={settledCalls}
						live={live}
						/*
						 * Only the live fold has a clock to run. A settled fold states the span its
						 * messages record, and giving it the ticking value too re-rendered every fold
						 * on the page once a second while a turn ran.
						 */
						now={live ? now : 0}
						revealCallId={navigationCallId}
						flashedMessageId={flashedMessageId}
						openState={
							(searchOpen && callIds.some((id) => id === navigationCallId)) ||
							foldOpenStateForCallIds(foldOpenChoices, callIds) === true
						}
						entering={
							historyLoaded &&
							live &&
							seenAssistantMessages.sessionId === sessionId &&
							seenAssistantMessages.ready &&
							calls.some(({ message }) => !seenAssistantMessages.ids.has(message.id))
						}
						onOpenStateChange={onFoldOpenStateChange}
					/>
				) : null}
				{workflowRows(calls.map(({ part }) => part))}
				<ThreadReferences calls={callIds.flatMap((id) => threadCall(transcriptTools[id]) ?? [])} />
			</>
		);
	};
	const renderRow = (row: TranscriptRow) => {
		if (row.kind === "fold")
			return (
				<FoldRow depth={row.depth} gap={row.gap} onClick={() => openTurn(row.turn)}>
					<TurnSummary turn={row.turn} />
				</FoldRow>
			);
		if (row.kind === "activity") {
			const since = all.at(-1)?.timestamp;
			return (
				<TurnRow gap={row.gap} sheet={row.sheet} chat={chat}>
					<LiveRow
						verb={chat ? chatActivity : "Thinking"}
						time={since === undefined ? undefined : formatDurationMs(now - since)}
					/>
				</TurnRow>
			);
		}
		const { item } = row;
		return (
			<TurnRow gap={row.gap} sheet={row.sheet} chat={chat}>
				{item.kind === "change" ? (
					<ModelChangeRule change={item.change} models={models} />
				) : item.block.kind === "message" ? (
					renderMessage(item.block)
				) : (
					renderRun(item.block, timeline.streaming && item === newestItem)
				)}
			</TurnRow>
		);
	};

	return (
		<section className="chat-view">
			{openSubagent ? (
				<SubagentTranscript
					run={runs.find((entry) => entry.id === openSubagent.id) ?? openSubagent}
					depth={openSubagents.length - 1}
					onFetch={onFetchSubagentTranscript}
					onClose={closeSubagent}
					onOpenSubagent={openSubagentRecord}
					onRevealToolCall={onRevealToolCall}
					revealCallId={
						subagentReveal?.runId === openSubagent.id ? subagentReveal.toolCallId : undefined
					}
				/>
			) : null}
			{/*
			 * The search bar and the notices float over the top of the reader, never in it.
			 *
			 * The reader keeps one height for the whole life of the session: opening the
			 * search, a banner arriving, a banner leaving, none of them resize it, so the
			 * transcript never shifts under the reader's eye. The wrapper holds its place
			 * in the flow and takes no height, and everything inside it is drawn over.
			 */}
			<div className="chat-view__notices">
				<div className="chat-view__notices-stack">
					{searchOpen ? (
						<search className="chat-view__search">
							<label className="field">
								<SearchGlyph />
								<input
									ref={searchInputRef}
									value={searchQuery}
									onChange={(event) => {
										setSearchQuery(event.target.value);
										setSearchMatchIndex(0);
										setSearchError(null);
										searchLoadLength.current = null;
									}}
									onKeyDown={(event) => {
										if (event.key === "Escape") {
											event.preventDefault();
											closeSearch();
										}
									}}
									aria-label="Search transcript"
									placeholder="Search this conversation"
									className="chat-view__search-input"
								/>
								<span className="chat-view__search-status" aria-live="polite">
									{searchError || !searchQuery.trim() ? null : searchMatches.length > 0 ? (
										`${Math.min(searchMatchIndex, searchMatches.length - 1) + 1} of ${searchMatches.length}`
									) : searchLoading || hasOlder ? (
										<span className="status-dot status-dot--ambient" />
									) : (
										"No matches"
									)}
								</span>
							</label>
							<Tooltip content="Previous match" delay={200}>
								<button
									type="button"
									onClick={() =>
										setSearchMatchIndex((index) =>
											searchMatches.length > 0
												? (index - 1 + searchMatches.length) % searchMatches.length
												: 0,
										)
									}
									disabled={searchMatches.length === 0}
									className="icon-btn"
									aria-label="Previous transcript match"
								>
									<CaretUpGlyph />
								</button>
							</Tooltip>
							<Tooltip content="Next match" delay={200}>
								<button
									type="button"
									onClick={() =>
										setSearchMatchIndex((index) =>
											searchMatches.length > 0 ? (index + 1) % searchMatches.length : 0,
										)
									}
									disabled={searchMatches.length === 0}
									className="icon-btn"
									aria-label="Next transcript match"
								>
									<CaretDownGlyph />
								</button>
							</Tooltip>
							<Tooltip content="Close" delay={200}>
								<button
									type="button"
									onClick={closeSearch}
									className="icon-btn"
									aria-label="Close search"
								>
									<CloseGlyph />
								</button>
							</Tooltip>
							{searchError ? <p className="chat-view__search-error">{searchError}</p> : null}
						</search>
					) : null}
					{timeline.retry ? (
						<Banner mark="ambient">
							Trying again, attempt {timeline.retry.attempt} of {timeline.retry.maxAttempts}
							<small>{timeline.retry.errorMessage}</small>
						</Banner>
					) : null}

					{/*
					 * A compaction in flight. It rewrites the conversation under the reader,
					 * and until now it did that silently: the transcript simply changed.
					 */}
					{timeline.compaction ? (
						<Banner mark="ambient">{compactingCopy(timeline.compaction.reason)}</Banner>
					) : null}

					{/*
					 * Incomplete, and only when that is news.
					 *
					 * Mid-turn the gap closes on its own when the turn ends, so saying so was a
					 * line that appeared, worried the reader, and then went away having asked
					 * for nothing. Only the settled case is worth a banner, and it is
					 * dismissable because a reload has already failed to close it.
					 */}
					{timeline.desynced &&
					!timeline.streaming &&
					!noticeDismissed("desync", sessionId ?? "") ? (
						<Banner
							mark="blocked"
							action={<DismissBanner onDismiss={() => dismissNotice("desync", sessionId ?? "")} />}
						>
							This timeline may be incomplete. Reloading it did not resolve the gap.
						</Banner>
					) : null}

					{terminalRunNeedsReply && !noticeDismissed("missing-reply", terminalRunNeedsReply) ? (
						<Banner
							mark="blocked"
							action={
								replyReloadTried ? (
									<DismissBanner
										onDismiss={() => dismissNotice("missing-reply", terminalRunNeedsReply)}
									/>
								) : (
									<Button
										size="sm"
										onClick={() => {
											setReplyReloadTried(true);
											void onReload();
										}}
									>
										Reload session
									</Button>
								)
							}
						>
							{experience !== "chat" && replyReloadTried
								? "The last turn ended on a tool call with no reply after it."
								: "No final reply was received for the last turn."}
						</Banner>
					) : null}
					{/*
					 * "Loading session history…" and "Connecting to agent…" are gone from here.
					 *
					 * They said nothing a reader could act on, they said it over a transcript
					 * that was already readable, and they said it on every reconnect. The
					 * empty-state versions below still run, which is the case where waiting is
					 * the only thing on screen and saying so is the whole point.
					 */}

					{historyError && hasRetainedMessages ? (
						<Banner
							mark="failed"
							action={
								<Button size="sm" onClick={() => void onReload()}>
									Try again
								</Button>
							}
						>
							Could not refresh this session’s history.
						</Banner>
					) : null}
				</div>
			</div>

			<div ref={scrollRef} className="chat-view__reader">
				<div ref={position.columnRef} className="chat-view__reading-column">
					<TurnStack
						key={`stack:${sessionId}`}
						starts={layout.starts}
						geometry={geometry}
						hasOlder={hasOlder}
						loadingOlder={loadingOlder}
						chat={chat}
						position={position}
						viewport={viewport}
						paint={paintStack}
						onLoadOlder={loadOlder}
						onOpen={openTurn}
					/>
					{!hasRetainedMessages ? (
						<>
							{showHistoryLoadingLine ? (
								<div
									className="chat-view__empty-state"
									role="status"
									aria-live="polite"
									aria-label="Reading transcript"
								>
									<LoadingLine />
								</div>
							) : null}

							{connecting ? (
								<div
									className="chat-view__empty-state"
									role="status"
									aria-live="polite"
									aria-label="Connecting to agent"
								>
									<LoadingLine />
								</div>
							) : null}

							{historyError ? (
								<div className="chat-view__empty-state chat-view__empty-state--error" role="alert">
									<p className="chat-view__empty-error">Could not load this session’s history.</p>
									<p className="chat-view__empty-copy">
										The persisted transcript was not available.
									</p>
									<Button size="sm" variant="dismiss" onClick={() => void onReload()}>
										Try again
									</Button>
								</div>
							) : null}

							{showEmptyHistory ? <p className="chat-view__empty-copy">No messages yet.</p> : null}
						</>
					) : null}

					<div ref={position.groupRef} className="chat-view__turns">
						{hasOlder ? (
							<FoldRow gap={geometry.turn} disabled={loadingOlder} onClick={loadOlder}>
								<OlderTurns loading={loadingOlder} />
							</FoldRow>
						) : null}
						<TranscriptViewport
							key={sessionId}
							viewId={sessionId}
							rows={layout.rows}
							disclosure={transcriptDisclosure}
							rowKey={rowKey}
							scrollRef={scrollRef}
							keepAtEnd={position.keepAtEnd}
							onSettle={settleTurns}
							estimateRow={(row) => estimateRow(row, geometry.step)}
							handle={viewport}
							onScrollAdjustment={position.adjust}
							target={navigationTarget}
							renderRow={renderRow}
						/>
						<div
							className="chat-view__tail"
							data-moves="tail"
							style={hasTail ? { marginTop: layout.tailGap } : undefined}
						>
							{/* What you just sent, before omp has repeated it back. */}
							{opensTurn ? (
								<PendingTurn
									messages={outgoing}
									experience={chat ? "chat" : "code"}
									entering={entersNow}
								/>
							) : (
								outgoing.map((message) => (
									<PendingMessage
										key={outgoingKey(message)}
										message={message}
										experience={experience}
										state="sending"
										entering={entersNow(message)}
									/>
								))
							)}
							{/* Below the running turn, because the agent has not taken these yet. */}
							{queued.map((message) => (
								<PendingMessage
									key={message.localId ?? message.text}
									message={message}
									experience={experience}
									state="queued"
									onRemove={onRemoveQueued}
								/>
							))}
							{projectTrust ? (
								<ProjectTrustCard question={projectTrust} onDecide={onDecideProjectTrust} />
							) : null}
							{/* Last, because the agent is blocked here and now. */}
							{timeline.approvals.map((approval) => (
								<ApprovalCard
									key={approval.approvalId}
									approval={approval}
									onResolve={onResolveApproval}
								/>
							))}
						</div>
					</div>
					<div ref={position.endRef} className="chat-view__reader-end" aria-hidden="true" />
				</div>
			</div>
			<div className="chat-view__bottom-bar">
				<Toasts
					key={sessionId ?? ""}
					notices={extensionNotices}
					error={error}
					onDismissNotices={onDismissExtensionNotices}
					onDismissError={onDismissError}
				/>
				{jumpVisible && hasRetainedMessages ? (
					<div className="chat-view__jump">
						<JumpButton count={newMessageCount} onClick={jumpToLive} />
					</div>
				) : null}

				{/*
				 * Over the composer, not above it in the flow.
				 *
				 * A helper starting, a question arriving, a panel opening: each of these used
				 * to take height from the reader, so the transcript jumped at the exact moment
				 * something wanted attention. They are drawn over it instead, and the reader
				 * keeps the one height it started with.
				 */}
				<div ref={position.overlayRef} className="chat-view__bottom-overlay">
					{experience !== "chat" ? (
						<ActiveWork
							sessionId={sessionId}
							watches={githubWatches}
							// Before the session's state arrives, a call without an answer still reads as running.
							runs={state ? runs : NO_RUNS}
							workflowRuns={state?.workflowRuns}
							target={activeWorkTarget}
							onOpen={() => setActiveWorkOpenings((count) => count + 1)}
							onStopWorkflow={sessionId ? stopWorkflowForSession : undefined}
							onStopWorkflowWorker={sessionId ? stopWorkflowWorkerForSession : undefined}
							onOpenSubagent={openSubagentRecord}
						/>
					) : null}

					<AskCard
						key={sessionId}
						ask={ask}
						onAnswer={onAnswerAsk}
						onChat={() => {
							if (ask) onChatAboutAsk(ask.askId);
						}}
						onSendAsMessage={(text) => useFilesStore.getState().insertReference(text)}
						onStop={onAbort}
						focusToken={composerFocusToken}
						replyToken={replyToken + activeWorkOpenings}
						onClosed={() => {
							if (!phone && document.activeElement === document.body)
								composerRef.current?.querySelector("textarea")?.focus();
						}}
					/>
				</div>

				<footer ref={composerRef} className="chat-view__composer">
					<SessionComposer
						experience={experience}
						mode="session"
						running={outgoing.length > 0 || timeline.streaming}
						sessionId={sessionId}
						timeline={timeline}
						state={state}
						currentModel={composerModel}
						currentThinkingLevel={composerThinkingLevel}
						contextUsage={state?.contextUsage}
						pending={pending}
						queued={queued}
						onSend={(text, images, files) => {
							followFromNow();
							return onSend(text, images, files);
						}}
						onAbort={onAbort}
						onSteer={(text, images, files) => {
							followFromNow();
							return onSteer(text, images, files);
						}}
						onFollowUp={(text, images, files) => {
							followFromNow();
							return onFollowUp(text, images, files);
						}}
						onDraftInput={onDraftInput}
						onTogglePlanMode={onTogglePlanMode}
						planMode={planMode}
						planModeBusy={planModeBusy}
						models={models}
						modelLoadState={modelLoadState}
						modelSwitching={modelSwitching}
						onLoadModels={onLoadModels}
						onPickModel={onPickModel}
						composerFocusToken={composerFocusToken}
						restoredDraft={restoredDraft}
						consumeRestoredDraft={consumeRestoredDraft}
						commands={commands}
						onLoadCommands={onLoadCommands}
						branchLabel={branchLabel}
					/>
				</footer>
			</div>
		</section>
	);
}
