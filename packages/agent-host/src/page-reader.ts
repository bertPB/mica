/**
 * Turns a fetched page into text, for `pi-web-access`.
 *
 * The page is a stranger's, and the libraries that read it can take minutes for a few
 * kilobytes: for deep nesting, long lists of siblings, many attributes. They never yield,
 * so in this process they would stop every conversation of the folder. A process of its
 * own can be ended, and gives all of its memory back.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { BUN_IN_REPOSITORY } from "./bun-command.ts";

/** What the patched `pi-web-access` hands over, and what it wants back. */
export type FetchedPage = {
	url: string;
	baseUrl: string;
	linkHeader: string | null;
	isHTML: boolean;
	text: string;
};
export type ReadPage = { url: string; title: string; content: string; error: string | null };

const MAX_SECONDS = 15;
const MAX_MEGABYTES = 768;
const WORKER = Bun.fileURLToPath(new URL("./page-worker.ts", import.meta.url));

/**
 * The kernel ends the worker as well, should this process die and leave it behind. It
 * counts the time of every thread, so its limit is well above ours.
 *
 * It does not limit the memory: under `ulimit -d` Bun runs without its compiler, about
 * eight times slower.
 */
const LIMIT = `ulimit -c 0; ulimit -t ${MAX_SECONDS * 4}; exec "$@"`;

function residentMegabytes(pid: number): number {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) / 1024;
	} catch {
		return 0;
	}
}

export async function readFetchedPage(page: FetchedPage, signal?: AbortSignal): Promise<ReadPage> {
	signal?.throwIfAborted();
	const started = performance.now();
	const child = Bun.spawn(["/bin/sh", "-c", LIMIT, "sh", ...BUN_IN_REPOSITORY, WORKER], {
		stdin: Buffer.from(JSON.stringify(page)),
		stdout: "pipe",
		stderr: "ignore",
		// The page's reader needs none of this process's keys.
		env: { HOME: homedir() },
		...(signal ? { signal } : {}),
		timeout: MAX_SECONDS * 1000,
		killSignal: "SIGKILL",
	});
	let tooLarge = false;
	const watch = setInterval(() => {
		if (residentMegabytes(child.pid) < MAX_MEGABYTES) return;
		tooLarge = true;
		child.kill("SIGKILL");
	}, 100);
	let output: string;
	try {
		output = await new Response(child.stdout).text();
		await child.exited;
	} finally {
		clearInterval(watch);
	}
	signal?.throwIfAborted();

	// One line for each result, and for HTML the plain text comes before the good one.
	const lines = output.split("\n").slice(0, -1);
	const result = JSON.parse(lines.at(-1) ?? "null") as ReadPage | null;
	if (result && lines.length === (page.isHTML ? 2 : 1)) return result;

	const reason = tooLarge
		? `it needed more than ${MAX_MEGABYTES} MB of memory`
		: performance.now() - started >= MAX_SECONDS * 1000
			? `it took longer than ${MAX_SECONDS} seconds`
			: "it failed";
	const message = `Reading the structure of this page was stopped, because ${reason}.`;
	if (!result?.content) return { url: page.url, title: "", content: "", error: message };
	return {
		url: page.url,
		title: "",
		content: `[${message} Below is its plain text, with menus and without links, headings or tables.]\n\n${result.content}`,
		error: null,
	};
}

/** The patched `pi-web-access` looks here, because it loads before it can be given anything. */
export function providePageReader(): void {
	(globalThis as Record<symbol, unknown>)[Symbol.for("mica:read-page")] = readFetchedPage;
}
