import { asEditDetails, type BranchPoint, type ChatMessage } from "@mica/protocol";
import { clsx } from "clsx";
import * as m from "motion/react-m";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { touchPrimary } from "../lib/back-close.ts";
import { trace } from "../lib/debug-flags.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import { motionTransition } from "../lib/motion.ts";
import { readNotice } from "../lib/notices.ts";
import { usePhone } from "../lib/phone.ts";
import {
	parseSkillCommand,
	parseSkillInvocation,
	type SkillInvocation,
} from "../lib/skill-invocation.ts";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import type { ToolActivity } from "../lib/timeline.ts";
import { useTranscriptDisclosure } from "../lib/transcript-disclosure.ts";
import type { OutgoingMessage } from "../store.ts";
import { DiffView } from "./DiffView.tsx";
import {
	BranchGlyph,
	CaretDownGlyph,
	CaretUpGlyph,
	CheckGlyph,
	CopyGlyph,
	DismissGlyph,
	MemoryGlyph,
	ModelGlyph,
	PasteGlyph,
	ResetGlyph,
} from "./icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { NoticeView } from "./NoticeView.tsx";
import { ToolCard } from "./ToolCard.tsx";
import { TranscriptDetails } from "./TranscriptDetails.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";
import { ZoomableImage } from "./ZoomableImage.tsx";

/** What can be done with a message: a glyph with a tip, or a labelled pill on a phone. */
function MessageAction({
	label,
	tip,
	disabled,
	onClick,
	children,
}: {
	label?: string;
	tip: string;
	disabled?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip content={tip} delay={200}>
			<button
				type="button"
				className="message-view__user-action"
				aria-label={tip}
				disabled={disabled}
				onClick={onClick}
			>
				{children}
				{label ? <span className="message-view__action-label">{label}</span> : null}
			</button>
		</Tooltip>
	);
}

function SkillName({ name, children }: { name: string; children?: ReactNode }) {
	return (
		<>
			<ModelGlyph className="message-view__skill-glyph" size={14} />
			<span className="message-view__skill-name">{name}</span>
			{children}
		</>
	);
}

function SkillInvocationView({
	skill,
	disclosureKey,
}: {
	skill: SkillInvocation;
	disclosureKey: string;
}) {
	return (
		<>
			<TranscriptDetails disclosureKey={disclosureKey} className="message-view__skill">
				<summary className="message-view__skill-head">
					<SkillName name={skill.name}>
						<CaretDownGlyph className="message-view__skill-caret" size={10} />
					</SkillName>
				</summary>
				<div className="message-view__skill-detail">
					<div className="message-view__skill-path">{skill.location}</div>
					<pre className="message-view__skill-instructions">{skill.instructions}</pre>
				</div>
			</TranscriptDetails>
			{skill.arguments ? <p className="message-view__user-text">{skill.arguments}</p> : null}
		</>
	);
}

/** The words of a message that has not come back yet, without its attachments. */
function OutgoingText({
	message,
	experience,
}: {
	message: OutgoingMessage;
	experience: "chat" | "code";
}) {
	const skill = parseSkillCommand(message.text);
	if (skill)
		return (
			<>
				<p className="message-view__skill-head">
					<SkillName name={skill.name} />
				</p>
				{skill.arguments ? <p className="message-view__user-text">{skill.arguments}</p> : null}
			</>
		);
	return message.text ? (
		<Markdown
			githubLinks={experience === "code"}
			text={message.text}
			className="message-view__user-markdown"
		/>
	) : null;
}

function Files({ children }: { children: ReactNode }) {
	return <p className="message-view__files">{children}</p>;
}

/**
 * A message you sent that omp has not repeated back yet.
 *
 * One being sent already looks the way it will stand in the transcript. One that waits for
 * the running turn is a fainter, shorter slip, so several can wait at once.
 */
