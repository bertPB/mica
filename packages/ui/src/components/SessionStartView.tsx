import type {
	ChatProject,
	CheckoutListing,
	CheckoutWorktree,
	DirectoryListing,
	ExecutionTarget,
	GitChanges,
	ImagePart,
	ModelInfo,
	ModelRef,
	PcHost,
	PlanMode,
	PromptFile,
	SessionExperience,
	SessionSummary,
	SlashCommand,
	ThinkingLevel,
	UsageReport,
	WorktreeCreationResult,
	WorktreeDeletionOutcome,
} from "@mica/protocol";
import { WindowsPathSchema } from "@mica/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { folderPathsEqual, folderQueryMatches, splitFolderPath } from "../lib/composer.ts";
import { useGuiSettings } from "../lib/gui-settings.ts";
import type { ModelPickOptions } from "../lib/models.ts";
import { placeFacet, projectPlace } from "../lib/places.ts";
import { pathBelongsToRoot, repositoryOf } from "../lib/sessions.ts";
import { type Handover, restore, send } from "../lib/start-handover.ts";
import type { ModelLoadState, OutgoingMessage } from "../store.ts";
import { useStore } from "../store.ts";
import { CrystalField } from "./CrystalField.tsx";
import { DeleteWorktreeDialog } from "./DeleteWorktreeDialog.tsx";
import { ProjectTray } from "./ProjectTray.tsx";
import { RunOnPicker } from "./RunOnPicker.tsx";
import {
	type ComposerBranchOption,
	type ComposerBranchSelection,
	type ComposerFolderOption,
	type ComposerFolderSelection,
	SessionComposer,
} from "./SessionComposer.tsx";
import { SessionUsageBlock } from "./SessionUsageBlock.tsx";
import { branchOptions, detectPullRequest, sessionBranchName } from "./session-composer/types.ts";
import { PendingTurn } from "./TurnRows.tsx";

export type SessionStartViewProps = {
	experience?: SessionExperience;
	/** Directory to inspect first. Omitting it starts where the server says. */
	initialCwd?: string;
	onListDirectories: (path?: string) => Promise<DirectoryListing>;
	onListCheckouts: (cwd: string) => Promise<CheckoutListing>;
	onCreateWorktree: (
		cwd: string,
		baseBranch: string | undefined,
		name: string,
		existingBranch?: boolean,
		repositoryId?: string,
	) => Promise<WorktreeCreationResult>;
	/** Projects with recent sessions, newest first. The selected one is left out here. */
	recentProjects?: readonly { path: string; label: string }[];
	/** The projects a chat can start in, the chosen one, and what choosing another does. */
	chatProjects?: readonly ChatProject[];
	chatProject?: ChatProject;
	onChatProjectChange?: (projectId: string | undefined) => void;
	/**
	 * What deleting a worktree from the branch picker needs. The same values the sidebar
	 * gets; the picker offers deletion only when all of them are given.
	 */
	sessions?: readonly SessionSummary[];
	activity?: Readonly<Record<string, unknown>>;
	onFetchChanges?: (cwd: string) => Promise<GitChanges>;
	onDeleteWorktree?: (
		cwd: string,
		worktreePath: string,
		deleteLocalBranch: boolean,
		deleteUpstreamBranch: boolean,
		forceDeleteLocalBranch: boolean,
		forceDeleteWorktree: boolean,
	) => Promise<WorktreeDeletionOutcome>;
	onRefreshSessions?: () => Promise<unknown>;
	onSelectSession?: (sessionId: string) => void;
	onNewSessionHere?: (cwd: string) => void;
	onStart: (
		cwd: string | undefined,
		text: string,
		images: ImagePart[],
		files: PromptFile[],
		target?: ExecutionTarget,
		repoRoot?: string,
		repositoryId?: string,
		ownsCheckout?: boolean,
	) => void | Promise<void>;
	/** Paired PCs online now. A code session can run its tools on one that allows it. */
	pcHosts?: readonly PcHost[];
	planMode?: PlanMode;
	onTogglePlanMode?: () => void;
	onFolderChange?: (path: string) => void | Promise<void>;

	models: ModelInfo[];
	modelLoadState: ModelLoadState;
	onLoadModelsForDirectory: (cwd?: string, experience?: SessionExperience) => void | Promise<void>;
	onOpenProviders: () => void;
	onPickModel: (provider: string, modelId: string, options: ModelPickOptions) => void;
	currentModel?: ModelRef;
	currentThinkingLevel?: ThinkingLevel;
	commands?: SlashCommand[];
	onLoadCommands?: () => void | Promise<void>;
	composerFocusToken?: number;

	startError?: string | null;

	/** Provider usage. `onLoadUsage` is called once, when this screen opens. */
	usage?: UsageReport[];
	onLoadUsage?: () => void;
};

