import type {
	FileEntry,
	Project,
	ProjectFilesResult,
	ProjectFolder,
	ProjectModel,
	ProjectResult,
} from "@mica/protocol";
import { asProtocolError, useStore } from "../store.ts";
import type { MicaClient } from "./client.ts";

/** The server broadcasts every change, so `projects` in the store follows without a write here. */
function connected(): MicaClient {
	const { client } = useStore.getState();
	if (!client) throw new Error("not connected");
	return client;
}

export async function createProject(input: {
	name: string;
	instructions: string;
	repositories: ProjectFolder[];
}): Promise<Project> {
	return (await connected().send<ProjectResult>({ command: "createProject", ...input })).project;
}

export async function createChatProject(input: {
	name: string;
	instructions: string;
}): Promise<Project> {
	return (await connected().send<ProjectResult>({ command: "createChatProject", ...input }))
		.project;
}

export async function setSessionProject(
	sessionId: string,
	projectId: string | null,
): Promise<void> {
	await connected().send({ command: "setSessionProject", sessionId, projectId });
}

/** From the open conversation, which also shows why it could not leave. */
export async function leaveProject(sessionId: string): Promise<void> {
	await setSessionProject(sessionId, null).catch((error: unknown) =>
		useStore.setState(({ errors }) => ({
			errors: { ...errors, [sessionId]: asProtocolError(error) },
		})),
	);
}

export async function updateProject(
	projectId: string,
	patch: {
		name?: string;
		instructions?: string;
		repositories?: ProjectFolder[];
		threadModel?: ProjectModel | null;
	},
): Promise<void> {
	await connected().send({ command: "updateProject", projectId, ...patch });
}

/** Allowing asks on the PC, where the user then approves it. */
export async function setProjectPcAccess(
	projectId: string,
	deviceId: string,
	allowed: boolean,
): Promise<void> {
	await connected().send({ command: "setProjectPcAccess", projectId, deviceId, allowed });
}

export async function deleteProject(projectId: string): Promise<void> {
	await connected().send({ command: "deleteProject", projectId });
}

export async function removeQueuedThread(projectId: string, threadId: string): Promise<void> {
	await connected().send({ command: "removeQueuedThread", projectId, threadId });
}

export async function listProjectFiles(projectId: string): Promise<ProjectFilesResult> {
	return connected().send<ProjectFilesResult>({ command: "listProjectFiles", projectId });
}

export async function deleteProjectFile(projectId: string, path: string): Promise<void> {
	await connected().send({ command: "deleteProjectFile", projectId, path });
}

export async function uploadProjectFile(
	projectId: string,
	file: File,
	overwrite = false,
): Promise<FileEntry> {
	return connected().uploadProjectFile(projectId, file.name, file, overwrite);
}
