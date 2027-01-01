import type {
	CheckoutListing,
	ImagePart,
	ModelInfo,
	ModelRef,
	PlanMode,
	PromptFile,
	SessionExperience,
	SessionState,
	SlashCommand,
	ThinkingLevel,
} from "@mica/protocol";
import type { ReactNode } from "react";
import type { ModelPickOptions } from "../../lib/models.ts";
import type { Timeline } from "../../lib/timeline.ts";
import type { ModelLoadState, OutgoingMessage } from "../../store.ts";

export type ComposerMode = "session" | "new";
export type ComposerFolderOption = {
	id: string;
	path: string;
	label?: string;
};
export type ComposerBranchOption = {
	id: string;
	name: string;
	worktree?: string;
	primary?: boolean;
	reason?: string;
	canMoveMain?: boolean;
	pullRequest?: number;
	isDefault?: boolean;
	/** A linked, non-primary checkout the picker may offer to delete. */
	canDelete?: boolean;
};
export type ComposerFolderSelection = { label: string; path?: string };
export type ComposerBranchSelection = {
	label: string;
	name: string;
	isDefault?: boolean;
	worktree?: string;
};

type CommonProps = {
	mode: ComposerMode;
	experience?: SessionExperience;
	models: ModelInfo[];
	modelLoadState: ModelLoadState;
	modelSwitching: boolean;
	onLoadModels: () => void;
	/** Settings, where a provider is added or signed in to. */
	onOpenProviders: () => void;
	onPickModel: (provider: string, modelId: string, options: ModelPickOptions) => void;
	currentModel?: ModelRef;
	currentThinkingLevel?: ThinkingLevel;
	commands?: SlashCommand[];
	/** Fetch the slash commands again. Awaited so the palette can show it working. */
	onLoadCommands?: () => void | Promise<void>;
	composerFocusToken?: number;
	/** The draft waiting to be collected. Watched so a later one is not missed. */
	restoredDraft?: string | null;
	consumeRestoredDraft?: () => string | null;
	branchLabel?: string;
	/** Start attaching the session after the user begins a draft. */
	onDraftInput?: () => void;
	onTogglePlanMode?: () => void;
	planMode?: PlanMode;
	planModeBusy?: boolean;
};
export type SessionComposerProps = CommonProps & {
	mode: "session";
	sessionId: string;
	timeline: Timeline;
	state?: SessionState;
	contextUsage?: SessionState["contextUsage"];
	pending: boolean;
	/** Messages waiting for the running turn to end, oldest first. */
	queued: readonly OutgoingMessage[];
	/** True from send until the turn ends. */
	running?: boolean;
	onSend: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	onAbort: () => void;
	onSteer: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	onFollowUp: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
};
export type NewComposerProps = CommonProps & {
	mode: "new";
	onStart: (text: string, images: ImagePart[], files: PromptFile[]) => void | Promise<void>;
	startDisabled?: boolean;
	/** Drawn as the session's own box while the session opens, so nothing moves when it takes over. */
	docked?: boolean;
	/** The projects a chat can start in, under the box. */
	projects?: ReactNode;
	folder: ComposerFolderSelection;
	/** The place the folder belongs to, which gives it its colour. */
	placeKey?: string;
	branch: ComposerBranchSelection;
	folderItems: readonly ComposerFolderOption[];
	/** Projects with recent sessions, shown above the listing until the user browses. */
	recentFolders?: readonly ComposerFolderOption[];
	folderBrowserPath: string;
	folderPathDraft: string;
	branchItems: readonly ComposerBranchOption[];
	/** Local branch names a new worktree can start from. */
	checkoutRepository?: Extract<CheckoutListing, { status: "repo" }>;
	originRepository?: string;
	defaultBase?: string;
	explicitCheckout?: boolean;
	/** Called when its list opens, so the view can refresh what it holds. */
	onFolderOpen: () => void;
	onBranchOpen: () => void;
	onFolderNavigate: (option: ComposerFolderOption) => void;
	onFolderPathDraftChange: (path: string) => void;
	onFolderPathSubmit: (path: string) => void;
	onFolderChoose: (path?: string) => void;
	onBranchSelect: (option: ComposerBranchOption) => void;
	onCreateWorktree?: (name: string) => void;
	onDeleteWorktree?: (option: ComposerBranchOption) => void;
	onWorktreesChanged?: () => Promise<unknown>;
	folderQuery?: string;
	folderLoading: boolean;
	folderError: string | null;
	branchLoading: boolean;
	branchError: string | null;
	worktreeName?: string;
	baseBranch?: string;
	/** Drawn before the folder: where the session runs. */
	runOn?: ReactNode;
	/**
	 * The folder is on a machine the server cannot list. A row is a choice rather than a
	 * place to browse into, and there is no branch to pick.
	 */
	remoteFolder?: boolean;
};
export type ComposerProps = SessionComposerProps | NewComposerProps;

export type PickerTarget = "folder" | "branch" | "file";
export type PanelRow =
	| { key: string; kind: "file"; selectable: true; path: string }
	| { key: string; kind: "folder"; selectable: boolean; option: ComposerFolderOption }
	| { key: string; kind: "recent"; selectable: boolean; option: ComposerFolderOption }
	| { key: string; kind: "branch"; selectable: boolean; option: ComposerBranchOption }
	| { key: string; kind: "worktree"; selectable: boolean }
	| { key: string; kind: "heading"; selectable: false; label: string };