export function PendingMessage({
	message,
	state,
	experience = "code",
	entering = true,
	onRemove,
}: {
	message: OutgoingMessage;
	state: "sending" | "queued";
	experience?: "chat" | "code";
	/** False for a message already on screen when this view opened. */
	entering?: boolean;
	onRemove?: (message: OutgoingMessage) => void;
}) {
	const files = message.listed?.files ?? message.files.map((file) => file.name);
	if (state === "queued") {
		const images = message.listed?.images ?? message.images.length;
		return (
			<article
				className="message-view message-view--user message-view--queued"
				data-local-id={message.localId}
			>
				<div className="message-view__user-bubble">
					<OutgoingText message={message} experience={experience} />
					{images > 0 ? <Files>{images === 1 ? "1 image" : `${images} images`}</Files> : null}
					{files.length > 0 ? <Files>{files.join(", ")}</Files> : null}
				</div>
				<span className="message-view__queued-tag">
					Queued
					{message.listed && onRemove ? (
						<Tooltip content="Remove" delay={200}>
							<button
								type="button"
								className="message-view__queued-remove"
								aria-label="Remove queued message"
								onClick={() => onRemove(message)}
							>
								<DismissGlyph />
							</button>
						</Tooltip>
					) : null}
				</span>
			</article>
		);
	}

	return (
		<m.article
			className="message-view message-view--user"
			data-state={state}
			data-local-id={message.localId}
			initial={entering ? { opacity: 0, y: 8, scale: 0.985 } : false}
			animate={{ opacity: 1, y: 0, scale: 1 }}
			transition={typeof document !== "undefined" ? motionTransition("move") : undefined}
		>
			<div className="message-view__user-bubble">
				<OutgoingText message={message} experience={experience} />
				{message.images.map((image, index) => (
					<ZoomableImage
						// biome-ignore lint/suspicious/noArrayIndexKey: the images of a message already sent never move, so the position names one.
						key={index}
						src={`data:${image.mimeType};base64,${image.data}`}
						alt={`Attachment ${index + 1}`}
						className="message-view__attachment"
					/>
				))}
				{files.length > 0 ? <Files>{files.join(", ")}</Files> : null}
			</div>
		</m.article>
	);
}

/** A tool result no call card shows: history read off disk can hold one without its call. */
function ToolResultBody({ message }: { message: Extract<ChatMessage, { role: "toolResult" }> }) {
	const edit = asEditDetails(message.details);
	const text = message.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();

	if (edit)
		return (
			<DiffView
				diff={edit.diff ?? ""}
				fallbackPath={edit.path}
				disclosureKey={`diff:${message.id}`}
			/>
		);

	if (!text) return <span className="message-view__tool-empty">No output</span>;

	return <pre className="message-view__tool-output">{text}</pre>;
}

// Shared, because making one is slow and a streaming answer asks for the time on every draw.
const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const DAY_AND_YEAR = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	year: "numeric",
});

export function messageTime(timestamp: number, now = new Date()): string {
	const date = new Date(timestamp);
	const time = TIME.format(date);
	if (date.toDateString() === now.toDateString()) return time;
	const day = date.getFullYear() === now.getFullYear() ? DAY : DAY_AND_YEAR;
	return `${day.format(date)}, ${time}`;
}

