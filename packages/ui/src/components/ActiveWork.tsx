import type { GitHubWatch, WorkflowRecoveryPreview, WorkflowRun } from "@mica/protocol";
import { clsx } from "clsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	type ActiveWorkHelper,
	type ActiveWorkWorkflow,
	buildActiveWorkModel,
	describeWatch,
	failedBeside,
	formatDurationMs,
	isLiveWorkflow,
	isRecoverableWorkflow,
	type LiveWork,
	liveWork,
} from "../lib/active-work.ts";
import { useBackClose } from "../lib/back-close.ts";
import { usePhone } from "../lib/phone.ts";
import { useServicesStore } from "../lib/services-store.ts";
import type { SubagentRun, SubagentRunState } from "../lib/subagent-runs.ts";
import { topLayer } from "../lib/top-layer.ts";
import { useStore } from "../store.ts";
import { ActiveWorkRow, RowControl } from "./ActiveWorkRow.tsx";
import { HelperMark, helperFailed } from "./HelperRow.tsx";
import { CaretUpGlyph, DismissGlyph, StopGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";
import { Sheet } from "./ui/Sheet.tsx";
import { WatchRow, watchFailed } from "./WatchRow.tsx";

/** What a line in the transcript points at. A new object asks again. */
export type ActiveWorkTarget = { workflowId: string };

export type ActiveWorkProps = {
	sessionId: string | null;
	runs: readonly SubagentRun[];
	watches?: readonly GitHubWatch[];
	workflowRuns?: Readonly<Record<string, WorkflowRun>> | undefined;
	target?: ActiveWorkTarget | undefined;
	/** The panel opened over the chat, so whatever else stands there should step back. */
	onOpen?: () => void;
	onOpenSubagent?: (run: SubagentRun) => void;
	onStopWorkflow?: ((workflowId: string) => Promise<void>) | undefined;
	onStopWorkflowWorker?: ((workflowId: string, workerIndex: number) => Promise<void>) | undefined;
};

const NOTHING: ReadonlySet<string> = new Set();
const DISMISSIBLE_SUBAGENT_STATES: ReadonlySet<SubagentRunState | "unavailable"> = new Set([
	"completed",
	"error",
	"interrupted",
	"aborted",
	"stopped",
	"steered",
] as const);
const DONE_HELPERS: ReadonlySet<ActiveWorkHelper["state"]> = new Set([
	"completed",
	"stopped",
	"steered",
] as const);

export function isDismissibleSubagentState(state: SubagentRunState | "unavailable"): boolean {
	return DISMISSIBLE_SUBAGENT_STATES.has(state);
}

export function filterDismissedSubagentRuns(
	runs: readonly SubagentRun[],
	dismissed: ReadonlySet<string>,
): SubagentRun[] {
	return runs.filter((run) => !dismissed.has(run.id) || !isDismissibleSubagentState(run.state));
}

/** The words a mark cannot say. */
const HELPER_STATE: Partial<Record<ActiveWorkHelper["state"], string>> = {
	queued: "Queued",
	interrupted: "Interrupted",
	aborted: "Aborted",
	unavailable: "Unavailable",
};

function HelperLine({
	row,
	workflow,
	onDismiss,
	onOpenTranscript,
	onStopWorkflowWorker,
}: {
	row: ActiveWorkHelper;
	workflow?: WorkflowRun;
	onDismiss: (id: string) => void;
	onOpenTranscript?: ((run: SubagentRun) => void) | undefined;
	onStopWorkflowWorker?: ActiveWorkProps["onStopWorkflowWorker"];
}) {
	const [stopping, setStopping] = useState<"pending" | "requested">();
	const [stopError, setStopError] = useState<string>();
	const [ask, confirmDialog] = useConfirm();
	const { run, state, name } = row;
	const working = state === "running" || state === "background";
	const failed = helperFailed(state);
	const workerIndex = run.workflowIndex;
	const canStop =
		workflow !== undefined &&
		isLiveWorkflow(workflow) &&
		!workflow.stopRequested &&
		working &&
		workerIndex !== undefined &&
		onStopWorkflowWorker !== undefined;
	useEffect(() => {
		if (working) return;
		setStopping(undefined);
		setStopError(undefined);
	}, [working]);
	const stop = async (): Promise<void> => {
		if (!canStop) return;
		if (!(await ask({ title: "Stop this worker?", label: name, action: "Stop" }))) return;
		setStopping("pending");
		setStopError(undefined);
		try {
			await onStopWorkflowWorker(workflow.id, workerIndex);
			setStopping("requested");
		} catch (error) {
			setStopping(undefined);
			setStopError(error instanceof Error ? error.message : String(error));
		}
	};
	return (
		<div className="active-work__helper" data-state={state}>
			<ActiveWorkRow
				glyph={<HelperMark state={state} />}
				label={name}
				tone={failed ? "failed" : undefined}
				state={stopping === "requested" ? "Stop requested" : HELPER_STATE[state]}
				elapsedMs={row.elapsedMs}
				onOpen={
					row.transcriptAvailable && onOpenTranscript ? () => onOpenTranscript(run) : undefined
				}
				control={
					canStop ? (
						<RowControl
							label="Stop worker"
							disabled={stopping !== undefined}
							onClick={() => void stop()}
						>
							<StopGlyph />
						</RowControl>
					) : isDismissibleSubagentState(state) ? (
						<RowControl quiet label={`Dismiss ${name}`} onClick={() => onDismiss(row.id)}>
							<DismissGlyph />
						</RowControl>
					) : null
				}
			>
				{failed
					? (run.error ?? run.result)
					: working || state === "queued"
						? row.activity
						: undefined}
			</ActiveWorkRow>
			{stopError ? <p className="active-work__error">{stopError}</p> : null}
			{confirmDialog}
		</div>
	);
}

export function workflowState(run: WorkflowRun): string | undefined {
	if (isRecoverableWorkflow(run)) return "Interrupted";
	if (isLiveWorkflow(run)) return run.status === "paused" ? "Paused" : undefined;
	if (run.status === "running" || run.status === "paused") return "Unavailable";
	return run.status === "discarded" ? "Discarded" : undefined;
}

function isDoneWorkflow({ run }: ActiveWorkWorkflow): boolean {
	return !isRecoverableWorkflow(run) && ["completed", "killed", "discarded"].includes(run.status);
}

export function WorkflowMark({ run }: { run: WorkflowRun }) {
	if (isRecoverableWorkflow(run)) return <span className="status-dot status-dot--blocked" />;
	if (isLiveWorkflow(run)) return <HelperMark state="running" />;
	if (run.status === "failed") return <HelperMark state="error" />;
	if (run.status === "completed") return <HelperMark state="completed" />;
	if (run.status === "killed") return <HelperMark state="stopped" />;
	return <HelperMark state="unavailable" />;
}

export function WorkflowGroup({
	workflow,
	expanded,
	targeted,
	sessionId,
	onToggle,
	onDismiss,
	onOpenTranscript,
	onStopWorkflow,
	onStopWorkflowWorker,
}: {
	workflow: ActiveWorkWorkflow;
	expanded: boolean;
	targeted?: boolean;
	sessionId: string;
	onToggle: () => void;
	onDismiss: (id: string) => void;
	onOpenTranscript?: ((run: SubagentRun) => void) | undefined;
	onStopWorkflow?: ActiveWorkProps["onStopWorkflow"];
	onStopWorkflowWorker?: ActiveWorkProps["onStopWorkflowWorker"];
}) {
	const [stopping, setStopping] = useState<"pending" | "requested">();
	const [stopError, setStopError] = useState<string>();
	const [ask, confirmDialog] = useConfirm();
	const { run, live } = workflow;
	const workerCount = Math.max(
		run.agentCount ?? 0,
		run.childAgentIds.length,
		workflow.helpers.length,
	);
	useEffect(() => {
		if (live) return;
		setStopping(undefined);
		setStopError(undefined);
	}, [live]);
	const stop = async (): Promise<void> => {
		if (!onStopWorkflow) return;
		if (!(await ask({ title: "Stop this workflow?", label: run.name, action: "Stop" }))) return;
		setStopping("pending");
		setStopError(undefined);
		try {
			await onStopWorkflow(run.id);
			setStopping("requested");
		} catch (error) {
			setStopping(undefined);
			setStopError(error instanceof Error ? error.message : String(error));
		}
	};
	const recoverable = isRecoverableWorkflow(run);
	return (
		<section
			className="active-work__workflow"
			data-state={recoverable ? "interrupted" : run.status}
			data-workflow-id={run.id}
			data-targeted={targeted || undefined}
		>
			<ActiveWorkRow
				glyph={<WorkflowMark run={run} />}
				label={run.name}
				tone={run.status === "failed" && !recoverable ? "failed" : undefined}
				state={
					run.stopRequested || stopping === "requested"
						? "Stop requested"
						: (workflowState(run) ??
							(live && run.doneCount !== undefined
								? `${run.doneCount} of ${workerCount}`
								: undefined))
				}
				elapsedMs={workflow.elapsedMs}
				expanded={expanded}
				onOpen={onToggle}
				control={
					onStopWorkflow && live ? (
						<RowControl
							label="Stop workflow"
							disabled={run.stopRequested || stopping !== undefined}
							onClick={() => void stop()}
						>
							<StopGlyph />
						</RowControl>
					) : live || recoverable ? null : (
						<RowControl quiet label={`Dismiss ${run.name}`} onClick={() => onDismiss(run.id)}>
							<DismissGlyph />
						</RowControl>
					)
				}
			>
				{workflow.phase}
			</ActiveWorkRow>
			{stopError ? <p className="active-work__error">{stopError}</p> : null}
			{confirmDialog}
			{recoverable ? <WorkflowRecovery sessionId={sessionId} workflowId={run.id} /> : null}
			{expanded ? (
				<div className="active-work__inside">
					{run.description ? <p>{run.description}</p> : null}
					{run.error ? <p className="active-work__error">{run.error}</p> : null}
					{workflow.helpers.map((row) => (
						<HelperLine
							key={row.id}
							row={row}
							workflow={run}
							onDismiss={onDismiss}
							onOpenTranscript={onOpenTranscript}
							onStopWorkflowWorker={onStopWorkflowWorker}
						/>
					))}
				</div>
			) : null}
		</section>
	);
}

/** What a restart cut off can go on from its last finished step, once the user has seen which. */
function WorkflowRecovery({ sessionId, workflowId }: { sessionId: string; workflowId: string }) {
	const client = useStore((state) => state.client);
	const [preview, setPreview] = useState<WorkflowRecoveryPreview>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const [result, setResult] = useState<string>();
	const busy = useRef(false);
	const recover = async (mode?: "continue" | "discard"): Promise<void> => {
		if (busy.current || result || (mode === "continue" && !preview)) return;
		busy.current = true;
		setPending(true);
		setError(undefined);
		try {
			if (!client) throw new Error("not connected");
			if (mode) {
				await client.resumeWorkflow(sessionId, workflowId, mode);
				setResult(mode === "discard" ? "Discarded" : "Continue requested");
			} else {
				setPreview(await client.previewWorkflowRecovery(sessionId, workflowId));
			}
		} catch (cause) {
			if (mode === "continue") setPreview(undefined);
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			busy.current = false;
			setPending(false);
		}
	};
	if (result)
		return (
			<div className="active-work__inside">
				<p>{result}</p>
			</div>
		);
	const steps = preview?.reusableSteps.length ?? 0;
	return (
		<div className="active-work__inside">
			{preview ? (
				<>
					<p>
						{steps} completed {steps === 1 ? "step" : "steps"} reusable
					</p>
					{preview.invalidated.map((entry) => (
						<p key={entry.step}>
							Step {entry.step + 1} invalidated: {entry.reason}
						</p>
					))}
					{preview.interrupted.map((entry) => (
						<p key={entry.step}>
							Step {entry.step + 1} interrupted ({entry.kind}): {entry.note}
						</p>
					))}
					{preview.interrupted.length > 0 ? (
						<p>Interrupted gates and agents may have had side effects.</p>
					) : null}
					{preview.legacy ? <p>Legacy journal: completed steps cannot be safely reused.</p> : null}
				</>
			) : null}
			{error ? <p className="active-work__error">Recovery failed: {error}</p> : null}
			<div className="active-work__actions">
				{preview ? (
					<Button
						type="button"
						size="sm"
						variant="commit"
						disabled={pending}
						onClick={() => void recover("continue")}
					>
						Continue from step {steps + 1}
					</Button>
				) : null}
				<Button type="button" size="sm" disabled={pending} onClick={() => void recover()}>
					{pending ? "Please wait…" : preview ? "Review again" : "Review recovery"}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="dismiss"
					disabled={pending}
					onClick={() => void recover("discard")}
				>
					Discard
				</Button>
			</div>
		</div>
	);
}

function counts(work: readonly LiveWork[]): string {
	return (["waiting", "running", "queued"] as const)
		.map((state) => [work.filter((item) => item.state === state).length, state] as const)
		.filter(([count]) => count > 0)
		.map(([count, state]) => `${count} ${state}`)
		.join(", ");
}

/** Work that is live, tucked behind the top of the reply box, and the foot of the open panel. */
function Strip({
	work,
	failed,
	open,
	onToggle,
}: {
	work: readonly LiveWork[];
	failed: number;
	open: boolean;
	onToggle: () => void;
}) {
	const phone = usePhone();
	const [lead, ...others] = work;
	// Only one thing can be named in full, and what waits on the user is worth naming.
	const named = !open && lead && (others.length === 0 || lead.state === "waiting");
	const summary = counts(work);
	return (
		<button
			type="button"
			className="active-work__strip"
			onClick={onToggle}
			aria-expanded={open}
			aria-label={`Active work${summary ? `: ${summary}` : ""}${failed ? `, ${failed} failed` : ""}`}
		>
			<span
				className={clsx(
					"status-dot",
					`status-dot--${lead ? { waiting: "blocked", running: "ambient", queued: "idle" }[lead.state] : "idle"}`,
				)}
			/>
			<b>{named ? lead.name : summary || "Nothing running"}</b>
			<span className="active-work__detail">
				{named ? lead.activity : open || phone ? null : work.map((item) => item.name).join(", ")}
			</span>
			{failed ? <span className="active-work__failed">{failed} failed</span> : null}
			{named ? (
				<span className="active-work__elapsed">
					{others.length ? counts(others) : formatDurationMs(lead.elapsedMs)}
				</span>
			) : null}
			<CaretUpGlyph className="active-work__caret" />
		</button>
	);
}

export function ActiveWork({
	sessionId,
	runs,
	watches = [],
	workflowRuns,
	target,
	onOpen,
	onOpenSubagent,
	onStopWorkflow,
	onStopWorkflowWorker,
}: ActiveWorkProps) {
	const admission = useStore((state) =>
		sessionId ? state.states[sessionId]?.admission : undefined,
	);
	const connected = useStore((state) => state.status === "open");
	const phone = usePhone();
	const rootRef = useRef<HTMLDivElement>(null);
	const rosterRef = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [unfolded, setUnfolded] = useState<ReadonlyMap<string, boolean>>(
		() => new Map(target ? [[target.workflowId, true]] : []),
	);
	const [dismissedBySession, setDismissedBySession] = useState<
		ReadonlyMap<string, ReadonlySet<string>>
	>(() => new Map());
	const [now, setNow] = useState(() => Date.now());

	const dismissed = (sessionId && dismissedBySession.get(sessionId)) || NOTHING;
	const model = useMemo(() => {
		const built = buildActiveWorkModel({
			runs: filterDismissedSubagentRuns(runs, dismissed),
			workflowRuns,
			now,
			admission,
		});
		const kept = ({ run, live }: ActiveWorkWorkflow) =>
			live || isRecoverableWorkflow(run) || !dismissed.has(run.id);
		// A dismissed workflow takes its workers with it, from the list and from the count.
		const gone = new Set(
			built.workflows.flatMap((workflow) => (kept(workflow) ? [] : workflow.helpers)),
		);
		return {
			...built,
			workflows: built.workflows.filter(kept),
			helpers: built.helpers.filter((row) => !gone.has(row)),
		};
	}, [runs, dismissed, workflowRuns, now, admission]);
	const work = liveWork(model, watches, now);
	const failed = work.length ? failedBeside(model.helpers) : 0;
	const live = work.length > 0;

	useEffect(() => {
		if (!live) return;
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [live]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset panel state when the selected session changes.
	useEffect(() => {
		setOpen(false);
		setUnfolded(new Map());
		setNow(Date.now());
	}, [sessionId]);

	const opened = useRef(onOpen);
	opened.current = onOpen;
	const show = (next: boolean): void => {
		setOpen(next);
		if (next && !phone) opened.current?.();
	};
	const setDismissed = (change: (ids: Set<string>) => void): void => {
		if (!sessionId) return;
		setDismissedBySession((current) => {
			const ids = new Set(current.get(sessionId));
			change(ids);
			return new Map(current).set(sessionId, ids);
		});
	};
	const dismiss = (...ids: string[]): void =>
		setDismissed((held) => {
			for (const id of ids) held.add(id);
		});
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new target object is the request, whatever else changed.
	useEffect(() => {
		if (!target) return;
		show(true);
		setUnfolded((current) => new Map(current).set(target.workflowId, true));
		setDismissed((held) => held.delete(target.workflowId));
		const frame = requestAnimationFrame(() =>
			rosterRef.current
				?.querySelector('[data-targeted="true"]')
				?.scrollIntoView({ block: "nearest" }),
		);
		return () => cancelAnimationFrame(frame);
	}, [target]);

	const hasJobs = watches.some((watch) => watch.job);
	// The server forgets finished jobs without an event, and only a listed job can be opened.
	useEffect(() => {
		if (open && connected && hasJobs && sessionId) void useServicesStore.getState().load(sessionId);
	}, [open, connected, hasJobs, sessionId]);
	useBackClose(open && !phone, () => setOpen(false));
	useEffect(() => {
		if (!open || phone) return;
		// A question this panel asked stands over it, and answers its own presses and keys.
		const closeOnOutside = (event: PointerEvent) => {
			if (!rootRef.current?.contains(event.target as Node) && !topLayer()) setOpen(false);
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || topLayer()) return;
			// Before the reply box sees it: there the same key stops the agent.
			event.stopPropagation();
			setOpen(false);
		};
		document.addEventListener("pointerdown", closeOnOutside);
		document.addEventListener("keydown", closeOnEscape, true);
		return () => {
			document.removeEventListener("pointerdown", closeOnOutside);
			document.removeEventListener("keydown", closeOnEscape, true);
		};
	}, [open, phone]);

	// Kept for a moment after the last piece ends, so one helper following another is one strip.
	const wanted = open || live;
	const [present, setPresent] = useState(wanted);
	if (wanted && !present) setPresent(true);
	const last = useRef({ work, failed });
	useLayoutEffect(() => {
		if (wanted) last.current = { work, failed };
	});
	if (!sessionId || !present) return null;

	const { workflows } = model;
	const inWorkflow = new Set(workflows.flatMap((workflow) => workflow.helpers));
	const helpers = model.helpers.filter((row) => !inWorkflow.has(row));
	const shownWatches = watches.filter(
		(watch) => describeWatch(watch, now).live || !dismissed.has(watch.id),
	);
	const doneHelpers = helpers.filter((row) => DONE_HELPERS.has(row.state)).reverse();
	const isDoneWatch = (watch: GitHubWatch) =>
		!describeWatch(watch, now).live && !watchFailed(watch);
	const doneWorkflows = workflows.filter(isDoneWorkflow);
	const doneWatches = shownWatches.filter(isDoneWatch);

	const openTranscript =
		onOpenSubagent &&
		((run: SubagentRun): void => {
			if (!phone) setOpen(false);
			onOpenSubagent(run);
		});
	const renderHelper = (row: ActiveWorkHelper) => (
		<HelperLine
			key={`${sessionId}:${row.id}`}
			row={row}
			onDismiss={dismiss}
			onOpenTranscript={openTranscript}
		/>
	);
	const renderWorkflow = (workflow: ActiveWorkWorkflow) => {
		const { id } = workflow.run;
		const expanded = unfolded.get(id) ?? workflow.live;
		return (
			<WorkflowGroup
				key={`${sessionId}:${id}`}
				sessionId={sessionId}
				workflow={workflow}
				expanded={expanded}
				targeted={target?.workflowId === id}
				onToggle={() => setUnfolded((current) => new Map(current).set(id, !expanded))}
				onDismiss={dismiss}
				onOpenTranscript={openTranscript}
				onStopWorkflow={onStopWorkflow}
				onStopWorkflowWorker={onStopWorkflowWorker}
			/>
		);
	};
	const renderWatch = (watch: GitHubWatch) => (
		<WatchRow
			key={`${sessionId}:${watch.id}`}
			sessionId={sessionId}
			watch={watch}
			now={now}
			onDismiss={() => dismiss(watch.id)}
			onOpenJob={(serviceId) => {
				setOpen(false);
				useServicesStore.getState().reveal(serviceId);
			}}
		/>
	);
	const roster = (
		<div className="active-work__roster" ref={rosterRef}>
			{model.holds.map((hold) => (
				<ActiveWorkRow
					key={hold.requestId}
					glyph={
						<span
							className={`status-dot status-dot--${hold.status === "blocked" ? "blocked" : "idle"}`}
						/>
					}
					label={hold.reason}
				/>
			))}
			{workflows.filter((workflow) => !isDoneWorkflow(workflow)).map(renderWorkflow)}
			{helpers.filter((row) => !DONE_HELPERS.has(row.state)).map(renderHelper)}
			{shownWatches.filter((watch) => !isDoneWatch(watch)).map(renderWatch)}
			{doneHelpers.length || doneWorkflows.length || doneWatches.length ? (
				<section className="active-work__done">
					<header className="active-work__done-head">
						Done
						<button
							type="button"
							className="text-btn"
							onClick={() =>
								dismiss(
									...doneHelpers.map((row) => row.id),
									...doneWorkflows.map(({ run }) => run.id),
									...doneWatches.map((watch) => watch.id),
								)
							}
						>
							Clear
						</button>
					</header>
					{doneWorkflows.map(renderWorkflow)}
					{doneWatches.map(renderWatch)}
					{doneHelpers.map(renderHelper)}
				</section>
			) : null}
		</div>
	);
	return (
		<div
			className="active-work"
			ref={rootRef}
			data-leaving={!wanted || undefined}
			onAnimationEnd={(event) => {
				if (!wanted && event.target === event.currentTarget) setPresent(false);
			}}
		>
			{phone ? (
				<Sheet open={open} onClose={() => setOpen(false)} title="Active work">
					{roster}
				</Sheet>
			) : (
				<div className="active-work__panel" data-open={open} inert={!open}>
					{roster}
				</div>
			)}
			<Strip
				{...(wanted ? { work, failed } : last.current)}
				open={open}
				onToggle={() => show(!open)}
			/>
		</div>
	);
}
