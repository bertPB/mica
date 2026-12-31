import { win32 } from "node:path";
import { type ExecutionTarget, folderKey, type ProjectThread, projectPcKey } from "@mica/protocol";
import type { PcAccessService, PcSubject } from "../pc/access.ts";
import { createPcWorktree, type PcGit, type PcRun, pcFolderNames, pcGit } from "../pc/worktree.ts";
import { withIndexLock } from "../sessions/git-exec.ts";
import type { ProjectRecord } from "./store.ts";

/** What a project needs from the PCs it works on: one approval for each, and worktrees there. */
export class ProjectPcs {
	readonly #pc: PcAccessService;

	constructor(pc: PcAccessService) {
		this.#pc = pc;
	}

	subject(project: ProjectRecord, { deviceId }: ExecutionTarget): PcSubject {
		return { id: projectPcKey(project.id, deviceId), title: project.name, project: true };
	}

	/** The PC's own name, while it is connected. */
	name({ deviceId, deviceName }: ExecutionTarget): string {
		return this.#pc.host(deviceId)?.name ?? deviceName;
	}

	connected({ deviceId }: ExecutionTarget): boolean {
		return this.#pc.host(deviceId) !== undefined;
	}

	/** Why nothing of the project can run on the PC now, as the state of a thread that is to. */
	blocked(
		project: ProjectRecord,
		target: ExecutionTarget,
	): Pick<ProjectThread, "state" | "detail"> | undefined {
		const name = this.name(target);
		const host = this.#pc.host(target.deviceId);
		if (!host) return { state: "queued", detail: `${name} is not connected` };
		if (!host.allowed)
			return { state: "queued", detail: `Agent sessions are turned off on ${name}` };
		switch (this.#pc.access(this.subject(project, target).id)) {
			case "granted":
				return undefined;
			case "waiting":
				return { state: "waiting", detail: `Approve access on ${name}` };
			case "denied":
				return { state: "waiting", detail: `Access to ${name} was denied` };
			default:
				return { state: "waiting", detail: `Needs access to ${name}` };
		}
	}

	/** Ask on the PC, unless the user has refused or ended the project's access there. */
	ask(project: ProjectRecord, target: ExecutionTarget): void {
		const subject = this.subject(project, target);
		if (this.#pc.access(subject.id) === "none")
			// The answer arrives as a change of access.
			void this.#pc.ensureGrant(subject, target).catch(() => undefined);
	}

	/** Forget a refusal, so the next use asks again. */
	forgive(project: ProjectRecord, target: ExecutionTarget): void {
		this.#pc.reset(this.subject(project, target).id);
	}

	revoke(project: ProjectRecord, target: ExecutionTarget): void {
		this.#pc.revoke(this.subject(project, target).id);
	}

	stopRuns(project: ProjectRecord, target: ExecutionTarget): void {
		this.#pc.stopRuns(this.subject(project, target).id);
	}

	/** End the access to every PC but those the project still uses. */
	release({ id }: ProjectRecord, used: readonly ExecutionTarget[]): void {
		const kept = used.map(({ deviceId }) => projectPcKey(id, deviceId));
		for (const [key, access] of Object.entries(this.#pc.list().access))
			if (
				key.startsWith(projectPcKey(id, "")) &&
				!kept.includes(key) &&
				(access === "granted" || access === "waiting")
			)
				this.#pc.revoke(key);
	}

	/** For a session whose access its project's takes the place of. */
	revokeSession(sessionId: string): void {
		this.#pc.revoke(sessionId);
	}

	/** Where a new thread works: a worktree of its own, or the folder itself without git. */
	checkout(
		project: ProjectRecord,
		target: ExecutionTarget,
		baseBranch: string | undefined,
		name: string,
		/** Folder names of worktrees that are gone for now. */
		reserved: readonly string[],
	): Promise<string> {
		const run = this.runner(project, target);
		return this.withGit(run, target, async (git) => {
			const names = async (path: string) => [...(await pcFolderNames(run)(path)), ...reserved];
			const path = await createPcWorktree(git, names, target.cwd, baseBranch, name);
			return path ? win32.normalize(path) : target.cwd;
		});
	}

	runner(project: ProjectRecord, target: ExecutionTarget): PcRun {
		return (operation) => this.#pc.run(this.subject(project, target), target, operation);
	}

	/** Changes to the worktrees of one folder take turns. */
	withGit<T>(run: PcRun, folder: ExecutionTarget, task: (git: PcGit) => Promise<T>): Promise<T> {
		return withIndexLock(folderKey(folder), () => task(pcGit(run, folder.cwd)));
	}
}
