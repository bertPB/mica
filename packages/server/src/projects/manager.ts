import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type ProjectContext, projectFiles, projectPaths } from "@mica/agent-host/project";
import {
	type ChatMessage,
	type ExecutionTarget,
	folderKey,
	folderName,
	type GitHubWatch,
	type GlobalEvent,
	isAwaited,
	MicaError,
	type PcAccess,
	type PcHost,
	PROJECT_THREAD_LIMIT,
	type Project,
	type ProjectFilesResult,
	type ProjectFolder,
	type ProjectModel,
	type ProjectThread,
	projectMachines,
	projectPcs,
	SERVER_MACHINE,
	type ServiceInfo,
	type SessionEvent,
	type SessionSummary,
} from "@mica/protocol";
import type { ArtifactShares } from "../artifacts/shares.ts";
import type { ArtifactStore } from "../artifacts/store.ts";
import { ASK_TOOL_NAME } from "../asks/tool.ts";
import type { GitHubWatches } from "../github/watches.ts";
import type { PcAccessService, PcSubject } from "../pc/access.ts";
import {
	hideWorkFolders,
	openWorkFolder,
	placeWorkFolder,
	removeWorkFolder,
} from "../pc/work-folder.ts";
import {
	type PcRun,
	type RemovedWorktree,
	removePcWorktree,
	restorePcWorktree,
} from "../pc/worktree.ts";
import { withIndexLock } from "../sessions/git-exec.ts";
import type { SessionStore } from "../sessions/store.ts";
import type { SessionSupervisor } from "../sessions/supervisor.ts";
import { createWorktree, mainCheckout } from "../sessions/workspace.ts";
import { ProjectPcs } from "./pcs.ts";
import type {
	ChatProjectRecord,
	CodeProjectRecord,
	ProjectRecord,
	ProjectStore,
	ThreadRecord,
} from "./store.ts";

/** A retry or a queued message can start another turn right after one ends. */
const SETTLE_MS = 1_000;
const PUBLISH_MS = 100;
const CAPACITY_RETRY_MS = 15_000;
const REPORT_MAX_CHARS = 6_000;
const READ_MAX_CHARS = 20_000;

/** The session events that can change what a thread is doing. Streaming ones are left out. */
const STATE_EVENT = /^(?:agent\.|ask\.|approval\.|plan\.|state$|session\.error$)/;
const changesArtifacts = (event: SessionEvent): boolean =>
	event.type === "artifact.updated" || (event.type === "tool.end" && event.toolName === "artifact");

export type ProjectsOptions = {
	store: ProjectStore;
	sessions: Pick<SessionStore, "find" | "readHistoryPage">;
	artifacts: Pick<ArtifactStore, "delete" | "list" | "move">;
	artifactShares: Pick<ArtifactShares, "forgetArtifact" | "forgetSession" | "move">;
	supervisor: () => SessionSupervisor;
	watches: Pick<GitHubWatches, "list" | "report" | "cancel">;
	pc: PcAccessService;
	stopJob: (serviceId: string, actor: Actor) => Promise<unknown>;
	runsOnPc: (serviceId: string) => boolean;
	/** What the session is waiting on the user for, if anything. */
	waitingFor: (sessionId: string) => string | undefined;
	sessionLeaf: (sessionId: string) => string | undefined;
	archivedSessionIds: () => string[];
	archiveSession: (sessionId: string) => Promise<unknown>;
	publish: (event: GlobalEvent) => void;
	warn: (message: string, error: unknown) => void;
	createWorktree?: typeof createWorktree;
	settleMs?: number;
};

type Actor = NonNullable<ServiceInfo["stoppedBy"]>;
type Found = { project: CodeProjectRecord; thread: ThreadRecord };
type Conversation = Pick<
	SessionSummary,
	"id" | "experience" | "title" | "preview" | "cwd" | "repoRoot" | "target"
>;

const isCode = (project: ProjectRecord): project is CodeProjectRecord =>
	project.experience !== "chat";

const onPc = (folder: ProjectFolder): folder is ExecutionTarget => typeof folder !== "string";

/** The folder on a PC that a thread works in, once it has one. */
const placeOf = ({ target, cwd, added }: ThreadRecord): string | undefined =>
	target && (cwd || added) ? folderKey({ ...target, cwd: cwd ?? target.cwd }) : undefined;

function newThread(
	thread: Pick<ThreadRecord, "title" | "repoRoot" | "prompts"> & Partial<ThreadRecord>,
): ThreadRecord {
	const now = Date.now();
	return {
		id: randomUUID().slice(0, 8),
		queuedAt: now,
		reportDue: false,
		createdAt: now,
		...thread,
	};
}

function branchName(title: string): string {
	const slug = title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 48)
		.replace(/^-+|-+$/g, "");
	return slug || "thread";
}

function textOf(message: ChatMessage): string {
	if (!Array.isArray(message.content)) return "";
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
}

/**
 * Keeps the projects of Code and Chat, and runs the threads of those in Code.
 *
 * A thread is an ordinary session, so this only decides when one starts, what state it is
 * in, and when its coordinator hears from it.
 */
export class Projects {
	readonly #options: ProjectsOptions;
	readonly #store: ProjectStore;
	readonly #pcs: ProjectPcs;
	readonly #settleMs: number;
	/** Threads being given a checkout, a session or their next message. */
	#starting = new Set<string>();
	#lastErrors = new Map<string, string>();
	#settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
	#publishTimers = new Map<string, ReturnType<typeof setTimeout>>();
	#published = new Map<string, Project>();
	#publishing: Promise<void> = Promise.resolve();
	#capacityTimer: ReturnType<typeof setTimeout> | undefined;
	#connectedPcs = new Set<string>();
	#tidying: Promise<void> = Promise.resolve();
	/** What changes who owns artifacts, or relies on it, takes turns. */
	#ownership: Promise<unknown> = Promise.resolve();
	#running = false;

	constructor(options: ProjectsOptions) {
		this.#options = options;
		this.#store = options.store;
		this.#pcs = new ProjectPcs(options.pc);
		this.#settleMs = options.settleMs ?? SETTLE_MS;
	}

