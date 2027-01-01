import {
	type ChatProject,
	type ExecutionTarget,
	gitHubRefUrl as githubUrl,
	type HistoryAnchor,
	type ImagePart,
	type ModelRef,
	type PlanMode,
	type Project,
	type PromptFile,
	projectPcKey,
	ResolvedHistoryAnchorSchema,
	type SessionExperience,
	type ThinkingLevel,
	type TranscriptSearchQuery,
	TranscriptSearchResultSchema,
} from "@mica/protocol";
import { clsx } from "clsx";
import { AnimatePresence } from "motion/react";
import {
	lazy,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { type AppCommand, AppCommandMenu } from "./components/AppCommandMenu.tsx";
import { ArtifactsPanel } from "./components/ArtifactsPanel.tsx";
import { BranchDialog } from "./components/BranchDialog.tsx";
import { BrowserPanel } from "./components/BrowserPanel.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { CompactDialog } from "./components/CompactDialog.tsx";
import { DesktopHeader, isDesktopShell } from "./components/DesktopHeader.tsx";
import { DevicesPanel } from "./components/DevicesPanel.tsx";
import { FilePanel } from "./components/FilePanel.tsx";
import { GitHubPane, GitHubSessionLinks } from "./components/GitHubSession.tsx";
import { GitPanel } from "./components/GitPanel.tsx";
import { HeaderMoreMenu } from "./components/HeaderMoreMenu.tsx";
import {
	BackGlyph,
	CloseGlyph,
	ProjectGlyph,
	SessionsGlyph,
	StatsGlyph,
	ToolsGlyph,
} from "./components/icons.tsx";
import type { LocalServerActions } from "./components/LocalServerSettings.tsx";
import { MemoryPanel } from "./components/MemoryPanel.tsx";
import { NewProjectView } from "./components/NewProjectView.tsx";
import {
	PanelRail,
	type RailNote,
	type RailPane,
	type RailPanes,
} from "./components/PanelRail.tsx";
import { PcSessionChip } from "./components/PcSessionChip.tsx";
import { PlaceMark } from "./components/PlaceMark.tsx";
import { PlanView } from "./components/PlanView.tsx";
import { ProjectPanel } from "./components/ProjectPanel.tsx";
import { RevertDialog } from "./components/RevertDialog.tsx";
import { ServicesMark } from "./components/ServicesMark.tsx";
import { ServicesPanel } from "./components/ServicesPanel.tsx";
import { SessionSidebar, type SidebarNavigation } from "./components/SessionSidebar.tsx";
import { SessionStartView } from "./components/SessionStartView.tsx";
import { SessionTitleInput } from "./components/SessionTitleInput.tsx";
import { SettingsDialog, type SettingsLeaveGuard } from "./components/SettingsDialog.tsx";
import { StatsPanel } from "./components/StatsPanel.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { UsagePanel } from "./components/UsagePanel.tsx";
import { Banner } from "./components/ui/Banner.tsx";
import { ConfirmDialog } from "./components/ui/ConfirmDialog.tsx";
import { LoadingLine } from "./components/ui/LoadingLine.tsx";
import { PaneEmpty } from "./components/ui/PaneEmpty.tsx";
import { PaneHeader } from "./components/ui/PaneHeader.tsx";
import { Tooltip } from "./components/ui/Tooltip.tsx";
import {
	applyAppearance,
	type ResolvedMode,
	systemMode,
	watchSystemMode,
} from "./lib/appearance.ts";
import { useArtifactsStore } from "./lib/artifacts-store.ts";
import { useBackClose } from "./lib/back-close.ts";
import { useBrowserStore } from "./lib/browser-store.ts";
import type { ConnectionProfile } from "./lib/connections.ts";
import { hasSavedPlanFile, useFilesStore } from "./lib/files-store.ts";
import { useGitStore } from "./lib/git-store.ts";
import { ciFails, useGitHubDetails, useLoadGitHubDetails } from "./lib/github-interactions";
import { useGuiSettings } from "./lib/gui-settings.ts";
import { useLinkRequests } from "./lib/links.ts";
import { latestModelForChanges, thinkingLevelForModel } from "./lib/models.ts";
import { motionDurationMs } from "./lib/motion.ts";
import { watchForReturn } from "./lib/notifications.ts";
import { usePhone } from "./lib/phone.ts";
import { type Place, placeOf, projectPlace } from "./lib/places.ts";
import { deleteProject, leaveProject, setProjectPcAccess } from "./lib/project-actions.ts";
import { projectHome, projectOf, waitingCount } from "./lib/projects.ts";
import { parseSessionRoute, writeSessionRoute } from "./lib/route.ts";
import { isLive, statusTone, visibleServices } from "./lib/services.ts";
import { useServicesStore } from "./lib/services-store.ts";
import {
	readExperience,
	rememberExperience,
	rememberedSession,
	sessionExperience,
} from "./lib/session-experience.ts";
import {
	projectLabel as formatProjectLabel,
	groupSessionsByProject,
	sessionLabel,
	UNKNOWN_PROJECT_KEY,
} from "./lib/sessions.ts";
import { useSwipe } from "./lib/swipe.ts";
import { useTerminalStore } from "./lib/terminal-store.ts";
import { emptyTimeline } from "./lib/timeline.ts";
import { topLayer } from "./lib/top-layer.ts";
import { useHistoryNavigation } from "./lib/transcript-search.ts";
import {
	type ExtensionNotice,
	type OutgoingMessage,
	type PlanExecutionTransition as PlanExecutionTransitionState,
	useStore,
} from "./store.ts";

/** Which side pane is on screen, or `null` for none. */
type PaneKind = RailPane | null;
/** The pane the shell is animating, and which way it is going. */
type PaneMotion = {
	phase: "entering" | "leaving";
	kind: Exclude<PaneKind, null>;
} | null;
const loadTerminalPanel = () => import("./components/TerminalPanel.tsx");
const TerminalPanel = lazy(() =>
	loadTerminalPanel().then(
		({ TerminalPanel }) => ({ default: TerminalPanel }),
		// A tab opened before mica was rebuilt asks for a chunk that is gone.
		() => ({ default: TerminalUnavailable }),
	),
);

function TerminalUnavailable({
	motion,
	onClose,
}: Parameters<typeof import("./components/TerminalPanel.tsx").TerminalPanel>[0]) {
	return (
		<aside
			className="chat-shell__pane terminal-panel"
			data-pane-motion={motion}
			aria-label="Terminal pane"
		>
			<PaneHeader title="Terminal" onClose={onClose} />
			<PaneEmpty
				title="The terminal could not load"
				text="mica was probably updated. Reload the page to open it."
			/>
		</aside>
	);
}

const PANE_WIDTH_STORAGE_KEY = "mica.pane.width";
const CONNECTION_NOTICE_DELAY_MS = 4000;
const DEFAULT_PANE_WIDTH = 700;
/* The project pane opens by itself and holds a list, so it keeps a narrower width of its own. */
const PROJECT_PANE_WIDTH_STORAGE_KEY = "mica.pane.width.project";
const DEFAULT_PROJECT_PANE_WIDTH = 460;
const MIN_PANE_WIDTH = 380;
/** What the chat panel keeps for itself, so dragging can never squeeze it away. */
const MIN_CHAT_WIDTH = 480;
const SIDEBAR_WIDTH_STORAGE_KEY = "mica.sidebar.width";
const DEFAULT_SIDEBAR_WIDTH = 280;
const MIN_SIDEBAR_WIDTH = 232;
const MAX_SIDEBAR_WIDTH = 480;
/** The two 8px strips of ground: one beside the chat panel, one past the pane. */
const SHELL_GUTTERS = 16;
/** The panel rail on the window's right edge, present whether or not a pane is open. */
const RAIL_WIDTH = 80;
/** One arrow key press, matching the file browser's own resize handle. */
const PANE_WIDTH_STEP = 24;

/** Stands in for a session with nothing queued, so the prop keeps one identity. */
const EMPTY_QUEUE: readonly OutgoingMessage[] = [];
const EMPTY_EXTENSION_NOTICES: readonly ExtensionNotice[] = [];

/**
 * The widest the pane may be in a window this wide.
 *
 * On a window with no room left the floor wins, and below 760px the pane is a
 * full-window sheet with no handle at all.
 */
function maxPaneWidth(viewportWidth: number, sidebarWidth: number): number {
	return Math.max(
		MIN_PANE_WIDTH,
		viewportWidth - sidebarWidth - MIN_CHAT_WIDTH - SHELL_GUTTERS - RAIL_WIDTH,
	);
}

function clampPaneWidth(value: number, viewportWidth: number, sidebarWidth: number): number {
	return Math.min(
		maxPaneWidth(viewportWidth, sidebarWidth),
		Math.max(MIN_PANE_WIDTH, Math.round(value)),
	);
}

/** Leaves the chat and a narrowest pane their room, so widening the sidebar never hides either. */
function maxSidebarWidth(viewportWidth: number): number {
	return Math.max(
		MIN_SIDEBAR_WIDTH,
		Math.min(
			MAX_SIDEBAR_WIDTH,
			viewportWidth - MIN_CHAT_WIDTH - MIN_PANE_WIDTH - SHELL_GUTTERS - RAIL_WIDTH,
		),
	);
}

function clampSidebarWidth(value: number, viewportWidth: number): number {
	return Math.min(maxSidebarWidth(viewportWidth), Math.max(MIN_SIDEBAR_WIDTH, Math.round(value)));
}

/**
 * The width the user chose, unclamped.
 *
 * What is stored is the wish, not what fits: a window dragged narrow for a minute must
 * not cost someone the width they picked. The clamp is applied when it is used.
 */
function readStoredWidth(key: string, fallback: number): number {
	try {
		const stored = localStorage.getItem(key);
		const value = stored === null ? fallback : Number(stored);
		return Number.isFinite(value) ? Math.round(value) : fallback;
	} catch {
		return fallback;
	}
}

export type AppProps = {
	connectionName?: string;
	onManageConnections?: () => void;
	/**
	 * The profile the desktop shell connected with. Forwarding a service's port needs
	 * the server address and the credential; a browser tab has neither and cannot
	 * forward.
	 */
	forwardingProfile?: ConnectionProfile;
	/** What Settings can do with the server on this PC. */
	localServer?: LocalServerActions;
	/** At the first open after a setup, because nothing works without a provider. */
	opensOnProviders?: boolean;
	onOpened?: () => void;
};

export function App({
	connectionName = "Local runtime",
	onManageConnections,
	forwardingProfile,
	localServer,
	opensOnProviders = false,
	onOpened,
}: AppProps) {
	useEffect(() => {
		const preload = () => void loadTerminalPanel().catch(() => undefined);
		if ("requestIdleCallback" in window) {
			const id = window.requestIdleCallback(preload);
			return () => window.cancelIdleCallback(id);
		}
		const id = setTimeout(preload, 1000);
		return () => clearTimeout(id);
	}, []);
	const status = useStore((state) => state.status);
	const connectionFailure = useStore((state) => state.connectionFailure);
	/*
	 * A phone drops the socket every time the tab goes to the background, and the
	 * reconnect on return takes about a second. Saying so each time was noise, so the
	 * notice waits for an outage long enough to matter, or for a reported failure.
	 */
	const [connectionNoticeDue, setConnectionNoticeDue] = useState(false);
	useEffect(() => {
		if (status === "open") {
			setConnectionNoticeDue(false);
			return;
		}
		const id = setTimeout(() => setConnectionNoticeDue(true), CONNECTION_NOTICE_DELAY_MS);
		return () => clearTimeout(id);
	}, [status]);
	const client = useStore((state) => state.client);
	const connectionRevision = useStore((state) => state.connectionRevision);
	const {
		navigation: historyNavigation,
		error: historyNavigationError,
		clear: clearHistoryNavigation,
		navigate: navigateHistory,
	} = useHistoryNavigation(client, connectionRevision);
	const searchTranscripts = useCallback(
		async (query: TranscriptSearchQuery) => {
			if (!client) throw new Error("Connect to the server to search transcripts.");
			return TranscriptSearchResultSchema.parse(
				await client.send({ command: "searchTranscripts", ...query }),
			);
		},
		[client],
	);

	const sessions = useStore((state) => state.sessions);
	const archivedSessionIds = useStore((state) => state.archivedSessionIds);
	const sessionFolders = useStore((state) => state.sessionFolders);
	const setSessionFolders = useStore((state) => state.setSessionFolders);
	const sessionsError = useStore((state) => state.sessionsError);
	const sessionsLoaded = useStore((state) => state.sessionsLoaded);
	const recentProjects = useMemo(() => {
		const archived = new Set(archivedSessionIds);
		return (
			groupSessionsByProject(
				sessions.filter(
					(session) => sessionExperience(session) === "code" && !archived.has(session.id),
				),
			)
				.filter((group) => group.key !== UNKNOWN_PROJECT_KEY && !group.pc)
				// One spare, because the start view drops the project already selected.
				.slice(0, 6)
				.map((group) => ({ path: group.key, label: group.label }))
		);
	}, [archivedSessionIds, sessions]);
	const skippedProjects = useStore((state) => state.skippedProjects);

	const selectedSessionId = useStore((state) => state.selectedSessionId);
	const browserOpenToken = useBrowserStore((state) => state.openToken);
	const artifactOpenToken = useArtifactsStore((state) => state.openToken);
	/* Counts, not lists, so a phone's Tools tiles re-render the shell only when one changes. */
	const browserTabCount = useBrowserStore((state) =>
		selectedSessionId ? state.bySession[selectedSessionId]?.tabs.length : undefined,
	);
	const terminalCount = useTerminalStore((state) =>
		selectedSessionId ? state.bySession[selectedSessionId]?.terminals.length : undefined,
	);
	const historyLoaded = useStore((state) => state.historyLoaded);
	const sessionLoadStates = useStore((state) => state.sessionLoadStates);
	// Only the selected one: every other followed session streams into `timelines` too,
	// and reading the whole map re-rendered the app on each of their deltas.
	const selectedTimeline = useStore((state) =>
		selectedSessionId ? state.timelines[selectedSessionId] : undefined,
	);
	const compactedHistory = useStore((state) => state.compactedHistory);
	const branchPoints = useStore((state) => state.branchPoints);
	const states = useStore((state) => state.states);
	const persistedModels = useStore((state) => state.persistedModels);
	const historyAgentRuns = useStore((state) => state.historyAgentRuns);
	const errors = useStore((state) => state.errors);
	const pending = useStore((state) => state.pending);
	const branching = useStore((state) => state.branching);
	const outgoing = useStore((state) => state.outgoing);
	const queued = useStore((state) => state.queued);
	const asks = useStore((state) => state.asks);
	const answerAsk = useStore((state) => state.answerAsk);
	const chatAboutAsk = useStore((state) => state.chatAboutAsk);
	const plans = useStore((state) => state.plans);
	const planApprovals = useStore((state) => state.planApprovals);
	const planModelRoles = useStore((state) => state.planModelRoles);
	const planExecutionTransition = useStore((state) => state.planExecutionTransition);
	const models = useStore((state) => state.models);
	const modelLoadStates = useStore((state) => state.modelLoadStates);
	const newSessionCwd = useStore((state) => state.newSessionCwd);
	const newSessionModels = useStore((state) => state.newSessionModels);
	const newSessionDefaultModel = useStore((state) => state.newSessionDefaultModel);
	const newSessionDefaultThinkingLevel = useStore((state) => state.newSessionDefaultThinkingLevel);
	const newSessionModelLoadState = useStore((state) => state.newSessionModelLoadState);
	const modelSwitching = useStore((state) => state.modelSwitching);

	const selectSession = useStore((state) => state.selectSession);
	const sendPrompt = useStore((state) => state.sendPrompt);
	const warmSession = useStore((state) => state.warmSession);
	const abort = useStore((state) => state.abort);
	const removeQueued = useStore((state) => state.removeQueued);
	const dismissError = useStore((state) => state.dismissError);
	const extensionNotices = useStore((state) => state.extensionNotices);
	const dismissExtensionNotices = useStore((state) => state.dismissExtensionNotices);
	const listDirectories = useStore((state) => state.listDirectories);
	const listCheckouts = useStore((state) => state.listCheckouts);
	const gitChanges = useStore((state) => state.gitChanges);
	const deleteWorktree = useStore((state) => state.deleteWorktree);
	const refreshSessions = useStore((state) => state.refreshSessions);
	const createWorktree = useStore((state) => state.createWorktree);
	const getBranchPoints = useStore((state) => state.getBranchPoints);
	const loadModelsForDirectory = useStore((state) => state.loadModelsForDirectory);
	const loadNewSessionDataForDirectory = useStore((state) => state.loadNewSessionDataForDirectory);
	const bootstrapNewSession = useStore((state) => state.bootstrapNewSession);
	const createSession = useStore((state) => state.createSession);
	const continueOnPc = useStore((state) => state.continueOnPc);
	const pcHosts = useStore((state) => state.pcHosts);
	const pcAccess = useStore((state) => state.pcAccess);
	const thisPcId = useStore((state) => state.thisPc?.deviceId);
	const revokePcAccess = useStore((state) => state.revokePcAccess);
	const branch = useStore((state) => state.branch);
	const restoredDraft = useStore((state) => state.restoredDraft);
	const consumeRestoredDraft = useStore((state) => state.consumeRestoredDraft);
	const loadOlder = useStore((state) => state.loadOlder);
	const loadingOlder = useStore((state) => state.loadingOlder);
	const hasOlder = useStore((state) => state.hasOlder);
	const resolveApproval = useStore((state) => state.resolveApproval);
	const setProjectTrust = useStore((state) => state.setProjectTrust);
	const setApprovalGate = useStore((state) => state.setApprovalGate);
	const forgetApprovals = useStore((state) => state.forgetApprovals);
	const stats = useStore((state) => state.stats);
	const turnRecords = useStore((state) => state.turnRecords);
	const revertTurnId = useStore((state) => state.revertTurnId);
	const revertPreview = useStore((state) => state.revertPreview);
	const revertBusy = useStore((state) => state.revertBusy);
	const revertError = useStore((state) => state.revertError);
	const loadTurnRecords = useStore((state) => state.loadTurnRecords);
	const openRevert = useStore((state) => state.openRevert);
	const closeRevert = useStore((state) => state.closeRevert);
	const applyRevert = useStore((state) => state.applyRevert);
	const usage = useStore((state) => state.usage);
	const usageLoading = useStore((state) => state.usageLoading);
	const usageError = useStore((state) => state.usageError);
	const loadUsage = useStore((state) => state.loadUsage);
	const quotaSamples = useStore((state) => state.quotaSamples);
	const quotaSampleTurns = useStore((state) => state.quotaSampleTurns);
	const quotaSamplesLoading = useStore((state) => state.quotaSamplesLoading);
	const quotaSamplesError = useStore((state) => state.quotaSamplesError);
	const loadQuotaSamples = useStore((state) => state.loadQuotaSamples);
	const usageHistory = useStore((state) => state.usageHistory);
	const usageHistoryLoading = useStore((state) => state.usageHistoryLoading);
	const usageHistoryError = useStore((state) => state.usageHistoryError);
	const loadUsageHistory = useStore((state) => state.loadUsageHistory);
	const commands = useStore((state) => state.commands);
	const loadCommands = useStore((state) => state.loadCommands);
	const newSessionCommands = useStore((state) => state.newSessionCommands);
	const loadCommandsForDirectory = useStore((state) => state.loadCommandsForDirectory);
	const renameSession = useStore((state) => state.renameSession);
	const setSessionArchived = useStore((state) => state.setSessionArchived);
	const deleteSession = useStore((state) => state.deleteSession);
	const fetchSubagentTranscript = useStore((state) => state.fetchSubagentTranscript);
	const activity = useStore((state) => state.activity);
	const awaiting = useStore((state) => state.awaiting);
	const unseenSessionResults = useStore((state) => state.unseenSessionResults);
	const settings = useStore((state) => state.settings);
	const settingsError = useStore((state) => state.settingsError);
	const loadSettingsForDirectory = useStore((state) => state.loadSettingsForDirectory);
	const setSettingForDirectory = useStore((state) => state.setSettingForDirectory);
	const loadSettings = useStore((state) => state.loadSettings);
	const loadDevices = useStore((state) => state.loadDevices);
	const setSetting = useStore((state) => state.setSetting);
	const loadModels = useStore((state) => state.loadModels);
	const setModel = useStore((state) => state.setModel);
	const compact = useStore((state) => state.compact);
	const loadStats = useStore((state) => state.loadStats);
	const steer = useStore((state) => state.steer);
	const loadPlan = useStore((state) => state.loadPlan);
	const setPlanMode = useStore((state) => state.setPlanMode);
	const resolvePlanApproval = useStore((state) => state.resolvePlanApproval);
	const loadPlanModelRoles = useStore((state) => state.loadPlanModelRoles);
	const followUp = useStore((state) => state.followUp);
	const filesOpen = useFilesStore((state) => state.panelOpen);
	const planFilePathForSession = useStore((state) =>
		selectedSessionId ? state.planFilePaths[selectedSessionId] : undefined,
	);
	const hasSavedPlanFileForSession = useFilesStore((state) =>
		state.artifactsRoot !== null ? hasSavedPlanFile(state.children[state.artifactsRoot]) : false,
	);
	const selectedFileStatuses = useStore((state) =>
		selectedSessionId ? state.fileStatuses[selectedSessionId] : undefined,
	);
	const openFilePanel = useFilesStore((state) => state.openPanel);
	const closeFilePanel = useFilesStore((state) => state.closePanel);
	const loadFileRoots = useFilesStore((state) => state.loadRoots);
	const gitByCwd = useGitStore((state) => state.byCwd);
	const setGitCwd = useGitStore((state) => state.setCwd);
	const refreshGit = useGitStore((state) => state.refresh);
	const forgetGit = useGitStore((state) => state.forget);
	const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
	const [deletingSession, setDeletingSession] = useState<{ id: string; label: string } | null>(
		null,
	);

	const [deletingProject, setDeletingProject] = useState<Project | null>(null);
	const projects = useStore((state) => state.projects);
	/*
	 * The start page, for a session, for a new project as "project", or for a chat in a project:
	 * on the project's own page, with its panes, or on the plain page with the project chosen.
	 */
	const [newSessionOpen, setNewSessionOpen] = useState<
		boolean | "project" | { projectId: string; ownPage: boolean }
	>(false);
	const startIn = typeof newSessionOpen === "object" ? newSessionOpen : undefined;
	const pageProject = startIn?.ownPage
		? projects.find(({ id }) => id === startIn.projectId)
		: undefined;
	const chatProjects = useMemo(
		() => projects.filter((project): project is ChatProject => project.experience === "chat"),
		[projects],
	);
	const chatProject = chatProjects.find(({ id }) => id === startIn?.projectId);
	/* A project's page has no session, so its panes read through the project's own id. */
	const openId = pageProject?.id ?? selectedSessionId;
	const artifactCount = useArtifactsStore((state) =>
		openId ? state.bySession[openId]?.artifacts.length : undefined,
	);
	const membership = projectOf(projects, openId);
	const project = membership?.project;
	const projectThread = membership?.thread;
	/* Set for a conversation inside a project, and not for what the project opens on. */
	const parentProject = project && projectHome(project) !== openId ? project : undefined;
	/* Opens with a project's conversations until the user closes it, then stays closed. */
	const projectPaneDismissed = useRef(false);

	type Dialog = "none" | "branch" | "compact" | "stats" | "usage" | "settings" | "devices";
	const [dialog, setDialogState] = useState<Dialog>("none");
	const dialogRef = useRef(dialog);
	dialogRef.current = dialog;
	/*
	 * Whether Settings sits in the frame is decided once, when it opens. Switching to the
	 * phone modal mid-edit would unmount an unsaved MCP or skill draft without asking.
	 */
	const [settingsFramed, setSettingsFramed] = useState(false);
	const framedSettings = dialog === "settings" && settingsFramed;
	const settingsGuard = useRef<SettingsLeaveGuard>((proceed) => proceed());
	/* Every way out of Settings except its own close asks before an unsaved edit is lost. */
	const setDialog = useCallback((next: Dialog) => {
		if (next !== "settings" && dialogRef.current === "settings") {
			settingsGuard.current(() => setDialogState(next));
		} else setDialogState(next);
	}, []);
	const [surface, setSurface] = useState<
		| "plan"
		| "transcript"
		| "git"
		| "github"
		| "terminal"
		| "services"
		| "browser"
		| "memory"
		| "artifacts"
		| "project"
	>("transcript");
	const [terminalTargetId, setTerminalTargetId] = useState<string | null>(null);
	const [experience, setExperience] = useState<SessionExperience>(readExperience);
	const selectedSummary = sessions.find((session) => session.id === selectedSessionId);
	const activeExperience =
		!newSessionOpen && selectedSummary ? sessionExperience(selectedSummary) : experience;
	const chat = activeExperience === "chat";
	useEffect(() => {
		if (newSessionOpen || !selectedSummary) return;
		const next = sessionExperience(selectedSummary);
		setExperience(next);
		rememberExperience(next, selectedSummary.id);
	}, [newSessionOpen, selectedSummary]);
	const [startingCwd, setStartingCwd] = useState<string | null>(null);
	// A submitted prompt still goes to its new session after the user navigates away.
	const startAttempt = useRef<symbol | null>(null);
	/* Abandoning a start in flight gives the next one a fresh start view, not the busy one. */
	const [startViewKey, setStartViewKey] = useState(0);
	const dismissStart = useCallback(() => {
		if (startAttempt.current !== null) setStartViewKey((key) => key + 1);
		startAttempt.current = null;
		setStartingCwd(null);
	}, []);
	const [newSessionModel, setNewSessionModel] = useState<ModelRef>();
	const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ThinkingLevel>();
	const [newSessionModelPicked, setNewSessionModelPicked] = useState(false);
	const [newSessionPlanMode, setNewSessionPlanMode] = useState<PlanMode>("none");
	const [newSessionError, setNewSessionError] = useState<string | null>(null);
	/*
	 * `#/s/<id>` names the open session, so a reload, back and forward, and a copied link
	 * all land on it. Archived sessions can still be opened, so only a deleted one clears it.
	 */
	useEffect(() => {
		let applied = false;
		const applyRoute = (): void => {
			const state = useStore.getState();
			if (!state.sessionsLoaded || state.sessionsError) return;
			// Set first: the store writes below notify the subscription synchronously.
			const firstRoute = !applied;
			applied = true;
			const id =
				parseSessionRoute(window.location.hash) ??
				(firstRoute ? rememberedSession(readExperience(), state.sessions) : null);
			dismissStart();
			setNewSessionOpen(false);
			if (id !== null && state.sessions.some((session) => session.id === id)) {
				void state.selectSession(id);
			} else {
				writeSessionRoute(null, true);
				useStore.setState({ selectedSessionId: null });
			}
		};
		applyRoute();
		const unsubscribe = useStore.subscribe((state, previous) => {
			if (!applied) {
				applyRoute();
				return;
			}
			if (state.sessions === previous.sessions) return;
			const id = parseSessionRoute(window.location.hash);
			if (
				id !== null &&
				previous.sessions.some((session) => session.id === id) &&
				!state.sessions.some((session) => session.id === id)
			) {
				writeSessionRoute(null, true);
				useStore.setState({ selectedSessionId: null });
			}
		});
		window.addEventListener("popstate", applyRoute);
		return () => {
			unsubscribe();
			window.removeEventListener("popstate", applyRoute);
		};
	}, [dismissStart]);
	const mode = useGuiSettings((state) => state.mode);
	const preferredMode = useSyncExternalStore(watchSystemMode, systemMode);
	const shownMode = mode === "system" ? preferredMode : mode;
	const desktop = isDesktopShell();
	const accentColor = useGuiSettings((state) => state.accentColor);
	const setGuiSetting = useGuiSettings((state) => state.setGuiSetting);
	const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
	const [mobilePaneMenuOpen, setMobilePaneMenuOpen] = useState(false);
	const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
	const phone = usePhone();
	const sidebarMenuButtonRef = useRef<HTMLButtonElement>(null);
	const statsAnchorRef = useRef<HTMLButtonElement>(null);
	const [composerFocusToken, setComposerFocusToken] = useState(0);
	/* A reply was asked for by name, which an open question has to make room for. */
	const [replyToken, setReplyToken] = useState(0);
	const previousFileSession = useRef<{
		sessionId: string | null;
		cwd: string | undefined;
		planFilePath: string | undefined;
	}>({
		sessionId: null,
		cwd: undefined,
		planFilePath: undefined,
	});
	const paneOpen = filesOpen || surface !== "transcript";
	const paneKind: PaneKind = filesOpen ? "files" : surface === "transcript" ? null : surface;
	/*
	 * The pane animates in and out, and CSS cannot animate an element that is no longer
	 * there. So a closing pane stays mounted for the length of the leave animation, and
	 * the shell remembers which one it was.
	 *
	 * Worked out while rendering rather than in an effect: an effect runs after the
	 * commit that already dropped the pane, which unmounts it for one frame and then
	 * mounts it again to animate. Deciding here means the first commit after the click
	 * already holds the leaving pane.
	 *
	 * Swapping files for the plan is not a move: the box stays where it is and only its
	 * contents change, so no phase is set and no slide replays.
	 */
	const [paneMotion, setPaneMotion] = useState<PaneMotion>(null);
	const previousPaneKind = useRef<PaneKind>(paneKind);
	if (previousPaneKind.current !== paneKind) {
		const previous = previousPaneKind.current;
		previousPaneKind.current = paneKind;
		if (previous === null && paneKind !== null)
			setPaneMotion({ phase: "entering", kind: paneKind });
		else if (previous !== null && paneKind === null)
			setPaneMotion({ phase: "leaving", kind: previous });
		else setPaneMotion(null);
	}
	/*
	 * Clear the unread count in the tab title when the person comes back.
	 *
	 * Owned here rather than by the module that writes the count, so the listener has an
	 * owner that can take it down again.
	 */
	useEffect(() => watchForReturn(), []);

	/* Drop the phase once the animation has run, which is what unmounts a leaving pane. */
	useEffect(() => {
		if (paneMotion === null) return;
		const timer = window.setTimeout(() => setPaneMotion(null), motionDurationMs("pane"));
		return () => window.clearTimeout(timer);
	}, [paneMotion]);
	const renderedPaneKind = paneKind ?? (paneMotion?.phase === "leaving" ? paneMotion.kind : null);
	const [retainedPlanSessionId, setRetainedPlanSessionId] = useState<string | null>(null);
	if (renderedPaneKind === "plan" && retainedPlanSessionId !== selectedSessionId)
		setRetainedPlanSessionId(selectedSessionId);

	/*
	 * The pane's width, dragged from the gutter between it and the chat.
	 *
	 * Held here rather than in either pane component, because the files pane and the plan
	 * pane are the same box in the layout and share the one width. The value reaches CSS
	 * as `--pane-width` on the shell, which is also what the enter and leave animations
	 * read, so a resized pane slides to and from its own width.
	 *
	 * Two numbers, not one: `chosenPaneWidth` is what the user dragged to and what is
	 * stored, `paneWidth` is that fitted to the window we have. Storing the fitted number
	 * would mean a window dragged narrow for a minute quietly costs someone the width
	 * they picked.
	 *
	 * The variable is written to the DOM rather than passed as a `style` prop, and a drag
	 * writes it on every pointer move without touching state. A state update per move
	 * would re-render the whole transcript for one number that only CSS reads. It also
	 * means an unrelated re-render mid-drag cannot put the old width back, because React
	 * never owns this property.
	 */
	const [toolPaneWidth, setToolPaneWidth] = useState(() =>
		readStoredWidth(PANE_WIDTH_STORAGE_KEY, DEFAULT_PANE_WIDTH),
	);
	const [projectPaneWidth, setProjectPaneWidth] = useState(() =>
		readStoredWidth(PROJECT_PANE_WIDTH_STORAGE_KEY, DEFAULT_PROJECT_PANE_WIDTH),
	);
	const projectPaneShown = renderedPaneKind === "project";
	const chosenPaneWidth = projectPaneShown ? projectPaneWidth : toolPaneWidth;
	const setChosenPaneWidth = projectPaneShown ? setProjectPaneWidth : setToolPaneWidth;
	const [chosenSidebarWidth, setChosenSidebarWidth] = useState(() =>
		readStoredWidth(SIDEBAR_WIDTH_STORAGE_KEY, DEFAULT_SIDEBAR_WIDTH),
	);
	const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
	const [paneResizing, setPaneResizing] = useState(false);
	const [sidebarResizing, setSidebarResizing] = useState(false);
	const paneResizeRef = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
	const sidebarResizeRef = useRef<{ startX: number; startWidth: number; width: number } | null>(
		null,
	);
	const shellRef = useRef<HTMLDivElement>(null);
	const sidebarWidth = clampSidebarWidth(chosenSidebarWidth, viewportWidth);
	const paneWidth = clampPaneWidth(chosenPaneWidth, viewportWidth, sidebarWidth);
	useLayoutEffect(() => {
		shellRef.current?.style.setProperty("--sidebar-width", `${sidebarWidth}px`);
	}, [sidebarWidth]);
	useEffect(() => {
		try {
			localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(chosenSidebarWidth));
		} catch {
			// Remembering the width is optional.
		}
	}, [chosenSidebarWidth]);
	useLayoutEffect(() => {
		shellRef.current?.style.setProperty("--pane-width", `${paneWidth}px`);
	}, [paneWidth]);
	useEffect(() => {
		try {
			localStorage.setItem(PANE_WIDTH_STORAGE_KEY, String(toolPaneWidth));
			localStorage.setItem(PROJECT_PANE_WIDTH_STORAGE_KEY, String(projectPaneWidth));
		} catch {
			// Remembering the width is optional.
		}
	}, [projectPaneWidth, toolPaneWidth]);
	useEffect(() => {
		const onResize = () => setViewportWidth(window.innerWidth);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	const beginPaneResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		paneResizeRef.current = { startX: event.clientX, startWidth: paneWidth, width: paneWidth };
		setPaneResizing(true);
	};
	const movePaneResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const resize = paneResizeRef.current;
		if (!resize) return;
		// The pane is on the right, so dragging left widens it.
		const next = clampPaneWidth(
			resize.startWidth - (event.clientX - resize.startX),
			viewportWidth,
			sidebarWidth,
		);
		resize.width = next;
		shellRef.current?.style.setProperty("--pane-width", `${next}px`);
	};
	/* The drag is over: state catches up with the DOM, which stores and reports it. */
	const endPaneResize = (): void => {
		const resize = paneResizeRef.current;
		paneResizeRef.current = null;
		setPaneResizing(false);
		if (resize) setChosenPaneWidth(resize.width);
	};
	const resizePaneWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
		let next: number | undefined;
		switch (event.key) {
			case "ArrowLeft":
				next = paneWidth + PANE_WIDTH_STEP;
				break;
			case "ArrowRight":
				next = paneWidth - PANE_WIDTH_STEP;
				break;
			case "Home":
				next = maxPaneWidth(viewportWidth, sidebarWidth);
				break;
			case "End":
				next = MIN_PANE_WIDTH;
				break;
			default:
				return;
		}
		event.preventDefault();
		setChosenPaneWidth(clampPaneWidth(next, viewportWidth, sidebarWidth));
	};
	const paneHandle = (
		<div
			className={clsx("chat-shell__pane-handle", paneResizing && "chat-shell__pane-handle--active")}
			role="separator"
			aria-label="Resize the side pane"
			aria-orientation="vertical"
			aria-valuemin={MIN_PANE_WIDTH}
			aria-valuemax={maxPaneWidth(viewportWidth, sidebarWidth)}
			aria-valuenow={paneWidth}
			tabIndex={0}
			onKeyDown={resizePaneWithKeyboard}
			onPointerDown={beginPaneResize}
			onPointerMove={movePaneResize}
			onPointerUp={endPaneResize}
			onPointerCancel={endPaneResize}
			onLostPointerCapture={endPaneResize}
		/>
	);
	/* The same drag as the pane's, mirrored: the sidebar is on the left, so dragging right widens it. */
	const beginSidebarResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		sidebarResizeRef.current = {
			startX: event.clientX,
			startWidth: sidebarWidth,
			width: sidebarWidth,
		};
		setSidebarResizing(true);
	};
	const moveSidebarResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const resize = sidebarResizeRef.current;
		if (!resize) return;
		const next = clampSidebarWidth(
			resize.startWidth + (event.clientX - resize.startX),
			viewportWidth,
		);
		resize.width = next;
		const shell = shellRef.current;
		shell?.style.setProperty("--sidebar-width", `${next}px`);
		shell?.style.setProperty(
			"--pane-width",
			`${clampPaneWidth(chosenPaneWidth, viewportWidth, next)}px`,
		);
	};
	const endSidebarResize = (): void => {
		const resize = sidebarResizeRef.current;
		sidebarResizeRef.current = null;
		setSidebarResizing(false);
		if (resize) setChosenSidebarWidth(resize.width);
	};
	const resizeSidebarWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
		let next: number | undefined;
		switch (event.key) {
			case "ArrowRight":
				next = sidebarWidth + PANE_WIDTH_STEP;
				break;
			case "ArrowLeft":
				next = sidebarWidth - PANE_WIDTH_STEP;
				break;
			case "Home":
				next = MIN_SIDEBAR_WIDTH;
				break;
			case "End":
				next = maxSidebarWidth(viewportWidth);
				break;
			default:
				return;
		}
		event.preventDefault();
		setChosenSidebarWidth(clampSidebarWidth(next, viewportWidth));
	};
	const sidebarHandle = (
		<div
			className={clsx(
				"chat-shell__sidebar-handle",
				sidebarResizing && "chat-shell__sidebar-handle--active",
			)}
			role="separator"
			aria-label="Resize the sidebar"
			aria-orientation="vertical"
			aria-valuemin={MIN_SIDEBAR_WIDTH}
			aria-valuemax={maxSidebarWidth(viewportWidth)}
			aria-valuenow={sidebarWidth}
			title="Drag to resize, double-click to reset"
			tabIndex={0}
			onKeyDown={resizeSidebarWithKeyboard}
			onDoubleClick={() => setChosenSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
			onPointerDown={beginSidebarResize}
			onPointerMove={moveSidebarResize}
			onPointerUp={endSidebarResize}
			onPointerCancel={endSidebarResize}
			onLostPointerCapture={endSidebarResize}
		/>
	);
	/* A PC session's server folder is a scratch directory; its files are on the PC. */
	const selectedSessionCwd = selectedSessionId
		? sessions.find((session) => session.id === selectedSessionId && !session.target)?.cwd
		: undefined;

	const closePane = useCallback(() => {
		const wasOpen = filesOpen || surface !== "transcript";
		setMobilePaneMenuOpen(false);
		setTerminalTargetId(null);
		if (filesOpen) closeFilePanel();
		if (surface !== "transcript") setSurface("transcript");
		if (wasOpen) setComposerFocusToken((token) => token + 1);
	}, [closeFilePanel, filesOpen, surface]);
	useEffect(() => {
		if (!chat) return;
		if (filesOpen) closeFilePanel();
		if (["plan", "git", "github", "terminal", "services"].includes(surface))
			setSurface("transcript");
	}, [chat, filesOpen, closeFilePanel, surface]);
	const switchExperience = useCallback(
		(next: SessionExperience) => {
			if (next === activeExperience) return;
			rememberExperience(activeExperience, newSessionOpen ? null : selectedSessionId);
			const id = rememberedSession(next, sessions);
			useStore.setState({
				newSessionModelLoadState: "idle",
				newSessionDefaultModel: undefined,
				newSessionDefaultThinkingLevel: undefined,
				settings: null,
				settingsCwd: null,
				settingsExperience: next,
			});
			setExperience(next);
			rememberExperience(next);
			closePane();
			dismissStart();
			setNewSessionError(null);
			setNewSessionModelPicked(false);
			setNewSessionOpen(id === null);
			writeSessionRoute(id);
			if (id) void selectSession(id);
			else useStore.setState({ selectedSessionId: null });
			if (next === "code" && id === null) {
				if (newSessionCwd) void loadNewSessionDataForDirectory(newSessionCwd);
				else void bootstrapNewSession();
			}
			setComposerFocusToken((token) => token + 1);
		},
		[
			activeExperience,
			bootstrapNewSession,
			closePane,
			dismissStart,
			loadNewSessionDataForDirectory,
			newSessionCwd,
			newSessionOpen,
			selectedSessionId,
			selectSession,
			sessions,
		],
	);
	/*
	 * Stable callbacks for children that call them from an effect. Passing the store
	 * action inline would give a new identity each render and loop the effect.
	 */
	const loadModelsStable = useCallback(() => void loadModels(), [loadModels]);
	const loadStatsStable = useCallback(() => loadStats(), [loadStats]);
	const loadUsageStable = useCallback((force?: boolean) => void loadUsage(force), [loadUsage]);
	const loadQuotaSamplesStable = useCallback(() => void loadQuotaSamples(), [loadQuotaSamples]);
	const loadUsageHistoryStable = useCallback(
		(days?: number) => void loadUsageHistory(days),
		[loadUsageHistory],
	);
	const loadCommandsStable = useCallback(() => loadCommands(), [loadCommands]);
	const loadCommandsForDirectoryStable = useCallback(
		() => loadCommandsForDirectory(),
		[loadCommandsForDirectory],
	);
	const loadNewSessionDataStable = useCallback(
		(cwd: string) => {
			if (cwd === useStore.getState().newSessionCwd) return;
			return loadNewSessionDataForDirectory(cwd);
		},
		[loadNewSessionDataForDirectory],
	);

	const closeMobileSidebar = useCallback(() => {
		setMobileSidebarOpen(false);
		if (mobileSidebarOpen)
			window.requestAnimationFrame(() => sidebarMenuButtonRef.current?.focus());
	}, [mobileSidebarOpen]);
	const openStartPage = useCallback(
		(page: Exclude<typeof newSessionOpen, false>) => {
			writeSessionRoute(null);
			closeMobileSidebar();
			closePane();
			dismissStart();
			setNewSessionModel(undefined);
			setNewSessionThinkingLevel(undefined);
			setNewSessionModelPicked(false);
			setNewSessionPlanMode("none");
			setNewSessionError(null);
			setNewSessionOpen(page);
		},
		[closeMobileSidebar, closePane, dismissStart],
	);
	const openNewSession = useCallback(() => {
		openStartPage(true);
		rememberExperience(activeExperience, null);
		setComposerFocusToken((token) => token + 1);
		if (chat) {
			void loadModelsForDirectory(undefined, "chat");
		} else if (status === "open" && selectedSessionCwd) {
			void loadNewSessionDataForDirectory(selectedSessionCwd);
		} else if (status === "open" && !newSessionCwd) {
			void bootstrapNewSession();
		}
	}, [
		activeExperience,
		chat,
		loadModelsForDirectory,
		bootstrapNewSession,
		loadNewSessionDataForDirectory,
		newSessionCwd,
		openStartPage,
		selectedSessionCwd,
		status,
	]);
	const openNewProject = useCallback(() => openStartPage("project"), [openStartPage]);
	const openNewSessionHere = useCallback(
		(cwd: string) => {
			openStartPage(true);
			void loadNewSessionDataForDirectory(cwd);
		},
		[loadNewSessionDataForDirectory, openStartPage],
	);
	const closeNewSession = useCallback(() => {
		dismissStart();
		setNewSessionOpen(false);
		writeSessionRoute(selectedSessionId);
		setNewSessionError(null);
		if (!chat && status === "open" && selectedSessionCwd)
			void loadSettingsForDirectory(selectedSessionCwd);
	}, [chat, dismissStart, loadSettingsForDirectory, selectedSessionCwd, selectedSessionId, status]);

	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "n") return;
			event.preventDefault();
			openNewSession();
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [openNewSession]);

	const openFiles = useCallback(() => {
		if (chat) return;
		setSurface("transcript");
		openFilePanel();
	}, [chat, openFilePanel]);

	const openPlan = useCallback(() => {
		if (chat) return;
		closeFilePanel();
		setSurface("plan");
	}, [chat, closeFilePanel]);

	const openGit = useCallback(() => {
		if (chat) return;
		closeFilePanel();
		setSurface("git");
	}, [chat, closeFilePanel]);
	const openTerminal = useCallback(() => {
		if (chat) return;
		closeFilePanel();
		setTerminalTargetId(null);
		setSurface("terminal");
	}, [chat, closeFilePanel]);
	const openServiceTerminal = useCallback(
		(terminalId: string) => {
			closeFilePanel();
			setTerminalTargetId(terminalId);
			setSurface("terminal");
		},
		[closeFilePanel],
	);
	const openServices = useCallback(() => {
		if (chat) return;
		closeFilePanel();
		setSurface("services");
	}, [chat, closeFilePanel]);
	/* A transcript row asks the services store to show its process; the pane opens on it. */
	const serviceRevealToken = useServicesStore((state) => state.revealToken);
	const seenServiceReveal = useRef(serviceRevealToken);
	useEffect(() => {
		if (serviceRevealToken === seenServiceReveal.current) return;
		seenServiceReveal.current = serviceRevealToken;
		openServices();
	}, [serviceRevealToken, openServices]);
	/* A string, so a log line arriving on some service does not re-render the shell. */
	const servicesNote = useServicesStore((state) => {
		const visible = visibleServices(
			state.services,
			selectedSessionId,
			selectedSessionId ? state.projects[selectedSessionId] : undefined,
		);
		const crashed = visible.filter(
			(service) => service.kind === "service" && statusTone(service) === "failed",
		).length;
		if (crashed > 0) return `${crashed} crashed`;
		const live = visible.filter(isLive).length;
		return live > 0 ? `${live} running` : "";
	});

	const openBrowser = useCallback(() => {
		closeFilePanel();
		setSurface("browser");
	}, [closeFilePanel]);

	const openMemory = useCallback(() => {
		closeFilePanel();
		setSurface("memory");
	}, [closeFilePanel]);

	const openProject = useCallback(() => {
		projectPaneDismissed.current = false;
		closeFilePanel();
		setSurface("project");
	}, [closeFilePanel]);
	const dismissPane = useCallback(() => {
		if (paneKind === "project") projectPaneDismissed.current = true;
		closePane();
	}, [closePane, paneKind]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: acts on arriving at a conversation, not on a pane closing.
	useEffect(() => {
		if (!project) {
			if (surface === "project") setSurface("transcript");
		} else if (
			!phone &&
			(!newSessionOpen || pageProject) &&
			paneKind === null &&
			!projectPaneDismissed.current
		)
			openProject();
	}, [newSessionOpen, phone, project?.id, selectedSessionId]);
	const openProjectPage = useCallback(
		(projectId: string) => {
			openStartPage({ projectId, ownPage: true });
			useStore.setState({ selectedSessionId: null });
			// An artifact can lead here from Code.
			setExperience("chat");
			rememberExperience("chat", null);
			setComposerFocusToken((token) => token + 1);
			void loadModelsForDirectory(undefined, "chat");
			if (!phone && !projectPaneDismissed.current) openProject();
		},
		[loadModelsForDirectory, openProject, openStartPage, phone],
	);

	const cycleMode = useCallback(() => {
		setGuiSetting("mode", mode === "dark" ? "light" : mode === "light" ? "system" : "dark");
	}, [mode, setGuiSetting]);
	const setMode = useCallback((next: ResolvedMode) => setGuiSetting("mode", next), [setGuiSetting]);
	useLayoutEffect(() => {
		applyAppearance({ mode: shownMode, accent: accentColor });
	}, [accentColor, shownMode]);
	const selectFromSidebar = useCallback(
		(sessionId: string) => {
			clearHistoryNavigation();
			closeMobileSidebar();
			const target = projectOf(useStore.getState().projects, sessionId)?.project;
			if (target?.id === sessionId) {
				openProjectPage(sessionId);
				return;
			}
			if (!phone && !projectPaneDismissed.current && target) openProject();
			else closePane();
			setNewSessionOpen(false);
			dismissStart();
			void selectSession(sessionId);
		},
		[
			clearHistoryNavigation,
			closeMobileSidebar,
			closePane,
			dismissStart,
			openProject,
			openProjectPage,
			phone,
			selectSession,
		],
	);
	const linkedSession = useLinkRequests((state) => state.session);
	useEffect(() => {
		if (!linkedSession) return;
		useLinkRequests.setState({ session: null });
		selectFromSidebar(linkedSession.id);
	}, [linkedSession, selectFromSidebar]);
	const linkedArtifact = useLinkRequests((state) => state.artifact);
	useEffect(() => {
		if (!linkedArtifact || !openId) return;
		useLinkRequests.setState({ artifact: null });
		const { id, version, index } = linkedArtifact;
		useArtifactsStore.getState().requestOpen(openId, id, version, index);
	}, [linkedArtifact, openId]);
	/* The panel takes the file itself once it is there. */
	const linkedProjectFile = useLinkRequests((state) => state.projectFile);
	useEffect(() => {
		if (linkedProjectFile) openProject();
	}, [linkedProjectFile, openProject]);
	const navigateSearchResult = useCallback(
		async (anchor: HistoryAnchor) => {
			closeMobileSidebar();
			closePane();
			setNewSessionOpen(false);
			dismissStart();
			await navigateHistory(anchor, async (target) => {
				if (!client) throw new Error("Reconnect to open this search result.");
				await selectSession(target.sessionId);
				return ResolvedHistoryAnchorSchema.parse(
					await client.send({ command: "resolveHistoryAnchor", anchor: target }),
				);
			});
		},
		[client, closeMobileSidebar, closePane, dismissStart, navigateHistory, selectSession],
	);

	useEffect(() => {
		if (!mobileSidebarOpen) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || topLayer()) return;
			event.preventDefault();
			closeMobileSidebar();
		};
		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	}, [closeMobileSidebar, mobileSidebarOpen]);

	useEffect(() => {
		if (!paneOpen) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || topLayer()) return;
			event.preventDefault();
			dismissPane();
		};
		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	}, [dismissPane, paneOpen]);
	useBackClose(mobileSidebarOpen, closeMobileSidebar);
	useBackClose(paneOpen, closePane);

	/*
	 * On a phone the drawer and the panes follow a horizontal swipe: right on the chat pulls
	 * the drawer out, left puts it away, and right on a pane sends it back off the edge.
	 * The drag writes styles straight onto the element, so a frame never waits on React.
	 */
	useSwipe(shellRef, phone && !framedSettings, (target, direction) => {
		const shell = shellRef.current;
		const sidebar = document.getElementById("session-sidebar");
		if (!shell || !sidebar) return null;
		const drawerTo = (offset: number, width: number) => {
			shell.dataset.swiping = "";
			shell.style.setProperty("--drawer-progress", String(1 + offset / width));
			sidebar.style.visibility = "visible";
			sidebar.style.transform = `translateX(${offset}px)`;
		};
		const letDrawerGo = () => {
			delete shell.dataset.swiping;
			shell.style.removeProperty("--drawer-progress");
			sidebar.style.visibility = "";
			sidebar.style.transform = "";
		};
		if (mobileSidebarOpen) {
			if (direction !== -1 || !target.closest(".chat-shell__sidebar, .chat-shell__scrim"))
				return null;
			const width = sidebar.offsetWidth;
			return {
				width,
				move: (offset) => drawerTo(-offset, width),
				release: (commit) => {
					letDrawerGo();
					if (commit) closeMobileSidebar();
				},
			};
		}
		const pane = target.closest<HTMLElement>(".chat-shell__pane");
		if (direction !== 1) return null;
		if (pane) {
			const width = pane.offsetWidth;
			return {
				width,
				move: (offset) => {
					shell.dataset.swiping = "";
					pane.style.transform = `translateX(${offset}px)`;
				},
				release: (commit) => {
					delete shell.dataset.swiping;
					pane.style.transform = "";
					if (commit) closePane();
				},
			};
		}
		if (paneOpen || !target.closest(".chat-shell__main")) return null;
		const width = sidebar.offsetWidth;
		return {
			width,
			move: (offset) => drawerTo(offset - width, width),
			release: (commit) => {
				letDrawerGo();
				if (commit) setMobileSidebarOpen(true);
			},
		};
	});

	/* Still the trigger for the git refresh below, now that the files pane has no unread dot. */
	const fileStatusSnapshot = selectedFileStatuses ? JSON.stringify(selectedFileStatuses) : "";

	/*
	 * The services store mirrors this connection. A new revision drops what the old one
	 * held, forwardings included; an open socket fills it with one list call.
	 */
	useEffect(() => {
		useServicesStore
			.getState()
			.bind(client, connectionRevision, status === "open", useStore.getState().ensureSessionLive);
	}, [client, connectionRevision, status]);
	const forwardingServerUrl = forwardingProfile?.serverUrl;
	const forwardingCredential = forwardingProfile?.credential;
	useEffect(() => {
		useServicesStore
			.getState()
			.configureForwarding(
				forwardingServerUrl !== undefined && forwardingCredential !== undefined
					? { serverUrl: forwardingServerUrl, credential: forwardingCredential }
					: null,
			);
	}, [forwardingServerUrl, forwardingCredential]);

	/*
	 * Learn this session's roots as soon as it is opened.
	 *
	 * A `local://` link in a message has to resolve against the artifacts root, and
	 * waiting until the panel is opened would leave every link inert until then — which
	 * is backwards, since clicking one is the usual way the panel gets opened.
	 */
	useEffect(() => {
		const previous = previousFileSession.current;
		const sessionChanged = previous.sessionId !== selectedSessionId;
		const checkoutChanged = !sessionChanged && previous.cwd !== selectedSessionCwd;
		const planChanged = previous.planFilePath !== planFilePathForSession;
		previousFileSession.current = {
			sessionId: selectedSessionId,
			cwd: selectedSessionCwd,
			planFilePath: planFilePathForSession,
		};

		if (chat || !selectedSessionId) {
			useFilesStore.getState().forgetSession();
			return;
		}
		if (checkoutChanged) useFilesStore.getState().forgetSession();
		if (sessionChanged || checkoutChanged || (planChanged && planFilePathForSession)) {
			void loadFileRoots();
		}
	}, [chat, loadFileRoots, planFilePathForSession, selectedSessionCwd, selectedSessionId]);

	useEffect(() => {
		const cwd = chat || !selectedSessionId ? null : (selectedSessionCwd ?? null);
		forgetGit();
		setGitCwd(cwd);
	}, [chat, forgetGit, selectedSessionCwd, selectedSessionId, setGitCwd]);

	const timeline = selectedTimeline ?? emptyTimeline();

	/*
	 * Turn records are read on selection and again when the agent goes idle, which is
	 * when a new one has just been written. They are only needed by a control you have
	 * to hover to see, so nothing streams them.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: `streaming` is the trigger, not a value the effect reads.
	useEffect(() => {
		if (!selectedSessionId || status !== "open") return;
		void loadTurnRecords();
	}, [loadTurnRecords, selectedSessionId, status, timeline.streaming]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: These values trigger refreshes after agent edits.
	useEffect(() => {
		if (chat || !selectedSessionId || !selectedSessionCwd || status !== "open") return;
		const timer = window.setTimeout(() => void refreshGit(selectedSessionCwd), 400);
		return () => window.clearTimeout(timer);
	}, [
		chat,
		fileStatusSnapshot,
		refreshGit,
		selectedSessionCwd,
		selectedSessionId,
		status,
		timeline.streaming,
	]);

	const selectedSession = selectedSessionId
		? sessions.find((session) => session.id === selectedSessionId)
		: undefined;
	const gitEntry = selectedSessionCwd ? gitByCwd[selectedSessionCwd] : undefined;
	/* `worktree` names a linked worktree, not a branch, and is unset in the main checkout. */
	const branchLabel =
		(gitEntry?.changes?.status === "repo" ? gitEntry.changes.branch : undefined) ??
		selectedSession?.worktree;
	const gitCount =
		gitEntry?.changes?.status === "repo"
			? new Set(gitEntry.changes.changes.map((change) => change.path)).size
			: 0;
	const selectedState = selectedSessionId ? states[selectedSessionId] : undefined;
	const selectedStats = selectedSessionId ? stats[selectedSessionId] : undefined;
	const currentModel =
		selectedState?.model ??
		latestModelForChanges(timeline.modelChanges) ??
		(selectedSessionId ? persistedModels[selectedSessionId] : undefined);
	const currentThinkingLevel =
		selectedState?.thinkingLevel ?? thinkingLevelForModel(currentModel, timeline.modelChanges);
	const contextPercent =
		selectedState?.contextUsage?.percent ?? selectedStats?.contextUsage?.percent;
	// Surface context in the header only when it is close enough to full to act on.
	const headerContextLabel =
		contextPercent !== undefined && contextPercent >= 80
			? `${contextPercent.toFixed(0)}% context`
			: null;
	/* A folder without git has no branch to name it by, so its own name stands in. */
	const folderLabel = selectedSession
		? (selectedSession.target?.cwd ??
			formatProjectLabel(selectedSession.repoRoot ?? selectedSession.cwd))
		: undefined;
	const headerLocation =
		chat || (project && !projectThread)
			? undefined
			: phone && project
				? project.name
				: selectedSession?.target
					? folderLabel
					: (branchLabel ?? (gitEntry?.changes ? folderLabel : undefined));
	/*
	 * With nothing selected, the new-session page IS the landing page.
	 *
	 * It used to be an empty "pick a session" panel, which left `settingsTargetCwd`
	 * undefined. Settings still rendered, because the new-session bootstrap had already
	 * fetched a snapshot, so the panel looked live while every write fell through to a
	 * path that returns without sending anything. Landing on the new-session page gives
	 * the whole shell a working directory from the first paint.
	 *
	 * The start surface is the one the user asked for. `showNewSession` is what is drawn
	 * now, which the starting transition takes over for a moment.
	 *
	 * The model-default effect below keys on the asked-for value, not the drawn one. A
	 * failed start sets `newSessionError` in its catch, and the transition ending would
	 * otherwise re-run that effect and wipe the message before it is ever read.
	 */
	const newSessionSurfaceActive = newSessionOpen !== false || selectedSessionId === null;
	/* Nothing to look at beside a conversation that does not exist yet, so no panes either. */
	const panesOffered = !newSessionSurfaceActive || pageProject !== undefined;
	const showNewSession = startingCwd === null && newSessionSurfaceActive;
	const settingsTargetCwd = chat
		? undefined
		: showNewSession
			? (newSessionCwd ?? selectedSession?.cwd)
			: selectedSession?.cwd;
	const openDevices = useCallback(() => setDialog("devices"), [setDialog]);
	useEffect(() => {
		if (dialog !== "devices") return;
		void loadDevices().catch(() => undefined);
	}, [dialog, loadDevices]);
	const [onProviders, setOnProviders] = useState(false);
	const openSettings = useCallback(() => {
		setOnProviders(false);
		if (dialogRef.current !== "settings") setSettingsFramed(window.innerWidth > 760);
		setDialog("settings");
	}, [setDialog]);
	const openProviders = useCallback(() => {
		openSettings();
		setOnProviders(true);
	}, [openSettings]);
	useEffect(() => {
		if (!opensOnProviders) return;
		openProviders();
		onOpened?.();
	}, [opensOnProviders, openProviders, onOpened]);
	/*
	 * Reloaded when the socket comes back, not only when the panel opens.
	 *
	 * A read in flight across a reconnect is dropped, and this effect used to have no
	 * reason to run again: the panel had already been cleared, so it sat on "Loading
	 * settings…" for as long as it stayed open.
	 */
	useEffect(() => {
		if (dialog !== "settings" || status !== "open") return;
		if (chat) void loadSettingsForDirectory(undefined, "chat");
		else if (settingsTargetCwd) void loadSettingsForDirectory(settingsTargetCwd);
		else if (selectedSessionId) void loadSettings();
	}, [
		chat,
		dialog,
		loadSettings,
		loadSettingsForDirectory,
		selectedSessionId,
		settingsTargetCwd,
		status,
	]);
	useEffect(() => {
		if (!newSessionSurfaceActive || newSessionModelPicked) return;
		setNewSessionModel(newSessionDefaultModel ?? currentModel);
		setNewSessionThinkingLevel(
			newSessionDefaultModel !== undefined ? newSessionDefaultThinkingLevel : currentThinkingLevel,
		);
		setNewSessionError(null);
	}, [
		currentModel,
		newSessionDefaultModel,
		newSessionDefaultThinkingLevel,
		newSessionModelPicked,
		currentThinkingLevel,
		newSessionSurfaceActive,
	]);

	const effectiveNewSessionModel = newSessionModelPicked
		? newSessionModel
		: (newSessionDefaultModel ?? (chat ? undefined : currentModel));
	const effectiveNewSessionThinkingLevel = newSessionModelPicked
		? newSessionThinkingLevel
		: newSessionDefaultModel !== undefined
			? newSessionDefaultThinkingLevel
			: chat
				? undefined
				: currentThinkingLevel;
	const modelLoadSettled =
		newSessionModelLoadState === "ready" ||
		newSessionModelLoadState === "error" ||
		newSessionModelLoadState === "refreshing";
	const shouldApplyNewSessionModel =
		newSessionModelPicked ||
		(modelLoadSettled && (newSessionDefaultModel !== undefined || currentModel !== undefined));
	const startNewSession = useCallback(
		async (
			cwd: string | undefined,
			text: string,
			images: ImagePart[],
			files: PromptFile[],
			target?: ExecutionTarget,
			repoRoot?: string,
			repositoryId?: string,
			ownsCheckout?: boolean,
		): Promise<void> => {
			const attempt = Symbol();
			startAttempt.current = attempt;
			setNewSessionError(null);
			setNewSessionOpen((page) => page || true);
			setStartingCwd(cwd ?? "");
			try {
				const sessionId = await createSession(
					cwd,
					activeExperience,
					target,
					undefined,
					repoRoot,
					repositoryId,
					ownsCheckout,
					chat ? chatProject?.id : undefined,
				);
				if (shouldApplyNewSessionModel && effectiveNewSessionModel) {
					await setModel(
						effectiveNewSessionModel.provider,
						effectiveNewSessionModel.id,
						{
							...(effectiveNewSessionThinkingLevel
								? { thinkingLevel: effectiveNewSessionThinkingLevel }
								: {}),
						},
						sessionId,
					);
				}
				if (activeExperience === "code" && newSessionPlanMode === "plan") {
					await setPlanMode("plan", { sessionId });
				}
				/*
				 * sendPrompt writes pending and outgoing synchronously, before its first await, so
				 * by the time this promise exists ChatView already has the message to draw.
				 * Clearing the transition after the call rather than after the await is what stops
				 * the handover flashing an empty transcript.
				 */
				const sending = sendPrompt(text, images, sessionId, files);
				if (startAttempt.current === attempt) {
					if (activeExperience === "code") setNewSessionPlanMode("none");
					setStartingCwd(null);
					setNewSessionOpen(false);
				}
				await sending;
			} catch (error) {
				if (startAttempt.current !== attempt) return;
				setStartingCwd(null);
				setNewSessionError(error instanceof Error ? error.message : String(error));
				throw error;
			} finally {
				if (startAttempt.current === attempt) startAttempt.current = null;
			}
		},
		[
			activeExperience,
			chat,
			chatProject?.id,
			createSession,
			effectiveNewSessionModel,
			effectiveNewSessionThinkingLevel,
			newSessionPlanMode,
			sendPrompt,
			setModel,
			setPlanMode,
			shouldApplyNewSessionModel,
		],
	);
	const selectedPlan = selectedSessionId
		? (plans[selectedSessionId] ?? selectedState?.plan)
		: undefined;
	const selectedPlanApproval = selectedSessionId ? planApprovals[selectedSessionId] : undefined;
	const planMode = selectedPlan?.mode ?? "none";
	const planDecisionPending =
		selectedPlanApproval !== undefined || selectedPlan?.awaitingApproval !== undefined;
	const planAvailable =
		planDecisionPending ||
		planMode === "plan" ||
		Boolean(planFilePathForSession) ||
		Boolean(selectedPlan?.content?.trim()) ||
		hasSavedPlanFileForSession;
	const openPlanTab = useCallback(() => {
		if (!planAvailable) return;
		openPlan();
	}, [openPlan, planAvailable]);
	const activeExecutionTransition =
		planExecutionTransition?.planningSessionId === selectedSessionId
			? planExecutionTransition
			: null;
	const [planModeSyncing, setPlanModeSyncing] = useState(false);
	const planBusy = Boolean(
		timeline.streaming ||
			selectedState?.isStreaming ||
			selectedState?.isCompacting ||
			selectedState?.backgroundAgentIds?.length ||
			selectedState?.queuedMessageCount ||
			(selectedSessionId &&
				(pending[selectedSessionId] ||
					outgoing[selectedSessionId]?.length ||
					queued[selectedSessionId]?.length)) ||
			activeExecutionTransition,
	);
	const togglePlanMode = () => {
		if (chat) return;
		if (planBusy || planModeSyncing) return;
		const mode = planMode === "plan" ? "none" : "plan";
		setPlanModeSyncing(true);
		void setPlanMode(mode, {
			...(mode === "plan" && selectedPlan?.workflow ? { workflow: selectedPlan.workflow } : {}),
		})
			.catch(() => undefined)
			.finally(() => setPlanModeSyncing(false));
		if (mode === "plan") setSurface("transcript");
	};
	const warmSelectedSession = useCallback(() => {
		if (!selectedSessionId) return;
		void warmSession(selectedSessionId).catch(() => undefined);
	}, [selectedSessionId, warmSession]);

	const seenDraftSessions = useRef(new Set<string>());
	useEffect(() => {
		if (
			!selectedSessionId ||
			!selectedPlanApproval ||
			seenDraftSessions.current.has(selectedSessionId)
		)
			return;
		seenDraftSessions.current.add(selectedSessionId);
		openPlan();
	}, [openPlan, selectedSessionId, selectedPlanApproval]);

	/*
	 * The execution-start event selects a real child while its approval RPC remains
	 * in flight. Its retained transition marker distinguishes that automatic handoff
	 * from ordinary session selection, so the child opens on its live transcript.
	 */
	useEffect(() => {
		if (
			planExecutionTransition &&
			selectedSessionId !== planExecutionTransition.planningSessionId
		) {
			setSurface("transcript");
		}
	}, [planExecutionTransition, selectedSessionId]);
	useEffect(() => {
		if (browserOpenToken === 0) return;
		closeFilePanel();
		setSurface("browser");
	}, [browserOpenToken, closeFilePanel]);
	useEffect(() => {
		if (artifactOpenToken === 0) return;
		closeFilePanel();
		setSurface("artifacts");
	}, [artifactOpenToken, closeFilePanel]);
	useEffect(() => {
		useArtifactsStore
			.getState()
			.setVisible(paneKind === "artifacts" ? openId : null, paneKind === "artifacts");
	}, [paneKind, openId]);
	/*
	 * The rail's one verb. Clicking the lit cell closes it; clicking any other cell
	 * swaps the pane's contents and moves the lit state.
	 */
	const toggleRailPane = useCallback(
		(kind: RailPane) => {
			if (chat && ["plan", "files", "git", "github", "terminal", "services"].includes(kind)) return;
			setMobilePaneMenuOpen(false);
			if (paneKind === kind) {
				dismissPane();
				return;
			}
			switch (kind) {
				case "project":
					openProject();
					break;
				case "plan":
					openPlanTab();
					break;
				case "files":
					openFiles();
					break;
				case "git":
					openGit();
					break;
				case "github":
					closeFilePanel();
					setSurface("github");
					break;
				case "terminal":
					openTerminal();
					break;
				case "services":
					openServices();
					break;
				case "browser":
					openBrowser();
					break;
				case "artifacts":
					closeFilePanel();
					setSurface("artifacts");
					break;
				case "memory":
					openMemory();
					break;
			}
		},
		[
			chat,
			closeFilePanel,
			dismissPane,
			openBrowser,
			openFiles,
			openGit,
			openMemory,
			openPlanTab,
			openProject,
			openServices,
			openTerminal,
			paneKind,
		],
	);
	const [settingsNavHost, setSettingsNavHost] = useState<HTMLDivElement | null>(null);
	const [settingsPageHost, setSettingsPageHost] = useState<HTMLDivElement | null>(null);
	useLoadGitHubDetails();
	const githubFailures = useGitHubDetails(
		(state) =>
			selectedSession?.githubLinks?.filter(
				(ref) => ref.kind === "pull" && ciFails(state.items[githubUrl(ref)]),
			).length ?? 0,
	);
	const githubPrimary =
		selectedSession?.githubLinks?.find((ref) => ref.kind === "pull") ??
		selectedSession?.githubLinks?.[0];
	const githubDrag = useGitHubDetails((state) => state.drag);
	/* Reading the list needs no agent, and it decides whether Artifacts stands on the rail. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: a session that joins or leaves a project has another list.
	useEffect(() => {
		if (status === "open" && openId) void useArtifactsStore.getState().load(openId);
	}, [openId, project?.id, status]);
	/* A PC session's files, git and shells are on the PC, out of the server's reach. */
	const pcTarget = showNewSession ? undefined : selectedSession?.target;
	const sessionOpen = selectedSessionId !== null;
	const servicesFailed = servicesNote.endsWith("crashed");
	const onPc: RailNote | undefined = pcTarget && { text: `On ${pcTarget.deviceName}` };
	const needsSession: RailNote | undefined = sessionOpen ? undefined : { text: "Needs a session" };
	const counted = (count: number | undefined, one: string): RailNote | undefined =>
		count ? { text: `${count} ${count === 1 ? one : `${one}s`}` } : undefined;
	const panes: RailPanes = {
		project: project && {
			available: true,
			pinned: true,
			badge: { count: paneKind === "project" ? 0 : waitingCount(project), tone: "waiting" },
		},
		...(chat
			? {}
			: {
					git: {
						available: !pcTarget,
						pinned: true,
						badge: { count: gitCount },
						note: onPc ?? counted(gitCount, "file"),
					},
					files: { available: !pcTarget, pinned: true, note: onPc },
					terminal: {
						available: sessionOpen && !pcTarget,
						pinned: true,
						note: onPc ?? needsSession ?? counted(terminalCount, "shell"),
					},
					plan: {
						available: planAvailable,
						holds: true,
						note: planAvailable ? undefined : { text: "No plan yet" },
					},
					github: {
						available: sessionOpen,
						holds: githubPrimary !== undefined,
						badge: { count: githubFailures, tone: "failure" },
						note:
							githubFailures > 0
								? { text: `${githubFailures} failing`, failure: true }
								: githubPrimary
									? { text: `#${githubPrimary.number}` }
									: needsSession,
					},
					services: {
						available: sessionOpen,
						holds: servicesNote !== "",
						note:
							needsSession ??
							(servicesNote ? { text: servicesNote, failure: servicesFailed } : undefined),
					},
				}),
		browser: {
			available: sessionOpen,
			holds: !!browserTabCount,
			note: needsSession ?? counted(browserTabCount, "tab"),
		},
		artifacts: {
			available: true,
			pinned: chat,
			holds: !!artifactCount,
			note: artifactCount ? { text: `${artifactCount} saved` } : undefined,
		},
		/* A project's memory is a tab of its own pane. */
		memory: project ? undefined : { available: sessionOpen, pinned: chat, note: needsSession },
	};
	const cannotOpen = (kind: RailPane) => !panesOffered || !panes[kind]?.available;
	const paneStranded =
		paneKind !== null &&
		(!panesOffered || (pcTarget !== undefined && ["files", "git", "terminal"].includes(paneKind)));
	useEffect(() => {
		if (paneStranded) closePane();
	}, [closePane, paneStranded]);
	const [commandMenuOpen, setCommandMenuOpen] = useState(false);
	const sidebarNavigationRef = useRef<SidebarNavigation>(null);
	const transcriptSearchRef = useRef<() => void>(null);
	useEffect(() => {
		const handleCommandMenu = (event: KeyboardEvent): void => {
			if (event.isComposing || event.repeat) return;
			const target = event.target;
			const editable =
				target instanceof HTMLElement &&
				(target.isContentEditable ||
					target instanceof HTMLInputElement ||
					target instanceof HTMLTextAreaElement ||
					target instanceof HTMLSelectElement);
			if (
				((event.ctrlKey || event.metaKey) && event.key === "/") ||
				(event.key === "?" && !editable && !event.ctrlKey && !event.metaKey && !event.altKey)
			) {
				event.preventDefault();
				setCommandMenuOpen(true);
			}
		};
		window.addEventListener("keydown", handleCommandMenu);
		return () => window.removeEventListener("keydown", handleCommandMenu);
	}, []);
	const sessionCommandsAvailable =
		selectedSessionId !== null &&
		!showNewSession &&
		!activeExecutionTransition &&
		startingCwd === null;
	const appCommands: AppCommand[] = [
		{ label: "New session", shortcut: "Mod+N", run: openNewSession },
		{ label: "New project", run: openNewProject },
		{
			label: "Search sessions",
			shortcut: "Mod+K",
			run: () => sidebarNavigationRef.current?.focusSearch(),
		},
		{
			label: "Find in transcript",
			shortcut: "Mod+F",
			disabled: !sessionCommandsAvailable,
			run: () => transcriptSearchRef.current?.(),
		},
		{ label: "Open project", disabled: cannotOpen("project"), run: openProject },
		{ label: "Open changes", disabled: cannotOpen("git"), run: openGit },
		{ label: "Open files", disabled: cannotOpen("files"), run: openFiles },
		{ label: "Open terminal", disabled: cannotOpen("terminal"), run: openTerminal },
		{ label: "Open browser", disabled: cannotOpen("browser"), run: openBrowser },
		{ label: "Open plan", disabled: cannotOpen("plan"), run: openPlanTab },
		{ label: "Open memory", disabled: cannotOpen("memory"), run: openMemory },
		{ label: "Close pane", disabled: !paneOpen, run: dismissPane },
		{ label: "Settings", run: openSettings },
		{ label: "Devices", run: openDevices },
		{ label: "Cycle light / dark mode", run: cycleMode },
		{
			label: "Toggle plan mode",
			disabled: !sessionCommandsAvailable || planBusy || planModeSyncing,
			run: togglePlanMode,
		},
		{
			label: "Previous session",
			shortcut: "Alt+↑",
			run: () => sidebarNavigationRef.current?.navigate(-1, false),
		},
		{
			label: "Next session",
			shortcut: "Alt+↓",
			run: () => sidebarNavigationRef.current?.navigate(1, false),
		},
		{
			label: "Previous session needing attention",
			shortcut: "Alt+Shift+↑",
			run: () => sidebarNavigationRef.current?.navigate(-1, true),
		},
		{
			label: "Next session needing attention",
			shortcut: "Alt+Shift+↓",
			run: () => sidebarNavigationRef.current?.navigate(1, true),
		},
		{
			label: "Compact now",
			disabled:
				!sessionCommandsAvailable ||
				historyNavigation?.anchor.sessionId === selectedSessionId ||
				timeline.streaming ||
				selectedState?.isCompacting === true,
			run: () => void compact(),
		},
		{
			label: "Compact with instructions",
			disabled:
				!sessionCommandsAvailable ||
				historyNavigation?.anchor.sessionId === selectedSessionId ||
				timeline.streaming ||
				selectedState?.isCompacting === true,
			run: () => setDialog("compact"),
		},
		{
			label: "Stop the turn",
			shortcut: "Escape",
			disabled: !sessionCommandsAvailable || !timeline.streaming,
			run: () => void abort(),
		},
	].filter(
		(command) =>
			!chat ||
			!["Open files", "Open changes", "Open terminal", "Open plan", "Toggle plan mode"].includes(
				command.label,
			),
	);
	const headerPlace: Place | undefined = pageProject
		? projectPlace(pageProject)
		: newSessionSurfaceActive || !selectedSession
			? undefined
			: placeOf(selectedSession, projects);
	const headerMark = headerPlace ? (
		<PlaceMark placeKey={headerPlace.key} title={headerPlace.name} />
	) : null;
	const startTitle =
		newSessionOpen === "project"
			? "New project"
			: (pageProject?.name ?? (chat ? "New chat" : "New session"));

	const thisPcOnline = !!thisPcId && pcHosts.some(({ deviceId }) => deviceId === thisPcId);
	const sessionsHere = sessions.filter(
		({ id, target }) => thisPcOnline && target?.deviceId === thisPcId && pcAccess[id] === "granted",
	);
	const projectsHere = projects.filter(
		({ id }) => thisPcOnline && pcAccess[projectPcKey(id, thisPcId)] === "granted",
	);

	return (
		<div
			className={clsx("chat-shell-frame", desktop && "chat-shell-frame--desktop")}
			data-github-drag={githubDrag ?? undefined}
		>
			{commandMenuOpen ? (
				<AppCommandMenu commands={appCommands} onClose={() => setCommandMenuOpen(false)} />
			) : null}
			<DesktopHeader
				status={status}
				connectionName={connectionName}
				onManageConnections={
					onManageConnections ? () => settingsGuard.current(onManageConnections) : undefined
				}
				onManageDevices={openDevices}
				{...(thisPcOnline && sessionsHere.length + projectsHere.length > 0
					? {
							pcWork: {
								names: [...sessionsHere.map(sessionLabel), ...projectsHere.map(({ name }) => name)],
								onStop: () => {
									for (const { id } of sessionsHere) void revokePcAccess(id).catch(() => undefined);
									for (const { id } of projectsHere)
										void setProjectPcAccess(id, thisPcId, false).catch(() => undefined);
								},
							},
						}
					: {})}
			/>
			<div
				ref={shellRef}
				className={clsx(
					"chat-shell",
					framedSettings && "chat-shell--settings",
					paneOpen && "chat-shell--pane-open",
					paneMotion !== null && "chat-shell--pane-moving",
					(paneResizing || sidebarResizing) && "chat-shell--pane-resizing",
				)}
			>
				<div className="frame-session-sidebar" inert={framedSettings}>
					<SessionSidebar
						key={activeExperience}
						experience={activeExperience}
						onExperienceChange={switchExperience}
						navigationRef={sidebarNavigationRef}
						sessions={sessions}
						selectedSessionId={panesOffered ? openId : null}
						loaded={sessionsLoaded}
						error={sessionsError}
						skippedProjects={skippedProjects}
						activity={activity}
						awaiting={awaiting}
						unseenSessionResults={unseenSessionResults}
						asks={asks}
						mobileOpen={mobileSidebarOpen}
						onSelect={selectFromSidebar}
						onSearchTranscripts={searchTranscripts}
						onNavigateAnchor={(anchor) => void navigateSearchResult(anchor)}
						onNewSession={openNewSession}
						newSessionOpen={!panesOffered && newSessionOpen !== "project"}
						onNewSessionHere={openNewSessionHere}
						onOpenSettings={openSettings}
						settingsOpen={dialog === "settings"}
						mode={shownMode}
						onSetMode={setMode}
						connectionName={connectionName}
						archivedSessionIds={archivedSessionIds}
						onSetSessionArchived={setSessionArchived}
						sessionFolders={sessionFolders}
						setSessionFolders={setSessionFolders}
						projects={projects}
						onNewProject={openNewProject}
						onDeleteProject={setDeletingProject}
						onDeleteSession={deleteSession}
						onManageConnections={onManageConnections}
						onManageDevices={openDevices}
						status={status}
						onRename={renameSession}
						onListCheckouts={listCheckouts}
						onFetchChanges={gitChanges}
						onDeleteWorktree={deleteWorktree}
						onRefreshSessions={refreshSessions}
					/>
				</div>
				<div className="frame-settings-nav-host" ref={setSettingsNavHost} inert={!framedSettings} />
				{sidebarHandle}
				{phone ? (
					<button
						type="button"
						className="chat-shell__scrim"
						aria-label="Close session menu"
						inert={!mobileSidebarOpen}
						onClick={closeMobileSidebar}
					/>
				) : null}

				<main className="chat-shell__main frame-settings-card">
					<div className="frame-transcript" inert={framedSettings}>
						<header className="chat-shell__header">
							{phone && parentProject && !newSessionSurfaceActive ? (
								<button
									type="button"
									className="chat-shell__menu-button"
									aria-label={`Back to ${parentProject.name}`}
									onClick={() => selectFromSidebar(projectHome(parentProject))}
								>
									<BackGlyph />
								</button>
							) : (
								<button
									ref={sidebarMenuButtonRef}
									type="button"
									className="chat-shell__menu-button"
									aria-controls="session-sidebar"
									aria-expanded={mobileSidebarOpen}
									aria-label="Open sessions"
									onClick={() => setMobileSidebarOpen(true)}
								>
									<SessionsGlyph />
								</button>
							)}

							{startingCwd !== null || showNewSession ? (
								<div className="chat-shell__header-title">
									{headerMark}
									<p className="chat-shell__header-title-name">{startTitle}</p>
								</div>
							) : activeExecutionTransition ? (
								<div className="chat-shell__header-title">
									{headerMark}
									<p className="chat-shell__header-title-name">Starting execution session</p>
									{headerLocation ? (
										<p className="chat-shell__header-title-meta">{headerLocation}</p>
									) : null}
								</div>
							) : selectedSession ? (
								phone &&
								renamingSessionId !== selectedSession.id &&
								historyNavigation?.anchor.sessionId !== selectedSessionId ? (
									/* A phone has no room for a row of controls, so the title opens them. */
									<button
										type="button"
										className="chat-shell__header-title chat-shell__header-title--button"
										onClick={() => setSessionMenuOpen(true)}
									>
										{headerMark}
										<span className="chat-shell__header-title-name">
											{selectedSession.title ?? selectedSession.preview ?? "empty session"}
										</span>
										{headerLocation ? (
											<span className="chat-shell__header-title-meta">{headerLocation}</span>
										) : null}
									</button>
								) : (
									<div className="chat-shell__header-title">
										{headerMark}
										{renamingSessionId === selectedSession.id ? (
											<SessionTitleInput
												key={selectedSession.id}
												title={selectedSession.title ?? ""}
												onRename={(title) => renameSession(selectedSession.id, title)}
												onClose={() => setRenamingSessionId(null)}
											/>
										) : (
											<p className="chat-shell__header-title-name">
												{parentProject ? (
													<>
														<button
															type="button"
															className="chat-shell__crumb"
															onClick={() => selectFromSidebar(projectHome(parentProject))}
														>
															{parentProject.name}
														</button>
														<span className="chat-shell__crumb-rule">/</span>
													</>
												) : null}
												{selectedSession.title ?? selectedSession.preview ?? "empty session"}
											</p>
										)}
										{headerLocation ? (
											<p className="chat-shell__header-title-meta">{headerLocation}</p>
										) : null}
									</div>
								)
							) : null}

							{phone && project && (pageProject || !newSessionSurfaceActive) ? (
								<button
									type="button"
									className="chat-shell__panes-button chat-shell__project-button"
									aria-label="Project"
									onClick={() => toggleRailPane("project")}
								>
									<ProjectGlyph />
									{waitingCount(project) > (projectThread?.state === "waiting" ? 1 : 0) ? (
										<span className="chat-shell__project-waiting" />
									) : null}
								</button>
							) : null}
							{panesOffered ? (
								<button
									type="button"
									className="chat-shell__panes-button"
									aria-expanded={mobilePaneMenuOpen}
									aria-label="Toggle tools"
									onClick={() => setMobilePaneMenuOpen((open) => !open)}
								>
									<ToolsGlyph />
								</button>
							) : null}
							{showNewSession && selectedSessionId !== null ? (
								<Tooltip content="Close" delay={200}>
									<button
										type="button"
										className="chat-shell__new-session-close"
										aria-label="Close new session"
										onClick={closeNewSession}
									>
										<CloseGlyph />
									</button>
								</Tooltip>
							) : null}

							{selectedSession &&
							!activeExecutionTransition &&
							!showNewSession &&
							startingCwd === null ? (
								<div className="chat-shell__header-right">
									{/*
									 * What the header keeps is what is true of the session, never what
									 * can be done to it: identity on the left, then what it is serving,
									 * how full it is, and the overflow. A phone keeps the identity and
									 * the linked PR as one round button; its stats are a sheet row.
									 */}
									{!chat ? (
										<GitHubSessionLinks
											key={`${connectionRevision}:${selectedSession.id}`}
											sessionId={selectedSession.id}
											open={paneKind === "github"}
											onToggle={() => toggleRailPane("github")}
										/>
									) : null}
									{selectedSession.target ? (
										<PcSessionChip sessionId={selectedSession.id} target={selectedSession.target} />
									) : !chat ? (
										<ServicesMark
											sessionId={selectedSessionId}
											open={paneKind === "services"}
											onToggle={() => toggleRailPane("services")}
										/>
									) : null}
									{!chat && !phone ? (
										<Tooltip content="Session stats" delay={200}>
											<button
												ref={statsAnchorRef}
												type="button"
												className="chat-shell__stats-chip"
												aria-label="Session stats"
												aria-expanded={dialog === "stats"}
												onClick={() => setDialog(dialog === "stats" ? "none" : "stats")}
											>
												<StatsGlyph />
												{headerContextLabel ? (
													<span className="chat-shell__stats-context">{headerContextLabel}</span>
												) : null}
											</button>
										</Tooltip>
									) : null}
									{historyNavigation?.anchor.sessionId !== selectedSessionId ? (
										<HeaderMoreMenu
											open={sessionMenuOpen}
											onOpenChange={setSessionMenuOpen}
											title={selectedSession.title ?? selectedSession.preview ?? "empty session"}
											streaming={timeline.streaming}
											compacting={selectedState?.isCompacting === true}
											gated={timeline.gated}
											onCompact={() => void compact()}
											onCompactWithInstructions={() => setDialog("compact")}
											onRename={() => setRenamingSessionId(selectedSession.id)}
											deletes={project && !parentProject ? "project" : "session"}
											onDelete={() =>
												project && !parentProject
													? setDeletingProject(project)
													: setDeletingSession({
															id: selectedSession.id,
															label: sessionLabel(selectedSession),
														})
											}
											onBranch={() => setDialog("branch")}
											continueOn={
												chat
													? []
													: pcHosts.filter(
															(host) =>
																host.allowed && host.deviceId !== selectedSession.target?.deviceId,
														)
											}
											onContinueOn={(host) => void continueOnPc(selectedSession.id, host)}
											onLeaveProject={
												projectThread?.added
													? () => void leaveProject(selectedSession.id)
													: undefined
											}
											onServices={chat || selectedSession.target ? undefined : openServices}
											onUsage={chat ? undefined : () => setDialog("usage")}
											onStats={chat ? undefined : () => setDialog("stats")}
											onToggleGate={(enabled) => void setApprovalGate(enabled)}
										/>
									) : null}
								</div>
							) : null}
						</header>

						{/*
						 * Say when the socket is down.
						 *
						 * The client keeps retrying on its own, and it reports a failure only once
						 * per run of failures, so the transcript could sit there looking idle while
						 * nothing could reach the server. The status is always true, so this reads
						 * it rather than the failure.
						 */}
						{status !== "open" && (connectionNoticeDue || connectionFailure) ? (
							<div className="chat-shell__notice">
								<Banner mark={status === "connecting" ? "ambient" : "blocked"}>
									{status === "connecting"
										? "Reconnecting to the server…"
										: connectionFailure
											? "The server is not answering. Trying again."
											: "The connection dropped. Trying again."}
								</Banner>
							</div>
						) : null}
						{pageProject ? (
							<Toasts
								notices={extensionNotices[""] ?? EMPTY_EXTENSION_NOTICES}
								error={undefined}
								onDismissNotices={(ids) => dismissExtensionNotices("", ids)}
								onDismissError={() => undefined}
							/>
						) : null}
						{historyNavigationError ? (
							<div className="chat-shell__notice">
								<Banner mark="failed">{historyNavigationError}</Banner>
							</div>
						) : null}

						{/*
						 * The start view draws the session while it opens, and a start that fails hands
						 * back to it with its staged worktree intact, so a retry does not create another.
						 */}
						{newSessionOpen === "project" ? (
							<NewProjectView
								experience={activeExperience}
								initialRepository={selectedSession?.target ? undefined : selectedSession?.repoRoot}
								onCreated={(created) => {
									selectFromSidebar(projectHome(created));
									setComposerFocusToken((token) => token + 1);
								}}
							/>
						) : newSessionSurfaceActive ? (
							<SessionStartView
								key={startViewKey}
								experience={activeExperience}
								initialCwd={chat ? undefined : (newSessionCwd ?? selectedSessionCwd)}
								onListDirectories={listDirectories}
								pcHosts={pcHosts}
								onListCheckouts={listCheckouts}
								onCreateWorktree={createWorktree}
								recentProjects={recentProjects}
								chatProjects={chat ? chatProjects : undefined}
								chatProject={chatProject}
								onChatProjectChange={(projectId) =>
									setNewSessionOpen(projectId ? { projectId, ownPage: false } : true)
								}
								sessions={sessions}
								activity={activity}
								onFetchChanges={gitChanges}
								onDeleteWorktree={deleteWorktree}
								onRefreshSessions={refreshSessions}
								onSelectSession={selectFromSidebar}
								onNewSessionHere={openNewSessionHere}
								onStart={startNewSession}
								planMode={newSessionPlanMode}
								onTogglePlanMode={() =>
									setNewSessionPlanMode((mode) => (mode === "plan" ? "none" : "plan"))
								}
								onFolderChange={loadNewSessionDataStable}
								models={newSessionModels}
								modelLoadState={newSessionModelLoadState}
								onOpenProviders={openProviders}
								onLoadModelsForDirectory={loadModelsForDirectory}
								onPickModel={(provider, modelId, options) => {
									setNewSessionModelPicked(true);
									setNewSessionModel({ provider, id: modelId });
									setNewSessionThinkingLevel(options.thinkingLevel);
								}}
								currentModel={effectiveNewSessionModel}
								currentThinkingLevel={effectiveNewSessionThinkingLevel}
								commands={chat ? [] : newSessionCommands}
								onLoadCommands={chat ? undefined : loadCommandsForDirectoryStable}
								startError={newSessionError}
								composerFocusToken={composerFocusToken}
								usage={usage}
								onLoadUsage={loadUsageStable}
							/>
						) : activeExecutionTransition ? (
							<PlanExecutionTransition transition={activeExecutionTransition} />
						) : (
							<ChatView
								experience={activeExperience}
								searchRef={transcriptSearchRef}
								sessionId={selectedSessionId}
								resolvedHistory={
									historyNavigation?.anchor.sessionId === selectedSessionId
										? historyNavigation
										: undefined
								}
								onCloseHistory={clearHistoryNavigation}
								turnRecords={turnRecords}
								onRevertTurn={(turnId) => void openRevert(turnId)}
								timeline={timeline}
								branchPoints={selectedSessionId ? (branchPoints[selectedSessionId] ?? []) : []}
								compactedMessages={
									selectedSessionId ? (compactedHistory[selectedSessionId]?.messages ?? []) : []
								}
								onBranch={(entryId) => void branch(entryId)}
								state={selectedState}
								persistedModel={selectedSessionId ? persistedModels[selectedSessionId] : undefined}
								historyAgentRuns={
									selectedSessionId ? historyAgentRuns[selectedSessionId] : undefined
								}
								error={selectedSessionId ? errors[selectedSessionId] : undefined}
								extensionNotices={
									selectedSessionId
										? (extensionNotices[selectedSessionId] ?? EMPTY_EXTENSION_NOTICES)
										: EMPTY_EXTENSION_NOTICES
								}
								pending={selectedSessionId ? pending[selectedSessionId] === true : false}
								branching={selectedSessionId ? branching[selectedSessionId] === true : false}
								outgoing={
									selectedSessionId ? (outgoing[selectedSessionId] ?? EMPTY_QUEUE) : EMPTY_QUEUE
								}
								queued={
									selectedSessionId ? (queued[selectedSessionId] ?? EMPTY_QUEUE) : EMPTY_QUEUE
								}
								onRemoveQueued={(message) => void removeQueued(message)}
								ask={selectedSessionId ? (asks[selectedSessionId] ?? null) : null}
								onAnswerAsk={answerAsk}
								onChatAboutAsk={(askId) => void chatAboutAsk(askId)}
								historyLoaded={
									selectedSessionId ? historyLoaded[selectedSessionId] === true : false
								}
								sessionLoadState={
									selectedSessionId ? (sessionLoadStates[selectedSessionId] ?? "idle") : "idle"
								}
								modelLoadState={
									selectedSessionId ? (modelLoadStates[selectedSessionId] ?? "idle") : "idle"
								}
								modelSwitching={
									selectedSessionId ? modelSwitching[selectedSessionId] === true : false
								}
								onSend={(text, images, files) => sendPrompt(text, images, undefined, files)}
								onAbort={() => void abort()}
								onDismissError={() => selectedSessionId && dismissError(selectedSessionId)}
								onDismissExtensionNotices={(ids) =>
									selectedSessionId && dismissExtensionNotices(selectedSessionId, ids)
								}
								restoredDraft={restoredDraft}
								consumeRestoredDraft={consumeRestoredDraft}
								hasOlder={selectedSessionId ? hasOlder[selectedSessionId] === true : false}
								loadingOlder={loadingOlder}
								onLoadOlder={() => loadOlder()}
								onReload={async () => {
									if (selectedSessionId) await selectSession(selectedSessionId, { fresh: true });
								}}
								onResolveApproval={(approvalId, allow, remember) =>
									void resolveApproval(approvalId, allow, remember)
								}
								onDecideProjectTrust={setProjectTrust}
								models={selectedSessionId ? (models[selectedSessionId] ?? []) : []}
								onLoadModels={loadModelsStable}
								onOpenProviders={openProviders}
								onPickModel={(provider, modelId, options) =>
									void setModel(provider, modelId, options)
								}
								branchLabel={branchLabel}
								onSteer={(text, images, files) => steer(text, images, files)}
								onFollowUp={(text, images, files) => followUp(text, images, files)}
								onDraftInput={warmSelectedSession}
								onTogglePlanMode={togglePlanMode}
								planMode={planMode}
								planModeBusy={planBusy || planModeSyncing}
								commands={chat ? [] : selectedSessionId ? (commands[selectedSessionId] ?? []) : []}
								onLoadCommands={chat ? undefined : loadCommandsStable}
								onFetchSubagentTranscript={fetchSubagentTranscript}
								composerFocusToken={composerFocusToken}
								replyToken={replyToken}
							/>
						)}
					</div>
					<div
						className="frame-settings-page-host"
						ref={setSettingsPageHost}
						inert={!framedSettings}
					/>
				</main>

				<div className="frame-settings-pane" inert={framedSettings}>
					{renderedPaneKind !== null ? paneHandle : null}

					{!chat && selectedSessionId && retainedPlanSessionId === selectedSessionId ? (
						<aside
							className="chat-shell__pane chat-shell__pane--plan"
							data-pane-motion={paneMotion?.phase}
							hidden={renderedPaneKind !== "plan"}
							style={renderedPaneKind !== "plan" ? { display: "none" } : undefined}
						>
							<PlanView
								key={selectedSessionId}
								busy={planBusy || planModeSyncing}
								onDiscuss={() => {
									if (phone) closePane();
									setReplyToken((token) => token + 1);
									setComposerFocusToken((token) => token + 1);
								}}
								sessionId={selectedSessionId}
								selected={selectedSession}
								plan={selectedPlan}
								approval={selectedPlanApproval}
								loadPlan={loadPlan}
								roles={planModelRoles[selectedSessionId] ?? []}
								resolvePlanApproval={resolvePlanApproval}
								loadPlanModelRoles={loadPlanModelRoles}
								onClose={closePane}
							/>
						</aside>
					) : null}
					{!chat && renderedPaneKind === "terminal" && selectedSessionId ? (
						<Suspense fallback={null}>
							<TerminalPanel
								key={selectedSessionId}
								sessionId={selectedSessionId}
								targetId={terminalTargetId}
								motion={paneMotion?.phase}
								onClose={closePane}
							/>
						</Suspense>
					) : renderedPaneKind === "project" && project && openId ? (
						<ProjectPanel
							key={project.id}
							project={project}
							sessionId={openId}
							connectionStatus={status}
							motion={paneMotion?.phase}
							onClose={dismissPane}
							onSelectSession={selectFromSidebar}
							onDelete={() => setDeletingProject(project)}
						/>
					) : renderedPaneKind === "browser" && selectedSessionId ? (
						<BrowserPanel
							key={selectedSessionId}
							sessionId={selectedSessionId}
							motion={paneMotion?.phase}
							onClose={closePane}
						/>
					) : renderedPaneKind === "artifacts" ? (
						<ArtifactsPanel
							key={openId}
							sessionId={openId}
							connectionStatus={status}
							motion={paneMotion?.phase}
							onClose={closePane}
							onOpen={(entry) => {
								clearHistoryNavigation();
								closeMobileSidebar();
								// A Chat project's artifacts open on its page, or beside a chat already in it.
								if (projects.some(({ id }) => id === entry.sessionId)) {
									if (project?.id !== entry.sessionId) openProjectPage(entry.sessionId);
									if (project?.id !== entry.sessionId || pageProject) return;
								}
								setNewSessionOpen(false);
								setStartingCwd(null);
							}}
						/>
					) : renderedPaneKind === "memory" && selectedSessionId ? (
						<MemoryPanel
							personal={chat}
							key={selectedSessionId}
							sessionId={selectedSessionId}
							connectionStatus={status}
							motion={paneMotion?.phase}
							onClose={closePane}
						/>
					) : !chat && renderedPaneKind === "services" && selectedSessionId ? (
						<ServicesPanel
							key={`${connectionRevision}:${selectedSessionId}`}
							sessionId={selectedSessionId}
							motion={paneMotion?.phase}
							onClose={closePane}
							onSelectSession={selectFromSidebar}
							onOpenTerminal={openServiceTerminal}
						/>
					) : !chat && renderedPaneKind === "github" && selectedSessionId ? (
						<GitHubPane
							key={`${connectionRevision}:${selectedSessionId}`}
							sessionId={selectedSessionId}
							motion={paneMotion?.phase}
							onClose={closePane}
							onSelect={selectFromSidebar}
						/>
					) : !chat && renderedPaneKind === "git" && selectedSessionCwd ? (
						<GitPanel motion={paneMotion?.phase} onClose={closePane} />
					) : !chat && renderedPaneKind === "files" ? (
						<FilePanel key={selectedSessionCwd} motion={paneMotion?.phase} onClose={closePane} />
					) : null}
				</div>
				{deletingSession ? (
					<ConfirmDialog
						title="Delete this session?"
						label={deletingSession.label}
						action="Delete"
						busyAction="Deleting…"
						onConfirm={() => deleteSession(deletingSession.id)}
						onClose={() => setDeletingSession(null)}
					/>
				) : null}
				{deletingProject ? (
					<ConfirmDialog
						title="Delete this project?"
						label={deletingProject.name}
						detail={
							deletingProject.experience === "chat"
								? "Its instructions, files and memory are deleted. Its chats stay, with the artifacts they made."
								: "Its files, artifacts and memory are deleted. Its conversations stay as ordinary sessions."
						}
						action="Delete"
						busyAction="Deleting…"
						onConfirm={() => deleteProject(deletingProject.id)}
						onClose={() => setDeletingProject(null)}
					/>
				) : null}
				{/* Desktop keeps the rail on the edge; a phone opens its panes from the Tools sheet. */}
				<div className="frame-settings-rail" inert={framedSettings}>
					{panesOffered ? (
						<PanelRail
							panes={panes}
							active={paneKind}
							hasMore={!chat}
							onToggle={toggleRailPane}
							mobileOpen={mobilePaneMenuOpen}
							onMobileClose={() => setMobilePaneMenuOpen(false)}
						/>
					) : null}
				</div>

				<AnimatePresence initial={false}>
					{dialog === "settings" ? (
						<SettingsDialog
							key="settings"
							frame={
								framedSettings && settingsNavHost && settingsPageHost
									? {
											nav: settingsNavHost,
											page: settingsPageHost,
											width: viewportWidth - sidebarWidth - 8,
										}
									: undefined
							}
							guardRef={settingsGuard}
							snapshot={settings ?? undefined}
							error={settingsError ?? undefined}
							onSet={(scope, key, value) =>
								void (chat
									? setSettingForDirectory(undefined, scope, key, value, "chat")
									: settingsTargetCwd
										? setSettingForDirectory(settingsTargetCwd, scope, key, value)
										: setSetting(scope, key, value))
							}
							{...(onProviders ? { initialGroup: "Models & providers" } : {})}
							localServer={localServer}
							onClose={() => setDialogState("none")}
						/>
					) : null}
				</AnimatePresence>
				{dialog === "devices" ? <DevicesPanel onClose={() => setDialog("none")} /> : null}

				{!chat && dialog === "stats" ? (
					<StatsPanel
						open={dialog === "stats"}
						anchorRef={statsAnchorRef}
						stats={selectedSessionId ? stats[selectedSessionId] : undefined}
						onRefresh={loadStatsStable}
						rememberedApprovals={timeline.rememberedApprovals}
						onForgetApprovals={() => void forgetApprovals()}
						onClose={() => setDialog("none")}
					/>
				) : null}

				{revertTurnId ? (
					<RevertDialog
						preview={revertPreview}
						loading={revertBusy}
						error={revertError ?? undefined}
						onApply={(paths, rewind) => void applyRevert(paths, rewind)}
						onClose={closeRevert}
					/>
				) : null}

				{!chat && dialog === "usage" ? (
					<UsagePanel
						status={status}
						reports={usage}
						loading={usageLoading}
						error={usageError ?? undefined}
						onRefresh={loadUsageStable}
						samples={quotaSamples}
						sampleTurns={quotaSampleTurns}
						samplesLoading={quotaSamplesLoading}
						samplesError={quotaSamplesError ?? undefined}
						onLoadSamples={loadQuotaSamplesStable}
						history={usageHistory}
						historyLoading={usageHistoryLoading}
						historyError={usageHistoryError ?? undefined}
						onLoadHistory={loadUsageHistoryStable}
						onClose={() => setDialog("none")}
					/>
				) : null}

				{dialog === "branch" ? (
					<BranchDialog
						onLoad={getBranchPoints}
						onBranch={branch}
						onClose={() => setDialog("none")}
					/>
				) : null}

				{dialog === "compact" ? (
					<CompactDialog
						onCompact={(instructions) => void compact(instructions || undefined)}
						onClose={() => setDialog("none")}
					/>
				) : null}
			</div>
		</div>
	);
}

function PlanExecutionTransition({ transition }: { transition: PlanExecutionTransitionState }) {
	return (
		<section className="execution-transition" role="status" aria-live="polite">
			<LoadingLine />
			<h1>Starting on the plan</h1>
			<p>{transition.planTitle}</p>
		</section>
	);
}
