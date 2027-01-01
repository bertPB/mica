import type { CheckoutListing, ModelInfo, SlashCommand, ThinkingLevel } from "@mica/protocol";
import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useBackClose } from "../lib/back-close.ts";
import type { Attachment } from "../lib/composer.ts";
import {
	attachmentsOf,
	composePrompt,
	folderCompletion,
	folderPathsEqual,
	formatSkillPrompt,
	hasContent,
	sendBlocked,
	suggestedWorktreeName,
	worktreeNameFromFilter,
} from "../lib/composer.ts";
import { DraftShelf } from "../lib/draft-shelf.ts";
import { effortMarkFill, effortPairings, stepEffort } from "../lib/effort-mark.ts";
import { useFilesStore } from "../lib/files-store.ts";
import {
	currentModelInfo,
	effortHistoryByModel,
	effortLevels,
	isModelVisible,
	missingProvider,
	modelDisplayName,
	modelKey,
	providerName,
	resolveModelEffort,
	tooSmallReason,
} from "../lib/models.ts";
import { usePhone } from "../lib/phone.ts";
import { projectHome } from "../lib/projects.ts";
import { useFileSearch } from "../lib/useFileSearch.ts";
import { type OutgoingMessage, useStore } from "../store.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import {
	AttachGlyph,
	BranchGlyph,
	DismissGlyph,
	FolderGlyph,
	InterjectGlyph,
	ModelGlyph,
	NewGlyph,
	PlanGlyph,
	QueueGlyph,
	SendUpGlyph,
	StopGlyph,
} from "./icons.tsx";
import { PlaceMark } from "./PlaceMark.tsx";
import { AttachmentStrip, useAttachmentHandling } from "./session-composer/attachments.tsx";
import { EffortHud, type EffortHudEntry } from "./session-composer/EffortHud.tsx";
import { ModelEffortPalette } from "./session-composer/ModelEffortPalette.tsx";
import {
	CheckoutPicker,
	FilePicker,
	FolderPicker,
	PickerMenu,
} from "./session-composer/Pickers.tsx";
import { RunLine } from "./session-composer/RunLine.tsx";
import type {
	ComposerProps,
	NewComposerProps,
	PanelRow,
	PickerTarget,
} from "./session-composer/types.ts";
import {
	branchOptions,
	branchPanelRows,
	detectPullRequest,
	folderPanelRows,
	selectablePositions as getSelectablePositions,
	highlightedRowIndex,
} from "./session-composer/types.ts";
import { Banner } from "./ui/Banner.tsx";
import { Button } from "./ui/button.tsx";
import { Sheet, SheetRow } from "./ui/Sheet.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";
import { WorktreeManagerDialog } from "./WorktreeManagerDialog.tsx";

export type {
	ComposerBranchOption,
	ComposerBranchSelection,
	ComposerFolderOption,
	ComposerFolderSelection,
	ComposerMode,
	ComposerProps,
	NewComposerProps,
	SessionComposerProps,
} from "./session-composer/types.ts";

const DRAFT_WARM_DELAY_MS = 250;

function skillDisplayName(command: SlashCommand): string {
	return command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name;
}

/** Stands in for the new-session composer, which has no queue of its own. */
const EMPTY_QUEUE: readonly OutgoingMessage[] = [];

/** `at` counts selectable rows, so -1 is a list with nothing chosen yet. */
const NO_HIGHLIGHT = { at: -1, keyed: false };

function ActionButton({
	label,
	tone,
	disabled = false,
	worded = false,
	onClick,
	children,
}: {
	label: string;
	tone: "accent" | "quiet";
	disabled?: boolean;
	/** Says what it does beside its glyph. */
	worded?: boolean;
	onClick?: () => void;
	children: ReactNode;
}) {
	const button = (
		<button
			type="button"
			className="session-composer__action"
			data-tone={tone}
			aria-label={label}
			disabled={disabled}
			onClick={onClick}
		>
			{children}
			{worded ? label : null}
		</button>
	);
	return worded ? (
		button
	) : (
		<Tooltip content={label} placement="top" delay={200}>
			{button}
		</Tooltip>
	);
}

/**
 * Drafts left behind in other conversations. One composer serves every conversation
 * in turn, so without this the text typed in one arrived in the next.
 */
const heldDrafts = new DraftShelf<Attachment>();

