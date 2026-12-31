import {
	type ChatProject,
	type CodeProject,
	type ExecutionTarget,
	type FileEntry,
	type Project,
	type ProjectFilesResult,
	projectPcKey,
	projectPcs,
} from "@mica/protocol";
import { clsx } from "clsx";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useArtifactsStore } from "../lib/artifacts-store.ts";
import { useBackClose } from "../lib/back-close.ts";
import { CommandError, type ConnectionStatus } from "../lib/client.ts";
import type { LineRange } from "../lib/file-links.ts";
import { useGitHubDetails } from "../lib/github-interactions";
import { useLinkRequests } from "../lib/links.ts";
import { effortLevels, isModelVisible } from "../lib/models.ts";
import { PC_STATE_LABEL, pcSessionState, revokeDetail } from "../lib/pc.ts";
import { usePhone } from "../lib/phone.ts";
import {
	deleteProjectFile,
	listProjectFiles,
	removeQueuedThread,
	setProjectPcAccess,
	updateProject,
	uploadProjectFile,
} from "../lib/project-actions.ts";
import { projectHome, serverFolder, THREAD_GROUPS, threadEntries } from "../lib/projects.ts";
import { formatRelativeShort, sessionLabel } from "../lib/sessions.ts";
import { useFileContent } from "../lib/useFileContent.ts";
import { useStore } from "../store.ts";
import { ArtifactCard } from "./ArtifactCard.tsx";
import { FileHeader } from "./FileHeader.tsx";
import { FileViewer } from "./FileViewer.tsx";
import { FoldersField } from "./FoldersField.tsx";
import {
	ArchiveGlyph,
	BackGlyph,
	DeleteGlyph,
	DismissGlyph,
	FileGlyph,
	PcGlyph,
	StageGlyph,
} from "./icons.tsx";
import { MemoryList } from "./MemoryPanel.tsx";
import { ModelPicker, ThinkingPicker } from "./ModelsSettingsSection.tsx";
import { ThreadRow } from "./ProjectThreads.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Tab = "conversations" | "files" | "artifacts" | "memory" | "settings";
const tabs = (conversations: string): readonly { value: Tab; label: string }[] => [
	{ value: "conversations", label: conversations },
	{ value: "files", label: "Files" },
	{ value: "artifacts", label: "Artifacts" },
	{ value: "memory", label: "Memory" },
	{ value: "settings", label: "Settings" },
];
const CODE_TABS = tabs("Threads");
const CHAT_TABS = tabs("Chats");

const messageOf = (cause: unknown): string =>
	cause instanceof Error ? cause.message : String(cause);

export function ProjectPanel({
	project,
	sessionId,
	connectionStatus,
	motion,
	onClose,
	onSelectSession,
	onDelete,
}: {
	project: Project;
	/** The open session, which may be any of the project's, or the project's id on its page. */
	sessionId: string;
	connectionStatus: ConnectionStatus;
	motion?: "entering" | "leaving";
	onClose: () => void;
	onSelectSession: (sessionId: string) => void;
	onDelete: () => void;
}) {
	const phone = usePhone();
	const chat = project.experience === "chat";
	const [tab, setTab] = useState<Tab>("conversations");
	/** Held here so another tab can be looked at without losing the place. */
	const [file, setFile] = useState<{ path: string; name: string; lines?: LineRange } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const viewing = tab === "files" && file !== null;
	const backToFiles = () => setFile(null);
	useBackClose(viewing, backToFiles);
	const linkedFile = useLinkRequests((state) => state.projectFile);
	useEffect(() => {
		if (!linkedFile) return;
		setTab("files");
		setFile(linkedFile);
		setError(null);
		useLinkRequests.setState({ projectFile: null });
	}, [linkedFile]);
	const attempt = useCallback((action: Promise<void>): void => {
		setError(null);
		void action.catch((cause: unknown) => setError(messageOf(cause)));
	}, []);
	return (
		<aside className="chat-shell__pane project-panel" data-pane-motion={motion}>
			<PaneHeader
				title={phone ? project.name : "Project"}
				onClose={phone && viewing ? backToFiles : onClose}
				{...(phone && viewing ? { closeLabel: "Back to files" } : {})}
			/>
			<SegmentedControl
				className="project-panel__tabs"
				options={chat ? CHAT_TABS : CODE_TABS}
				value={tab}
				onChange={(next) => {
					setTab(next);
					setError(null);
				}}
			/>
			{error ? <p className="project-form__error project-panel__error">{error}</p> : null}
			{tab === "conversations" ? (
				chat ? (
					<Chats project={project} sessionId={sessionId} onSelectSession={onSelectSession} />
				) : (
					<Threads
						project={project}
						sessionId={sessionId}
						onSelectSession={onSelectSession}
						attempt={attempt}
					/>
				)
			) : tab === "files" ? (
				<>
					{file ? (
						<ProjectFile
							key={file.path}
							file={file}
							sessionId={sessionId}
							root={chat ? null : (serverFolder(project) ?? null)}
							onBack={backToFiles}
						/>
					) : null}
					<Files
						project={project}
						attempt={attempt}
						hidden={file !== null}
						onOpen={(entry) => {
							setFile(entry);
							setError(null);
						}}
					/>
				</>
			) : tab === "artifacts" ? (
				<Artifacts project={project} sessionId={sessionId} />
			) : tab === "memory" ? (
				<MemoryList sessionId={sessionId} connectionStatus={connectionStatus} />
			) : (
				<Settings project={project} attempt={attempt} onDelete={onDelete} />
			)}
		</aside>
	);
}