	/** Pick up queued threads and unsent reports once interrupted turns have been resumed. */
	async start(recovered: Promise<unknown>): Promise<void> {
		await recovered;
		this.#running = true;
		for (const project of this.#store.list().filter(isCode))
			for (const thread of project.threads) this.#scheduleSettle(project, thread);
		this.#pump();
	}

	async stop(): Promise<void> {
		this.#running = false;
		clearTimeout(this.#capacityTimer);
		for (const timer of [...this.#settleTimers.values(), ...this.#publishTimers.values()])
			clearTimeout(timer);
		await this.#store.flush();
	}

	contextFor(sessionId: string): ProjectContext | undefined {
		const found = this.#store.find(sessionId);
		if (!found) return undefined;
		if (!isCode(found.project)) return this.#context(found.project, "chat");
		if (!found.thread) return this.#context(found.project, "coordinator");
		return this.#context(found.project, found.thread.added ? "added" : "thread");
	}

	has(id: string): boolean {
		return this.#store.has(id);
	}

	/** A project owns the artifacts of all its conversations, so each of them can work on them. */
	artifactOwner(sessionId: string): string {
		return this.#store.find(sessionId)?.project.id ?? sessionId;
	}

	/** Also for a conversation outside any project. */
	deleteArtifact(sessionId: string, artifactId: string): Promise<void> {
		return this.#changeOwnership(async () => {
			const ownerId = this.artifactOwner(sessionId);
			const onLeftover = (error: unknown) =>
				this.#options.warn("could not clean up a deleted artifact", error);
			await this.#options.artifacts.delete(ownerId, artifactId, onLeftover);
			// Its links are dead from here on, so a copy that stays behind is not public.
			await this.#options.artifactShares.forgetArtifact(ownerId, artifactId).catch(onLeftover);
			this.#options.publish({ type: "artifact.removed", ownerId, artifactId });
			const project = this.#store.find(sessionId)?.project;
			if (project) await this.#publish(project);
		});
	}

	isCoordinator(sessionId: string): boolean {
		const project = this.#store.find(sessionId)?.project;
		return !!project && isCode(project) && project.coordinatorSessionId === sessionId;
	}

	/** The newest first, as last published, so an answer never undoes an event sent before it. */
	async list(): Promise<Project[]> {
		await Promise.all(this.#store.list().map((project) => this.#publish(project)));
		return this.#store
			.list()
			.reverse()
			.flatMap(({ id }) => this.#published.get(id) ?? []);
	}

	async create(input: {
		name: string;
		instructions: string;
		repositories: ProjectFolder[];
	}): Promise<Project> {
		const repositories = await this.#folders(input.repositories, []);
		// It runs on the server also when all the work is on a PC.
		const home = repositories.find((folder) => typeof folder === "string");
		const id = randomUUID();
		const dir = await this.#store.prepareDir(id);
		try {
			const { sessionId } = await this.#options
				.supervisor()
				.createSession(home ?? "", undefined, "code", undefined, false, {
					id,
					dir,
					role: "coordinator",
				});
			const project: CodeProjectRecord = {
				id,
				name: input.name,
				instructions: input.instructions,
				repositories,
				coordinatorSessionId: sessionId,
				createdAt: Date.now(),
				threads: [],
			};
			await this.#store.add(project);
			await this.#publish(project);
			await this.#nameSession(sessionId, project.name, home ? { repoRoot: home } : {});
			for (const target of this.#pcsOf(project)) this.#pcs.ask(project, target);
			await this.#syncTools(project);
			return await this.#describe(project);
		} catch (error) {
			await this.#store.remove(id);
			throw error;
		}
	}

	async createChatProject(input: { name: string; instructions: string }): Promise<Project> {
		const id = randomUUID();
		await this.#store.prepareDir(id);
		const project: ChatProjectRecord = {
			id,
			experience: "chat",
			name: input.name,
			instructions: input.instructions,
			createdAt: Date.now(),
			sessionIds: [],
		};
		await this.#store.add(project);
		await this.#publish(project);
		return this.#describe(project);
	}

	async createChat(projectId: string): Promise<{ sessionId: string; path: string }> {
		const project = this.#chatProject(projectId);
		const created = await this.#options
			.supervisor()
			.createSession("", undefined, "chat", undefined, false, this.#context(project, "chat"));
		project.sessionIds = [...project.sessionIds, created.sessionId];
		await this.#store.save(project);
		await this.#publish(project);
		return created;
	}

	setSessionProject(session: Conversation, projectId: string | null): Promise<void> {
		return this.#changeOwnership(() =>
			this.#move(session, projectId === null ? undefined : this.#store.get(projectId)),
		);
	}

	#changeOwnership<T>(task: () => Promise<T>): Promise<T> {
		const result = this.#ownership.then(task);
		this.#ownership = result.catch(() => undefined);
		return result;
	}

	/** Its next message starts a fresh agent, which has what the project it is in then gives it. */
	async #move(
		session: Conversation,
		to: ProjectRecord | undefined,
		deleting = false,
	): Promise<void> {
		const { id: sessionId } = session;
		const supervisor = this.#options.supervisor();
		const found = this.#store.find(sessionId);
		const from = found?.project;
		const thread = found?.thread;
		if (from === to) return;
		if (from && isCode(from) && !thread?.added)
			throw new MicaError(
				"invalid_state",
				"A project's own conversation and the threads it started stay in it.",
			);
		if (to && isCode(to) === (session.experience === "chat"))
			throw new MicaError(
				"invalid_request",
				`A project in ${isCode(to) ? "Code takes no chats" : "Chat takes no Code sessions"}.`,
			);
		if (to && isCode(to) && this.#options.archivedSessionIds().includes(sessionId))
			throw new MicaError("invalid_state", "Restore this session before you add it to a project.");
		// Work it could not be given is not on its way any more.
		const queued = thread?.error === undefined && !!thread?.prompts.length;
		// With the project goes the conversation that waits for its report.
		const owes = !deleting && (queued || thread?.reportDue);
		// A job on a PC runs under the access its conversation had then, which a move would change.
		const jobOnPc =
			!deleting &&
			(await this.#waiting(sessionId)).some(({ id, job }) => job && this.#options.runsOnPc(id));
		if (supervisor.isBusy(sessionId) || owes || jobOnPc)
			throw new MicaError("invalid_state", "This chat is working. Move it when it has finished.");
		await supervisor.withSessionOperation(sessionId, async () => {
			const [source, target] = [from?.id ?? sessionId, to?.id ?? sessionId];
			const former = thread?.formerSessionIds;
			const moved = await this.#options.artifacts.move(sessionId, source, target, former);
			await this.#options.artifactShares.move(source, target, moved);
			if (from) {
				// A message whose turn comes after this operation finds nothing left to send.
				if (thread) thread.prompts = [];
				this.#leave(from, sessionId);
				await this.#store.save(from);
			}
			if (to) {
				const { target: pc } = session;
				if (pc) this.#pcs.revokeSession(sessionId);
				if (isCode(to))
					to.threads.push(
						newThread({
							title: session.title ?? session.preview?.slice(0, 80) ?? "Untitled session",
							repoRoot: pc?.cwd ?? session.repoRoot ?? session.cwd,
							...(pc ? { target: pc } : {}),
							sessionId,
							prompts: [],
							added: true,
						}),
					);
				else to.sessionIds = [...to.sessionIds, sessionId];
				await this.#store.save(to);
			}
			// A message sent meanwhile waits for this operation, so it cannot reach the old agent.
			await supervisor.detachInOperation(sessionId, "its project changed");
		});
		if (from) await this.#publish(from);
		if (to) await this.#publish(to);
		if (found?.thread) this.#tidySoon(found.project, found.thread);
	}

	#leave(project: ProjectRecord, sessionId: string): void {
		if (isCode(project))
			project.threads = project.threads.filter((thread) => thread.sessionId !== sessionId);
		else project.sessionIds = project.sessionIds.filter((id) => id !== sessionId);
	}

	async update(
		id: string,
		patch: {
			name?: string;
			instructions?: string;
			repositories?: ProjectFolder[];
			threadModel?: ProjectModel | null;
		},
	): Promise<Project> {
		const project = this.#store.get(id);
		if (patch.instructions !== undefined) project.instructions = patch.instructions;
		if (isCode(project)) {
			if (patch.repositories) await this.#setFolders(project, patch.repositories);
			if (patch.threadModel !== undefined) project.threadModel = patch.threadModel ?? undefined;
		} else if (patch.name !== undefined) project.name = patch.name;
		await this.#store.save(project);
		await this.#publish(project);
		return this.#describe(project);
	}

	async #setFolders(project: CodeProjectRecord, input: ProjectFolder[]): Promise<void> {
		const folders = await this.#folders(input, project.repositories);
		const before = this.#pcsOf(project).map(({ deviceId }) => deviceId);
		project.repositories = folders;
		const used = this.#pcsOf(project);
		this.#pcs.release(project, used);
		for (const target of used.filter(({ deviceId }) => !before.includes(deviceId))) {
			this.#pcs.forgive(project, target);
			this.#pcs.ask(project, target);
		}
		await this.#syncTools(project);
	}

	/** The tools for PCs come and go with the folders there. */
	async #syncTools(project: CodeProjectRecord): Promise<void> {
		const threads = this.#current(project).flatMap(({ sessionId }) => sessionId ?? []);
		for (const sessionId of [project.coordinatorSessionId, ...threads])
			await this.#options
				.supervisor()
				.syncHostTools(sessionId)
				.catch((error) => this.#options.warn("could not change a conversation's tools", error));
	}

	/** What a session's access to a PC is kept under, when its project has it. */
	pcSubject(sessionId: string, target: ExecutionTarget): PcSubject | undefined {
		const found = this.#store.find(sessionId);
		if (!found) return undefined;
		// An archived thread is on its own, as any archived session is.
		if (found.thread && !this.#current(found.project).includes(found.thread)) return undefined;
		return this.#pcs.subject(found.project, target);
	}

	/** A thread that is still in its project, or an error for a call that comes too late. */
	#ownThread(sessionId: string): Found {
		const found = this.#store.find(sessionId);
		if (!found?.thread || !this.#current(found.project).includes(found.thread))
			throw new MicaError("invalid_state", "This conversation is not in the project any more.");
		return found;
	}

	/** The PC an agent names for one call: `home` itself, or a folder the project has on another. */
	machine(
		sessionId: string,
		home: ExecutionTarget | undefined,
		name: string,
	): ExecutionTarget | undefined {
		const machines = projectMachines(this.#ownThread(sessionId).project.repositories, home);
		const wanted = name.trim().toLowerCase();
		if (!home && wanted === SERVER_MACHINE) return home;
		const machine = machines.find((entry) => entry.name.toLowerCase() === wanted);
		if (machine) return machine.target;
		const names = [...(home ? [] : [SERVER_MACHINE]), ...machines.map((entry) => entry.name)];
		throw new MicaError(
			"invalid_request",
			`Nothing runs on a machine called "${name}" here. Use one of: ${names.join(", ")}.`,
		);
	}

	/** The access of a thread on a PC that is not its home, while its project has a folder there. */
	otherPcSubject(sessionId: string, target: ExecutionTarget): PcSubject {
		const { project } = this.#ownThread(sessionId);
		if (!project.repositories.some((folder) => onPc(folder) && folder.deviceId === target.deviceId))
			throw new MicaError(
				"invalid_state",
				`The project has no folder on ${this.#pcs.name(target)} any more.`,
			);
		return this.#pcs.subject(project, target);
	}

	/** The thread's own folder on a PC that is not its home, made when it is not there yet. */
	async workFolder(sessionId: string, target: ExecutionTarget, run: PcRun): Promise<string> {
		const { thread } = this.#ownThread(sessionId);
		return this.#withWorkFolder(thread.id, target, async () => {
			// It can have been archived while an earlier removal was under way.
			const { project } = this.#ownThread(sessionId);
			const known = project.workFolders?.find(
				({ threadId, folder }) => threadId === thread.id && folder.deviceId === target.deviceId,
			);
			const name = `${branchName(thread.title).slice(0, 24)}-${thread.id}`;
			const cwd = known?.folder.cwd ?? (await placeWorkFolder(run, target.cwd, name));
			if (!known) {
				// Before it is made, so that it is never there without somebody who removes it.
				project.workFolders = [
					...(project.workFolders ?? []),
					{ threadId: thread.id, folder: { ...target, cwd } },
				];
				await this.#store.save(project);
				await hideWorkFolders(run, cwd);
			}
			const note = `Work folder of the thread "${thread.title}" in the project "${project.name}" of mica, which deletes it once the thread is archived.\n`;
			await openWorkFolder(run, cwd, note);
			return cwd;
		});
	}

	/** Making a folder and removing it take turns. */
	#withWorkFolder<T>(threadId: string, { deviceId }: ExecutionTarget, task: () => Promise<T>) {
		return withIndexLock(`work-folder:${threadId}:${deviceId}`, task);
	}

	/** Removes the folders of threads that are archived or gone. Those on a PC that is away wait. */
	async #removeWorkFolders(project: CodeProjectRecord): Promise<void> {
		const unused = ({ threadId }: { threadId: string }) => {
			const thread = project.threads.find(({ id }) => id === threadId);
			return !thread || (!this.#current(project).includes(thread) && !this.#isBusy(thread));
		};
		for (const entry of project.workFolders ?? [])
			await this.#withWorkFolder(entry.threadId, entry.folder, async () => {
				if (!unused(entry) || this.#pcs.blocked(project, entry.folder)) return;
				const run = this.#pcs.runner(project, entry.folder);
				if (!(await removeWorkFolder(run, entry.folder.cwd)))
					throw new Error(`${folderName(entry.folder)} is still in use`);
				project.workFolders = project.workFolders?.filter((other) => other !== entry);
				await this.#save(project);
			}).catch((error) => this.#options.warn("could not remove a thread's work folder", error));
	}

	/** The PC that access kept under `subjectId` is for, while its project still uses that PC. */
	pcOfSubject(subjectId: string): ExecutionTarget | undefined {
		for (const project of this.#store.list())
			for (const target of this.#pcsOf(project))
				if (this.#pcs.subject(project, target).id === subjectId) return target;
		return undefined;
	}

	/** The folders on a PC that its coordinator can look at. That one opens before its project exists. */
	pcFolders(projectId: string): ExecutionTarget[] {
		return this.has(projectId) ? this.#codeProject(projectId).repositories.filter(onPc) : [];
	}

	pcFolder(projectId: string, name: string | undefined): ExecutionTarget {
		return this.#folder(this.pcFolders(projectId), name);
	}

	setPcAccess(projectId: string, deviceId: string, allowed: boolean): void {
		const project = this.#codeProject(projectId);
		const target = this.#pcsOf(project).find((entry) => entry.deviceId === deviceId);
		if (!target) throw new MicaError("invalid_request", "This project has no folder on that PC.");
		if (!allowed) {
			this.#pcs.revoke(project, target);
			return;
		}
		if (!this.#pcs.connected(target))
			throw new MicaError("invalid_state", `${this.#pcs.name(target)} is not connected.`);
		this.#pcs.forgive(project, target);
		this.#pcs.ask(project, target);
	}

	/** The user goes on working here, so a PC they refused before may ask again. */
	notePrompt(sessionId: string): void {
		const project = this.#store.find(sessionId)?.project;
		if (!project || !isCode(project)) return;
		for (const target of this.#pcsOf(project)) {
			this.#pcs.forgive(project, target);
			const waits = project.threads.some(
				(thread) => thread.target?.deviceId === target.deviceId && thread.prompts.length > 0,
			);
			if (waits) this.#pcs.ask(project, target);
		}
	}

	/** A PC came or went, or changed what it allows. */
	pcsChanged(hosts: readonly PcHost[]): void {
		const before = this.#connectedPcs;
		this.#connectedPcs = new Set(
			hosts.filter(({ allowed }) => allowed).map(({ deviceId }) => deviceId),
		);
		const isBack = ({ deviceId }: ExecutionTarget) =>
			!before.has(deviceId) && this.#connectedPcs.has(deviceId);
		for (const project of this.#store.list().filter(isCode)) {
			for (const thread of project.threads) {
				const { target } = thread;
				if (!target || !isBack(target)) continue;
				this.#tidySoon(project, thread);
				if (thread.prompts.length > 0) this.#pcs.ask(project, target);
			}
			if (project.workFolders?.some(({ folder }) => isBack(folder))) this.#tidySoon(project);
		}
		this.#pcStateChanged();
	}

	pcAccessChanged(subjectId: string, access: PcAccess): void {
		if (access === "granted")
			for (const project of this.#store.list().filter(isCode)) {
				const isIt = (target: ExecutionTarget) =>
					this.#pcs.subject(project, target).id === subjectId;
				for (const thread of project.threads)
					if (thread.target && isIt(thread.target)) this.#tidySoon(project, thread);
				if (project.workFolders?.some(({ folder }) => isIt(folder))) this.#tidySoon(project);
			}
		this.#pcStateChanged();
	}

	/** Threads that wait for a PC say so in their state. */
	#pcStateChanged(): void {
		this.#pump();
		for (const project of this.#store.list())
			if (this.#pcsOf(project).length > 0) this.#schedulePublish(project);
	}

	/** After a thread was archived. */
	tidyThread(sessionId: string): void {
		const found = this.#store.find(sessionId);
		if (found?.thread) this.#tidySoon(found.project, found.thread);
	}

	#tidySoon(project: CodeProjectRecord, thread?: ThreadRecord): void {
		if (!thread?.target && !project.workFolders?.length) return;
		this.#tidying = this.#tidying
			.then(() => thread && this.#removeWorktree({ project, thread }))
			.catch((error) => this.#options.warn("could not remove a worktree on a PC", error))
			.then(() => this.#removeWorkFolders(project))
			// Last, because removing them needs the access.
			.then(() => this.#pcs.release(project, this.#pcsOf(project)));
	}

	/** An archived thread on a PC gives its worktree up, unless something in it would be missed. */
	async #removeWorktree({ project, thread }: Found): Promise<void> {
		const { target, cwd, sessionId = "" } = thread;
		if (!target || !cwd || cwd === thread.repoRoot || thread.removed?.finished) return;
		const isAtRest = () => !this.#current(project).includes(thread) && !this.#isBusy(thread);
		if (!isAtRest() || this.#pcs.blocked(project, target)) return;
		const record = (removed: RemovedWorktree) => {
			thread.removed = removed;
			return this.#save(project);
		};
		await this.#pcs.withGit(this.#pcs.runner(project, target), target, async (git) => {
			const gone = await removePcWorktree(git, target.cwd, cwd, thread.removed, async (removed) => {
				const user = await this.#options.supervisor().workspaceUser({ ...target, cwd }, sessionId);
				if (user || !isAtRest()) return false;
				await record(removed);
				return true;
			});
			if (gone) await record(gone);
		});
	}

	/** Threads, archived or not, whose worktree on a PC is gone or going. */
	#withoutWorktree(): Found[] {
		return this.#store
			.list()
			.filter(isCode)
			.flatMap((project) => project.threads.map((thread) => ({ project, thread })))
			.filter(({ thread }) => thread.removed);
	}

	/** By its folder and not its thread, because a fork of the conversation works there as well. */
	async restorePcWorktree(place: ExecutionTarget, run: PcRun): Promise<void> {
		const found = this.#withoutWorktree().find(
			({ thread }) => placeOf(thread) === folderKey(place),
		);
		if (!found) return;
		const { project, thread } = found;
		const { target: folder, cwd } = thread;
		if (!folder || !cwd) return;
		await this.#pcs.withGit(run, folder, async (git) => {
			if (!thread.removed) return;
			await restorePcWorktree(git, folder.cwd, cwd, thread.removed);
			thread.removed = undefined;
			await this.#save(project);
		});
	}

	/**
	 * Its conversations stay behind as ordinary sessions. Chats and added ones take the
	 * artifacts they made with them.
	 */
	remove(id: string): Promise<void> {
		return this.#changeOwnership(() => this.#removeNow(id));
	}

	async #removeNow(id: string): Promise<void> {
		const project = this.#store.get(id);
		const guests = isCode(project)
			? project.threads.flatMap(({ added, sessionId }) => (added && sessionId) || [])
			: project.sessionIds;
		if (guests.some((sessionId) => this.#options.supervisor().isBusy(sessionId)))
			throw new MicaError(
				"invalid_state",
				"A chat in this project is working. Delete the project when it has finished.",
			);
		for (const sessionId of guests) {
			const session = await this.#options.sessions.find(sessionId);
			if (session) await this.#move(session, undefined, true);
		}
		await this.#store.remove(id);
		this.#published.delete(id);
		this.#options.publish({ type: "project.removed", projectId: id });
		if (isCode(project)) {
			const folders = project.workFolders ?? [];
			this.#pcs.release(
				project,
				folders.map(({ folder }) => folder),
			);
			// Not before the guests have left: the end of a job wakes its conversation, and a busy one
			// cannot leave.
			for (const { folder } of folders) this.#pcs.stopRuns(project, folder);
			const threads = project.threads.flatMap(({ sessionId }) => sessionId ?? []);
			// Whatever is still being started or reported finds nothing left to do.
			for (const thread of project.threads) thread.prompts = [];
			project.threads = [];
			for (const sessionId of [project.coordinatorSessionId, ...threads])
				await this.#options.supervisor().detach(sessionId, "its project was deleted");
			if (folders.length > 0)
				this.#tidying = this.#tidying
					.then(() => this.#removeWorkFolders(project))
					.then(() => {
						this.#pcs.release(project, []);
						const left = project.workFolders?.map(({ folder }) => folderName(folder));
						if (left?.length)
							this.#options.warn("work folders of a deleted project stay behind", left.join(", "));
					});
		}
		await this.#options.artifactShares.forgetSession(id);
	}

	/** None in Chat. */
	coordinatorOf(id: string): string | undefined {
		const project = this.#store.get(id);
		return isCode(project) ? project.coordinatorSessionId : undefined;
	}

	/** In Code a session's title and its project's or thread's name are one thing. */
	async noteRename(sessionId: string, title: string): Promise<void> {
		const found = this.#store.find(sessionId);
		if (!found || !isCode(found.project)) return;
		if (found.thread) found.thread.title = title;
		else found.project.name = title;
		await this.#store.save(found.project);
		await this.#publish(found.project);
	}

	uploadDir(id: string): string {
		return projectPaths(this.#store.dir(this.#store.get(id).id)).uploads;
	}

	async files(id: string): Promise<ProjectFilesResult> {
		return projectFiles(this.#store.dir(this.#store.get(id).id));
	}

	async deleteFile(id: string, path: string): Promise<void> {
		const { uploads, results } = await this.files(id);
		if (![...uploads, ...results].some((file) => file.path === path))
			throw new MicaError("invalid_request", "not a file of this project");
		await rm(path, { force: true });
	}

	/** A plan started in a fresh session moves the conversation to another id. */
	rekeySession(from: string, to: string): void {
		const found = this.#store.find(from);
		if (!found || !isCode(found.project)) return;
		if (found.thread) {
			found.thread.formerSessionIds = [...(found.thread.formerSessionIds ?? []), from];
			found.thread.sessionId = to;
		} else found.project.coordinatorSessionId = to;
		void this.#save(found.project);
	}

	async forgetSession(sessionId: string): Promise<void> {
		const found = this.#store.find(sessionId);
		if (!found || this.isCoordinator(sessionId)) return;
		this.#leave(found.project, sessionId);
		await this.#store.save(found.project);
		await this.#publish(found.project);
		if (found.thread) this.#tidySoon(found.project, found.thread);
	}

	observe(sessionId: string, event: SessionEvent): void {
		if (event.type === "session.error") {
			// Also before the start, when a turn that is not resumed any more ends with its reason.
			const thread = this.#store.find(sessionId)?.thread;
			if (thread) this.#lastErrors.set(thread.id, event.error.message);
		}
		if (!this.#running) return;
		if (changesArtifacts(event)) {
			const project = this.#store.find(sessionId)?.project;
			if (project) this.#schedulePublish(project);
		}
		if (!STATE_EVENT.test(event.type)) return;
		const found = this.#store.find(sessionId);
		if (!found?.thread) return;
		const { project, thread } = found;
		if (event.type === "agent.start") {
			this.#lastErrors.delete(thread.id);
			// The user works in an added one as before, so it only reports what it was sent.
			const reportDue = thread.reportDue || !thread.added;
			if (thread.reportDue !== reportDue || thread.error !== undefined) {
				thread.reportDue = reportDue;
				thread.error = undefined;
				void this.#save(project);
			}
		}
		this.#touch(project, thread);
	}

	/** Something outside the event stream changed: a watch, or whether it is archived. */
	refresh(sessionId: string): void {
		const found = this.#store.find(sessionId);
		if (!found?.thread) return;
		if (this.#options.archivedSessionIds().includes(sessionId)) {
			found.thread.prompts = [];
			found.thread.reportDue = false;
			void this.#save(found.project);
		}
		this.#touch(found.project, found.thread);
	}

	async startThread(
		projectId: string,
		input: { title: string; prompt: string; repository?: string; baseBranch?: string },
	): Promise<ProjectThread> {
		const project = this.#codeProject(projectId);
		const folder = this.#folder(project.repositories, input.repository);
		const thread = newThread({
			title: input.title,
			...(onPc(folder) ? { repoRoot: folder.cwd, target: folder } : { repoRoot: folder }),
			...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
			prompts: [input.prompt],
		});
		project.threads.push(thread);
		await this.#store.save(project);
		if (thread.target) this.#pcs.ask(project, thread.target);
		this.#pump();
		await this.#publish(project);
		return this.#describeThread(project, thread);
	}

	/** In turn with moves, so a message never goes to a conversation that is leaving. */
	messageThread(projectId: string, threadId: string, message: string): Promise<ProjectThread> {
		return this.#changeOwnership(() => this.#messageNow(projectId, threadId, message));
	}

	async #messageNow(projectId: string, threadId: string, message: string): Promise<ProjectThread> {
		const { project, thread } = this.#thread(projectId, threadId);
		const runner = thread.sessionId ? this.#options.supervisor().get(thread.sessionId) : undefined;
		if (runner?.isStreaming) {
			await runner.steer(message);
			thread.reportDue = true;
			await this.#store.save(project);
		} else {
			if (thread.prompts.length === 0) thread.queuedAt = Date.now();
			thread.prompts.push(message);
			thread.error = undefined;
			await this.#store.save(project);
			if (thread.target) this.#pcs.ask(project, thread.target);
			this.#pump();
			await this.#publish(project);
		}
		return this.#describeThread(project, thread);
	}

	async stopThread(projectId: string, threadId: string): Promise<void> {
		const { project, thread } = this.#thread(projectId, threadId);
		if (!thread.sessionId && !this.#starting.has(thread.id)) return this.#drop({ project, thread });
		thread.prompts = [];
		await this.#store.save(project);
		if (thread.sessionId)
			await this.stopWork(thread.sessionId, {
				by: "session",
				sessionId: project.coordinatorSessionId,
			});
		this.#touch(project, thread);
	}

	/**
	 * End a thread's turn and all that would wake it later, its jobs included.
	 * Ordinary sessions keep theirs.
	 */
	async stopWork(sessionId: string, actor: Actor): Promise<void> {
		const found = this.#store.find(sessionId);
		if (!found?.thread) return;
		const supervisor = this.#options.supervisor();
		const abort = async () => supervisor.get(sessionId)?.abort();
		try {
			if (!supervisor.cancelContinuation(sessionId)) await abort();
			// An abort misses a turn that is only being started, so wait for that one and stop it too.
			if (supervisor.isBusy(sessionId)) await supervisor.withSessionOperation(sessionId, abort);
		} finally {
			// At rest there is no aborted turn to tell that this was on purpose.
			found.thread.reportDue = false;
			await this.#save(found.project);
			await this.#stopWaiting(sessionId, actor);
		}
	}

	async #stopWaiting(sessionId: string, actor: Actor): Promise<void> {
		const { watches, stopJob, supervisor } = this.#options;
		// A delivered result counts too: it is sent again until the session has settled it.
		const live = (await watches.list(sessionId)).filter(
			({ status, delivery }) => status === "pending" || delivery,
		);
		await Promise.all(
			live.map(async ({ id, job, status }) => {
				const watch = await watches.cancel(sessionId, id, { endingJob: true });
				// Too late to hold back, so the turn it has started is stopped instead.
				if (watch?.delivery === "started") await supervisor().get(sessionId)?.abort();
				if (job && status === "pending") await stopJob(id, actor);
			}),
		);
	}

	async archiveThread(projectId: string, threadId: string): Promise<void> {
		const { project, thread } = this.#thread(projectId, threadId);
		if (thread.added)
			throw new MicaError(
				"invalid_request",
				"The user added this conversation, so only they archive it.",
			);
		if (this.#starting.has(thread.id) || this.#isBusy(thread))
			throw new MicaError("invalid_state", "The thread is working. Stop it first.");
		const waitsFor = thread.sessionId && (await this.#waitsFor(thread.sessionId));
		if (waitsFor)
			throw new MicaError(
				"invalid_state",
				`The thread still waits for ${waitsFor}. Stop it first.`,
			);
		if (thread.sessionId) await this.#options.archiveSession(thread.sessionId);
		else await this.#drop({ project, thread });
	}

	async readThread(projectId: string, threadId: string, turns: number): Promise<string> {
		const { thread } = this.#thread(projectId, threadId);
		const messages = thread.sessionId ? await this.#messages(thread.sessionId, turns) : [];
		const text = messages
			.flatMap((message) => {
				const body = textOf(message);
				if (!body) return [];
				if (message.role === "user") return [`User: ${body}`];
				if (message.role === "assistant") return [`Thread: ${body}`];
				if (message.role === "toolResult" && message.toolName === ASK_TOOL_NAME && !message.isError)
					return [`Answered by the user: ${body}`];
				return [];
			})
			.join("\n\n");
		if (!text) return "The thread has no messages yet.";
		return text.length > READ_MAX_CHARS
			? `[earlier text cut]\n${text.slice(-READ_MAX_CHARS)}`
			: text;
	}

	async threads(projectId: string): Promise<ProjectThread[]> {
		return this.#describeThreads(this.#codeProject(projectId));
	}

	/** For the user, who can only drop a thread here while it has no conversation to archive. */
	async removeQueuedThread(projectId: string, threadId: string): Promise<void> {
		const found = this.#thread(projectId, threadId);
		if (found.thread.sessionId || this.#starting.has(threadId))
			throw new MicaError("invalid_state", "This thread has already started.");
		await this.#drop(found);
	}

	#codeProject(id: string): CodeProjectRecord {
		const project = this.#store.get(id);
		if (!isCode(project))
			throw new MicaError("invalid_request", "a project in Chat has no threads");
		return project;
	}

	#chatProject(id: string): ChatProjectRecord {
		const project = this.#store.get(id);
		if (isCode(project)) throw new MicaError("invalid_request", "a project in Code takes no chats");
		return project;
	}

	#context(project: ProjectRecord, role: ProjectContext["role"]): ProjectContext {
		return { id: project.id, dir: this.#store.dir(project.id), role };
	}

	async #folders(input: ProjectFolder[], current: ProjectFolder[]): Promise<ProjectFolder[]> {
		const folders = await Promise.all(
			input.map(async (folder): Promise<ProjectFolder> => {
				if (!onPc(folder)) return mainCheckout(folder);
				const target = { ...folder, cwd: win32.resolve(folder.cwd) };
				const known = current.some((entry) => folderKey(entry) === folderKey(target));
				if (!known && !this.#pcs.connected(target))
					throw new MicaError("invalid_request", `${folder.deviceName} is not connected.`);
				return { ...target, deviceName: this.#pcs.name(target) };
			}),
		);
		return [...new Map(folders.map((folder) => [folderKey(folder), folder])).values()];
	}

	/** The one an agent named, or the first. */
	#folder<T extends ProjectFolder>(folders: readonly T[], name: string | undefined): T {
		const isNamed = (folder: ProjectFolder) =>
			folderName(folder) === name || (onPc(folder) && folder.cwd === name);
		const folder = name === undefined ? folders[0] : folders.find(isNamed);
		if (!folder)
			throw new MicaError(
				"invalid_request",
				`Use one of the project's folders: ${folders.map(folderName).join(", ")}`,
			);
		return folder;
	}

	#pcsOf(project: ProjectRecord): ExecutionTarget[] {
		if (!isCode(project)) return [];
		return projectPcs({ ...project, threads: this.#current(project) });
	}

	#thread(projectId: string, threadId: string): Found {
		const project = this.#codeProject(projectId);
		const thread = this.#current(project).find((entry) => entry.id === threadId);
		if (!thread) throw new MicaError("invalid_request", `No thread ${threadId} here.`);
		return { project, thread };
	}

	/** An archived thread keeps its record, because restoring its session brings it back. */
	#current(project: CodeProjectRecord): ThreadRecord[] {
		const archived = new Set(this.#options.archivedSessionIds());
		return project.threads.filter(({ sessionId }) => !sessionId || !archived.has(sessionId));
	}

	#isBusy(thread: ThreadRecord): boolean {
		return !!thread.sessionId && this.#options.supervisor().isBusy(thread.sessionId);
	}

	/** What will start another turn of a session that is at rest. */
	async #waiting(sessionId: string): Promise<GitHubWatch[]> {
		return (await this.#options.watches.list(sessionId)).filter(isAwaited);
	}

	async #waitsFor(sessionId: string): Promise<string | undefined> {
		const waiting = await this.#waiting(sessionId);
		return waiting.map(({ label }) => label).join(", ") || undefined;
	}

	async #describe(project: ProjectRecord): Promise<Project> {
		const artifacts = await this.#options.artifacts.list(project.id).catch((error) => {
			this.#options.warn("could not list a project's artifacts", error);
			return [];
		});
		if (!isCode(project)) return { ...project, artifacts };
		const current = this.#current(project);
		const { workFolders: _, ...shared } = project;
		return {
			...shared,
			threads: await this.#describeThreads(project),
			archivedThreads: Object.fromEntries(
				project.threads.flatMap((thread) =>
					thread.sessionId && !current.includes(thread) ? [[thread.id, thread.sessionId]] : [],
				),
			),
			artifacts,
		};
	}

	#describeThreads(project: CodeProjectRecord): Promise<ProjectThread[]> {
		return Promise.all(
			this.#current(project).map((thread) => this.#describeThread(project, thread)),
		);
	}

	async #describeThread(project: CodeProjectRecord, thread: ThreadRecord): Promise<ProjectThread> {
		const { id, title, repoRoot, target, sessionId, added, createdAt } = thread;
		return {
			id,
			title,
			repoRoot,
			...(target ? { target } : {}),
			...(sessionId ? { sessionId } : {}),
			...(added ? { added } : {}),
			...(await this.#stateOf(project, thread)),
			createdAt,
		};
	}

	async #stateOf(
		project: CodeProjectRecord,
		thread: ThreadRecord,
	): Promise<Pick<ProjectThread, "state" | "detail" | "waitsFor">> {
		const { sessionId } = thread;
		const waiting = sessionId && this.#options.waitingFor(sessionId);
		if (waiting) return { state: "waiting", detail: waiting };
		if (this.#starting.has(thread.id) || this.#isBusy(thread)) return { state: "working" };
		if (thread.error !== undefined) return { state: "waiting", detail: thread.error };
		if (thread.prompts.length > 0)
			return this.#heldBack({ project, thread }) ?? { state: "queued" };
		const waitsFor = sessionId && (await this.#waitsFor(sessionId));
		return waitsFor ? { state: "working", waitsFor } : { state: "idle" };
	}

	/** One at a time, because a description that took longer would otherwise replace a newer one. */
	#publish(project: ProjectRecord): Promise<void> {
		const result = this.#publishing.then(async () => {
			const described = await this.#describe(project);
			if (!this.#store.list().includes(project)) return;
			if (isDeepStrictEqual(this.#published.get(project.id), described)) return;
			this.#published.set(project.id, described);
			this.#options.publish({ type: "project.changed", project: described });
		});
		this.#publishing = result.catch(() => undefined);
		return result;
	}

	#schedulePublish(project: ProjectRecord): void {
		if (this.#publishTimers.has(project.id)) return;
		this.#publishTimers.set(
			project.id,
			setTimeout(() => {
				this.#publishTimers.delete(project.id);
				void this.#publish(project).catch((error) =>
					this.#options.warn("could not publish a project", error),
				);
			}, PUBLISH_MS),
		);
	}

