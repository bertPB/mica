import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { projectPaths } from "@mica/agent-host/project";
import {
	ChatProjectSchema,
	CodeProjectSchema,
	ExecutionTargetSchema,
	MicaError,
} from "@mica/protocol";
import { z } from "zod";
import { removedWorktree } from "../pc/worktree.ts";
import { writeFileAtomically } from "../settings/store.ts";

const threadRecord = z.object({
	id: z.string(),
	title: z.string(),
	repoRoot: z.string(),
	/** The project's folder, for a thread on a PC. */
	target: ExecutionTargetSchema.optional(),
	baseBranch: z.string().optional(),
	/** Checkout made for the thread, kept so a retried start does not make another. */
	cwd: z.string().optional(),
	/** Set once archiving the thread began to remove `cwd` on a PC. */
	removed: removedWorktree.optional(),
	sessionId: z.string().optional(),
	/** Ids it had before a plan started in a fresh session. Artifacts made then still carry them. */
	formerSessionIds: z.array(z.string()).optional(),
	/** Messages the thread has not received yet. */
	prompts: z.array(z.string()),
	queuedAt: z.number(),
	/** It worked since its last report to the coordinator. */
	reportDue: z.boolean(),
	error: z.string().optional(),
	added: z.boolean().optional(),
	createdAt: z.number(),
});
export type ThreadRecord = z.infer<typeof threadRecord>;

const codeProjectRecord = CodeProjectSchema.omit({ artifacts: true, archivedThreads: true }).extend(
	{
		threads: z.array(threadRecord),
		/**
		 * Its threads' folders on PCs that are not their home, until they are gone from there. Kept
		 * here because a thread can leave the project while the PC is away.
		 */
		workFolders: z
			.array(z.object({ threadId: z.string(), folder: ExecutionTargetSchema }))
			.optional(),
	},
);
export type CodeProjectRecord = z.infer<typeof codeProjectRecord>;
const chatProjectRecord = ChatProjectSchema.omit({ artifacts: true });
export type ChatProjectRecord = z.infer<typeof chatProjectRecord>;
const projectRecord = z.union([codeProjectRecord, chatProjectRecord]);
export type ProjectRecord = z.infer<typeof projectRecord>;

/** One folder per project, holding its record, memory and files. Records are changed in place, then saved. */
export class ProjectStore {
	#records = new Map<string, ProjectRecord>();
	#queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly root: string) {}

	async load(): Promise<void> {
		const names = await readdir(this.root).catch(() => []);
		for (const name of names) {
			try {
				const text = await readFile(projectPaths(this.dir(name)).record, "utf8");
				this.#records.set(name, projectRecord.parse(JSON.parse(text)));
			} catch (error) {
				console.error(`could not load project ${name}`, error);
			}
		}
	}

	dir(id: string): string {
		return join(this.root, id);
	}

	list(): ProjectRecord[] {
		return [...this.#records.values()].sort((a, b) => a.createdAt - b.createdAt);
	}

	has(id: string): boolean {
		return this.#records.has(id);
	}

	get(id: string): ProjectRecord {
		const record = this.#records.get(id);
		if (!record) throw new MicaError("invalid_request", "this project no longer exists");
		return record;
	}

	/** By the project's own id, or by that of a conversation in it. */
	find(
		id: string,
	):
		| { project: CodeProjectRecord; thread: ThreadRecord }
		| { project: ProjectRecord; thread?: undefined }
		| undefined {
		const own = this.#records.get(id);
		if (own) return { project: own };
		for (const project of this.#records.values()) {
			if (project.experience === "chat") {
				if (project.sessionIds.includes(id)) return { project };
				continue;
			}
			if (project.coordinatorSessionId === id) return { project };
			const thread = project.threads.find((entry) => entry.sessionId === id);
			if (thread) return { project, thread };
		}
		return undefined;
	}

	async prepareDir(id: string): Promise<string> {
		const { uploads, results } = projectPaths(this.dir(id));
		await mkdir(uploads, { recursive: true });
		await mkdir(results, { recursive: true });
		return this.dir(id);
	}

	async add(project: ProjectRecord): Promise<void> {
		this.#records.set(project.id, project);
		await this.save(project);
	}

	save(project: ProjectRecord): Promise<void> {
		return this.#enqueue(async () => {
			if (this.#records.get(project.id) !== project) return;
			await writeFileAtomically(
				projectPaths(this.dir(project.id)).record,
				JSON.stringify(project, null, "\t"),
			);
		});
	}

	remove(id: string): Promise<void> {
		this.#records.delete(id);
		return this.#enqueue(() => rm(this.dir(id), { recursive: true, force: true }));
	}

	flush(): Promise<unknown> {
		return this.#queue;
	}

	#enqueue<T>(task: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(task);
		this.#queue = result.catch(() => undefined);
		return result;
	}
}
