/**
 * A thread's own folder on a PC that is not its home, where its commands there start.
 *
 * It takes only operations that a mica-runner from before it knows.
 */
import { win32 } from "node:path";
import type { PcOperation } from "@mica/protocol";
import type { PcRunOutcome } from "./access.ts";
import { format } from "./tools.ts";
import type { PcRun } from "./worktree.ts";

const WORK_FOLDERS = ".mica-threads";
const REMOVE_TIMEOUT_MS = 10 * 60_000;

/** A failure of the operation itself is an answer. Not having reached the PC is not. */
async function answer(run: PcRun, operation: PcOperation) {
	const result: PcRunOutcome = await run(operation);
	if (result.status === "ok" || (result.status === "error" && !result.unknown)) return result;
	const failed = format(result);
	throw new Error(typeof failed === "string" ? failed : failed.output);
}

async function write(run: PcRun, path: string, content: string): Promise<void> {
	const result = await answer(run, { op: "write", path, content });
	if (result.status === "error")
		throw new Error(`Could not make this thread's work folder. ${result.message}`);
}

/**
 * Where a thread's folder goes on a PC on which its project has `folder`: in there, or next to
 * the repository that holds it. Close by, because a PC can keep antivirus away from where its
 * builds are, and outside the repository, because tools there look into every folder of it.
 */
export async function placeWorkFolder(run: PcRun, folder: string, name: string): Promise<string> {
	for (let at = folder; ; at = win32.dirname(at)) {
		const parent = win32.dirname(at);
		const git = await answer(run, { op: "read", path: win32.join(at, ".git"), limit: 1 });
		if (git.status === "ok") return win32.join(parent, WORK_FOLDERS, name);
		if (parent === at) return win32.join(folder, WORK_FOLDERS, name);
	}
}

/** Creates the folder with a file in it that says whose it is, for whoever finds it. */
export async function openWorkFolder(run: PcRun, path: string, note: string): Promise<void> {
	await write(run, win32.join(path, "mica-thread.txt"), note);
}

/** The place can still be inside another repository, such as one of a user's settings. */
export function hideWorkFolders(run: PcRun, path: string): Promise<void> {
	return write(run, win32.join(win32.dirname(path), ".gitignore"), "*\n");
}

/** False while something in it is still in use. */
export async function removeWorkFolder(run: PcRun, path: string): Promise<boolean> {
	if (win32.basename(win32.dirname(path)) !== WORK_FOLDERS)
		throw new Error(`${path} is not a thread's work folder`);
	const result = await answer(run, {
		op: "shell",
		cwd: win32.parse(path).root,
		timeoutMs: REMOVE_TIMEOUT_MS,
		command: [
			`$folder = '${path.replace(/['\u2018-\u201b]/gu, "$&$&")}'`,
			// The second form reaches paths that are too long for the first.
			'foreach ($path in $folder, "\\\\?\\$folder") {',
			"$env:MICA_FOLDER = $path",
			// `rmdir` removes a link and leaves what it points to. Remove-Item may not.
			"if ([IO.Directory]::Exists($folder)) { cmd /d /c 'rmdir /s /q \"%MICA_FOLDER%\"' }",
			"}",
			"if ([IO.Directory]::Exists($folder)) { exit 1 }",
			"exit 0",
		].join("\n"),
	});
	if (result.status === "error") throw new Error(result.message);
	return result.op === "shell" && result.exitCode === 0;
}