/**
 * Order the folder picker.
 *
 * Recent projects lead only while the user has not typed or browsed, so they are a
 * shortcut on open and never clutter a listing the user is searching through.
 */
export function folderPanelRows(
	items: readonly ComposerFolderOption[],
	recent: readonly ComposerFolderOption[],
	{ showRecent, listingLabel }: { showRecent: boolean; listingLabel: string },
): PanelRow[] {
	const listing: PanelRow[] = items.map((option) => ({
		key: option.id,
		kind: "folder",
		selectable: true,
		option,
	}));
	if (!showRecent || recent.length === 0) return listing;
	return [
		{ key: "recent-heading", kind: "heading", selectable: false, label: "Recent" },
		...recent.map(
			(option): PanelRow => ({ key: option.id, kind: "recent", selectable: true, option }),
		),
		...(listing.length > 0
			? [
					{
						key: "listing-heading",
						kind: "heading",
						selectable: false,
						label: listingLabel,
					} satisfies PanelRow,
				]
			: []),
		...listing,
	];
}

/**
 * Order the branch picker.
 *
 * Keep the create row available even when the filter matches no existing checkout.
 *
 * `ready` is false while the listing loads or after it failed, which makes every row
 * unselectable without moving it out of its group.
 */
export function branchPanelRows(
	items: readonly ComposerBranchOption[],
	{
		ready,
		canCreateWorktree,
		query = "",
	}: { ready: boolean; canCreateWorktree: boolean; query?: string },
): PanelRow[] {
	const needle = query.trim().toLowerCase();
	const rows: PanelRow[] = [];
	const withoutWorktree: PanelRow[] = [];
	if (canCreateWorktree) rows.push({ key: "worktree", kind: "worktree", selectable: ready });
	for (const option of items) {
		if (
			needle &&
			!option.name.toLowerCase().includes(needle) &&
			!option.worktree?.toLowerCase().includes(needle)
		)
			continue;
		const row: PanelRow = {
			key: option.id,
			kind: "branch",
			selectable: ready && !option.reason,
			option,
		};
		if (option.pullRequest) rows.unshift(row);
		else if (option.worktree === undefined) withoutWorktree.push(row);
		else rows.push(row);
	}
	rows.push(...withoutWorktree);
	return rows;
}

export function selectablePositions(rows: readonly PanelRow[]): number[] {
	return rows.flatMap((row, index) => (row.selectable ? [index] : []));
}

export function highlightedRowIndex(
	rows: readonly PanelRow[],
	highlight: number,
	positions: readonly number[] = selectablePositions(rows),
): number {
	return positions[Math.min(highlight, Math.max(0, positions.length - 1))] ?? -1;
}

export function detectPullRequest(text: string, origin?: string): number | undefined {
	if (!origin) return;
	const urls = text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?![\w-])/gi);
	for (const match of urls) {
		const number = Number(match[2]);
		if (
			match[1]?.toLowerCase() === origin.toLowerCase() &&
			Number.isSafeInteger(number) &&
			number > 0
		) {
			return number;
		}
	}
}

export function sessionBranchName(text: string, now = new Date()): string {
	const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
	const slug = words.slice(0, 6).join("-").slice(0, 40).replace(/-+$/, "");
	const timestamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
	return slug || `session-${timestamp}`;
}

export function branchOptions(workspace: CheckoutListing | undefined): ComposerBranchOption[] {
	if (workspace?.status !== "repo") return [];
	const worktrees = [...workspace.worktrees].sort(
		(a, b) => Number(b.isPrimary) - Number(a.isPrimary),
	);
	const defaultBranch = workspace.defaultBranch;
	const linkedDefault = defaultBranch
		? worktrees.find((worktree) => !worktree.isPrimary && worktree.branch === defaultBranch)
		: undefined;
	const options: ComposerBranchOption[] = worktrees.map((worktree) => ({
		id: `checkout:${worktree.path}`,
		name: worktree.branch ?? (worktree.isPrimary ? "Detached" : worktree.name),
		primary: worktree.isPrimary,
		reason:
			worktree.isPrimary && defaultBranch && worktree.branch !== defaultBranch
				? worktree.branch && linkedDefault
					? `${defaultBranch} is checked out in ${linkedDefault.path}`
					: `Not on ${defaultBranch}`
				: undefined,
		canMoveMain: Boolean(
			worktree.isPrimary &&
				defaultBranch &&
				worktree.branch &&
				worktree.branch !== defaultBranch &&
				!linkedDefault,
		),
		worktree: worktree.path,
		isDefault: worktree.branch ? worktree.branch === workspace.defaultBranch : false,
		canDelete: !worktree.isPrimary,
	}));
	const checkedOut = new Set(
		workspace.worktrees.flatMap((worktree) => (worktree.branch ? [worktree.branch] : [])),
	);
	for (const branch of workspace.branches) {
		if (checkedOut.has(branch.name) || branch.name === workspace.defaultBranch) continue;
		options.push({
			id: `branch:${branch.name}`,
			name: branch.name,
			isDefault: branch.isDefault,
		});
	}
	return options;
}
