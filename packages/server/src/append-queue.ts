import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** What one file may hold in memory while the disk is not taking writes. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** How long an exiting process waits for a write that is already on its way. */
const EXIT_WAIT_MS = 1_000;

export type AppendOptions = {
	/** Move the file to `<path>.1` before a write that would make it larger than this. */
	maxFileBytes?: number;
	maxWaitingBytes?: number;
	/** Permissions for a new file. */
	mode?: number;
	onError?: (error: unknown) => void;
};

type Backlog = {
	chunks: string[];
	bytes: number;
	droppedBytes: number;
	options: AppendOptions;
	/** `endsAt` is the file size that proves this write arrived. */
	writing?: { data: string; endsAt?: number };
	written: Promise<void>;
};

const backlogs = new Map<string, Backlog>();
let flushesOnExit = false;

/**
 * Append to a file in call order, without making the caller wait for the disk.
 *
 * While something else writes heavily, one small append can wait seconds for the ext4
 * journal, and a synchronous one stops the whole server for that time. Text that arrives
 * during a write goes out together in the next one. When a file has more waiting than
 * `maxWaitingBytes`, the oldest text is dropped and a line in the file says so, because
 * the newest lines are the ones that explain a failure. False means half of that is in
 * use: a source that can pause should do so until `appended`.
 *
 * What is still waiting is written when the process exits, also after a fatal error.
 * Only a kill that runs no code, such as SIGKILL, can lose it.
 */
export function appendInOrder(path: string, text: string, options: AppendOptions = {}): boolean {
	if (!flushesOnExit) {
		flushesOnExit = true;
		process.on("exit", flushAppendsSync);
	}
	let backlog = backlogs.get(path);
	if (!backlog) {
		backlog = { chunks: [], bytes: 0, droppedBytes: 0, options, written: Promise.resolve() };
		backlogs.set(path, backlog);
	}
	backlog.options = options;
	const current = backlog;
	if (current.chunks.length === 0)
		current.written = current.written.then(() => writeWaiting(path, current));
	current.chunks.push(text);
	current.bytes += Buffer.byteLength(text);
	const limit = options.maxWaitingBytes ?? MAX_WAITING_BYTES;
	while (current.bytes > limit && current.chunks.length > 1) {
		const bytes = Buffer.byteLength(current.chunks.shift() as string);
		current.bytes -= bytes;
		current.droppedBytes += bytes;
	}
	return current.bytes < limit / 2;
}

/** Resolves once everything appended to this file so far can be read, or has failed. */
export function appended(path: string): Promise<void> {
	return backlogs.get(path)?.written ?? Promise.resolve();
}

function takeWaiting(backlog: Backlog): string {
	const notice = backlog.droppedBytes
		? `\n[mica: ${backlog.droppedBytes} bytes dropped here, the disk was too slow]\n`
		: "";
	const data = notice + backlog.chunks.join("");
	backlog.chunks = [];
	backlog.bytes = 0;
	backlog.droppedBytes = 0;
	return data;
}

async function writeWaiting(path: string, backlog: Backlog): Promise<void> {
	const { maxFileBytes, mode, onError } = backlog.options;
	const writing: Backlog["writing"] = { data: takeWaiting(backlog) };
	backlog.writing = writing;
	const bytes = Buffer.byteLength(writing.data);
	try {
		let size = await stat(path).then(
			(info) => info.size,
			() => undefined,
		);
		if (size === undefined) await mkdir(dirname(path), { recursive: true });
		else if (maxFileBytes !== undefined && size + bytes > maxFileBytes) {
			await rename(path, `${path}.1`);
			size = 0;
		}
		writing.endsAt = (size ?? 0) + bytes;
		await appendFile(path, writing.data, { mode });
	} catch (error) {
		onError?.(error);
	}
	backlog.writing = undefined;
	if (backlog.chunks.length === 0) backlogs.delete(path);
}

function flushAppendsSync(): void {
	const deadline = performance.now() + EXIT_WAIT_MS;
	for (const [path, backlog] of backlogs) {
		try {
			const { writing } = backlog;
			const unwritten = writing && !arrived(path, writing.endsAt, deadline) ? writing.data : "";
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, unwritten + takeWaiting(backlog), { mode: backlog.options.mode });
		} catch {
			// The process is already ending; there is nowhere left to report this.
		}
	}
	backlogs.clear();
}

/** A write that has started is given a moment to land, because writing it again repeats lines. */
function arrived(path: string, endsAt: number | undefined, deadline: number): boolean {
	if (endsAt === undefined) return false;
	while ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) < endsAt) {
		if (performance.now() >= deadline) return false;
		Bun.sleepSync(5);
	}
	return true;
}