export function SessionComposer(props: ComposerProps) {
	const phone = usePhone();
	const { mode } = props;
	const chat = props.experience === "chat";
	const hiddenModels = useStore((state) => state.hiddenModels);
	const isNew = mode === "new";
	const newProps: NewComposerProps | undefined = props.mode === "new" ? props : undefined;
	/** At the foot of a conversation, or about to be, rather than on the new session page. */
	const docked = newProps === undefined || newProps.docked === true;
	const timeline = mode === "session" ? props.timeline : undefined;
	const streaming = timeline?.streaming ?? false;
	const pending = mode === "session" ? props.pending : false;
	const queued = mode === "session" ? props.queued : EMPTY_QUEUE;
	const running = mode === "session" && props.running === true;
	/** What waits on the server that this browser did not put there, and so cannot show. */
	const queuedElsewhere =
		mode === "session" ? Math.max(0, (props.state?.queuedMessageCount ?? 0) - queued.length) : 0;
	const planControlShown = !chat && props.onTogglePlanMode !== undefined;
	const planning = !chat && props.planMode === "plan";
	const planLocked =
		props.planModeBusy ||
		running ||
		pending ||
		queued.length > 0 ||
		queuedElsewhere > 0 ||
		(mode === "session" && props.state?.isCompacting === true);
	const [draft, setDraft] = useState("");
	const recalledPrompt = useRef<{ entries: string[]; index: number; text: string } | null>(null);
	const [managerCwd, setManagerCwd] = useState<string | null>(null);
	const [paletteQuery, setPaletteQuery] = useState<string | null>(null);
	const [selectedSkill, setSelectedSkill] = useState<SlashCommand | null>(null);
	const [branchQuery, setBranchQuery] = useState("");
	/** The folder draft when the folder panel opened; recent projects show until it changes. */
	const [folderOpenedDraft, setFolderOpenedDraft] = useState("");
	const [openPicker, setOpenPicker] = useState<PickerTarget | null>(null);
	const [moreOpen, setMoreOpen] = useState(false);
	const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(
		null,
	);
	const session = useStore((state) =>
		mode === "session"
			? state.sessions.find((session) => session.id === props.sessionId)
			: undefined,
	);
	/* It works through its threads, each in a checkout of its own, so it names none here. */
	const coordinator = useStore(
		(state) =>
			session !== undefined &&
			state.projects.some((project) => projectHome(project) === session.id),
	);
	const cwd = session?.cwd ?? newProps?.folder.path;
	const [checkoutListing, setCheckoutListing] =
		useState<Extract<CheckoutListing, { status: "repo" }>>();
	const [baseBranchOverride, setBaseBranchOverride] = useState<string>();
	const checkoutBase = checkoutListing?.defaultBranch;
	const selectedBase = baseBranchOverride ?? checkoutBase;
	const [checkoutError, setCheckoutError] = useState<string | null>(null);
	const [checkoutLoading, setCheckoutLoading] = useState(false);
	const switchingCheckout = useRef(false);
	const fileSearch = useFileSearch(cwd, openPicker === "file" ? (mention?.query ?? null) : null);
	const detectMention = (value: string, caret: number): void => {
		const match = /(?:^|\s)@([^\s]*)$/u.exec(value.slice(0, caret));
		if (chat || !match || !cwd) {
			setMention(null);
			if (openPicker === "file") setOpenPicker(null);
			return;
		}
		setMention({ start: caret - (match[1]?.length ?? 0) - 1, end: caret, query: match[1] ?? "" });
		setOpenPicker("file");
	};
	const {
		attachments,
		incoming,
		fileInputRef,
		addFiles,
		handlePaste,
		handleDragEnter,
		handleDragLeave,
		handleDrop,
		removeAttachment,
		clearAttachments,
		getAttachmentRevision,
		restoreAttachments,
		bumpEpoch,
	} = useAttachmentHandling({ openPicker });
	const [highlight, setHighlight] = useState(NO_HIGHLIGHT);
	const [worktreeName, setWorktreeName] = useState("");
	const [rowEffort, setRowEffort] = useState<Record<string, ThinkingLevel>>({});
	const [effortPalette, setEffortPalette] = useState<{ touch: boolean } | null>(null);
	const effortPaletteOpen = effortPalette !== null;
	/*
	 * A fresh object per press is what fires the HUD, so stepping to the same stop twice
	 * still confirms. `null` is the state before any press.
	 */
	const [hudSignal, setHudSignal] = useState<EffortHudEntry | null>(null);
	const composerIdentity =
		mode === "session" ? props.sessionId : `new:${props.experience ?? "code"}`;
	const rowEffortCommitAt = useRef<Record<string, number>>({});
	const composerRef = useRef<HTMLTextAreaElement>(null);
	const sectionRef = useRef<HTMLElement>(null);
	/* The last thing used here was a finger, so a focused field would raise a keyboard unasked. */
	const byTouch = useRef(false);
	const modelRef = useRef<HTMLButtonElement>(null);
	const folderRef = useRef<HTMLButtonElement>(null);
	const checkoutRef = useRef<HTMLButtonElement>(null);
	/** Set once the user types a worktree name, so the filter stops overwriting it. */
	const worktreeNameEdited = useRef(false);
	const composerGeneration = useRef(0);
	const draftRevision = useRef(0);
	const draftWarmStarted = useRef(false);
	const draftWarmTimer = useRef<number | null>(null);
	const scheduleDraftWarm = useCallback((): void => {
		if (mode !== "session" || props.onDraftInput === undefined || draftWarmStarted.current) return;
		draftWarmStarted.current = true;
		draftWarmTimer.current = window.setTimeout(() => {
			draftWarmTimer.current = null;
			props.onDraftInput?.();
		}, DRAFT_WARM_DELAY_MS);
	}, [mode, props.onDraftInput]);
	const updateDraft = useCallback((next: string | ((held: string) => string)): void => {
		recalledPrompt.current = null;
		draftRevision.current += 1;
		setDraft(next);
	}, []);

	const placeholder = selectedSkill
		? `Add instructions for ${skillDisplayName(selectedSkill)}`
		: docked
			? chat
				? "Reply"
				: "Reply to the agent"
			: chat
				? "Ask anything"
				: "Describe the work";
	/*
	 * Grow with the text, up to the cap `.session-composer__input` sets.
	 *
	 * Keyed on the draft. With no dependencies it measured once on mount and pinned an
	 * inline height of one row for good, and since the field hides its overflow a second
	 * line was not merely un-grown: it was clipped, invisible and impossible to reach.
	 * An empty field is as tall as its placeholder, so the placeholder and the field's
	 * width are measured for too, and so is the box, which sets the type size.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: the text, the placeholder and the box affect the measured height.
	useLayoutEffect(() => {
		const element = composerRef.current;
		if (!element) return;
		const measure = () => {
			element.style.height = "auto";
			element.style.height = `${element.scrollHeight}px`;
		};
		measure();
		let width = element.getBoundingClientRect().width;
		const observer = new ResizeObserver(() => {
			const nextWidth = element.getBoundingClientRect().width;
			if (nextWidth === width) return;
			width = nextWidth;
			measure();
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [draft, placeholder, docked]);

	useEffect(() => {
		if (phone || !props.composerFocusToken) return;
		const frame = window.requestAnimationFrame(() => composerRef.current?.focus());
		return () => window.cancelAnimationFrame(frame);
	}, [phone, props.composerFocusToken]);
	const draftRef = useRef("");
	draftRef.current = draft;
	const attachmentsRef = useRef<readonly Attachment[]>([]);
	attachmentsRef.current = attachments;
	const selectedSkillRef = useRef<SlashCommand | null>(null);
	selectedSkillRef.current = selectedSkill;
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset local composer state when the session identity changes; the callbacks read are stable.
	useLayoutEffect(() => {
		bumpEpoch();
		clearAttachments();
		const held = heldDrafts.take(composerIdentity);
		// StrictMode can run cleanup again before the restored state renders.
		draftRef.current = held?.text ?? "";
		attachmentsRef.current = held?.attachments ?? [];
		selectedSkillRef.current = null;
		updateDraft(held?.text ?? "");
		if (held !== undefined && held.attachments.length > 0) restoreAttachments(held.attachments);
		setBranchQuery("");
		setCheckoutListing(undefined);
		setCheckoutError(null);
		setCheckoutLoading(false);
		setSelectedSkill(null);
		setPaletteQuery(null);
		setMention(null);
		setWorktreeName("");
		setOpenPicker(null);
		setMoreOpen(false);
		composerGeneration.current += 1;
		draftWarmStarted.current = false;
		setRowEffort({});
		rowEffortCommitAt.current = {};
		setEffortPalette(null);
		setHudSignal(null);
		return () => {
			heldDrafts.hold(composerIdentity, {
				text: draftRef.current,
				attachments: attachmentsRef.current.filter(
					(entry) => entry.error === undefined && entry.progress === undefined,
				),
			});
			if (draftWarmTimer.current !== null) {
				window.clearTimeout(draftWarmTimer.current);
				draftWarmTimer.current = null;
			}
		};
	}, [composerIdentity]);

	/*
	 * Waits on the draft itself, not on the identity of the function that reads it.
	 *
	 * `consumeRestoredDraft` is a store action, so its identity never changes and this
	 * effect ran once at mount and never again. A draft saved later, which is every
	 * draft a branch saves, was never collected and the composer stayed empty. That
	 * removed the one cue saying a branch replaces the message rather than following
	 * it.
	 */
	useEffect(() => {
		if (props.restoredDraft === null || props.restoredDraft === undefined) return;
		const restored = props.consumeRestoredDraft?.() ?? null;
		if (restored !== null) updateDraft(restored);
	}, [props.restoredDraft, props.consumeRestoredDraft, updateDraft]);

	const returnedMessage = useStore((state) => state.returnedMessage);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a message that comes back runs this, or its session coming on screen; what the box holds is read then.
	useEffect(() => {
		if (mode !== "session" || returnedMessage?.sessionId !== props.sessionId) return;
		useStore.setState({ returnedMessage: null });
		if (draftRef.current || attachmentsRef.current.length > 0 || selectedSkillRef.current) return;
		updateDraft(returnedMessage.text);
		restoreAttachments(attachmentsOf(returnedMessage));
	}, [returnedMessage, composerIdentity]);

	const pendingReference = useFilesStore((state) => state.pendingReference);
	useEffect(() => {
		if (pendingReference === null) return;
		const reference = useFilesStore.getState().consumePendingReference();
		if (reference === null) return;
		updateDraft((held) => (held.length === 0 ? reference : `${held.trimEnd()} ${reference}`));
		composerRef.current?.focus();
	}, [pendingReference, updateDraft]);

	const externalWorktreeName = newProps?.worktreeName;
	useEffect(() => {
		if (externalWorktreeName !== undefined) setWorktreeName(externalWorktreeName);
	}, [externalWorktreeName]);
	const suggestedName = useMemo(() => suggestedWorktreeName(draft), [draft]);
	useEffect(() => {
		if (isNew || openPicker !== "branch" || worktreeNameEdited.current) return;
		setWorktreeName(worktreeNameFromFilter(branchQuery) || suggestedName);
	}, [branchQuery, isNew, openPicker, suggestedName]);

	const blocked = sendBlocked(attachments);
	const actionable = (hasContent(draft, attachments) || selectedSkill !== null) && !blocked;
	const knownProviders = useStore((state) => state.providerAuth);
	const connected = useStore((state) => state.status === "open");
	const provider = props.currentModel?.provider;
	const modelsKnown = props.modelLoadState === "ready" || props.modelLoadState === "refreshing";
	const missingNow = missingProvider(props.models, provider, knownProviders);
	const [missingBefore, setMissingBefore] = useState(modelsKnown ? missingNow : undefined);
	if (modelsKnown && missingBefore !== missingNow) setMissingBefore(missingNow);
	// A new session reads the list again for every folder; the notice must not blink meanwhile.
	const reloading = isNew && props.modelLoadState === "loading";
	const missing = modelsKnown ? missingNow : reloading ? missingBefore : undefined;
	const noModels = missing !== undefined && props.models.length === 0;
	const needsKnownProviders =
		connected &&
		modelsKnown &&
		knownProviders.length === 0 &&
		provider !== undefined &&
		!props.models.some((model) => model.provider === provider);
	useEffect(() => {
		if (needsKnownProviders) void useStore.getState().loadProviderAuth();
	}, [needsKnownProviders]);
	const startDisabled = newProps?.startDisabled === true || (isNew && missing === null);

	const submit = async (submitMode: "send" | "steer" | "followUp" = "send"): Promise<void> => {
		if (!actionable || pending || startDisabled) return;
		const promptDraft = selectedSkill ? formatSkillPrompt(selectedSkill.name, draft) : draft;
		const { text, images, files } = composePrompt(promptDraft, attachments);
		if (!text && images.length === 0 && files.length === 0) return;
		const submittedDraft = draft;
		const submittedSkill = selectedSkill;
		const submittedAttachments = attachments.filter(
			(entry) => entry.error === undefined && entry.progress === undefined,
		);
		const submissionGeneration = composerGeneration.current;
		draftRef.current = "";
		attachmentsRef.current = [];
		updateDraft("");
		setSelectedSkill(null);
		clearAttachments();
		bumpEpoch();
		const draftRevisionAfterClear = draftRevision.current;
		const attachmentRevisionAfterClear = getAttachmentRevision();
		const restoreSubmitted = (): void => {
			if (composerGeneration.current !== submissionGeneration) return;
			if (draftRevision.current !== draftRevisionAfterClear) return;
			if (sectionRef.current === null) {
				heldDrafts.hold(composerIdentity, {
					text: submittedDraft,
					attachments: submittedAttachments,
				});
				return;
			}
			if (!restoreAttachments(submittedAttachments, attachmentRevisionAfterClear)) return;
			setSelectedSkill(submittedSkill);
			updateDraft(submittedDraft);
		};
		try {
			if (mode === "new") await Promise.resolve(props.onStart(text, images, files));
			else if (submitMode === "steer") await Promise.resolve(props.onSteer(text, images, files));
			else if (submitMode === "followUp")
				await Promise.resolve(props.onFollowUp(text, images, files));
			else await Promise.resolve(props.onSend(text, images, files));
		} catch {
			restoreSubmitted();
		}
	};
	const clearSelectedSkill = (): void => {
		if (selectedSkill === null) return;
		draftRevision.current += 1;
		setSelectedSkill(null);
	};
	const editInComposer = (text: string, command?: SlashCommand): void => {
		if (command?.source === "skill") {
			const prefix = `/${command.name}`;
			setSelectedSkill(command);
			updateDraft(text.startsWith(prefix) ? text.slice(prefix.length).trimStart() : "");
		} else {
			setSelectedSkill(null);
			updateDraft(text);
		}
		requestAnimationFrame(() => {
			const element = composerRef.current;
			if (!element) return;
			element.focus();
			element.setSelectionRange(element.value.length, element.value.length);
		});
	};
	const runCommand = (text: string): void => {
		clearSelectedSkill();
		// `/model` is a surface of its own, not a message omp should be asked to answer.
		if (/^\/model\b/i.test(text)) {
			openPalette();
			return;
		}
		if (mode === "new") {
			if (startDisabled) return;
			void Promise.resolve(props.onStart(text, [], [])).catch(() => undefined);
		} else void Promise.resolve(props.onSend(text, [], [])).catch(() => undefined);
	};

	const modelChanges = timeline?.modelChanges;
	const sessionEffortByModel = useMemo(
		() => (mode === "session" && modelChanges ? effortHistoryByModel(modelChanges) : new Map()),
		[mode, modelChanges],
	);
	useEffect(() => {
		if (mode !== "session" || !modelChanges) return;
		const authoritative = new Set<string>();
		for (const [key, committedAt] of Object.entries(rowEffortCommitAt.current)) {
			if (
				modelChanges.some(
					(change) => modelKey(change.to) === key && change.timestamp >= committedAt,
				)
			)
				authoritative.add(key);
		}
		if (authoritative.size === 0) return;
		for (const key of authoritative) delete rowEffortCommitAt.current[key];
		setRowEffort((held) => {
			const next = { ...held };
			for (const key of authoritative) delete next[key];
			return next;
		});
	}, [mode, modelChanges]);

	const activeModel = props.models.find(
		(model) =>
			model.provider === props.currentModel?.provider && model.id === props.currentModel?.id,
	);
	const activeModelLevels = activeModel ? effortLevels(activeModel) : [];
	const activeModelLevel = resolveModelEffort(
		activeModel,
		activeModelLevels,
		props.currentThinkingLevel,
		props.currentModel ? rowEffort[modelKey(props.currentModel)] : undefined,
		sessionEffortByModel,
	);
	const modelName = props.currentModel
		? modelDisplayName(props.models, props.currentModel.id, props.currentModel.provider)
		: "Choose a model";
	const pr = detectPullRequest(draft, newProps?.originRepository);
	const branchName =
		(pr && !newProps?.explicitCheckout ? `PR #${pr}` : undefined) ??
		newProps?.branch.label ??
		props.branchLabel ??
		cwd?.split(/[\\/]/u).filter(Boolean).pop() ??
		"Checkout";

	const knownModels = useMemo(() => {
		const listed = currentModelInfo(props.models, props.currentModel, props.currentThinkingLevel);
		const catalog =
			!listed ||
			props.models.some((model) => model.provider === listed.provider && model.id === listed.id)
				? props.models
				: [...props.models, listed];
		const hidden = new Set(hiddenModels);
		return catalog.filter((model) => isModelVisible(model, hidden, props.currentModel));
	}, [props.models, props.currentModel, props.currentThinkingLevel, hiddenModels]);

	const fileRows = useMemo<PanelRow[]>(
		() => fileSearch.paths.map((path) => ({ key: path, kind: "file", selectable: true, path })),
		[fileSearch.paths],
	);
	const folderItems = newProps?.folderItems;
	const recentFolders = newProps?.recentFolders;
	const folderPathDraft = newProps?.folderPathDraft ?? "";
	const folderBrowserPath = newProps?.folderBrowserPath ?? "";
	const folderRows = useMemo<PanelRow[]>(
		() =>
			folderPanelRows(folderItems ?? [], recentFolders ?? [], {
				showRecent: folderPathsEqual(folderPathDraft, folderOpenedDraft),
				listingLabel: folderBrowserPath.split(/[\\/]/u).filter(Boolean).pop() ?? "/",
			}),
		[folderItems, recentFolders, folderPathDraft, folderOpenedDraft, folderBrowserPath],
	);
	const branchItems = newProps?.branchItems;
	const branchesReady = newProps
		? !checkoutLoading && !newProps.branchLoading && newProps.branchError === null
		: !checkoutLoading && !streaming && !pending;
	// Creating a worktree needs a repository to branch from, so without one the row would be a
	// control that cannot do what it says.
	const canCreateWorktree = newProps
		? Boolean(newProps.onCreateWorktree && newProps.baseBranch)
		: Boolean(checkoutBase);
	const branchRows = useMemo<PanelRow[]>(() => {
		const options =
			branchItems ??
			branchOptions(checkoutListing).filter((option) => option.primary || option.worktree !== cwd);
		return branchPanelRows(
			pr && branchItems
				? [{ id: `pr:${pr}`, name: `PR #${pr}`, pullRequest: pr }, ...options]
				: options,
			{ ready: branchesReady, canCreateWorktree, query: branchQuery },
		);
	}, [branchItems, checkoutListing, cwd, pr, branchesReady, canCreateWorktree, branchQuery]);
	const rows = openPicker === "file" ? fileRows : openPicker === "folder" ? folderRows : branchRows;

	const selectablePositions = useMemo(() => getSelectablePositions(rows), [rows]);
	const highlightedIndex = highlightedRowIndex(rows, highlight.at, selectablePositions);
	const highlightedRow = rows[highlightedIndex];

	/* Browsing does not imply a new checkout for an active session. */
	useEffect(() => {
		if (openPicker === null) return;
		if (openPicker === "folder" || (openPicker === "branch" && !isNew)) {
			setHighlight(NO_HIGHLIGHT);
			return;
		}
		const current = rows.findIndex(
			(row) => row.kind === "branch" && row.option.name === branchName,
		);
		setHighlight({ at: Math.max(0, selectablePositions.indexOf(current)), keyed: false });
	}, [openPicker, isNew, branchName, rows, selectablePositions]);
	const closePanel = useCallback(
		({ returnFocus = true }: { returnFocus?: boolean } = {}): void => {
			setOpenPicker(null);
			if (!phone && !byTouch.current && returnFocus)
				requestAnimationFrame(() => composerRef.current?.focus());
		},
		[phone],
	);
	/** Closed by something the reader did elsewhere, which keeps the focus it took. */
	const dismissPanel = useCallback(() => closePanel({ returnFocus: false }), [closePanel]);

	const openPanel = (target: "folder" | "branch"): void => {
		if (openPicker === target) {
			closePanel();
			return;
		}
		setEffortPalette(null);
		setOpenPicker(target);
		if (target === "branch" && mode === "session" && session && !checkoutLoading) {
			const generation = composerGeneration.current;
			const { listCheckouts } = useStore.getState();
			setBranchQuery("");
			setCheckoutListing(undefined);
			setBaseBranchOverride(undefined);
			setCheckoutError(null);
			setCheckoutLoading(true);
			worktreeNameEdited.current = false;
			setWorktreeName("");
			void (async () => {
				try {
					const listing = await listCheckouts(
						session.repoRoot ?? session.workspaceOriginCwd ?? session.cwd,
					);
					if (generation !== composerGeneration.current) return;
					if (
						listing.status !== "repo" ||
						(session.repoRoot && listing.repoRoot !== session.repoRoot)
					) {
						setCheckoutError("The original repository is unavailable.");
						return;
					}
					if (session.cwd !== listing.cwd) {
						const current = await listCheckouts(session.cwd).catch(() => null);
						if (generation !== composerGeneration.current) return;
						if (current?.status !== "repo" || current.repoRoot !== listing.repoRoot) {
							setCheckoutError(
								"The session checkout is unavailable. Use another checkout to continue.",
							);
						}
					}
					setCheckoutListing(listing);
				} catch (error) {
					if (generation === composerGeneration.current) {
						setCheckoutError(error instanceof Error ? error.message : String(error));
					}
				} finally {
					if (generation === composerGeneration.current) setCheckoutLoading(false);
				}
			})();
		}
		if (mode !== "new") return;
		if (target === "folder") {
			setFolderOpenedDraft(props.folder.path ?? "");
			props.onFolderOpen();
		} else {
			setBranchQuery("");
			setCheckoutError(null);
			worktreeNameEdited.current = false;
			if (props.worktreeName === undefined) setWorktreeName("");
			props.onBranchOpen();
		}
	};

	/**
	 * Set the pairing for the session.
	 *
	 * One path for every way in, so the optimistic row bookkeeping and the server call
	 * cannot drift apart.
	 */
	const setPairing = (model: ModelInfo, level: ThinkingLevel | undefined): void => {
		const key = modelKey(model);
		if (level !== undefined) {
			setRowEffort((held) => ({ ...held, [key]: level }));
			rowEffortCommitAt.current[key] = Date.now();
		}
		props.onPickModel(model.provider, model.id, {
			...(level !== undefined ? { thinkingLevel: level } : {}),
		});
	};

	/** `⌘.` and `⌥⌘.`. Wraps at both ends, and says where it landed. */
	const stepPairing = (direction: 1 | -1): void => {
		if (!activeModel) return;
		const next = stepEffort(activeModelLevel, activeModelLevels, direction);
		if (next === undefined) return;
		setPairing(activeModel, next);
		setHudSignal({
			stop: next,
			fill: effortMarkFill(next, activeModelLevels),
			// Effort applies to the next turn; the turn in flight keeps what it started with.
			// `streaming` is the turn actually running; `pending` covers the gap between
			// hitting send and the first token, where the change is already too late.
			nextTurn: streaming || pending,
		});
	};

	/*
	 * Built from `knownModels`, not the raw catalog: a model the user hid stays hidden
	 * here too, and the one the session is actually on stays listed even if it was hidden
	 * or has dropped out of the catalog. The too-small guard carries over as well: such a
	 * row is shown with its reason rather than dropped, and cannot be picked.
	 */
	const contextTokens = mode === "session" ? props.contextUsage?.tokens : undefined;
	const pairings = useMemo(
		() =>
			effortPairings(
				knownModels,
				{ model: props.currentModel, level: activeModelLevel },
				(model) => tooSmallReason(model, contextTokens),
				sessionEffortByModel,
			),
		[knownModels, props.currentModel, activeModelLevel, contextTokens, sessionEffortByModel],
	);

	const openPalette = (touch = byTouch.current): void => {
		if (openPicker !== null) dismissPanel();
		if (props.modelLoadState === "idle" || props.modelLoadState === "error") props.onLoadModels();
		setEffortPalette({ touch });
	};

	const closePalette = (): void => {
		const touch = effortPalette?.touch === true;
		setEffortPalette(null);
		// After a touch open, focusing the composer would raise a keyboard nobody asked for.
		if (touch) return;
		requestAnimationFrame(() => {
			// A click elsewhere closed the menu and focused what it hit; leave it there.
			if (document.activeElement === document.body) composerRef.current?.focus();
		});
	};

	/*
	 * `⌘.` up, `⌥⌘.` down, `⌘⇧.` the palette — from the composer and from the transcript
	 * both, which is why the listener is on the document rather than on the section.
	 *
	 * Keyed on `event.code`, not `event.key`: with shift held the period reports as `>`,
	 * and on a non-US layout it may report as something else again. The physical key is
	 * the stable thing. The modifier is always required, so a bare period still types a
	 * period inside a text field.
	 */
	const shortcutRef = useRef({ stepPairing, openPalette, effortPaletteOpen });
	shortcutRef.current = { stepPairing, openPalette, effortPaletteOpen };
	useEffect(() => {
		const onKeyDown = (event: globalThis.KeyboardEvent): void => {
			if (event.code !== "Period" || !(event.metaKey || event.ctrlKey)) return;
			// The palette owns the keyboard while it is open, including its own escape.
			if (shortcutRef.current.effortPaletteOpen) return;
			event.preventDefault();
			if (event.shiftKey) shortcutRef.current.openPalette(false);
			else shortcutRef.current.stepPairing(event.altKey ? -1 : 1);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, []);

	/* The other pickers are menus and sheets, which close themselves. */
	const filePickerOpen = openPicker === "file";
	useBackClose(filePickerOpen, dismissPanel);
	useEffect(() => {
		if (!filePickerOpen) return;
		const handlePointerDown = (event: PointerEvent): void => {
			if (event.target instanceof Node && !sectionRef.current?.contains(event.target))
				dismissPanel();
		};
		document.addEventListener("pointerdown", handlePointerDown, true);
		return () => document.removeEventListener("pointerdown", handlePointerDown, true);
	}, [dismissPanel, filePickerOpen]);

	const commit = (row: PanelRow | undefined): void => {
		if (!row?.selectable) return;
		if (row.kind === "file" && mention) {
			const next = `${draft.slice(0, mention.start)}${row.path} ${draft.slice(mention.end)}`;
			const caret = mention.start + row.path.length + 1;
			updateDraft(next);
			setMention(null);
			closePanel();
			requestAnimationFrame(() => composerRef.current?.setSelectionRange(caret, caret));
			return;
		}
		if (
			mode === "session" &&
			(row.kind === "branch" || row.kind === "worktree") &&
			!streaming &&
			!pending &&
			!switchingCheckout.current
		) {
			const generation = composerGeneration.current;
			switchingCheckout.current = true;
			setCheckoutLoading(true);
			setCheckoutError(null);
			const selection =
				row.kind === "worktree"
					? { branch: worktreeName.trim() || suggestedName, baseBranch: selectedBase }
					: row.option.worktree
						? { cwd: row.option.worktree }
						: { branch: row.option.name };
			void (async () => {
				try {
					await useStore.getState().switchSessionWorkspace(props.sessionId, selection);
					if (generation === composerGeneration.current) closePanel();
				} catch (error) {
					if (generation === composerGeneration.current) {
						setCheckoutError(error instanceof Error ? error.message : String(error));
					}
				} finally {
					switchingCheckout.current = false;
					if (generation === composerGeneration.current) setCheckoutLoading(false);
				}
			})();
			return;
		}
		if (mode !== "new") return;
		if (row.kind === "folder") {
			if (newProps?.remoteFolder) chooseFolder(row.option.path);
			else props.onFolderNavigate(row.option);
			return;
		}
		if (row.kind === "recent") {
			chooseFolder(row.option.path);
			return;
		}
		if (row.kind === "branch") {
			props.onBranchSelect(row.option);
			closePanel();
			return;
		}
		if (row.kind === "worktree") {
			if (!newProps?.onCreateWorktree) return;
			newProps.onCreateWorktree(worktreeName.trim());
			closePanel();
		}
	};
	const moveMainCheckout = async (): Promise<void> => {
		const repo = newProps?.checkoutRepository ?? checkoutListing;
		if (!repo || switchingCheckout.current || streaming || pending) return;
		const generation = composerGeneration.current;
		switchingCheckout.current = true;
		setCheckoutLoading(true);
		setCheckoutError(null);
		try {
			const store = useStore.getState();
			const result = await store.moveMainCheckout(repo.repoRoot, repo.repositoryId);
			if (newProps) await newProps.onWorktreesChanged?.();
			else {
				const listing = await store.listCheckouts(repo.repoRoot);
				if (generation === composerGeneration.current && listing.status === "repo")
					setCheckoutListing(listing);
			}
			if (generation === composerGeneration.current && result.stash)
				setCheckoutError(
					`Changes kept in stash ${result.stash.slice(0, 7)}; apply them in ${result.cwd}`,
				);
		} catch (error) {
			if (generation === composerGeneration.current)
				setCheckoutError(error instanceof Error ? error.message : String(error));
		} finally {
			switchingCheckout.current = false;
			if (generation === composerGeneration.current) setCheckoutLoading(false);
		}
	};
	const chooseFolder = (path?: string): void => {
		if (!newProps) return;
		newProps.onFolderChoose(path);
		closePanel();
	};

	const handlePanelKeys = (event: KeyboardEvent): void => {
		if (openPicker === null) return;
		if (event.key === "Escape") {
			event.preventDefault();
			closePanel();
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const count = selectablePositions.length;
			if (count === 0) return;
			const down = event.key === "ArrowDown";
			setHighlight(({ at }) => ({
				at: at < 0 ? (down ? 0 : count - 1) : (at + (down ? 1 : -1) + count) % count,
				keyed: true,
			}));
			return;
		}
		if (event.key === "ArrowRight" && highlightedRow?.kind === "folder") {
			event.preventDefault();
			commit(highlightedRow);
			return;
		}
		if (event.key === "Tab" && openPicker === "folder" && newProps) {
			const completion = folderCompletion(newProps.folderQuery ?? "", [...newProps.folderItems]);
			if (completion) {
				event.preventDefault();
				newProps.onFolderPathDraftChange(newProps.folderPathDraft + completion);
				return;
			}
		}
		if (event.key === "Enter" || (event.key === "Tab" && openPicker === "file")) {
			event.preventDefault();
			commit(highlightedRow);
		}
	};
	const pickerList = {
		highlight: { index: highlightedIndex, keyed: highlight.keyed },
		onHighlight: (index: number): void => {
			if (rows[index]?.selectable)
				setHighlight({ at: selectablePositions.indexOf(index), keyed: false });
		},
		onCommit: commit,
	};

	const checkoutShown = newProps
		? !chat && !newProps.remoteFolder
		: !chat &&
			!coordinator &&
			session !== undefined &&
			!session.target &&
			Boolean(session.repoRoot || session.workspaceOriginCwd);
	const checkoutLocked =
		!isNew && (streaming || pending || (checkoutLoading && switchingCheckout.current));
	/** While a session opens its box already shows what it will: a turn to stop. */
	const stoppable = streaming || newProps?.docked === true;
	const steer = (
		<>
			<ActionButton
				label="Queue"
				tone="quiet"
				worded={phone}
				disabled={pending}
				onClick={() => submit("followUp")}
			>
				<QueueGlyph />
			</ActionButton>
			<ActionButton
				label="Interject"
				tone="accent"
				worded={phone}
				disabled={pending}
				onClick={() => submit("steer")}
			>
				<InterjectGlyph />
			</ActionButton>
		</>
	);
	const steering = streaming && actionable;

	const tray =
		newProps && !docked ? (
			chat ? (
				newProps.projects
			) : (
				<>
					{newProps.runOn}
					<button
						ref={folderRef}
						type="button"
						className="tray-chip"
						data-open={openPicker === "folder"}
						onClick={() => openPanel("folder")}
						aria-expanded={openPicker === "folder"}
						aria-label="Choose folder"
						title={newProps.folder.path}
					>
						{newProps.placeKey ? <PlaceMark placeKey={newProps.placeKey} /> : <FolderGlyph />}
						<span>{newProps.folder.label}</span>
					</button>
					{checkoutShown ? (
						<button
							ref={checkoutRef}
							type="button"
							className="tray-chip"
							data-open={openPicker === "branch"}
							aria-expanded={openPicker === "branch"}
							aria-label="Checkout"
							title={newProps.branch.worktree}
							onClick={() => openPanel("branch")}
						>
							<BranchGlyph />
							<span>{branchName}</span>
						</button>
					) : null}
				</>
			)
		) : null;

	return (
		<section
			className="session-composer"
			data-box={docked ? "dock" : "page"}
			ref={sectionRef}
			onPointerDownCapture={(event) => {
				byTouch.current = event.pointerType !== "mouse";
			}}
			onKeyDownCapture={() => {
				byTouch.current = false;
			}}
			onKeyDown={handlePanelKeys}
		>
			{paletteQuery !== null ? (
				<CommandPalette
					commands={props.commands ?? []}
					initialQuery={paletteQuery}
					onRun={runCommand}
					onEdit={editInComposer}
					onClose={() => setPaletteQuery(null)}
					{...(props.onLoadCommands ? { onReload: props.onLoadCommands } : {})}
				/>
			) : null}
			{queuedElsewhere > 0 ? (
				<p className="session-composer__queued" aria-live="polite">
					{queuedElsewhere} queued
				</p>
			) : null}
			{filePickerOpen ? (
				<FilePicker
					{...pickerList}
					rows={fileRows}
					loading={fileSearch.loading}
					error={fileSearch.error}
				/>
			) : null}
			{newProps ? (
				<PickerMenu
					open={openPicker === "folder"}
					title="Folder"
					anchorRef={folderRef}
					placement="bottom-start"
					onClose={dismissPanel}
				>
					<FolderPicker
						{...pickerList}
						byTouch={byTouch}
						rows={folderRows}
						path={folderPathDraft}
						listedPath={folderBrowserPath}
						filtering={Boolean(newProps.folderQuery)}
						loading={newProps.folderLoading}
						error={newProps.folderError}
						onPathChange={newProps.onFolderPathDraftChange}
						onPathSubmit={newProps.onFolderPathSubmit}
						onChoose={chooseFolder}
					/>
				</PickerMenu>
			) : null}
			<PickerMenu
				open={openPicker === "branch"}
				title="Checkout"
				anchorRef={checkoutRef}
				placement={docked ? "top-start" : "bottom-start"}
				onClose={dismissPanel}
			>
				<CheckoutPicker
					{...pickerList}
					byTouch={byTouch}
					rows={branchRows}
					query={branchQuery}
					onQueryChange={setBranchQuery}
					loading={checkoutLoading || newProps?.branchLoading === true}
					error={checkoutError ?? newProps?.branchError ?? null}
					worktree={{
						// A session's own suggestion is a name to edit; the page's is decided at the start.
						name: isNew ? worktreeName : worktreeName || suggestedName,
						placeholder: isNew ? suggestedName : undefined,
						base: (newProps ? newProps.defaultBase : selectedBase) ?? "",
						bases: newProps ? [] : (checkoutListing?.branches.map((branch) => branch.name) ?? []),
						action: isNew ? "Use" : "Create and use",
						onNameChange: (name) => {
							worktreeNameEdited.current = true;
							setWorktreeName(name);
							newProps?.onCreateWorktree?.(name);
						},
						onBaseChange: setBaseBranchOverride,
					}}
					onMoveMain={() => void moveMainCheckout()}
					onManage={
						newProps?.folder.path
							? () => {
									setManagerCwd(newProps.folder.path ?? null);
									dismissPanel();
								}
							: undefined
					}
					onDelete={
						newProps?.onDeleteWorktree
							? (option) => {
									dismissPanel();
									newProps.onDeleteWorktree?.(option);
								}
							: undefined
					}
				/>
			</PickerMenu>
			{missing !== undefined ? (
				<Banner
					mark="blocked"
					action={
						<Button size="sm" onClick={props.onOpenProviders}>
							{noModels ? "Add provider" : "Sign in"}
						</Button>
					}
				>
					{missing === null || noModels
						? "No model provider is signed in"
						: `${providerName(missing)} is not signed in`}
				</Banner>
			) : null}
			{phone && steering ? <div className="session-composer__steer">{steer}</div> : null}
			<div
				className="session-composer__card"
				data-drag={incoming > 0}
				data-plan={planning}
				onDragEnter={handleDragEnter}
				onDragOver={(event) => {
					if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
				}}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
			>
				<AttachmentStrip
					attachments={attachments}
					incoming={incoming}
					onRemove={removeAttachment}
				/>
				{selectedSkill ? (
					<div className="session-composer__skill" title={selectedSkill.description}>
						<span>Skill</span>
						<b>{skillDisplayName(selectedSkill)}</b>
						<button
							type="button"
							className="session-composer__chip-remove"
							onClick={clearSelectedSkill}
							aria-label={`Remove skill ${skillDisplayName(selectedSkill)}`}
						>
							<DismissGlyph />
						</button>
					</div>
				) : null}
				<textarea
					ref={composerRef}
					value={draft}
					onChange={(event) => {
						const next = event.target.value;
						if (mode === "session" && next.trim().length > 0) scheduleDraftWarm();
						if (!chat && draft.length === 0 && next === "/") {
							draftRevision.current += 1;
							setPaletteQuery("");
							return;
						}
						updateDraft(next);
						detectMention(next, event.target.selectionStart);
					}}
					onPaste={handlePaste}
					onSelect={(event) => {
						const element = event.currentTarget;
						if (element.selectionStart !== mention?.end)
							detectMention(element.value, element.selectionStart);
					}}
					onKeyDown={(event) => {
						if (openPicker !== null) return;
						if (
							mode === "session" &&
							paletteQuery === null &&
							!effortPaletteOpen &&
							!mention &&
							!event.altKey &&
							!event.ctrlKey &&
							!event.metaKey &&
							!event.shiftKey &&
							!event.nativeEvent.isComposing &&
							(event.key === "ArrowUp" || event.key === "ArrowDown")
						) {
							const input = event.currentTarget;
							const up = event.key === "ArrowUp";
							const recalled = recalledPrompt.current;
							// Either end of the text, not a line end: a recalled prompt may wrap,
							// and once the caret is moved inside it Up and Down walk its lines.
							const atEdge =
								input.selectionStart === input.selectionEnd &&
								(input.selectionStart === 0 || input.selectionStart === draft.length);
							if (atEdge && (draft === "" || recalled?.text === draft) && (up || recalled)) {
								const entries = recalled?.entries ?? [];
								if (!recalled && timeline) {
									for (const id of [...timeline.order].reverse()) {
										const message = timeline.byId[id];
										if (message?.role !== "user") continue;
										const text = message.content
											.filter((part) => part.type === "text")
											.map((part) => part.text)
											.join("");
										if (text.trim() && entries.at(-1) !== text) entries.push(text);
									}
								}
								if (entries.length > 0) {
									event.preventDefault();
									const index = Math.max(
										-1,
										Math.min(entries.length - 1, (recalled?.index ?? -1) + (up ? 1 : -1)),
									);
									const text = entries[index] ?? "";
									updateDraft(text);
									recalledPrompt.current = index < 0 ? null : { entries, index, text };
									window.requestAnimationFrame(() =>
										input.setSelectionRange(up ? 0 : text.length, up ? 0 : text.length),
									);
									return;
								}
							}
						}
						if (event.key === "Escape" && mode === "session" && streaming) {
							event.preventDefault();
							props.onAbort();
							return;
						}
						if (event.key !== "Enter") return;
						// Shift+Enter is the newline everywhere, so it never submits.
						if (event.shiftKey) return;
						/*
						 * The same two keys as the omp terminal. Enter cuts in on the running
						 * turn. Ctrl or Cmd with Enter waits for the turn to end.
						 */
						if (!isNew && streaming) {
							event.preventDefault();
							submit(event.metaKey || event.ctrlKey ? "followUp" : "steer");
							return;
						}
						event.preventDefault();
						submit();
					}}
					rows={1}
					aria-label={
						selectedSkill
							? `Instructions for ${skillDisplayName(selectedSkill)}`
							: isNew
								? "Describe the session"
								: "Send a message"
					}
					placeholder={placeholder}
					className="session-composer__input"
				/>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					hidden
					onChange={(event) => {
						addFiles(Array.from(event.target.files ?? []));
						event.target.value = "";
					}}
				/>
				<div className="session-composer__foot">
					{phone ? (
						<button
							type="button"
							className="session-composer__tool"
							aria-label="Add"
							onClick={() => {
								if (docked || planControlShown) setMoreOpen(true);
								else fileInputRef.current?.click();
							}}
						>
							<NewGlyph />
						</button>
					) : (
						<>
							<Tooltip content="Attach files" placement="top" delay={200}>
								<button
									type="button"
									className="session-composer__tool"
									onClick={() => fileInputRef.current?.click()}
									aria-label="Attach files"
								>
									<AttachGlyph />
								</button>
							</Tooltip>
							{planControlShown ? (
								<Tooltip content="Plan mode" placement="top" delay={200}>
									<button
										type="button"
										className="session-composer__tool"
										aria-pressed={planning}
										aria-label="Plan mode"
										disabled={planLocked}
										onClick={props.onTogglePlanMode}
									>
										<PlanGlyph />
									</button>
								</Tooltip>
							) : null}
							{docked && checkoutShown ? (
								<Tooltip content="Checkout" placement="top" delay={200}>
									<button
										ref={checkoutRef}
										type="button"
										className="session-composer__tool"
										aria-expanded={openPicker === "branch"}
										aria-label="Checkout"
										disabled={checkoutLocked}
										onClick={() => openPanel("branch")}
									>
										<BranchGlyph />
									</button>
								</Tooltip>
							) : null}
						</>
					)}
					{phone && docked ? null : (
						<RunLine
							buttonRef={modelRef}
							name={modelName}
							fullId={props.currentModel && modelKey(props.currentModel)}
							// The catalog may still be loading, and the session already knows its own.
							effort={activeModel ? activeModelLevel : props.currentThinkingLevel}
							disabled={props.modelSwitching}
							onOpen={() => (effortPalette ? closePalette() : openPalette())}
						/>
					)}
					{/*
					 * Stop stays whether or not there is a draft, so a half-written one never
					 * blocks the way out of a turn.
					 */}
					{stoppable ? (
						<ActionButton
							label="Stop"
							tone={steering ? "quiet" : "accent"}
							onClick={mode === "session" ? props.onAbort : undefined}
						>
							<StopGlyph />
						</ActionButton>
					) : (
						<ActionButton
							label={isNew ? "Start" : pending ? "Sending…" : "Send"}
							tone="accent"
							disabled={!actionable || pending || startDisabled}
							onClick={() => submit()}
						>
							<SendUpGlyph />
						</ActionButton>
					)}
					{!phone && steering ? steer : null}
				</div>
			</div>
			{tray ? <div className="session-composer__tray">{tray}</div> : null}
			<EffortHud key={composerIdentity} signal={hudSignal} />
			{effortPalette ? (
				<ModelEffortPalette
					rows={pairings}
					noModels={noModels}
					onOpenProviders={() => {
						setEffortPalette(null);
						props.onOpenProviders();
					}}
					anchorRef={modelRef}
					placement={docked ? "top-end" : "bottom-end"}
					focusFilter={!effortPalette.touch}
					onClose={closePalette}
					onPickEffort={(pairing, level) => setPairing(pairing.model, level)}
					onPick={(pairing, level) => {
						closePalette();
						setPairing(pairing.model, level);
					}}
				/>
			) : null}
			{phone ? (
				<Sheet open={moreOpen} onClose={() => setMoreOpen(false)} label="Add">
					<SheetRow
						icon={<AttachGlyph />}
						onClick={() => {
							setMoreOpen(false);
							fileInputRef.current?.click();
						}}
					>
						Attach files
					</SheetRow>
					{planControlShown ? (
						<SheetRow
							icon={<PlanGlyph />}
							checked={planning}
							disabled={planLocked}
							onClick={props.onTogglePlanMode}
						>
							Plan mode
						</SheetRow>
					) : null}
					{docked && checkoutShown ? (
						<SheetRow
							icon={<BranchGlyph />}
							disabled={checkoutLocked}
							trailing={<span className="sheet-row__value">{branchName}</span>}
							onClick={() => {
								setMoreOpen(false);
								openPanel("branch");
							}}
						>
							Checkout
						</SheetRow>
					) : null}
					{docked ? (
						<SheetRow
							icon={<ModelGlyph />}
							disabled={props.modelSwitching}
							trailing={<span className="sheet-row__value">{modelName}</span>}
							onClick={() => {
								setMoreOpen(false);
								openPalette();
							}}
						>
							Model
						</SheetRow>
					) : null}
				</Sheet>
			) : null}
			{managerCwd ? (
				<WorktreeManagerDialog
					cwd={managerCwd}
					onChanged={newProps?.onWorktreesChanged}
					onClose={() => setManagerCwd(null)}
				/>
			) : null}
		</section>
	);
}