export const MessageView = memo(function MessageView({
	branchPoint,
	onBranch,
	branching = false,
	onRevert,
	revertAvailable = false,
	onFold,
	message,
	experience = "code",
	tools,
	runs = [],
	onOpenSubagent,
	foldsCalls = false,
	entering = false,
	highlighted = false,
	expandAll,
}: {
	branchPoint?: BranchPoint;
	branching?: boolean;
	/** Undo the turn this message started. Absent when no turn was recorded for it. */
	onRevert?: () => void;
	/** Whether that turn recorded where it began, which is what a revert needs. */
	revertAvailable?: boolean;
	onBranch?: (entryId: string) => void;
	/** Fold the turn this message started, given the message's place on screen. */
	onFold?: (id: string, element: HTMLElement) => void;
	message: ChatMessage;
	experience?: "chat" | "code";
	tools: Record<string, ToolActivity>;
	runs?: readonly SubagentRun[];
	onOpenSubagent?: (run: SubagentRun) => void;
	/**
	 * The calls this message made are drawn by the folded run below it, so they are not
	 * drawn again here.
	 */
	foldsCalls?: boolean;
	/** A genuinely new live assistant block, not restored history or a streamed update. */
	entering?: boolean;
	/** The active local transcript-search result. */
	highlighted?: boolean;
	expandAll?: boolean;
}) {
	const [shouldEnter] = useState(() => {
		if (entering) trace("enter.message", { id: message.id });
		return entering;
	});
	const isUser = message.role === "user";
	const phone = usePhone();
	const articleRef = useRef<HTMLElement>(null);
	const tap = useRef({ selected: false, time: 0, x: 0, y: 0 });
	useEffect(() => {
		if (!phone) return;
		const deselect = (event: PointerEvent) => {
			const article = articleRef.current;
			if (
				article &&
				!article.contains(event.target as Node) &&
				article.contains(document.activeElement)
			) {
				(document.activeElement as HTMLElement).blur();
			}
		};
		document.addEventListener("pointerdown", deselect);
		return () => document.removeEventListener("pointerdown", deselect);
	}, [phone]);
	const [copyNotice, setCopyNotice] = useState("");
	const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(copyTimer.current), []);
	const bubbleRef = useRef<HTMLDivElement>(null);
	const [overflows, setOverflows] = useState(false);
	const [choice, saveChoice] = useTranscriptDisclosure(`user-message:${message.id}`);
	const [localExpanded, setLocalExpanded] = useState(false);
	const expanded = highlighted || (choice ?? localExpanded);
	// biome-ignore lint/correctness/useExhaustiveDependencies: clamped content can change without resizing its box.
	useEffect(() => {
		const element = bubbleRef.current;
		if (!element || !isUser) return;
		const measure = () => {
			const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
			setOverflows(element.scrollHeight > lineHeight * 14 + 25);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [isUser, message.content]);
	const collapseAgentActions = useGuiSettings((state) => state.collapseAgentActions);
	const messageText = message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("");
	const skillInvocation = isUser ? parseSkillInvocation(messageText) : null;
	const skillTextIndex = skillInvocation
		? message.content.findIndex((part) => part.type === "text")
		: -1;
	const branch = branchPoint?.branch;
	const hideReasoning = useGuiSettings((state) => state.hideReasoning);
	const chat = experience === "chat";
	if (message.role === "custom") {
		const notice = readNotice(message);
		return notice ? (
			<NoticeView
				id={message.id}
				notice={notice}
				runs={runs}
				revealed={highlighted}
				onOpenSubagent={onOpenSubagent}
			/>
		) : null;
	}
	const clamps = isUser && !skillInvocation && overflows;

	return (
		<m.article
			data-message-id={message.id}
			ref={articleRef}
			onPointerDown={(event) => {
				if (!phone) return;
				tap.current = {
					selected: event.currentTarget.contains(document.activeElement),
					time: event.timeStamp,
					x: event.clientX,
					y: event.clientY,
				};
			}}
			onClick={(event) => {
				if (!phone || event.detail === 0) return;
				if (
					(event.target as Element).closest(
						"a, button, summary, input, textarea, select, [role='button'], [role='link']",
					)
				)
					return;
				if (
					event.timeStamp - tap.current.time > 500 ||
					Math.hypot(event.clientX - tap.current.x, event.clientY - tap.current.y) > 10 ||
					window.getSelection()?.isCollapsed === false
				)
					return;
				if (tap.current.selected) {
					(document.activeElement as HTMLElement | null)?.blur();
				} else {
					event.currentTarget.focus({ preventScroll: true });
				}
			}}
			/*
			 * A touch screen has no hover to show a message's actions, so a tap focuses the
			 * message instead, and they stay until the next tap lands somewhere else.
			 */
			tabIndex={
				highlighted ||
				((touchPrimary || phone) &&
					(isUser || (message.role === "assistant" && messageText !== "")))
					? -1
					: undefined
			}
			className={clsx(
				"message-view",
				isUser && "message-view--user",
				message.role === "toolResult" && "message-view--tool-result",
				highlighted && "message-view--focused",
			)}
			initial={shouldEnter ? { opacity: 0 } : false}
			animate={shouldEnter ? { opacity: 1 } : undefined}
			transition={
				shouldEnter && typeof document !== "undefined" ? motionTransition("pop") : undefined
			}
		>
			{message.role === "toolResult" ? (
				<header className="message-view__tool-head">
					<span className="message-view__tool-name">{message.toolName}</span>
					{message.isError ? <span className="message-view__tool-failed">failed</span> : null}
				</header>
			) : null}

			<div
				className={
					isUser
						? "message-view__user-bubble"
						: message.role === "toolResult"
							? "message-view__tool-result"
							: "message-view__assistant-prose"
				}
				ref={bubbleRef}
				data-clamped={clamps && !expanded}
			>
				{message.role === "toolResult" ? (
					collapseAgentActions ? (
						<TranscriptDetails
							disclosureKey={`output:${message.id}`}
							className="message-view__tool-fold"
							open={expandAll || undefined}
						>
							<summary className="message-view__disclosure">
								Output
								<CaretDownGlyph className="message-view__disclosure-caret" size={10} />
							</summary>
							<ToolResultBody message={message} />
						</TranscriptDetails>
					) : (
						<ToolResultBody message={message} />
					)
				) : null}

				{message.role !== "toolResult"
					? message.content.map((part, index) => {
							// Index is a stable identity: parts are addressed by
							// contentIndex over the wire and never reordered.
							const key = `${message.id}:${index}`;
							switch (part.type) {
								case "text":
									if (skillInvocation) {
										if (index !== skillTextIndex) return null;
										return (
											<SkillInvocationView
												key={key}
												disclosureKey={`skill:${key}`}
												skill={skillInvocation}
											/>
										);
									}
									return (
										<Markdown
											githubLinks={!chat}
											key={key}
											text={part.text}
											{...(isUser ? { className: "message-view__user-markdown" } : {})}
										/>
									);

								case "thinking":
									// Redacted parts have no text to reveal.
									if ((hideReasoning && !expandAll) || part.redacted) return null;
									return (
										<TranscriptDetails
											disclosureKey={`reasoning:${key}`}
											key={key}
											className="message-view__reasoning"
											open={expandAll || undefined}
										>
											<summary className="message-view__disclosure">
												<MemoryGlyph size={15} />
												Reasoning
												<CaretDownGlyph className="message-view__disclosure-caret" size={10} />
											</summary>
											<p className="message-view__reasoning-body">{part.thinking}</p>
										</TranscriptDetails>
									);

								case "toolCall": {
									// Drawn by the run below this message, so not drawn twice.
									if (foldsCalls) return null;
									const run = runs.find((candidate) => candidate.toolCallId === part.id);
									return (
										<ToolCard
											key={key}
											callId={part.id}
											name={part.name}
											args={part.arguments}
											intent={part.intent}
											activity={tools[part.id]}
											{...(run ? { run } : {})}
											{...(expandAll === undefined ? {} : { open: expandAll })}
											{...(onOpenSubagent ? { onOpenSubagent } : {})}
										/>
									);
								}

								case "image":
									return (
										<ZoomableImage
											key={key}
											src={`data:${part.mimeType};base64,${part.data}`}
											alt="attachment"
											className="message-view__attachment"
										/>
									);
							}
							return null;
						})
					: null}
			</div>
			{clamps ? (
				<button
					type="button"
					className="message-view__user-toggle"
					aria-expanded={expanded}
					onClick={() => {
						saveChoice(!expanded);
						setLocalExpanded(!expanded);
					}}
				>
					{expanded ? "Show less" : "Show all"}
				</button>
			) : null}
			{isUser || (message.role === "assistant" && messageText) ? (
				<div className="message-view__user-actions">
					<div className="message-view__actions-inner">
						{message.timestamp && (!chat || isUser) ? (
							<time
								className="message-view__time"
								title={new Date(message.timestamp).toLocaleString()}
								dateTime={new Date(message.timestamp).toISOString()}
							>
								{messageTime(message.timestamp)}
							</time>
						) : null}
						<MessageAction
							tip={copyNotice || "Copy message"}
							label={copyNotice === "Copied" ? "Copied" : "Copy"}
							onClick={async () => {
								try {
									await navigator.clipboard.writeText(messageText);
									setCopyNotice("Copied");
									clearTimeout(copyTimer.current);
									copyTimer.current = setTimeout(() => setCopyNotice(""), 1200);
								} catch {
									setCopyNotice("Could not copy. Try again.");
								}
							}}
						>
							{copyNotice === "Copied" ? <CheckGlyph /> : phone ? <CopyGlyph /> : <PasteGlyph />}
						</MessageAction>
						{isUser && branchPoint && onBranch ? (
							<MessageAction
								tip="Branch from here"
								label="Branch"
								disabled={branching}
								onClick={() => onBranch(branchPoint.entryId)}
							>
								<BranchGlyph />
							</MessageAction>
						) : null}
						{isUser && onRevert ? (
							<MessageAction
								tip={
									revertAvailable
										? "Revert this turn"
										: "No checkpoint for this turn; reverting needs a git repository"
								}
								label="Revert"
								disabled={!revertAvailable}
								onClick={onRevert}
							>
								<ResetGlyph />
							</MessageAction>
						) : null}
						{isUser && branch ? (
							<span className="message-view__branch-switcher">
								<MessageAction
									tip="Previous branch"
									disabled={branching || !branch.previousEntryId}
									onClick={() => {
										if (branch.previousEntryId) onBranch?.(branch.previousEntryId);
									}}
								>
									‹
								</MessageAction>
								<span className="message-view__branch-count">
									{branch.position} / {branch.total}
								</span>
								<MessageAction
									tip="Next branch"
									disabled={branching || !branch.nextEntryId}
									onClick={() => {
										if (branch.nextEntryId) onBranch?.(branch.nextEntryId);
									}}
								>
									›
								</MessageAction>
							</span>
						) : null}
						{isUser && onFold ? (
							<MessageAction
								tip="Fold this turn"
								label="Fold"
								onClick={() => {
									if (articleRef.current) onFold(message.id, articleRef.current);
								}}
							>
								<CaretUpGlyph />
							</MessageAction>
						) : null}
					</div>
				</div>
			) : null}

			{message.role === "assistant" && message.stopReason === "aborted" ? (
				<p className="message-view__note">Interrupted</p>
			) : message.role === "assistant" && message.errorMessage ? (
				<p className="message-view__assistant-error">
					{message.errorMessage}
					{message.errorStatus ? ` (${message.errorStatus})` : ""}
				</p>
			) : null}
		</m.article>
	);
});
