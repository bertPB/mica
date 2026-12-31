import type {
	ModelRole,
	PendingPlanApproval,
	PlanDecision,
	PlanState,
	SessionSummary,
} from "@mica/protocol";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { planDebug } from "../lib/plan-debug.ts";
import { allSteps, type PlanSection, type PlanStep, parsePlan } from "../lib/plan-document.ts";
import { CaretDownGlyph, CaretRightGlyph, CheckGlyph, EditGlyph } from "./icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { Button } from "./ui/button.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Popover } from "./ui/Popover.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Props = {
	sessionId: string;
	selected: SessionSummary | undefined;
	plan: PlanState | undefined;
	approval: PendingPlanApproval | undefined;
	roles: ModelRole[];
	loadPlan: () => Promise<PlanState | undefined>;
	loadPlanModelRoles: () => Promise<ModelRole[]>;
	resolvePlanApproval: (approvalId: string, decision: PlanDecision) => Promise<void>;
	busy?: boolean;
	onDiscuss?: () => void;
	onClose?: () => void;
};

type Carry = "plan-only" | "keep-exploration" | "summarise-first";

type PlanEditorDraft = {
	editedContent: string;
	editorSource: { sessionId: string; revisionId?: string; content: string };
	editing: boolean;
};
const editorDrafts = new Map<string, PlanEditorDraft>();

const CARRY_OPTIONS: ReadonlyArray<{ value: Carry; label: string }> = [
	{ value: "plan-only", label: "Plan only" },
	{ value: "keep-exploration", label: "Plan and this session" },
	{ value: "summarise-first", label: "Plan and a session summary" },
];

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function documentParts(sections: PlanSection[]): { goal: string; sections: PlanSection[] } {
	const first = sections[0];
	if (first?.heading !== "") return { goal: "", sections };
	return { goal: first.body, sections: sections.slice(1) };
}