	#touch(project: CodeProjectRecord, thread: ThreadRecord): void {
		this.#schedulePublish(project);
		this.#scheduleSettle(project, thread);
	}

	#scheduleSettle(project: CodeProjectRecord, thread: ThreadRecord): void {
		clearTimeout(this.#settleTimers.get(thread.id));
		this.#settleTimers.set(
			thread.id,
			setTimeout(() => {
				this.#settleTimers.delete(thread.id);
				void this.#settle(project, thread)
					.catch((error) => this.#options.warn("could not report a thread", error))
					.finally(() => this.#pump());
			}, this.#settleMs),
		);
	}

	/** Report a thread that has come to rest, with nothing left that would start another turn. */
	async #settle(project: CodeProjectRecord, thread: ThreadRecord): Promise<void> {
		const { sessionId } = thread;
		const resting = () =>
			thread.reportDue &&
			this.#current(project).includes(thread) &&
			!this.#starting.has(thread.id) &&
			!this.#isBusy(thread);
		if (!sessionId || !resting()) return;
		if (await this.#waitsFor(sessionId)) return this.#publish(project);
		const last = (await this.#messages(sessionId, 1)).findLast(
			(message) => message.role === "assistant",
		);
		if (!resting()) return;
		thread.reportDue = false;
		// Stopped on purpose, by the user or by the coordinator itself.
		if (last?.stopReason !== "aborted") {
			const failure =
				last?.stopReason === "stop"
					? undefined
					: (last?.errorMessage ?? this.#lastErrors.get(thread.id));
			thread.error = failure;
			await this.#report(project, thread, failure ?? (last ? textOf(last) : ""));
		}
		await this.#store.save(project);
		await this.#publish(project);
	}

	async #report(project: CodeProjectRecord, thread: ThreadRecord, text: string): Promise<void> {
		const { id: threadId, title, sessionId } = thread;
		try {
			// It can have switched to another worktree since it started.
			const session = sessionId ? await this.#options.sessions.find(sessionId) : undefined;
			const checkout = session?.target ? folderName(session.target) : (session?.cwd ?? thread.cwd);
			await this.#options.watches.report(project.coordinatorSessionId, {
				thread: {
					threadId,
					title,
					...(sessionId ? { sessionId } : {}),
					...(checkout ? { checkout } : {}),
					...(thread.error === undefined ? {} : { failed: true }),
				},
				status: thread.error === undefined ? "passed" : "failed",
				detail:
					text.length > REPORT_MAX_CHARS
						? `${text.slice(0, REPORT_MAX_CHARS)}\n[cut, read_thread has the rest]`
						: text,
			});
		} catch (error) {
			thread.reportDue = true;
			throw error;
		}
	}

	async #messages(sessionId: string, turns: number): Promise<ChatMessage[]> {
		const summary = await this.#options.sessions.find(sessionId);
		if (!summary) return [];
		const live = this.#options.supervisor().get(sessionId)?.activeTreeLeafId;
		const page = await this.#options.sessions.readHistoryPage(
			summary.path,
			{ limit: turns },
			live === undefined ? this.#options.sessionLeaf(sessionId) : live,
		);
		return page.messages;
	}

	#allThreads(): Found[] {
		return this.#store
			.list()
			.filter(isCode)
			.flatMap((project) => this.#current(project).map((thread): Found => ({ project, thread })));
	}

	/** Why a thread on a PC cannot start its turn yet, whatever slots are free. */
	#heldBack({ project, thread }: Found): Pick<ProjectThread, "state" | "detail"> | undefined {
		if (!thread.target) return undefined;
		const blocked = this.#pcs.blocked(project, thread.target);
		if (blocked) return blocked;
		// Without git there is one copy of the files, so those who work in it take turns.
		const here = placeOf(thread);
		const other = this.#allThreads().find(
			(found) =>
				found.thread !== thread &&
				here !== undefined &&
				placeOf(found.thread) === here &&
				(this.#starting.has(found.thread.id) || this.#isBusy(found.thread)),
		);
		return other && { state: "queued", detail: `${other.thread.title} works in this folder` };
	}

	/** Start queued threads, oldest first, while fewer than the limit are working. */
	#pump(): void {
		if (!this.#running || this.#capacityTimer) return;
		const all = this.#allThreads();
		const isActive = ({ thread }: Found) => this.#starting.has(thread.id) || this.#isBusy(thread);
		const queued = all
			.filter(
				({ thread }) =>
					thread.prompts.length > 0 &&
					thread.error === undefined &&
					!this.#starting.has(thread.id) &&
					!(
						thread.sessionId &&
						(this.#options.supervisor().get(thread.sessionId)?.isStreaming ||
							this.#options.supervisor().isRecovering(thread.sessionId))
					),
			)
			.sort((a, b) => a.thread.queuedAt - b.thread.queuedAt);
		for (const next of queued) {
			if (all.filter((found) => found !== next && isActive(found)).length >= PROJECT_THREAD_LIMIT)
				continue;
			if (this.#heldBack(next)) continue;
			this.#starting.add(next.thread.id);
			void this.#run(next).finally(() => {
				this.#starting.delete(next.thread.id);
				this.#touch(next.project, next.thread);
			});
		}
	}

	async #run({ project, thread }: Found): Promise<void> {
		try {
			const sessionId = thread.sessionId ?? (await this.#open(project, thread));
			if (!sessionId) return;
			const supervisor = this.#options.supervisor();
			await supervisor.withSessionOperation(sessionId, async () => {
				const runner = supervisor.get(sessionId) ?? (await supervisor.attach(sessionId));
				supervisor.assertCommandAllowed(sessionId, runner);
				supervisor.touch(sessionId);
				await supervisor.captureBeforePrompt(sessionId);
				const sent = [...thread.prompts];
				// Stopped while its checkout or its session was being made ready.
				if (sent.length === 0) return;
				await runner.prompt(sent.join("\n\n"));
				thread.prompts.splice(0, sent.length);
				thread.reportDue = true;
			});
		} catch (error) {
			if (error instanceof MicaError && error.code === "capacity_exhausted") {
				this.#capacityTimer ??= setTimeout(() => {
					this.#capacityTimer = undefined;
					this.#pump();
				}, CAPACITY_RETRY_MS);
				return;
			}
			// Stopped or archived in the meantime, so the failure is of no interest.
			if (thread.prompts.length === 0) return;
			// Its PC went away meanwhile. It starts by itself once that is back.
			if (this.#heldBack({ project, thread })) return;
			thread.error = error instanceof Error ? error.message : String(error);
			await this.#report(project, thread, thread.error).catch((cause) =>
				this.#options.warn("could not report a thread", cause),
			);
		} finally {
			await this.#save(project);
		}
	}

	/** Its new session, or undefined while another thread works in the same folder. */
	async #open(project: CodeProjectRecord, thread: ThreadRecord): Promise<string | undefined> {
		const supervisor = this.#options.supervisor();
		const { target } = thread;
		if (!thread.cwd) {
			const create = this.#options.createWorktree ?? createWorktree;
			const name = branchName(thread.title);
			const reserved = this.#withoutWorktree().map((gone) => win32.basename(gone.thread.cwd ?? ""));
			thread.cwd = target
				? await this.#pcs.checkout(project, target, thread.baseBranch, name, reserved)
				: (await create(thread.repoRoot, thread.baseBranch, name)).cwd;
			// Before anything else runs, so of two threads that get here together one goes on.
			const held = this.#heldBack({ project, thread });
			await this.#store.save(project);
			if (held) return undefined;
		}
		const { sessionId } = await supervisor.createSession(
			target ? "" : thread.cwd,
			undefined,
			"code",
			target && { ...target, cwd: thread.cwd },
			!target,
			this.#context(project, "thread"),
		);
		thread.sessionId = sessionId;
		const place = target ? {} : { repoRoot: thread.repoRoot, worktree: basename(thread.cwd) };
		// As an operation, so its idle host is not stopped before it has its name and model.
		await supervisor.withSessionOperation(sessionId, async () => {
			await this.#store.save(project);
			await this.#publish(project);
			await this.#nameSession(sessionId, thread.title, place);
			const model = project.threadModel;
			if (model)
				await supervisor
					.get(sessionId)
					?.setModel(model.provider, model.id, { thinkingLevel: model.thinkingLevel });
		});
		return sessionId;
	}

	/** A session's first announcement does not say where its checkout belongs, so this one does. */
	async #nameSession(
		sessionId: string,
		title: string,
		place: Pick<SessionSummary, "repoRoot" | "worktree">,
	): Promise<void> {
		const supervisor = this.#options.supervisor();
		await supervisor.get(sessionId)?.rename(title);
		supervisor.noteTitle(sessionId, title);
		const session = supervisor.liveSessions().find((entry) => entry.id === sessionId);
		if (session)
			this.#options.publish({ type: "session.upsert", session: { ...session, ...place } });
	}

	async #drop({ project, thread }: Found): Promise<void> {
		project.threads = project.threads.filter((entry) => entry !== thread);
		await this.#store.save(project);
		await this.#publish(project);
		this.#tidySoon(project, thread);
	}

	#save(project: ProjectRecord): Promise<void> {
		return this.#store
			.save(project)
			.catch((error) => this.#options.warn("could not save a project", error));
	}
}
