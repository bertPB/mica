/**
 * Projects, of two kinds that share their instructions, files, memory and artifacts.
 *
 * In Code, one coordinator conversation hands work to parallel threads. A thread is an
 * ordinary Code session, so its transcript, checkout and pull requests are read through the
 * session commands. What is here is only what a session does not know: which project it
 * belongs to, and whether it is waiting for a slot or for the user.
 *
 * In Chat, a project groups chats the user starts. None of them coordinates the others.
 */
import { z } from "zod";
import { ArtifactManifestSchema } from "./artifacts.ts";
import { FileEntrySchema } from "./files.ts";
import { type ExecutionTarget, ExecutionTargetSchema } from "./pc.ts";
import { ThinkingLevelSchema } from "./thinking.ts";

/** Threads that may work at once, across every project. The rest wait in a queue. */
export const PROJECT_THREAD_LIMIT = 3;

export const ProjectModelSchema = z.object({
	provider: z.string().min(1),
	id: z.string().min(1),
	thinkingLevel: ThinkingLevelSchema.optional(),
});
export type ProjectModel = z.infer<typeof ProjectModelSchema>;

/** A main checkout on the server, or a folder on one of the user's PCs. */
export const ProjectFolderSchema = z.union([z.string().min(1), ExecutionTargetSchema]);
export type ProjectFolder = z.infer<typeof ProjectFolderSchema>;

/** What agents call a folder, and name it by. */
export const folderName = (folder: ProjectFolder): string =>
	typeof folder === "string" ? folder : `${folder.cwd} on ${folder.deviceName}`;

/** Windows takes any spelling of a path's case for the same folder. */
export const folderKey = (folder: ProjectFolder): string =>
	typeof folder === "string" ? folder : `${folder.deviceId}:${folder.cwd.toLowerCase()}`;

/** One target for each PC that a project has a folder or a thread on, as it needs access there. */
export function projectPcs(project: {
	repositories: readonly ProjectFolder[];
	threads: readonly { target?: ExecutionTarget | undefined }[];
}): ExecutionTarget[] {
	const targets = [...project.repositories, ...project.threads.map(({ target }) => target)];
	return [
		...new Map(
			targets.flatMap((target) =>
				typeof target === "object" ? [[target.deviceId, target] as const] : [],
			),
		).values(),
	];
}

/** What agents call the server among a project's machines. */
export const SERVER_MACHINE = "server";

export type ProjectMachine = { name: string; target: ExecutionTarget };

/**
 * The PCs a project's threads can run things on: those it has a folder on, and the thread's own
 * `home`. No two have the same name, so an agent cannot reach another one than it named.
 */
export function projectMachines(
	folders: readonly ProjectFolder[],
	home?: ExecutionTarget,
): ProjectMachine[] {
	const targets = new Map(home ? [[home.deviceId, home]] : []);
	for (const folder of folders)
		if (typeof folder !== "string" && !targets.has(folder.deviceId))
			targets.set(folder.deviceId, folder);
	const key = ({ deviceName }: ExecutionTarget) => deviceName.toLowerCase();
	const taken = [SERVER_MACHINE, ...[...targets.values()].map(key)];
	return [...targets.values()].map((target) => ({
		name:
			taken.filter((name) => name === key(target)).length > 1
				? `${target.deviceName} (${target.deviceId.slice(0, 8)})`
				: target.deviceName,
		target,
	}));
}

export const ProjectThreadStateSchema = z.enum([
	/** Its next message waits for a free slot, or for its PC. */
	"queued",
	"working",
	/** A question, an approval or a failure needs the user. */
	"waiting",
	"idle",
]);
export type ProjectThreadState = z.infer<typeof ProjectThreadStateSchema>;

export const ProjectThreadSchema = z.object({
	id: z.string(),
	title: z.string(),
	/** Main checkout of the repository the thread works in, or its folder on a PC. */
	repoRoot: z.string(),
	/** Set for a thread that works on a PC. */
	target: ExecutionTargetSchema.optional(),
	/** Absent until the thread has left the queue for the first time. */
	sessionId: z.string().optional(),
	state: ProjectThreadStateSchema,
	/** The question, approval or failure behind `waiting`, or what keeps a `queued` one from its PC. */
	detail: z.string().optional(),
	/** The jobs and checks that will wake a `working` thread that is quiet until then. */
	waitsFor: z.string().optional(),
	/** The user started this conversation and added it later, so it can also leave again. */
	added: z.boolean().optional(),
	createdAt: z.number(),
});
export type ProjectThread = z.infer<typeof ProjectThreadSchema>;

