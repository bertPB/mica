import { resolve } from "node:path";
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import type { HostToolSpec } from "@mica/agent-host";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { renderFileDiff } from "./patch.ts";
import {
	commitFile,
	failedPreparation,
	fileText,
	fileVersion,
	operationPreview,
	type PreparedOperation,
	withPathLocks,
} from "./prepared.ts";
import type { SnapshotStore } from "./snapshots.ts";

export const EDIT_TOOL_NAME = "edit";
const MAX_EDIT_BYTES = 16 * 1024 * 1024;
export type EditContext = { sessionId: string; snapshots: SnapshotStore };
export type EditDetails = { diff: string; path: string };

export async function prepareEditTool(
	cwd: string,
	params: unknown,
	context: EditContext,
): Promise<PreparedOperation> {
	const failure = (output: string) => failedPreparation({ output, isError: true });
	try {
		let before = "";
		let after = "";
		const definition = createEditToolDefinition(cwd, {
			operations: {
				access: async () => {},
				readFile: async () => Buffer.from(before),
				writeFile: async (_path, content) => {
					after = content;
				},
			},
		});
		const input = definition.prepareArguments?.(params) as Parameters<typeof definition.execute>[1];
		if (typeof input?.path !== "string" || !input.path.trim())
			return failure("edit needs a `path`.");
		const name = input.path;
		const path = resolve(cwd, name);
		const current = await fileText(path, true, MAX_EDIT_BYTES);
		if (current === undefined)
			return failure(
				`${name} does not exist, so there is nothing to edit. To create it, use \`write\`.`,
			);
		if (!context.snapshots.hasSeen(context.sessionId, path))
			return failure(`Read ${name} before editing it.`);
		const version = await fileVersion(path);
		before = current;
		await definition.execute(EDIT_TOOL_NAME, input, undefined, undefined, { cwd } as Parameters<
			typeof definition.execute
		>[4]);
		const preview = operationPreview(before, after, () => renderFileDiff(name, before, after));
		return {
			preview,
			version,
			commit: () =>
				withPathLocks([path], async () => {
					if (
						(await fileVersion(path)) !== version ||
						(await fileText(path, true, MAX_EDIT_BYTES)) !== before
					) {
						return {
							output: `${name} changed while approval was pending. Submit a fresh operation for a new preview.`,
							isError: true,
						};
					}
					await commitFile(path, after, version, false);
					if (context.snapshots.get(context.sessionId, path) !== undefined)
						context.snapshots.remember(context.sessionId, path, after);
					const details: EditDetails = { diff: preview.diff ?? "", path: name };
					return { output: `Edited ${name}: replaced ${input.edits.length} block(s).`, details };
				}).catch((error) => ({
					output: error instanceof Error ? error.message : String(error),
					isError: true,
				})),
		};
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
}

export async function executeEditTool(
	cwd: string,
	params: unknown,
	context: EditContext,
): Promise<HostToolResult> {
	return (await prepareEditTool(cwd, params, context)).commit();
}

const PI_EDIT = createEditToolDefinition(".");

const EDIT_TOOL: HostToolSpec = {
	name: EDIT_TOOL_NAME,
	label: "Edit",
	promptSnippet: "Edit an existing file by replacing exact text. Use write to create a file.",
	description: `${PI_EDIT.description} Read the file in this session first.`,
	promptGuidelines: PI_EDIT.promptGuidelines,
	parameters: PI_EDIT.parameters as HostToolSpec["parameters"],
};

export function editToolFor(cwd: string, context: EditContext): HostToolRegistration {
	return {
		...EDIT_TOOL,
		prepare: (params, caller) => prepareEditTool(caller?.cwd ?? cwd, params, context),
		execute: (params, _signal, caller) => executeEditTool(caller?.cwd ?? cwd, params, context),
	};
}
