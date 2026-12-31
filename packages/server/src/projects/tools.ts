import {
	MESSAGE_THREAD_TOOL_NAME,
	type ProjectThread,
	START_THREAD_TOOL_NAME,
	type ThreadToolDetails,
} from "@mica/protocol";
import { z } from "zod";
import type { HostToolRegistration } from "../agent/runner.ts";
import type { PcAccessService } from "../pc/access.ts";
import { powershellTool } from "../pc/tools.ts";
import type { Projects } from "./manager.ts";

/** The coordinator hands work out, so it gets no tool that edits a checkout or leaves its own. */
export const COORDINATOR_WITHHELD_TOOLS = ["edit", "write", "switch_worktree"];

const startInput = z.object({
	title: z.string().trim().min(1).max(80),
	prompt: z.string().trim().min(1),
	repository: z.string().optional(),
	baseBranch: z.string().optional(),
});
const threadInput = z.object({ threadId: z.string().min(1) });
const messageInput = threadInput.extend({ message: z.string().trim().min(1) });
const readInput = threadInput.extend({ turns: z.number().int().min(1).max(20).default(1) });

const threadId = { type: "string", description: "Thread id from start_thread or list_threads." };

/** The coordinator's own tools reach only the server. */
function pcLookToolFor(
	projects: Projects,
	projectId: string,
	pc: PcAccessService,
): HostToolRegistration {
	return powershellTool(
		"Look at one of the project's folders on a PC with a Windows PowerShell 5.1 command, run as the user's Windows account. Only look: threads make the changes. Each call starts a fresh process in the folder.",
		{
			folder: {
				type: "string",
				description: "A folder on a PC, as the project names it. Defaults to the first of those.",
			},
		},
		({ folder }) => {
			const target = projects.pcFolder(projectId, folder as string | undefined);
			const subject = projects.pcSubject(projectId, target);
			if (!subject) throw new Error("This project was deleted.");
			return { cwd: target.cwd, run: (...run) => pc.run(subject, target, ...run) };
		},
	);
}

/** `registering` also lists what the project can come to need while the session is open. */
export function coordinatorToolsFor(
	projects: Projects,
	projectId: string,
	pc: PcAccessService,
	registering = false,
): HostToolRegistration[] {
	const result = (thread: ProjectThread, output: string) => ({
		output,
		details: { threadId: thread.id, title: thread.title } satisfies ThreadToolDetails,
	});
	const progress = ({ state, detail }: ProjectThread) => {
		if (state === "waiting")
			return `It reads this only after the user has responded to "${detail}".`;
		if (state !== "queued") return "It is working on it.";
		return `It is queued ${detail ? `for now: ${detail}` : "until another thread finishes"}.`;
	};
	const looksAtPc = registering || projects.pcFolders(projectId).length > 0;
	return [
		...(looksAtPc ? [pcLookToolFor(projects, projectId, pc)] : []),
		{
			name: START_THREAD_TOOL_NAME,
			label: "Start thread",
			description:
				"Start a thread: a new Code conversation in its own worktree that carries out one piece of work and reports back here when it finishes. Returns at once. When too many threads are working, it waits in a queue and starts by itself.",
			promptSnippet: "Hand a piece of work to a new thread",
			parameters: {
				type: "object",
				properties: {
					title: {
						type: "string",
						maxLength: 80,
						description: "What the thread does, in a few words. Also names its branch.",
					},
					prompt: {
						type: "string",
						description:
							"The whole task. The thread sees nothing of this conversation, so include the goal, constraints, known facts and paths, and how to tell it is done.",
					},
					repository: {
						type: "string",
						description:
							"One of the project's folders, as the project names it. Defaults to the first.",
					},
					baseBranch: {
						type: "string",
						description:
							"Local branch to start from. Defaults to the fetched origin/<default branch>.",
					},
				},
				required: ["title", "prompt"],
			},
			execute: async (params) => {
				const thread = await projects.startThread(projectId, startInput.parse(params));
				return result(
					thread,
					`Started thread ${thread.id}. ${progress(thread)} Its report arrives here by itself. Link to it: [${thread.title}](threads/${thread.id})`,
				);
			},
		},
		{
			name: MESSAGE_THREAD_TOOL_NAME,
			label: "Message thread",
			description:
				"Send a message to an existing thread: a correction, an answer or follow-up work. A working thread gets it at its next step, a finished one starts again.",
			parameters: {
				type: "object",
				properties: { threadId, message: { type: "string" } },
				required: ["threadId", "message"],
			},
			execute: async (params) => {
				const input = messageInput.parse(params);
				const thread = await projects.messageThread(projectId, input.threadId, input.message);
				return result(thread, `Sent to thread ${thread.id}. ${progress(thread)}`);
			},
		},
		{
			name: "list_threads",
			label: "List threads",
			description:
				"List this project's threads with their state. waitsFor names the running job or check that will wake a quiet thread. Reports arrive by themselves, so do not poll with this.",
			parameters: { type: "object", properties: {} },
			execute: async () => JSON.stringify(await projects.threads(projectId)),
		},
		{
			name: "read_thread",
			label: "Read thread",
			description:
				"Read the messages of a thread's last turns and what the user answered there, without its other tool calls. Use it when a report is cut short or raises a question.",
			parameters: {
				type: "object",
				properties: {
					threadId,
					turns: { type: "integer", minimum: 1, maximum: 20, default: 1 },
				},
				required: ["threadId"],
			},
			execute: async (params) => {
				const input = readInput.parse(params);
				return projects.readThread(projectId, input.threadId, input.turns);
			},
		},
		{
			name: "stop_thread",
			label: "Stop thread",
			description:
				"Stop what a thread is doing, with the jobs and checks it waits for. One that is still queued is removed.",
			parameters: { type: "object", properties: { threadId }, required: ["threadId"] },
			execute: async (params) => {
				await projects.stopThread(projectId, threadInput.parse(params).threadId);
				return "Stopped. It will not report this turn.";
			},
		},
		{
			name: "archive_thread",
			label: "Archive thread",
			description:
				"Archive a thread whose work is merged or no longer needed. Its worktree is removed when nothing in it would be lost.",
			parameters: { type: "object", properties: { threadId }, required: ["threadId"] },
			execute: async (params) => {
				await projects.archiveThread(projectId, threadInput.parse(params).threadId);
				return "Archived.";
			},
		},
	];
}