type Attempt = (action: Promise<void>) => void;

function RowAction({
	label,
	onClick,
	children,
}: {
	label: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip content={label} delay={200}>
			<button
				type="button"
				className="icon-btn icon-btn--row project-row-action"
				aria-label={label}
				onClick={onClick}
			>
				{children}
			</button>
		</Tooltip>
	);
}

function Chats({
	project,
	sessionId,
	onSelectSession,
}: {
	project: ChatProject;
	sessionId: string;
	onSelectSession: (sessionId: string) => void;
}) {
	const sessions = useStore((state) => state.sessions);
	const archived = useStore((state) => state.archivedSessionIds);
	const chats = sessions.filter(
		({ id }) => project.sessionIds.includes(id) && !archived.includes(id),
	);
	if (chats.length === 0) return <PaneEmpty title="No chats yet" />;
	return (
		<div className="project-panel__scroll">
			{chats.map((session) => (
				<div
					key={session.id}
					className="pane-row thread-row"
					data-selected={session.id === sessionId || undefined}
				>
					<button
						type="button"
						className="thread-row__open"
						onClick={() => onSelectSession(session.id)}
					>
						<span className="thread-row__main">
							<span className="thread-row__title">{sessionLabel(session)}</span>
						</span>
					</button>
					<span className="thread-row__tail">
						<span className="thread-row__age">{formatRelativeShort(session.modifiedAt)}</span>
					</span>
				</div>
			))}
		</div>
	);
}

function Threads({
	project,
	sessionId,
	onSelectSession,
	attempt,
}: {
	project: CodeProject;
	sessionId: string;
	onSelectSession: (sessionId: string) => void;
	attempt: Attempt;
}) {
	const sessions = useStore((state) => state.sessions);
	const github = useGitHubDetails((state) => state.items);
	const setSessionArchived = useStore((state) => state.setSessionArchived);
	const entries = threadEntries(project, sessions, github);
	if (entries.length === 0) return <PaneEmpty title="No threads yet" />;
	return (
		<div className="project-panel__scroll">
			{THREAD_GROUPS.map(({ id, label }) => {
				const rows = entries.filter((entry) => entry.group === id);
				if (rows.length === 0) return null;
				return (
					<section key={id}>
						<h3 className="pane-group">{label}</h3>
						{rows.map((entry) => {
							const { thread } = entry;
							const threadSession = thread.sessionId;
							return (
								<ThreadRow
									key={thread.id}
									entry={entry}
									selected={threadSession === sessionId}
									onOpen={onSelectSession}
									action={
										!threadSession ? (
											<RowAction
												label="Remove from queue"
												onClick={() => attempt(removeQueuedThread(project.id, thread.id))}
											>
												<DismissGlyph />
											</RowAction>
										) : id === "review" || id === "done" ? (
											<RowAction
												label="Archive"
												onClick={() => attempt(setSessionArchived(threadSession, true))}
											>
												<ArchiveGlyph />
											</RowAction>
										) : undefined
									}
								/>
							);
						})}
					</section>
				);
			})}
		</div>
	);
}

function ProjectFile({
	file,
	sessionId,
	root,
	onBack,
}: {
	file: { path: string; name: string; lines?: LineRange };
	sessionId: string;
	root: string | null;
	onBack: () => void;
}) {
	const phone = usePhone();
	const { content, error } = useFileContent(sessionId, file.path);
	return (
		<>
			<FileHeader
				path={file.path}
				label={file.name}
				content={content}
				leading={
					// A phone goes back with the arrow that leads the pane.
					phone ? null : (
						<Tooltip content="Back to files" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Back to files"
								onClick={onBack}
							>
								<BackGlyph />
							</button>
						</Tooltip>
					)
				}
			/>
			<div className="pane-well file-panel__viewer">
				<FileViewer
					content={content}
					error={error}
					loading={!content}
					root={root}
					jump={file.lines}
				/>
			</div>
		</>
	);
}

