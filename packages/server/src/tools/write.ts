/**
 * Our own `write`, replacing base Pi's.
 *
 * Base Pi's writes whatever it is given, wherever it is pointed. That is fine for
 * a new file and dangerous for one that already exists: the model replaces a file
 * it has never seen, and whatever was in it is gone with no diff and no warning.
 *
 * Creating a file is free. Replacing one requires a read in this session.
 *
 * It is also the tool the agent could not find. Base Pi's had no prompt snippet, so
 * in a prompt where ours all introduce themselves it was the silent one, and an
 * agent asked to create a file went looking for one to edit instead.
 */
import { isAbsolute, relative, resolve } from "node:path";
import type { HostToolSpec } from "@mica/agent-host";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import type { EditDetails } from "./edit.ts";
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

export const WRITE_TOOL_NAME = "write";

export type WriteContext = { sessionId: string; snapshots: SnapshotStore };

async function prepareWrite(
	cwd: string,
	params: unknown,
	context: WriteContext,
): Promise<HostToolResult | PreparedOperation> {
	const input = (params ?? {}) as Record<string, unknown>;
	const requested = input.path;
	const content = input.content;
	if (typeof requested !== "string" || requested.trim().length === 0) {
		return { output: "write needs a `path`.", isError: true };
	}
	if (typeof content !== "string") {
		return {
			output: "write needs `content`, as a string. To create an empty file, pass an empty one.",
			isError: true,
		};
	}

	const path = isAbsolute(requested) ? resolve(requested) : resolve(cwd, requested.trim());
	const name = relative(cwd, path) || path;

	const existing = await fileText(path);

	if (existing !== undefined) {
		/*
		 * Replacing a file nobody has looked at is how work disappears. The read that
		 * would permit it is also the read that usually shows the model it wanted a
		 * small edit rather than a new file.
		 */
		const held = context.snapshots.get(context.sessionId, path);
		if (held === undefined) {
			return {
				output: `${name} already exists and has not been read in this session. Read it first, then use \`edit\` to change part of it, or \`write\` again to replace it whole.`,
				isError: true,
			};
		}
		if (held.text !== existing) {
			return {
				output: `${name} has changed on disk since it was read. Read it again before replacing it.`,
				isError: true,
			};
		}
	}
	const state = await fileVersion(path);
	const operation: PreparedOperation = {
		preview: operationPreview(existing ?? "", content, () =>
			renderFileDiff(name, existing, content),
		),
		version: { path, source: state },
		commit: async () =>
			withPathLocks([path], async () => {
				if ((await fileVersion(path)) !== state || (await fileText(path)) !== existing)
					return {
						output: `${name} changed while approval was pending. Submit a fresh operation for a new preview.`,
						isError: true,
					};
				try {
					await commitFile(path, content, state, existing === undefined);
				} catch (error) {
					return { output: `Could not write ${name}: ${String(error)}`, isError: true };
				}

				context.snapshots.remember(context.sessionId, path, content);
				const lines = content.length === 0 ? 0 : content.replace(/\n$/, "").split("\n").length;
				const details: EditDetails = { diff: operation.preview.diff ?? "", path: name };
				return {
					output: `${name} ${existing === undefined ? "created" : "replaced"} (${lines} line${lines === 1 ? "" : "s"})`,
					details,
				};
			}).catch((error) => ({ output: String(error), isError: true })),
	};
	return operation;
}

export async function prepareWriteTool(
	cwd: string,
	params: unknown,
	context: WriteContext,
): Promise<PreparedOperation> {
	try {
		const result = await prepareWrite(cwd, params, context);
		return typeof result === "object" && "commit" in result ? result : failedPreparation(result);
	} catch (error) {
		return failedPreparation({ output: String(error), isError: true });
	}
}

export async function executeWriteTool(
	cwd: string,
	params: unknown,
	context: WriteContext,
): Promise<HostToolResult> {
	return (await prepareWriteTool(cwd, params, context)).commit();
}

const WRITE_TOOL: HostToolSpec = {
	name: WRITE_TOOL_NAME,
	label: "Write",
	promptSnippet:
		"Create a file, or replace one whole. This is the only way to make a file that does not exist yet. To change part of a file that does, use `edit`.",
	promptGuidelines: [
		"Use write or edit, never bash, to change files: no `cat > file`, heredocs, `echo >`, `tee`, `sed -i` or scripts that rewrite files.",
	],
	description: [
		"Write a whole file. Use it to create a file, or to replace one completely.",
		"",
		"Replacing an existing file requires a `read` in this session. To change only part of a file, use `edit`.",
		"Missing parent directories are created.",
	].join("\n"),
	parameters: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description: "File to write, absolute or relative to the working directory.",
			},
			content: { type: "string", description: "The whole contents of the file." },
		},
		required: ["path", "content"],
	},
};

/** Bind the tool to one session's working directory and its snapshots. */
export function writeToolFor(cwd: string, context: WriteContext): HostToolRegistration {
	return {
		...WRITE_TOOL,
		prepare: (params, caller) => prepareWriteTool(caller?.cwd ?? cwd, params, context),
		execute: (params, _signal, caller) => executeWriteTool(caller?.cwd ?? cwd, params, context),
	};
}