type AsyncState = {
	loading: boolean;
	error: string | null;
};
const FOLDER_PATH_DEBOUNCE_MS = 300;
const RECENT_PROJECT_COUNT = 5;

const NO_FOLDER: ComposerFolderSelection = { label: "Choose folder" };
const NO_BRANCH: ComposerBranchSelection = { label: "No branch", name: "" };
const NO_SESSIONS: readonly SessionSummary[] = [];

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function pathLabel(path: string): string {
	const normalized = path.replace(/[\\/]+$/, "");
	if (!normalized) return path;
	const slash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
	return slash >= 0 ? normalized.slice(slash + 1) || normalized : normalized;
}

function folderSelection(
	path: string,
	workspace: CheckoutListing | undefined,
): ComposerFolderSelection {
	if (workspace?.status === "repo") return { label: pathLabel(workspace.repoRoot), path };
	return { label: pathLabel(path), path };
}

/**
 * Work out which branch the composer should show for `cwd`.
 *
 * Each lookup takes its best source first and only then falls back. Asking for both at
 * once, with one `find` and an `or`, lets the array order pick the answer: the main
 * checkout is listed before its linked ones, and branches are sorted by name, so the
 * base branch would win over the branch actually checked out.
 */
export function branchSelection(
	workspace: CheckoutListing | undefined,
	cwd: string | undefined,
): ComposerBranchSelection {
	if (!workspace || workspace.status === "no_repo") return NO_BRANCH;

	const currentWorktree =
		workspace.worktrees.find((worktree) => worktree.path === cwd) ??
		workspace.worktrees.find((worktree) => worktree.isCurrent);
	const branchName = workspace.currentBranch ?? currentWorktree?.branch;
	const currentBranch = workspace.branches.find((branch) => branch.name === branchName);
	const name = branchName ?? "";
	if (!name)
		return {
			label: currentWorktree?.name ?? "Detached checkout",
			name,
			worktree: currentWorktree?.path,
		};

	return {
		label: name,
		name,
		isDefault: currentBranch?.isDefault ?? name === workspace.defaultBranch,
		worktree: currentBranch?.worktreePath ?? currentWorktree?.path,
	};
}

function folderOptions(listing: DirectoryListing | undefined): ComposerFolderOption[] {
	if (!listing) return [];
	const parent = listing.parent
		? [{ id: `parent:${listing.parent}`, path: listing.parent, label: "../" }]
		: [];
	return [
		...parent,
		...listing.entries.map((entry) => ({
			id: entry.path,
			path: entry.path,
			label: entry.name,
		})),
	];
}