function Files({
	project,
	attempt,
	hidden,
	onOpen,
}: {
	project: Project;
	attempt: Attempt;
	/** Kept mounted behind an open file, so it comes back where it was scrolled to. */
	hidden: boolean;
	onOpen: (entry: FileEntry) => void;
}) {
	const [files, setFiles] = useState<ProjectFilesResult | null>(null);
	/** Names already taken, each waiting for the user to replace it or keep the old one. */
	const [conflicts, setConflicts] = useState<File[]>([]);
	const inputRef = useRef<HTMLInputElement>(null);
	const load = useCallback(
		async (): Promise<void> => setFiles(await listProjectFiles(project.id)),
		[project.id],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a changed project may hold new results.
	useEffect(() => {
		if (!hidden) attempt(load());
	}, [attempt, load, project, hidden]);

	const upload = async (added: readonly File[], overwrite: boolean): Promise<void> => {
		setConflicts((current) => current.filter((file) => !added.includes(file)));
		try {
			for (const file of added) {
				try {
					await uploadProjectFile(project.id, file, overwrite);
				} catch (cause) {
					if (
						!(cause instanceof CommandError) ||
						cause.protocolError.code !== "confirmation_required"
					)
						throw cause;
					setConflicts((current) => [...current, file]);
				}
			}
		} finally {
			await load();
		}
	};

	const rows = (entries: readonly FileEntry[]) =>
		entries.map((entry) => (
			<div key={entry.path} className="pane-row project-file">
				<button type="button" className="project-file__open" onClick={() => onOpen(entry)}>
					<FileGlyph />
					<span className="project-file__name">{entry.name}</span>
				</button>
				<span className="thread-row__tail">
					<span className="thread-row__age">{formatRelativeShort(entry.modifiedAt)}</span>
					<RowAction
						label={`Delete ${entry.name}`}
						onClick={() => attempt(deleteProjectFile(project.id, entry.path).then(load))}
					>
						<DeleteGlyph />
					</RowAction>
				</span>
			</div>
		));

	return (
		<div className="project-panel__scroll" hidden={hidden}>
			<div className="project-panel__toolbar">
				<Button size="sm" onClick={() => inputRef.current?.click()}>
					<StageGlyph />
					Add files
				</Button>
				<input
					ref={inputRef}
					type="file"
					multiple
					hidden
					onChange={(event) => {
						const added = [...(event.target.files ?? [])];
						event.target.value = "";
						attempt(upload(added, false));
					}}
				/>
			</div>
			{conflicts.map((file) => (
				<div key={file.name} className="project-panel__conflict">
					<span>{file.name} already exists.</span>
					<Button size="xs" onClick={() => attempt(upload([file], true))}>
						Replace
					</Button>
					<Button
						size="xs"
						variant="dismiss"
						onClick={() => setConflicts(conflicts.filter((item) => item !== file))}
					>
						Skip
					</Button>
				</div>
			))}
			{files && files.uploads.length > 0 ? (
				<section>
					<h3 className="pane-group">Added by you</h3>
					{rows(files.uploads)}
				</section>
			) : null}
			{files && files.results.length > 0 ? (
				<section>
					<h3 className="pane-group">From threads</h3>
					{rows(files.results)}
				</section>
			) : null}
		</div>
	);
}

function Artifacts({ project, sessionId }: { project: Project; sessionId: string }) {
	if (project.artifacts.length === 0) return <PaneEmpty title="No artifacts yet" />;
	return (
		<div className="artifacts-catalog">
			{project.artifacts.map((artifact) => (
				<ArtifactCard
					key={artifact.id}
					sessionId={projectHome(project)}
					artifact={artifact}
					onOpen={() => useArtifactsStore.getState().requestOpen(sessionId, artifact.id)}
				/>
			))}
		</div>
	);
}

/** Saved when the field is left, by moving focus or by closing the pane. */
function SavedField({
	label,
	value,
	required = false,
	rows,
	onSave,
}: {
	label: string;
	value: string;
	required?: boolean;
	rows?: number;
	onSave: (value: string) => void;
}) {
	const [draft, setDraft] = useState(value);
	useEffect(() => setDraft(value), [value]);
	const commit = (): void => {
		if (draft === value) return;
		if (required && !draft.trim()) setDraft(value);
		else onSave(draft);
	};
	const latest = useRef(commit);
	latest.current = commit;
	useEffect(() => () => latest.current(), []);
	return (
		<label className="project-form__field">
			<span className="project-form__label">{label}</span>
			{rows ? (
				<span className="field field--area">
					<textarea
						rows={rows}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						onBlur={commit}
					/>
				</span>
			) : (
				<span className="field">
					<input
						value={draft}
						maxLength={80}
						onChange={(event) => setDraft(event.target.value)}
						onBlur={commit}
						onKeyDown={(event) => {
							if (event.key === "Enter") event.currentTarget.blur();
						}}
					/>
				</span>
			)}
		</label>
	);
}

function Settings({
	project,
	attempt,
	onDelete,
}: {
	project: Project;
	attempt: Attempt;
	onDelete: () => void;
}) {
	const save = (patch: ProjectPatch): void => attempt(updateProject(project.id, patch));
	return (
		<div className="project-panel__scroll project-form">
			<SavedField label="Name" value={project.name} required onSave={(name) => save({ name })} />
			<SavedField
				label="Instructions"
				value={project.instructions}
				rows={8}
				onSave={(instructions) => save({ instructions })}
			/>
			{project.experience === "chat" ? null : (
				<CodeSettings project={project} save={save} attempt={attempt} />
			)}
			<div>
				<Button size="sm" variant="destroy" onClick={onDelete}>
					Delete project
				</Button>
			</div>
		</div>
	);
}

type ProjectPatch = Parameters<typeof updateProject>[1];

function PcAccessRow({
	projectId,
	target,
	attempt,
}: {
	projectId: string;
	target: ExecutionTarget;
	attempt: Attempt;
}) {
	const { deviceId, deviceName } = target;
	const hosts = useStore((state) => state.pcHosts);
	const access = useStore((state) => state.pcAccess[projectPcKey(projectId, deviceId)]);
	const [ask, confirmation] = useConfirm();
	const state = pcSessionState(target, hosts, access);
	const { dot, word } = PC_STATE_LABEL[state];
	const set = (allowed: boolean): void => attempt(setProjectPcAccess(projectId, deviceId, allowed));
	const revoke = async (): Promise<void> => {
		const title = `Revoke access to ${deviceName}?`;
		if (await ask({ title, detail: revokeDetail(true), action: "Revoke" })) set(false);
	};
	return (
		<div className="project-form__item">
			<PcGlyph />
			<span className="project-form__item-name">{deviceName}</span>
			{word ? (
				<span className="project-form__item-note project-form__state">
					<span className={clsx("status-dot", dot)} />
					{word}
				</span>
			) : null}
			{access === "granted" ? (
				<Button size="xs" onClick={() => void revoke()}>
					Revoke
				</Button>
			) : access === "waiting" ? (
				<Button size="xs" variant="dismiss" onClick={() => set(false)}>
					Cancel
				</Button>
			) : hosts.some((host) => host.deviceId === deviceId) ? (
				<Button size="xs" onClick={() => set(true)}>
					Allow
				</Button>
			) : null}
			{confirmation}
		</div>
	);
}

function CodeSettings({
	project,
	save,
	attempt,
}: {
	project: CodeProject;
	save: (patch: ProjectPatch) => void;
	attempt: Attempt;
}) {
	const models = useStore((state) => state.newSessionModels);
	const hiddenModels = new Set(useStore((state) => state.hiddenModels));
	const loadModelsForDirectory = useStore((state) => state.loadModelsForDirectory);
	const folder = serverFolder(project);
	useEffect(() => void loadModelsForDirectory(folder), [loadModelsForDirectory, folder]);
	const pcs = projectPcs(project);
	const { threadModel } = project;
	const catalogModel = models.find(
		(model) => model.provider === threadModel?.provider && model.id === threadModel.id,
	);
	return (
		<>
			<FoldersField
				value={project.repositories}
				onChange={(repositories) => save({ repositories })}
			/>
			{pcs.length > 0 ? (
				<div className="project-form__field">
					<span className="project-form__label">PC access</span>
					<div className="project-form__list">
						{pcs.map((target) => (
							<PcAccessRow
								key={target.deviceId}
								projectId={project.id}
								target={target}
								attempt={attempt}
							/>
						))}
					</div>
				</div>
			) : null}
			<div className="project-form__field">
				<span className="project-form__label">Thread model</span>
				<div className="project-form__model">
					<ModelPicker
						models={models.filter((model) => isModelVisible(model, hiddenModels, threadModel))}
						provider={threadModel?.provider ?? ""}
						modelId={threadModel?.id ?? ""}
						label="Thread model"
						onChange={(provider, id) => save({ threadModel: { provider, id } })}
						onClear={() => save({ threadModel: null })}
					/>
					{threadModel ? (
						<ThinkingPicker
							value={threadModel.thinkingLevel}
							label="Thread thinking level"
							levels={catalogModel ? effortLevels(catalogModel) : undefined}
							onChange={(thinkingLevel) =>
								save({
									threadModel: {
										provider: threadModel.provider,
										id: threadModel.id,
										...(thinkingLevel ? { thinkingLevel } : {}),
									},
								})
							}
						/>
					) : null}
				</div>
			</div>
		</>
	);
}