const nameSchema = z.string().trim().min(1).max(80);
const instructionsSchema = z.string().max(20_000);
/** Threads start in the first by default. The coordinator runs in the first one on the server. */
const repositoriesSchema = z.array(ProjectFolderSchema).min(1).max(20);

const sharedShape = {
	id: z.string(),
	name: z.string(),
	instructions: z.string(),
	createdAt: z.number(),
	/** Made by any conversation of the project, the last changed first. */
	artifacts: z.array(ArtifactManifestSchema),
};
export const CodeProjectSchema = z.object({
	...sharedShape,
	/** Absent on projects from before Chat had them. */
	experience: z.literal("code").optional(),
	repositories: repositoriesSchema,
	threadModel: ProjectModelSchema.optional(),
	coordinatorSessionId: z.string(),
	threads: z.array(ProjectThreadSchema),
	/** Session of each archived thread by thread id, so a link to one still opens it. */
	archivedThreads: z.record(z.string(), z.string()).optional(),
});
export type CodeProject = z.infer<typeof CodeProjectSchema>;
export const ChatProjectSchema = z.object({
	...sharedShape,
	experience: z.literal("chat"),
	sessionIds: z.array(z.string()),
});
export type ChatProject = z.infer<typeof ChatProjectSchema>;
export const ProjectSchema = z.union([CodeProjectSchema, ChatProjectSchema]);
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectResultSchema = z.object({ project: ProjectSchema });
export type ProjectResult = z.infer<typeof ProjectResultSchema>;

/** `uploads` were added by the user, `results` were written by the project's agents. */
export const ProjectFilesResultSchema = z.object({
	uploads: z.array(FileEntrySchema),
	results: z.array(FileEntrySchema),
});
export type ProjectFilesResult = z.infer<typeof ProjectFilesResultSchema>;

const projectId = z.string().min(1);

export const ProjectCommandSchemas = [
	z.object({
		command: z.literal("createProject"),
		name: nameSchema,
		instructions: instructionsSchema,
		repositories: repositoriesSchema,
	}),
	z.object({
		command: z.literal("createChatProject"),
		name: nameSchema,
		instructions: instructionsSchema,
	}),
	/**
	 * Moves a conversation, with the artifacts it made, into a project of its own kind.
	 * `null` takes it out of its project.
	 */
	z.object({
		command: z.literal("setSessionProject"),
		sessionId: z.string().min(1),
		projectId: projectId.nullable(),
	}),
	z.object({
		command: z.literal("updateProject"),
		projectId,
		name: nameSchema.optional(),
		instructions: instructionsSchema.optional(),
		/** This and `threadModel` exist in Code only. */
		repositories: repositoriesSchema.optional(),
		/** `null` returns threads to the default model of their repository. */
		threadModel: ProjectModelSchema.nullable().optional(),
	}),
	z.object({ command: z.literal("deleteProject"), projectId }),
	/** Ask on the PC for access for the whole project, or take it back. */
	z.object({
		command: z.literal("setProjectPcAccess"),
		projectId,
		deviceId: z.string().min(1),
		allowed: z.boolean(),
	}),
	/** Drop a thread that has not started. One that has is archived as a session. */
	z.object({ command: z.literal("removeQueuedThread"), projectId, threadId: z.string().min(1) }),
	z.object({ command: z.literal("listProjectFiles"), projectId }),
	z.object({ command: z.literal("deleteProjectFile"), projectId, path: z.string().min(1) }),
] as const;

export const ProjectChangedSchema = z.object({
	type: z.literal("project.changed"),
	project: ProjectSchema,
});
export const ProjectRemovedSchema = z.object({
	type: z.literal("project.removed"),
	projectId: z.string(),
});

/** A thread's report, as recorded in the coordinator's transcript. */
export const THREAD_REPORT_MESSAGE_TYPE = "mica:thread-report";
export const ThreadReportSchema = z.object({
	threadId: z.string(),
	sessionId: z.string().optional(),
	title: z.string(),
	/** Where the thread's work is checked out, for a coordinator that looks at it. */
	checkout: z.string().optional(),
	failed: z.boolean().optional(),
});
export type ThreadReport = z.infer<typeof ThreadReportSchema>;

/** The coordinator's tools whose result names a thread, which the transcript shows in place of the call. */
export const START_THREAD_TOOL_NAME = "start_thread";
export const MESSAGE_THREAD_TOOL_NAME = "message_thread";
/** What those two attach to their result. */
export const ThreadToolDetailsSchema = z.object({
	threadId: z.string(),
	title: z.string(),
});
export type ThreadToolDetails = z.infer<typeof ThreadToolDetailsSchema>;