export function SessionStartView({
	experience = "code",
	initialCwd,
	onListDirectories,
	onListCheckouts,
	onCreateWorktree,
	recentProjects,
	chatProjects,
	chatProject,
	onChatProjectChange,
	sessions,
	activity,
	onFetchChanges,
	onDeleteWorktree,
	onRefreshSessions,
	onSelectSession,
	onNewSessionHere,
	onStart,
	pcHosts,
	planMode,
	onTogglePlanMode,
	onFolderChange,
	models,
	modelLoadState,
	onLoadModelsForDirectory,
	onOpenProviders,
	onPickModel,
	currentModel,
	currentThinkingLevel,
	commands,
	onLoadCommands,
	composerFocusToken,
	startError: externalStartError,
	usage,
	onLoadUsage,
}: SessionStartViewProps) {
	const chat = experience === "chat";
	const [directoryListing, setDirectoryListing] = useState<DirectoryListing>();
	const [workspaceListing, setWorkspaceListing] = useState<CheckoutListing>();
	const usageShown = useGuiSettings((state) => state.usageOnStart) && !chat;
	const [folder, setFolder] = useState<ComposerFolderSelection>(() =>
		initialCwd ? { label: pathLabel(initialCwd), path: initialCwd } : NO_FOLDER,
	);
	const [folderBrowserPath, setFolderBrowserPath] = useState<string | undefined>(initialCwd);
	const [folderPathDraft, setFolderPathDraft] = useState(initialCwd ?? "");
	const [branch, setBranch] = useState<ComposerBranchSelection>(NO_BRANCH);
	const [directoryState, setDirectoryState] = useState<AsyncState>({ loading: true, error: null });
	const [workspaceState, setWorkspaceState] = useState<AsyncState>({
		loading: Boolean(initialCwd),
		error: null,
	});
	const [stagedCheckout, setStagedCheckout] = useState<{
		name: string;
		repoRoot: string;
		repositoryId?: string;
		create?: boolean;
		pullRequest?: number;
		ownsCheckout?: boolean;
		cwd?: string;
	}>();
	const [confirmingWorktree, setConfirmingWorktree] = useState<{
		cwd: string;
		worktree: CheckoutWorktree;
	} | null>(null);
	const [localStartError, setLocalStartError] = useState<string | null>(null);
	const [pcChoice, setPcChoice] = useState<PcHost | null>(null);
	const [pcCwd, setPcCwd] = useState("");
	const [pcPathDraft, setPcPathDraft] = useState("");
	const runOnHosts = useMemo(() => (pcHosts ?? []).filter((host) => host.allowed), [pcHosts]);
	/* A chosen PC that goes offline stays chosen, so a start never quietly moves to the server. */
	const pcLive = runOnHosts.find((host) => host.deviceId === pcChoice?.deviceId);
	const pcHost = chat ? undefined : (pcLive ?? pcChoice ?? undefined);
	const pcOffline = pcHost !== undefined && pcLive === undefined;
	const runOnChoices = pcOffline ? [...runOnHosts, pcHost] : runOnHosts;
	/*
	 * The prompt on its way. While it is set, this view draws the conversation the session
	 * will open into, with the same message, activity line and composer, so the swap to
	 * ChatView moves nothing. A failed start clears it and the composer restores the text.
	 */
	const [sending, setSending] = useState<OutgoingMessage | null>(null);
	const startPending = sending !== null;
	const [failedStarts, setFailedStarts] = useState(0);
	const startPendingRef = useRef(false);
	const rootRef = useRef<HTMLElement>(null);
	const composerSlotRef = useRef<HTMLElement>(null);
	const handover = useRef<Handover | null>(null);
	const measure = useCallback((half: typeof send): void => {
		const root = rootRef.current;
		const composer = composerSlotRef.current;
		handover.current = root && composer ? half(root, composer) : null;
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: plays once the layout `sending` picks has committed.
	useLayoutEffect(() => {
		const play = handover.current;
		handover.current = null;
		if (play && rootRef.current && composerSlotRef.current) {
			play(rootRef.current, composerSlotRef.current);
		}
	}, [sending]);
	const modelLoadPathRef = useRef<string | undefined>(initialCwd);
	const directoryRequest = useRef(0);
	const folderPathLoadTimer = useRef<number | null>(null);
	const workspaceRequest = useRef(0);
	const updateFolderPathDraft = useCallback((path: string): void => {
		setFolderPathDraft(path);
	}, []);
	const loadWorkspace = useCallback(
		async (cwd: string | undefined, options: { preserveCurrent?: boolean } = {}): Promise<void> => {
			workspaceRequest.current += 1;
			if (!cwd) {
				setWorkspaceListing(undefined);
				setBranch(NO_BRANCH);
				setWorkspaceState({ loading: false, error: null });
				return;
			}
			const request = workspaceRequest.current;
			setWorkspaceState({ loading: true, error: null });
			if (!options.preserveCurrent) {
				setWorkspaceListing(undefined);
				setBranch(NO_BRANCH);
			}
			try {
				const next = await onListCheckouts(cwd);
				if (request !== workspaceRequest.current) return;
				setWorkspaceListing(next);
				setBranch(branchSelection(next, cwd));
				setFolder(folderSelection(cwd, next));
				setWorkspaceState({ loading: false, error: null });
			} catch (cause: unknown) {
				if (request !== workspaceRequest.current) return;
				setWorkspaceState({ loading: false, error: errorMessage(cause) });
			}
		},
		[onListCheckouts],
	);

	const loadDirectories = useCallback(
		async (path?: string, options: { syncDraft?: boolean } = {}): Promise<void> => {
			const request = ++directoryRequest.current;
			setDirectoryState({ loading: true, error: null });
			try {
				const next = await onListDirectories(path);
				if (request !== directoryRequest.current) return;
				setDirectoryListing(next);
				setFolderBrowserPath(next.path);
				if (options.syncDraft) setFolderPathDraft(next.path);
				setDirectoryState({ loading: false, error: null });
			} catch (cause: unknown) {
				if (request !== directoryRequest.current) return;
				setDirectoryListing(undefined);
				setDirectoryState({ loading: false, error: errorMessage(cause) });
			}
		},
		[onListDirectories],
	);
	const loadDirectoriesIfNeeded = useCallback(
		(path?: string): void => {
			if (
				path !== undefined &&
				directoryListing !== undefined &&
				directoryState.error === null &&
				folderPathsEqual(path, directoryListing.path)
			)
				return;
			void loadDirectories(path);
		},
		[directoryListing, directoryState.error, loadDirectories],
	);
	const cancelFolderPathLoad = useCallback((): void => {
		const timer = folderPathLoadTimer.current;
		if (timer === null) return;
		window.clearTimeout(timer);
		folderPathLoadTimer.current = null;
	}, []);
	const scheduleFolderPathLoad = useCallback(
		(path: string): void => {
			cancelFolderPathLoad();
			const nextPath = path.trim();
			const { directory } = splitFolderPath(nextPath, folderBrowserPath ?? "");
			folderPathLoadTimer.current = window.setTimeout(() => {
				folderPathLoadTimer.current = null;
				loadDirectoriesIfNeeded(directory);
			}, FOLDER_PATH_DEBOUNCE_MS);
		},
		[cancelFolderPathLoad, folderBrowserPath, loadDirectoriesIfNeeded],
	);
	const handleFolderPathDraftChange = useCallback(
		(path: string): void => {
			updateFolderPathDraft(path);
			scheduleFolderPathLoad(path);
		},
		[scheduleFolderPathLoad, updateFolderPathDraft],
	);

	useEffect(() => {
		if (chat) return;
		cancelFolderPathLoad();
		updateFolderPathDraft(initialCwd ?? "");
		setFolderBrowserPath(initialCwd);
		setFolder(initialCwd ? { label: pathLabel(initialCwd), path: initialCwd } : NO_FOLDER);
		setBranch(NO_BRANCH);
		setStagedCheckout(undefined);
		setDirectoryListing(undefined);
		setWorkspaceListing(undefined);
		setDirectoryState({ loading: true, error: null });
		setWorkspaceState({ loading: Boolean(initialCwd), error: null });
		setLocalStartError(null);
		void loadDirectories(initialCwd, { syncDraft: !initialCwd });
		void loadWorkspace(initialCwd);
	}, [
		chat,
		cancelFolderPathLoad,
		initialCwd,
		loadDirectories,
		loadWorkspace,
		updateFolderPathDraft,
	]);
	useEffect(() => cancelFolderPathLoad, [cancelFolderPathLoad]);
	useEffect(() => {
		if (usageShown) onLoadUsage?.();
	}, [onLoadUsage, usageShown]);
	useEffect(() => {
		if (chat || !folder.path) return;
		void onFolderChange?.(folder.path);
	}, [chat, folder.path, onFolderChange]);
	const folderQuery = useMemo(
		() => splitFolderPath(folderPathDraft, folderBrowserPath ?? "").query,
		[folderBrowserPath, folderPathDraft],
	);

	const folders = useMemo(() => {
		const options = folderOptions(directoryListing);
		if (folderQuery.trim() === "") return options;
		return options.filter((option) => folderQueryMatches(folderQuery, option));
	}, [directoryListing, folderQuery]);
	const branches = useMemo(() => branchOptions(workspaceListing), [workspaceListing]);
	const repo = workspaceListing?.status === "repo" ? workspaceListing : undefined;
	const baseBranch = repo?.defaultBranch;
	const recentFolders = useMemo(() => {
		const selected = [
			folder.path,
			workspaceListing?.status === "repo" ? workspaceListing.repoRoot : undefined,
		].filter((path): path is string => Boolean(path));
		return (recentProjects ?? [])
			.filter((project) => !selected.some((path) => folderPathsEqual(path, project.path)))
			.slice(0, RECENT_PROJECT_COUNT)
			.map((project) => ({
				id: `recent:${project.path}`,
				path: project.path,
				label: project.label,
			}));
	}, [folder.path, recentProjects, workspaceListing]);

	const commitFolderPath = useCallback(
		(path: string): void => {
			cancelFolderPathLoad();
			setStagedCheckout(undefined);
			setFolder({ label: pathLabel(path), path });
			updateFolderPathDraft(path);
			setLocalStartError(null);
			void loadWorkspace(path);
		},
		[cancelFolderPathLoad, loadWorkspace, updateFolderPathDraft],
	);
	const navigateFolder = useCallback(
		(option: ComposerFolderOption): void => {
			cancelFolderPathLoad();
			updateFolderPathDraft(option.path);
			loadDirectoriesIfNeeded(option.path);
		},
		[cancelFolderPathLoad, loadDirectoriesIfNeeded, updateFolderPathDraft],
	);
	const openFolderBrowser = useCallback((): void => {
		cancelFolderPathLoad();
		updateFolderPathDraft(folder.path ?? "");
		loadDirectoriesIfNeeded(folder.path);
	}, [cancelFolderPathLoad, folder.path, loadDirectoriesIfNeeded, updateFolderPathDraft]);
	const submitFolderPath = useCallback(
		(path: string): void => {
			cancelFolderPathLoad();
			const nextPath = path.trim();
			if (nextPath.length === 0) return;
			updateFolderPathDraft(path);
			loadDirectoriesIfNeeded(nextPath);
		},
		[cancelFolderPathLoad, loadDirectoriesIfNeeded, updateFolderPathDraft],
	);
	const chooseFolder = useCallback(
		(path?: string): void => {
			const chosen = path?.trim();
			// A named row, such as a recent project, does not depend on the listing that
			// may still be loading underneath it.
			if (chosen) {
				commitFolderPath(chosen);
				return;
			}
			if (!directoryListing || directoryState.loading || directoryState.error !== null) return;
			commitFolderPath(directoryListing.path);
		},
		[commitFolderPath, directoryListing, directoryState.error, directoryState.loading],
	);
	const selectBranch = useCallback(
		(option: ComposerBranchOption): void => {
			if (workspaceListing?.status !== "repo") return;
			setStagedCheckout({
				name: option.name,
				pullRequest: option.pullRequest,
				cwd: option.worktree,
				repoRoot: workspaceListing.repoRoot,
				repositoryId: workspaceListing.repositoryId,
			});
			setLocalStartError(null);
		},
		[workspaceListing],
	);
	const createWorktree = useCallback(
		(name: string): void => {
			if (workspaceListing?.status !== "repo") return;
			setStagedCheckout({
				name: name.trim(),
				create: true,
				repoRoot: workspaceListing.repoRoot,
				repositoryId: workspaceListing.repositoryId,
			});
			setLocalStartError(null);
		},
		[workspaceListing],
	);
	const canDeleteWorktrees = Boolean(
		sessions && onFetchChanges && onDeleteWorktree && onRefreshSessions,
	);
	const confirmDeleteWorktree = useCallback(
		(option: ComposerBranchOption): void => {
			if (workspaceListing?.status !== "repo") return;
			const worktree = workspaceListing.worktrees.find(
				(candidate) => candidate.path === option.worktree,
			);
			if (!worktree || worktree.isPrimary) return;
			setConfirmingWorktree({ cwd: workspaceListing.repoRoot, worktree });
		},
		[workspaceListing],
	);
	const confirmingSessions = confirmingWorktree
		? (sessions ?? []).filter((session) =>
				pathBelongsToRoot(session.cwd, confirmingWorktree.worktree.path),
			)
		: [];
	const confirmingRunningSessionIds = new Set(
		confirmingSessions.filter((session) => activity?.[session.id]).map((session) => session.id),
	);
	const start = useCallback(
		async (text: string, images: ImagePart[], files: PromptFile[]): Promise<void> => {
			if (startPendingRef.current) return;
			const target: ExecutionTarget | undefined = pcHost
				? { kind: "pc", deviceId: pcHost.deviceId, deviceName: pcHost.name, cwd: pcCwd }
				: undefined;
			const cwd = chat ? undefined : target ? target.cwd : folder.path;
			if (!chat && !cwd) {
				setLocalStartError("Choose a working directory before starting.");
				return;
			}
			startPendingRef.current = true;
			measure(send);
			setSending({ text, images, files });
			setLocalStartError(null);
			let failed = false;
			try {
				const pr = detectPullRequest(text, repo?.originRepository);
				const selection =
					stagedCheckout ??
					(repo && (pr || baseBranch)
						? {
								name: "",
								create: true,
								pullRequest: pr,
								repoRoot: repo.repoRoot,
								repositoryId: repo.repositoryId,
							}
						: undefined);
				if (cwd && !target && selection && !selection.cwd) {
					let checkout: WorktreeCreationResult;
					try {
						checkout = selection.pullRequest
							? await useStore
									.getState()
									.checkoutPullRequest(
										selection.repoRoot,
										selection.pullRequest,
										selection.repositoryId,
									)
							: await onCreateWorktree(
									selection.repoRoot,
									undefined,
									selection.name || sessionBranchName(text),
									!selection.create,
									selection.repositoryId,
								);
					} catch (cause) {
						setLocalStartError(errorMessage(cause));
						throw cause;
					}
					setStagedCheckout({
						...selection,
						name: checkout.branch,
						create: false,
						cwd: checkout.cwd,
						repoRoot: checkout.repoRoot,
						ownsCheckout: checkout.created === true,
					});
					await onStart(
						checkout.cwd,
						text,
						images,
						files,
						target,
						checkout.repoRoot,
						selection.repositoryId,
						checkout.created === true,
					);
					return;
				}
				await onStart(
					target || chat ? cwd : (stagedCheckout?.cwd ?? cwd),
					text,
					images,
					files,
					target,
					target || chat ? undefined : stagedCheckout?.repoRoot,
					target || chat ? undefined : stagedCheckout?.repositoryId,
					target || chat ? undefined : stagedCheckout?.ownsCheckout,
				);
			} catch (cause) {
				failed = true;
				throw cause;
			} finally {
				startPendingRef.current = false;
				// A start that succeeded has already handed over to ChatView.
				if (failed) {
					measure(restore);
					// The composer was inert while the session opened, so focus left it.
					setFailedStarts((count) => count + 1);
				}
				setSending(null);
			}
		},
		[
			chat,
			folder.path,
			onCreateWorktree,
			onStart,
			pcCwd,
			pcHost,
			stagedCheckout,
			repo,
			baseBranch,
			measure,
		],
	);

	const loadModelsForFolder = useCallback((): void => {
		if (chat) void onLoadModelsForDirectory(undefined, "chat");
		else if (folder.path) void onLoadModelsForDirectory(folder.path);
	}, [chat, folder.path, onLoadModelsForDirectory]);

	useEffect(() => {
		if (chat) void onLoadModelsForDirectory(undefined, "chat");
	}, [chat, onLoadModelsForDirectory]);
	useEffect(() => {
		if (chat || !folder.path) return;
		if (modelLoadPathRef.current === folder.path && modelLoadState !== "idle") return;
		modelLoadPathRef.current = folder.path;
		void onLoadModelsForDirectory(folder.path);
	}, [chat, folder.path, modelLoadState, onLoadModelsForDirectory]);

	const loading = workspaceState.loading;
	const selectRunOn = (deviceId: string | null): void => {
		const host = runOnChoices.find((candidate) => candidate.deviceId === deviceId);
		setPcChoice(host ?? null);
		setLocalStartError(null);
		if (!host) return;
		setPcCwd(host.home);
		setPcPathDraft(host.home);
	};
	/* The server cannot list a PC, so its folders are the ones the PC names, or a typed path. */
	const pcPathTyped = pcPathDraft.trim();
	const pcFolders = useMemo((): ComposerFolderOption[] => {
		if (!pcHost) return [];
		const needle = folderPathsEqual(pcPathTyped, pcCwd) ? "" : pcPathTyped.toLowerCase();
		const named = [...new Set([pcHost.home, ...pcHost.roots])];
		const typed =
			needle !== "" &&
			WindowsPathSchema.safeParse(pcPathTyped).success &&
			!named.some((path) => folderPathsEqual(path, pcPathTyped))
				? [pcPathTyped]
				: [];
		return [...typed, ...named.filter((path) => path.toLowerCase().startsWith(needle))].map(
			(path) => ({ id: `pc:${path}`, path }),
		);
	}, [pcCwd, pcHost, pcPathTyped]);
	const choosePcFolder = (path?: string): void => {
		const next = (path ?? pcPathDraft).trim();
		if (!WindowsPathSchema.safeParse(next).success) return;
		setPcCwd(next);
		setPcPathDraft(next);
		setLocalStartError(null);
	};
	const startErrorMessage =
		localStartError ??
		externalStartError ??
		(pcOffline ? `${pcHost.name} is offline or no longer allows agent sessions.` : null);
	const modelLoading =
		modelLoadState === "loading" ||
		(modelLoadState === "refreshing" && models.length === 0 && !currentModel);
	const placeKey = chat
		? chatProject && projectPlace(chatProject).key
		: repositoryOf({
				cwd: folder.path ?? "",
				repoRoot: repo?.repoRoot,
				target: pcHost && { deviceId: pcHost.deviceId, deviceName: pcHost.name },
			}).key || undefined;
	const facet = useStore((state) => (placeKey ? placeFacet(state, placeKey) : undefined));
	return (
		/*
		 * The composer keeps its place in this tree in both layouts, so it is the same
		 * instance: its draft, attachments and focus survive the start, and a failed one
		 * restores the text into the field the reader typed it in.
		 */
		<section ref={rootRef} className={sending ? "chat-view" : "session-start-view"}>
			{sending ? (
				<div className="chat-view__reader">
					<div className="chat-view__reading-column">
						{/* Where ChatView puts its first turn, so nothing moves when it takes over. */}
						<div className="chat-view__turns chat-view__turns--starting">
							<PendingTurn messages={[sending]} experience={experience} entering={() => false} />
						</div>
						<div className="chat-view__reader-end" aria-hidden="true" />
					</div>
				</div>
			) : (
				<CrystalField place={facet} />
			)}
			<div className={sending ? "chat-view__bottom-bar" : "session-start-view__content"}>
				{startErrorMessage && !sending ? (
					<p className="session-start-view__error">{startErrorMessage}</p>
				) : null}
				{/* Inert while opening: a draft typed here would not reach the session's composer. */}
				<footer
					ref={composerSlotRef}
					className={sending ? "chat-view__composer" : "session-start-view__composer"}
					inert={sending !== null}
				>
					<SessionComposer
						experience={experience}
						mode="new"
						docked={startPending}
						placeKey={placeKey}
						projects={
							chatProjects?.length && onChatProjectChange ? (
								<ProjectTray
									projects={chatProjects}
									sessions={sessions ?? NO_SESSIONS}
									selected={chatProject?.id}
									onSelect={onChatProjectChange}
								/>
							) : null
						}
						onStart={start}
						planMode={planMode}
						onTogglePlanMode={onTogglePlanMode}
						planModeBusy={startPending}
						startDisabled={
							startPending ||
							pcOffline ||
							modelLoading ||
							(pcHost
								? !WindowsPathSchema.safeParse(pcCwd).success
								: (!chat && loading) || (!chat && !folder.path))
						}
						models={models}
						modelLoadState={modelLoadState}
						modelSwitching={false}
						onLoadModels={loadModelsForFolder}
						onOpenProviders={onOpenProviders}
						onPickModel={onPickModel}
						currentModel={currentModel}
						currentThinkingLevel={currentThinkingLevel}
						commands={chat ? [] : commands}
						onLoadCommands={chat ? undefined : onLoadCommands}
						composerFocusToken={
							(chat ? composerFocusToken || 1 : (composerFocusToken ?? 0)) + failedStarts
						}
						{...(!chat && runOnChoices.length > 0
							? {
									runOn: (
										<RunOnPicker
											hosts={runOnChoices}
											selected={pcHost?.deviceId ?? null}
											onSelect={selectRunOn}
										/>
									),
								}
							: {})}
						remoteFolder={pcHost !== undefined}
						folder={pcHost ? { label: pcCwd, path: pcCwd } : folder}
						branch={
							stagedCheckout && !pcHost
								? {
										name: stagedCheckout.name,
										label: stagedCheckout.name || "New worktree",
										worktree: stagedCheckout.cwd,
									}
								: baseBranch && !pcHost
									? { name: "New worktree", label: "New worktree" }
									: branch
						}
						folderBrowserPath={
							pcHost
								? WindowsPathSchema.safeParse(pcPathTyped).success
									? pcPathTyped
									: pcCwd
								: (folderBrowserPath ?? "")
						}
						folderPathDraft={pcHost ? pcPathDraft : folderPathDraft}
						folderItems={pcHost ? pcFolders : folders}
						branchItems={branches}
						checkoutRepository={repo}
						originRepository={repo?.originRepository}
						explicitCheckout={Boolean(stagedCheckout)}
						defaultBase={repo?.defaultBase}
						worktreeName={stagedCheckout?.create ? stagedCheckout.name : undefined}
						recentFolders={pcHost ? [] : recentFolders}
						onFolderOpen={pcHost ? () => setPcPathDraft(pcCwd) : openFolderBrowser}
						onBranchOpen={() => void loadWorkspace(folder.path, { preserveCurrent: true })}
						onFolderNavigate={navigateFolder}
						onFolderPathDraftChange={pcHost ? setPcPathDraft : handleFolderPathDraftChange}
						onFolderPathSubmit={pcHost ? choosePcFolder : submitFolderPath}
						onFolderChoose={pcHost ? choosePcFolder : chooseFolder}
						onBranchSelect={selectBranch}
						onCreateWorktree={createWorktree}
						{...(canDeleteWorktrees ? { onDeleteWorktree: confirmDeleteWorktree } : {})}
						onWorktreesChanged={async () => {
							await loadWorkspace(folder.path, { preserveCurrent: true });
							await onRefreshSessions?.();
						}}
						folderQuery={pcHost ? "" : folderQuery}
						folderLoading={pcHost ? false : directoryState.loading}
						folderError={pcHost ? null : directoryState.error}
						branchLoading={workspaceState.loading}
						branchError={workspaceState.error}
						baseBranch={baseBranch}
					/>
				</footer>
				{usageShown && !sending ? <SessionUsageBlock reports={usage} /> : null}
			</div>
			{confirmingWorktree && onFetchChanges && onDeleteWorktree ? (
				<DeleteWorktreeDialog
					worktree={confirmingWorktree.worktree}
					sessions={confirmingSessions}
					runningSessionIds={confirmingRunningSessionIds}
					onFetchChanges={onFetchChanges}
					onDelete={async (
						deleteLocalBranch,
						deleteUpstreamBranch,
						forceDeleteLocalBranch,
						forceDeleteWorktree,
					) => {
						const target = confirmingWorktree;
						const outcome = await onDeleteWorktree(
							target.cwd,
							target.worktree.path,
							deleteLocalBranch,
							deleteUpstreamBranch,
							forceDeleteLocalBranch,
							forceDeleteWorktree,
						);
						if (outcome.status === "deleted") {
							setConfirmingWorktree(null);
							// The folder was inside the checkout that is now gone.
							if (folder.path && pathBelongsToRoot(folder.path, target.worktree.path)) {
								commitFolderPath(target.cwd);
							} else {
								void loadWorkspace(folder.path, { preserveCurrent: true });
							}
							await onRefreshSessions?.();
						}
						return outcome;
					}}
					onSelectSession={(sessionId) => onSelectSession?.(sessionId)}
					onNewSessionHere={(cwd) => onNewSessionHere?.(cwd)}
					onClose={() => setConfirmingWorktree(null)}
				/>
			) : null}
		</section>
	);
}
