import { asEditDetails, SCREEN_TOOL_NAME } from "@mica/protocol";
import { clsx } from "clsx";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { formatStepDuration } from "../lib/active-work.ts";
import { asArtifactDetails } from "../lib/artifact-output.ts";
import { asBrowserDetails } from "../lib/browser-output.ts";
import { pathWithoutReadSelector } from "../lib/file-links.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import { asHubJobs, isWaitingPoll, summarizeHubJobs } from "../lib/hub-output.ts";
import { screenSteps } from "../lib/screen-output.ts";
import { helperName, type SubagentRun } from "../lib/subagent-runs.ts";
import type { ToolActivity } from "../lib/timeline.ts";
import {
	argsWorthShowing,
	callPlace,
	commandOutputMetadata,
	firstLine,
	liveOutput,
	runsCommand,
	spawnRequests,
	stringArgument,
	terminalLines,
	toolArgumentSummary,
	withoutEchoedCommand,
} from "../lib/tool-output.ts";
import { useTranscriptDisclosure } from "../lib/transcript-disclosure.ts";
import { asWebDetails, summarizeWeb } from "../lib/web-output.ts";
import { useStore } from "../store.ts";
import { AgentAnswerValue } from "./AgentAnswer.tsx";
import { ArtifactResult } from "./ArtifactResult.tsx";
import { BrowserResult } from "./BrowserResult.tsx";
import { CodeBlock } from "./CodeBlock.tsx";
import { DiffView } from "./DiffView.tsx";
import { HelperRow, helperFailed } from "./HelperRow.tsx";
import { HubJobs } from "./HubJobs.tsx";
import { CaretDownGlyph, CaretRightGlyph, ExternalGlyph } from "./icons.tsx";
import { MachinePlace, useHomePc } from "./MachinePlace.tsx";
import { Markdown } from "./Markdown.tsx";
import { Output } from "./Output.tsx";
import { ScreenSteps } from "./ScreenSteps.tsx";
import { asServiceInfo, ServiceCard } from "./ServiceCard.tsx";
import { TranscriptDetails } from "./TranscriptDetails.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";
import { WebResult } from "./WebResult.tsx";
import { ZoomableImage } from "./ZoomableImage.tsx";

/** The newest lines of a running command's output; the tail is what is happening now. */
const LIVE_LINES = 8;

function AgentRunCard({
	run,
	onOpenSubagent,
}: {
	run: SubagentRun;
	onOpenSubagent?: (run: SubagentRun) => void;
}) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (run.state !== "running" || run.startedAt === undefined) return;
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [run.state, run.startedAt]);
	const elapsedMs =
		run.durationMs ??
		(run.state === "running" && run.startedAt !== undefined
			? Math.max(0, now - run.startedAt)
			: undefined);
	const name = helperName(run);
	const settled = run.state === "completed" || run.state === "stopped" || run.state === "steered";
	/*
	 * A transcript exists as soon as the extension names the helper, in either mode:
	 * it writes one for a foreground run too. Asking for `outputFile` instead meant
	 * only a backgrounded helper offered the link, because only a notice carries that
	 * path, and a foreground run never sends one.
	 */
	const showTranscript =
		onOpenSubagent !== undefined && (run.agentId !== undefined || run.outputFile !== undefined);

	return (
		<div className="helper-run" data-subagent-id={run.id}>
			<HelperRow
				state={run.state}
				label={name}
				durationMs={elapsedMs}
				onOpen={showTranscript ? () => onOpenSubagent(run) : undefined}
			>
				{run.type === name ? null : run.type}
			</HelperRow>
			{run.state === "running" && run.activity ? (
				<p className="helper-run__activity">{run.activity}</p>
			) : null}
			{helperFailed(run.state) && run.error ? (
				<p className="helper-run__error">{run.error}</p>
			) : null}
			{(settled || helperFailed(run.state)) && run.result ? <Markdown text={run.result} /> : null}
		</div>
	);
}