// Numbered steps use a separate grid, but fenced examples keep their original text.
function bodyWithoutSteps(section: PlanSection): string {
	if (section.steps.length === 0) return section.body;
	let inFence = false;
	return section.body
		.split("\n")
		.map((line) => {
			if (/^\s{0,3}(```|~~~)/.test(line)) {
				inFence = !inFence;
				return line;
			}
			if (!inFence && /^\s{0,3}\d+[.)]\s+/.test(line)) return "";
			return line;
		})
		.join("\n")
		.trim();
}

export function PlanView({
	sessionId,
	selected,
	plan,
	approval,
	roles,
	loadPlan,
	loadPlanModelRoles,
	resolvePlanApproval,
	busy = false,
	onDiscuss,
	onClose,
}: Props) {
	const initialDisplayedContent = approval?.planContent ?? plan?.content ?? "";
	const initialSections = documentParts(parsePlan(initialDisplayedContent)).sections;
	const [stepsOnly, setStepsOnly] = useState(false);
	const [expanded, setExpanded] = useState<Set<string>>(() =>
		initialSections.length > 0 ? new Set(["plan-section-0"]) : new Set(),
	);
	const [readError, setReadError] = useState<string | null>(null);
	const [editing, setEditing] = useState(() => editorDrafts.get(sessionId)?.editing ?? false);
	const [editedContent, setEditedContent] = useState(
		() => editorDrafts.get(sessionId)?.editedContent ?? initialDisplayedContent,
	);
	const [carry, setCarry] = useState<Carry>("keep-exploration");
	const [selectedRole, setSelectedRole] = useState<string | undefined>();
	const [confirmingReject, setConfirmingReject] = useState(false);
	const [decisionRevision, setDecisionRevision] = useState<string | undefined>();
	const [decisionError, setDecisionError] = useState<string | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const loadedDocument = useRef<string | null>(null);
	const loadedRolesForApproval = useRef<string | null>(null);
	const termsAnchorRef = useRef<HTMLDivElement | null>(null);

	const sourceContent = approval?.planContent ?? plan?.content ?? "";
	const revisionId = approval?.approvalId ?? plan?.awaitingApproval?.approvalId;
	const decisionBusy = revisionId !== undefined && decisionRevision === revisionId;
	const [editorSource, setEditorSource] = useState(
		() =>
			editorDrafts.get(sessionId)?.editorSource ?? {
				sessionId,
				revisionId,
				content: sourceContent,
			},
	);
	const editorDraft = useRef<PlanEditorDraft>({ editedContent, editorSource, editing });
	editorDraft.current = { editedContent, editorSource, editing };
	useLayoutEffect(
		() => () => {
			const draft = editorDraft.current;
			if (draft.editedContent !== draft.editorSource.content) editorDrafts.set(sessionId, draft);
			else editorDrafts.delete(sessionId);
		},
		[sessionId],
	);
	const dirty = editedContent !== editorSource.content;
	const stale =
		editorSource.sessionId === sessionId && editorSource.revisionId !== revisionId && dirty;
	const displayedContent =
		editorSource.sessionId === sessionId && dirty ? editedContent : sourceContent;
	const owner = useRef({ sessionId, revisionId });
	owner.current = { sessionId, revisionId };
	const parsedSections = useMemo(() => parsePlan(displayedContent), [displayedContent]);
	const { goal, sections } = useMemo(() => documentParts(parsedSections), [parsedSections]);
	const steps = useMemo(() => allSteps(sections), [sections]);
	const firstTopId = sections.length > 0 ? "plan-section-0" : undefined;
	const title = approval?.title ?? "Plan";
	const selectedModel = roles.find((role) => role.role === selectedRole);
	const carryLabel = CARRY_OPTIONS.find((option) => option.value === carry)?.label;
	const termsModel = selectedModel?.model;

	useEffect(() => {
		if (editorSource.sessionId === sessionId && dirty && revisionId) return;
		setEditorSource({ sessionId, revisionId, content: sourceContent });
		setEditedContent(sourceContent);
		setEditing(false);
		setDecisionError(null);
		setConfirmingReject(false);
		setExpanded(firstTopId ? new Set([firstTopId]) : new Set());
	}, [sessionId, revisionId, sourceContent, editorSource.sessionId, dirty, firstTopId]);

	useEffect(() => {
		if (sourceContent || loadedDocument.current === sessionId) return;
		loadedDocument.current = sessionId;
		let active = true;
		void loadPlan().catch((error) => {
			if (active) setReadError(errorMessage(error));
		});
		return () => {
			active = false;
		};
	}, [sourceContent, loadPlan, sessionId]);

	useEffect(() => {
		if (!approval || roles.length > 0 || loadedRolesForApproval.current === approval.approvalId)
			return;
		loadedRolesForApproval.current = approval.approvalId;
		planDebug("approval roles requested", { approvalId: approval.approvalId });
		let active = true;
		void loadPlanModelRoles().catch((error) => {
			planDebug("approval roles failed", {
				approvalId: approval.approvalId,
				error: errorMessage(error),
			});
			if (active) setReadError(errorMessage(error));
		});
		return () => {
			active = false;
		};
	}, [approval, loadPlanModelRoles, roles.length]);

	const toggleSection = (id: string) => {
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const submitDecision = async (decision: PlanDecision): Promise<boolean> => {
		if (
			!approval ||
			decisionBusy ||
			(decision.decision === "approve" && (busy || stale || !displayedContent.trim()))
		)
			return false;
		const requestOwner = { sessionId, revisionId };
		const isCurrent = () =>
			owner.current.sessionId === requestOwner.sessionId &&
			owner.current.revisionId === requestOwner.revisionId;
		setDecisionRevision(revisionId);
		setDecisionError(null);
		try {
			await resolvePlanApproval(approval.approvalId, decision);
			planDebug("approval decision completed", {
				approvalId: approval.approvalId,
				decision: decision.decision,
			});
			return true;
		} catch (error) {
			planDebug("approval decision failed", {
				approvalId: approval.approvalId,
				decision: decision.decision,
				error: errorMessage(error),
			});
			if (isCurrent()) setDecisionError(errorMessage(error));
			return false;
		} finally {
			if (isCurrent()) setDecisionRevision(undefined);
		}
	};

	const approve = () => {
		if (!approval) return;
		setMenuOpen(false);
		const context =
			carry === "plan-only"
				? { preserveContext: false }
				: carry === "keep-exploration"
					? { preserveContext: true, compactBeforeExecute: false }
					: { preserveContext: true, compactBeforeExecute: true };
		const role = roles.find((candidate) => candidate.role === selectedRole);
		planDebug("approval decision submitted", {
			approvalId: approval.approvalId,
			carry,
			preserveContext: context.preserveContext,
			compactBeforeExecute: "compactBeforeExecute" in context ? context.compactBeforeExecute : null,
			executionModelRole: selectedRole ?? null,
			model: role?.model ?? null,
			thinking: role?.thinking ?? null,
			hasEditedContent: editedContent !== approval.planContent,
		});
		void submitDecision({
			decision: "approve",
			...context,
			...(selectedRole ? { executionModelRole: selectedRole } : {}),
			...(editedContent === approval.planContent ? {} : { editedContent }),
		});
	};

	const renderStep = (step: PlanStep) => {
		return (
			<li key={step.number} className="plan-view__step">
				<span className="plan-view__step-number">{step.number}</span>
				<Markdown text={step.text} className="plan-view__step-text" />
			</li>
		);
	};

	const renderSection = (section: PlanSection, path: string): ReactNode => {
		const id = `plan-section-${path}`;
		const open = expanded.has(id);
		const body = bodyWithoutSteps(section);
		const visibleSteps = section.steps;
		return (
			<section key={id} id={id} data-plan-section={id} className="plan-view__section">
				<button
					type="button"
					onClick={() => toggleSection(id)}
					aria-expanded={open}
					className="pane-row plan-view__section-toggle"
				>
					<CaretRightGlyph className="plan-view__section-chevron" />
					<span className="plan-view__section-heading">
						{section.label || section.heading || "Plan"}
					</span>
					<span className="plan-view__section-count">{section.steps.length || null}</span>
				</button>
				{open ? (
					<div className="plan-view__section-content">
						{body ? <Markdown text={body} className="plan-view__prose" /> : null}
						{visibleSteps.length > 0 ? (
							<ol className="plan-view__step-list">{visibleSteps.map(renderStep)}</ol>
						) : null}
						{section.children.map((child, index) => renderSection(child, `${path}-${index}`))}
					</div>
				) : section.opening ? (
					<div className="plan-view__section-opening">
						<Markdown text={section.opening} />
					</div>
				) : null}
			</section>
		);
	};

	const statusState = approval
		? "Draft"
		: displayedContent
			? "Saved"
			: plan?.mode === "plan"
				? "Exploring"
				: undefined;
	const editLabel = editing ? "Done editing plan" : "Edit plan";
	const paneStrip = (
		<PaneHeader
			title="Plan"
			context={statusState}
			onClose={onClose}
			actions={
				sourceContent || editing ? (
					<Tooltip content={editLabel} delay={200}>
						<button
							type="button"
							className="icon-btn"
							onClick={() => setEditing((open) => !open)}
							aria-label={editLabel}
						>
							{editing ? <CheckGlyph /> : <EditGlyph />}
						</button>
					</Tooltip>
				) : null
			}
		/>
	);

	const approvalFooter = approval ? (
		<footer className="plan-pane__footer">
			<div ref={termsAnchorRef} className="plan-view__decision">
				<div className="plan-pane__footer-row">
					<div className="plan-view__approve-group">
						<Button
							type="button"
							variant="commit"
							disabled={decisionBusy || busy || stale || !displayedContent.trim()}
							onClick={approve}
						>
							Start implementation
						</Button>
						<Tooltip content="Run options" placement="top" delay={200}>
							<button
								type="button"
								disabled={decisionBusy}
								aria-expanded={menuOpen}
								aria-label="Choose plan carry and run profile"
								className="plan-view__approve-menu"
								onClick={() => setMenuOpen((open) => !open)}
							>
								<CaretDownGlyph />
							</button>
						</Tooltip>
					</div>
					<div className="plan-view__footer-actions">
						<Button
							type="button"
							disabled={decisionBusy}
							onClick={() => {
								setMenuOpen(false);
								onDiscuss?.();
							}}
						>
							Discuss
						</Button>
						<Button
							type="button"
							variant="destroy"
							disabled={decisionBusy}
							onClick={() => {
								setMenuOpen(false);
								setConfirmingReject(true);
							}}
						>
							Discard draft
						</Button>
					</div>
				</div>
				<button
					type="button"
					className="plan-view__terms"
					disabled={decisionBusy}
					onClick={() => setMenuOpen((open) => !open)}
					aria-expanded={menuOpen}
				>
					<span>{carryLabel}</span>
					<span>{selectedRole ?? "Current model"}</span>
					{termsModel ? <span className="plan-view__terms-model">{termsModel}</span> : null}
				</button>
			</div>
			{confirmingReject ? (
				<div className="plan-pane__reject-confirm">
					<span>Discard this draft?</span>
					<Button
						type="button"
						size="sm"
						variant="destroy"
						disabled={decisionBusy}
						onClick={() => void submitDecision({ decision: "reject" })}
					>
						Confirm discard
					</Button>
					<Button
						type="button"
						size="sm"
						variant="dismiss"
						disabled={decisionBusy}
						onClick={() => setConfirmingReject(false)}
					>
						Cancel
					</Button>
				</div>
			) : null}
			{stale ? (
				<p className="plan-pane__note plan-pane__note--stale">
					A newer draft is available.{" "}
					<button
						type="button"
						className="text-btn"
						onClick={() => {
							setEditorSource({ sessionId, revisionId, content: sourceContent });
							setEditedContent(sourceContent);
						}}
					>
						Reload draft
					</button>
				</p>
			) : null}
			{busy ? (
				<p className="plan-pane__note">Start is available when the session is idle.</p>
			) : null}
			{decisionError ? <p className="plan-pane__decision-error">{decisionError}</p> : null}
		</footer>
	) : null;

	return (
		<section className="chat-plan-pane plan-view">
			{paneStrip}
			<div className="plan-view__body">
				<div className="plan-view__scroll">
					<article
						className="plan-view__article"
						aria-label={
							!displayedContent ? `No plan yet for ${selected?.title ?? "this session"}` : undefined
						}
					>
						{editing ? (
							<div className="plan-view__editor">
								<textarea
									aria-label="Edit plan markdown"
									value={editedContent}
									onChange={(event) => setEditedContent(event.target.value)}
									className="plan-view__editor-input"
								/>
								<Button type="button" size="sm" onClick={() => setEditing(false)}>
									Done editing
								</Button>
							</div>
						) : !displayedContent ? (
							<PaneEmpty title="No plan yet" />
						) : (
							<>
								<div className="plan-view__title-row">
									<h1 className="plan-view__title">{title}</h1>
									<SegmentedControl
										className="plan-view__view-toggle"
										options={[
											{ value: "phases", label: "Phases" },
											{ value: "steps", label: "Steps" },
										]}
										value={stepsOnly ? "steps" : "phases"}
										onChange={(value) => setStepsOnly(value === "steps")}
									/>
								</div>
								{goal ? <Markdown text={goal} className="plan-view__goal" /> : null}
								{stepsOnly ? (
									<ol className="plan-view__steps">{steps.map(renderStep)}</ol>
								) : sections.length > 0 ? (
									<div className="plan-view__sections">
										{sections.map((section, index) => renderSection(section, String(index)))}
									</div>
								) : (
									<Markdown text={displayedContent} className="plan-view__prose" />
								)}
							</>
						)}
						{readError ? (
							<Retry
								error={readError}
								onRetry={() => void loadPlan().catch((error) => setReadError(errorMessage(error)))}
							/>
						) : null}
					</article>
				</div>
			</div>
			{approvalFooter}
			{approval ? (
				<Popover
					open={menuOpen}
					anchorRef={termsAnchorRef}
					onClose={() => setMenuOpen(false)}
					placement="top-start"
					className="plan-view__terms-popover"
				>
					<Popover.Section label="Carry">
						{CARRY_OPTIONS.map((option) => (
							<button
								key={option.value}
								type="button"
								className="popover__item"
								onClick={() => {
									setCarry(option.value);
									setMenuOpen(false);
								}}
							>
								<SelectionCheck selected={carry === option.value} />
								<span>{option.label}</span>
							</button>
						))}
					</Popover.Section>
					{roles.length > 0 ? (
						<>
							<Popover.Divider />
							<Popover.Section label="Run with">
								<button
									type="button"
									className="popover__item"
									onClick={() => {
										setSelectedRole(undefined);
										setMenuOpen(false);
									}}
								>
									<SelectionCheck selected={selectedRole === undefined} />
									<span>Current model</span>
								</button>
								{roles.map((role) => (
									<button
										key={role.role}
										type="button"
										className="popover__item plan-view__menu-item--role"
										onClick={() => {
											setSelectedRole(role.role);
											setMenuOpen(false);
											planDebug("approval execution role selected", {
												approvalId: approval.approvalId,
												executionModelRole: role.role,
												model: role.model,
												thinking: role.thinking ?? null,
											});
										}}
									>
										<SelectionCheck selected={selectedRole === role.role} />
										<span className="plan-view__menu-role-text">
											<span className="plan-view__menu-role">{role.role}</span>
											<span className="plan-view__menu-model">{role.model}</span>
										</span>
										{role.thinking ? <small>{role.thinking}</small> : null}
									</button>
								))}
							</Popover.Section>
						</>
					) : null}
				</Popover>
			) : null}
		</section>
	);
}

function SelectionCheck({ selected }: { selected: boolean }) {
	return (
		<span className="plan-view__menu-check" aria-hidden="true">
			{selected ? <CheckGlyph size={12} /> : null}
		</span>
	);
}

function Retry({ error, onRetry }: { error: string; onRetry: () => void }) {
	return (
		<p className="plan-view__retry">
			{error}{" "}
			<button type="button" onClick={onRetry} className="text-btn plan-view__retry-action">
				Try again
			</button>
		</p>
	);
}