export function saveToolCardOpenChoice(
	source: "summary-activation" | "native-toggle",
	isTrusted: boolean,
	open: boolean,
	onOpenChange?: (open: boolean) => void,
): void {
	if (source === "summary-activation" && isTrusted) onOpenChange?.(open);
}

/**
 * A tool invocation and its result.
 *
 * The interesting case is `edit`/`write`: omp returns a ready-made unified diff in
 * the result details, so those render as a real diff instead of a JSON blob. Every
 * other tool falls back to a command summary plus its text output, which is still a
 * large improvement over dumping the raw arguments object.
 */
export function ToolCard({
	name,
	args,
	activity,
	run,
	onOpenSubagent,
	settled = false,
	callId,
	argument,
	intent: intentOverride,
	durationMs,
	open,
	onOpenChange,
	lead,
	title,
	openPath,
}: {
	name: string;
	args: Record<string, unknown>;
	activity?: ToolActivity;
	/** The helper started by this call. */
	run?: SubagentRun;
	onOpenSubagent?: (run: SubagentRun) => void;
	/**
	 * The agent has already carried on past this call, so a failure here is history
	 * rather than news. Never true while the call is the latest thing that happened.
	 */
	settled?: boolean;
	/** The call id, so a card is addressable from outside. */
	callId?: string;
	/** The header's argument slot. The only slot allowed to truncate. */
	argument?: string;
	/** Intent recovered from the call part when live activity is absent. */
	intent?: string;
	/** Elapsed between the call and its result. */
	durationMs?: number;
	/** Controlled fold. When given, the card no longer decides its own default. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Drawn in place of the status dot. */
	lead?: ReactNode;
	/**
	 * Drawn in place of the name, intent and argument. A row that names its own target
	 * here also stops repeating that path in the body.
	 */
	title?: ReactNode;
	/** The one file the title names, opened from a glyph at the foot of the body. */
	openPath?: string;
}) {
	// Until a streaming tool call closes, its name and arguments are unknown. The
	// server only fills them in at part.end.
	const streaming = name === "";
	const toolName = streaming ? (activity?.toolName ?? "") : name;
	const agentRun = toolName === "Agent" ? run : undefined;
	const status = agentRun?.state ?? activity?.status ?? (streaming ? "running" : undefined);

	const effectiveArgs = Object.keys(args).length > 0 ? args : (activity?.arguments ?? {});
	const summary = toolArgumentSummary(toolName, effectiveArgs, activity?.details);
	const steps = screenSteps(toolName, effectiveArgs, activity?.details);
	const edit = asEditDetails(activity?.details);
	const commandOutput = commandOutputMetadata(activity?.details);
	const summaryIsCommand = runsCommand(toolName);
	const homePc = useHomePc()?.deviceName;
	const place =
		callPlace(toolName, effectiveArgs, homePc, activity?.details) ??
		(toolName === "powershell" || toolName === SCREEN_TOOL_NAME ? homePc : undefined);
	const printed = liveOutput(activity);
	const openFile = useFilesStore((state) => state.openFile);
	const loadToolResult = useStore((state) => state.loadToolResult);
	const collapseAgentActions = useGuiSettings((state) => state.collapseAgentActions);

	/*
	 * Keep a controlled fold's element in step with the prop.
	 *
	 * `<details>` opens itself when the summary is clicked, so the DOM can be open while
	 * the owner has since decided another card should be the open one. React only writes
	 * the attribute when the value it last rendered changed, so that card stayed open and
	 * two bodies were on screen at once.
	 */
	const detailsRef = useRef<HTMLDetailsElement>(null);
	const [savedOpen, saveOpen] = useTranscriptDisclosure(`card:${callId}`);
	useEffect(() => {
		const element = detailsRef.current;
		if (element && open !== undefined && element.open !== open) element.open = open;
	}, [open]);

	/*
	 * The paths a card already names, made openable.
	 *
	 * Only for tools whose summary *is* a path — a `bash` summary is a command and a
	 * `grep` summary is a pattern, and turning either into a link would offer to open
	 * something that is not a file.
	 */
	const pathTools = new Set(["read", "write", "edit"]);
	const summaryPaths = summary && pathTools.has(toolName) ? summary.split(", ") : [];
	const openablePaths = summaryPaths.filter((path) => path.startsWith("/"));
	const openName = openPath ? pathWithoutReadSelector(openPath).split("/").at(-1) : undefined;
	const openAction =
		openPath !== undefined ? (
			<Tooltip content={`Open ${openName}`} delay={200}>
				<button
					type="button"
					className="icon-btn machinery-row__open"
					aria-label={`Open ${openName}`}
					onClick={() => void openFile(pathWithoutReadSelector(openPath))}
				>
					<ExternalGlyph size={13} />
				</button>
			</Tooltip>
		) : undefined;

	// omp's edit tool passes its own short description as `i`.
	const intent =
		activity?.intent ??
		intentOverride ??
		stringArgument(effectiveArgs, "i", "intent", "description");
	const formattedDuration = formatStepDuration(durationMs);
	const hasHeaderSlots = argument !== undefined || formattedDuration !== undefined;

	/*
	 * Never dump edit arguments. A hashline patch is long, escaped, and already
	 * shown far better as the resulting diff — raw JSON was what the first version
	 * rendered for every edit.
	 */
	/*
	 * A `yield` call's arguments are the helper's answer.
	 *
	 * omp gives a subagent `yield` to hand its result back, always as `{ result }`, and
	 * the result is usually a structure. Dumped as arguments it read as a wall of braces
	 * with the answer buried two levels in — while what the call *returns* is the words
	 * "Result submitted.", which tell a reader nothing at all.
	 */
	const yielded = toolName === "yield" ? effectiveArgs.result : undefined;

	/*
	 * A search or a page fetch, rendered as what it found rather than as its report.
	 *
	 * Null for an install where the search patch did not land, and for any other tool,
	 * which keeps the text fallback rather than showing an empty frame.
	 */
	const web = useMemo(
		() => asWebDetails(toolName, activity?.details, activity?.output),
		[toolName, activity?.details, activity?.output],
	);

	/*
	 * A browser call is a compact trail with a link into the live page.
	 *
	 * Null keeps the ordinary text path for an unrecognised or malformed payload.
	 */
	const browser = useMemo(
		() => asBrowserDetails(toolName, activity?.details, activity?.output ?? ""),
		[toolName, activity?.details, activity?.output],
	);
	const artifact = asArtifactDetails(toolName, activity?.details);

	// Minus the intent, which the header already shows — see `argsWorthShowing`.
	const dumpable = argsWorthShowing(effectiveArgs);
	/*
	 * `web` is in this list because the address it was given is already on screen as
	 * a link, so dumping `{ "url": ... }` above it says the same thing twice.
	 */
	const dumpArgs =
		!summary &&
		toolName !== "edit" &&
		dumpable !== undefined &&
		yielded === undefined &&
		web === null &&
		browser === null &&
		artifact === null;

	/*
	 * A failure the agent moved past folds to its first line.
	 *
	 * omp's tool guards refuse a call and hand back a paragraph, and they fire often —
	 * most failed `bash` calls in a real store are guards rather than anything going
	 * wrong. Left open, each one buries the work that followed it, and by then the
	 * answer is further down the page: the failure needs to be findable, not prominent.
	 *
	 * A failure that is still the latest thing stays open. That one is being waited on,
	 * and folding it would be hiding the news.
	 */
	/*
	 * A `hub` job snapshot, rendered as rows rather than as its text report.
	 *
	 * Null for every other `hub` op — messaging, process supervision — and for an omp
	 * that changes the shape, which keeps the text report as the fallback.
	 */
	const hubJobs = toolName === "hub" ? asHubJobs(activity?.details) : null;
	const startedService = useMemo(
		() =>
			(toolName === "start_service" || toolName === "start_job") && activity?.status !== "error"
				? asServiceInfo(activity?.details)
				: null,
		[toolName, activity?.details, activity?.status],
	);

	/*
	 * A wait where nothing has settled yet folds away.
	 *
	 * A long wait polls repeatedly, and every poll that finds all its jobs still
	 * running says the same thing. omp marks these results useless and drops them when
	 * it saves the session, so a re-read shows "[Uneventful result elided]" where the
	 * live view showed a list — the structured snapshot survives either way, which is
	 * why the fold summary is built from that rather than from the text.
	 *
	 * Only once the agent has moved on, for the same reason a failure stays open while
	 * it is the latest thing: folding under the reader is worse than the clutter.
	 */
	const waitingPoll = hubJobs !== null && isWaitingPoll(hubJobs);

	const folded = settled && (status === "error" || waitingPoll);

	/*
	 * A `task` call's arguments are `{ context, tasks, i }`. `i` is already the step's
	 * intent above, `context` is preamble the helpers share, and the list is the part
	 * worth reading — so it is rendered as a list rather than dumped as escaped JSON.
	 */
	const spawns = toolName === "task" ? spawnRequests(effectiveArgs) : undefined;

	const receiptOnly =
		toolName === "task" ||
		// "Result submitted." is an acknowledgement, not information.
		yielded !== undefined;
	const foldSummary = hubJobs
		? summarizeHubJobs(hubJobs)
		: web
			? undefined
			: firstLine(withoutEchoedCommand(activity?.output ?? "", summary));
	/*
	 * Collapse agent actions always starts this body closed. It wins over the defaults
	 * below so running calls and calls with extra content also stay folded.
	 */
	const detailsOpen = collapseAgentActions
		? false
		: !settled || edit !== null || yielded !== undefined;

	/*
	 * A service or job the agent started outlives the turn, so its row points at the
	 * Services pane rather than unfolding. Only once the call has returned the process it
	 * made; a call still running, or one that failed, stays an ordinary row.
	 */
	if (startedService)
		return (
			<ServiceCard
				service={startedService}
				reused={activity?.output?.startsWith("Reused ") === true}
				callId={callId}
				lead={lead}
			/>
		);

	const body = (
		<>
			{agentRun ? (
				<AgentRunCard run={agentRun} {...(onOpenSubagent ? { onOpenSubagent } : {})} />
			) : (
				<>
					{steps.length > 0 ? <ScreenSteps steps={steps} /> : null}
					{summary &&
					steps.length === 0 &&
					!summaryIsCommand &&
					openablePaths.length === 0 &&
					(title === undefined || summaryPaths.length === 0) ? (
						<p className="machinery-row__summary-text">{summary}</p>
					) : null}

					{openablePaths.length > 0 && (title === undefined || summaryPaths.length > 1) ? (
						<p className="machinery-row__paths">
							{openablePaths.map((path) => (
								<button
									key={path}
									type="button"
									onClick={() => void openFile(pathWithoutReadSelector(path))}
									className="machinery-row__path"
								>
									{path}
								</button>
							))}
						</p>
					) : null}

					{summary && summaryIsCommand ? (
						<CodeBlock code={summary} lang={toolName} className="machinery-row__command" />
					) : null}
					{commandOutput ? (
						<>
							{commandOutput.effectiveCommand !== commandOutput.originalCommand ? (
								<>
									<p className="machinery-row__body-label">Ran as</p>
									<CodeBlock
										code={commandOutput.effectiveCommand}
										lang="bash"
										className="machinery-row__command"
									/>
								</>
							) : null}
							{commandOutput.reason ? (
								<p className="machinery-row__summary-text">{commandOutput.reason}</p>
							) : null}
							{commandOutput.captureNote ? (
								<p className="machinery-row__summary-text">{commandOutput.captureNote}</p>
							) : null}
							<p className="machinery-row__paths">
								<button
									type="button"
									className="machinery-row__path"
									onClick={() => void openFile(commandOutput.rawLogPath)}
								>
									Raw log
								</button>
							</p>
						</>
					) : null}
					{yielded !== undefined ? (
						<>
							<p className="machinery-row__body-label">What it answered</p>
							<AgentAnswerValue value={yielded} />
						</>
					) : null}

					{/* Args are only dumped when there is no readable summary for this tool. */}
					{spawns ? (
						<ul className="machinery-row__spawn-list">
							{spawns.map((spawn, index) => (
								<li
									key={`${spawn.name ?? ""}:${spawn.agent ?? ""}:${spawn.task ?? ""}`}
									className="machinery-row__spawn-item"
								>
									<span className="machinery-row__spawn-name">
										{spawn.name ?? `Agent ${index + 1}`}
									</span>
									{spawn.agent ? (
										<span className="machinery-row__spawn-agent">{spawn.agent}</span>
									) : null}
									{spawn.task ? (
										/*
										 * Rendered as markdown, unlike a user's own message.
										 *
										 * A brief is prose one agent wrote for another, and it is
										 * authored in markdown — headings, lists, sometimes a fenced
										 * snippet. Shown literally it reads as `# Target` and
										 * `# Acceptance` down the page. A person's message is left
										 * verbatim for the opposite reason: reformatting what someone
										 * actually typed would be putting words in their mouth.
										 */
										<div className="machinery-row__spawn-task font-prose">
											<Markdown text={spawn.task} />
										</div>
									) : null}
								</li>
							))}
						</ul>
					) : dumpArgs ? (
						<pre className="machinery-row__argdump">{JSON.stringify(dumpable, null, 2)}</pre>
					) : null}

					{edit ? (
						<>
							<DiffView
								diff={edit.diff ?? ""}
								fallbackPath={edit.path ?? summary}
								disclosureKey={`diff:${callId}`}
							/>
							{edit.snapshotsPruned ? (
								<p className="machinery-row__warning">
									This edit was large, so omp dropped its full before/after snapshots.
								</p>
							) : null}
						</>
					) : null}

					{/*
					 * A hub job snapshot replaces the text report rather than joining it: the
					 * report is the same information written out for a model to read.
					 */}
					{!edit && hubJobs ? (
						<div className="machinery-row__body-group">
							<HubJobs details={hubJobs} />
						</div>
					) : null}

					{!edit && web ? (
						<div className="machinery-row__body-group">
							<WebResult details={web} />
						</div>
					) : null}

					{!edit && browser ? (
						<div className="machinery-row__body-group">
							<BrowserResult details={browser} />
						</div>
					) : null}
					{artifact ? (
						<>
							<ArtifactResult details={artifact} />
							{dumpable !== undefined ? (
								<TranscriptDetails disclosureKey={`artifact-args:${callId}`}>
									<summary className="message-view__disclosure">
										Source arguments
										<CaretDownGlyph className="message-view__disclosure-caret" size={10} />
									</summary>
									<pre className="machinery-row__argdump">{JSON.stringify(dumpable, null, 2)}</pre>
								</TranscriptDetails>
							) : null}
						</>
					) : null}

					{printed ? (
						<div className="machinery-row__body-group">
							<pre className="machinery-output">
								{terminalLines(printed).slice(-LIVE_LINES).join("\n")}
							</pre>
						</div>
					) : null}
					{/* Beside a card the text repeats it, except when it says why the call failed. */}
					{activity?.output &&
					(activity.status === "error" || (!edit && !hubJobs && !web && !browser && !artifact)) ? (
						<div className="machinery-row__body-group">
							{receiptOnly ? (
								<TranscriptDetails disclosureKey={`receipt:${callId}`}>
									<summary className="message-view__disclosure">
										Details
										<CaretDownGlyph className="message-view__disclosure-caret" size={10} />
									</summary>
									<Output
										text={activity.output}
										{...(callId ? { disclosureKey: `receipt:${callId}` } : {})}
									/>
								</TranscriptDetails>
							) : (
								/*
								 * omp's tool guards quote the refused command back at you, and it is
								 * already printed above in this same card.
								 */
								<Output
									text={withoutEchoedCommand(activity.output, summary)}
									{...(callId ? { disclosureKey: callId } : {})}
									{...(openAction ? { action: openAction } : {})}
								/>
							)}
						</div>
					) : openAction ? (
						<div className="machinery-output__foot">
							<span />
							{openAction}
						</div>
					) : null}

					{/*
					 * A tool is allowed to answer with a picture, and some answer with
					 * nothing else. Shown whatever else the card holds, because an image is
					 * never the redundant part: a diff and a screenshot are different facts.
					 */}
					{activity?.images?.length ? (
						<div className="machinery-row__body-group machinery-row__images">
							{activity.images.map((image) => (
								<ZoomableImage
									/* The bytes are the identity: two results never share one. */
									key={`${image.mimeType}:${image.data.slice(0, 64)}`}
									src={`data:${image.mimeType};base64,${image.data}`}
									alt="what the tool returned"
									className="machinery-row__image"
								/>
							))}
						</div>
					) : null}
				</>
			)}
		</>
	);

	return (
		<div
			{...(callId !== undefined ? { "data-tool-call-id": callId } : {})}
			className={clsx(
				"machinery-row",
				hasHeaderSlots && "machinery-row--with-slots",
				status === "error" && "machinery-row--error",
				status === "running" && "machinery-row--running",
				streaming && "machinery-row--preparing",
			)}
		>
			<details
				ref={detailsRef}
				className="machinery-row__details"
				open={open ?? savedOpen ?? detailsOpen}
				onToggle={(event) => {
					const isOpen = event.currentTarget.open;
					if (isOpen && callId && activity?.deferred) void loadToolResult(callId);
					saveToolCardOpenChoice("native-toggle", event.isTrusted, isOpen, onOpenChange);
				}}
			>
				<summary
					className="machinery-row__summary"
					onClick={(event) => {
						const details = detailsRef.current;
						if (!details) return;
						event.preventDefault();
						const next = !details.open;
						details.open = next;
						if (event.isTrusted) saveOpen(next);
						saveToolCardOpenChoice("summary-activation", event.isTrusted, next, onOpenChange);
					}}
				>
					{lead ?? (
						<span
							className={clsx(
								"machinery-row__dot status-dot",
								status === "running" && "status-dot--ambient",
								status === "error" && "machinery-row__dot--failed",
								streaming && "machinery-row__dot--preparing",
							)}
							role="img"
							aria-label={status ?? "finished"}
						/>
					)}
					{title ?? (
						<>
							<span
								className={clsx(
									"machinery-row__name",
									folded && "machinery-row__name--quiet",
									streaming && "machinery-row__name--preparing",
								)}
							>
								{streaming ? "Preparing tool call…" : toolName || "Tool call"}
							</span>
							{(folded ? foldSummary : intent) ? (
								<span className="machinery-row__intent">{folded ? foldSummary : intent}</span>
							) : null}
							{argument !== undefined ? (
								<span className="machinery-row__argument">{argument}</span>
							) : null}
						</>
					)}
					{/*
					 * Who answered, on the row rather than only inside it.
					 *
					 * A search picks one provider from a chain of more than twenty and falls
					 * through on failure, so this is the difference between "Exa answered" and
					 * "everything ahead of Exa was down". It is the one fact about a search
					 * that cannot be worked out from anything else on screen.
					 */}
					{web?.kind === "search" && web.providers.length > 0 ? (
						<span className="machinery-row__provenance">{web.providers.join(", ")}</span>
					) : null}
					{web ? <span className="machinery-row__provenance">{summarizeWeb(web)}</span> : null}
					{place ? <MachinePlace name={place} className="machinery-row__provenance" /> : null}
					{formattedDuration !== undefined ? (
						<span className="machinery-row__duration">{formattedDuration}</span>
					) : null}
					<CaretRightGlyph className="machinery-row__chevron" size={9} />
				</summary>
				<div className="machinery-row__body">{body}</div>
			</details>
		</div>
	);
}
