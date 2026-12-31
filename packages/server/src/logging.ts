/**
 * Small, safe log writer for the server and its Docker container.
 *
 * Each record is one JSON line. Fields describe control flow only. Callers must not pass
 * prompts, transcript text, tool output, credentials, or provider tokens.
 */

import { readFileSync } from "node:fs";
import { appendInOrder } from "./append-queue.ts";

export type DiagnosticLogLevel = "error" | "warn" | "info" | "debug";

export type DiagnosticFields = Record<string, unknown>;

export type DiagnosticLogger = {
	readonly level: DiagnosticLogLevel;
	enabled: (level: DiagnosticLogLevel) => boolean;
	log: (level: DiagnosticLogLevel, event: string, fields?: DiagnosticFields) => void;
	debug: (event: string, fields?: DiagnosticFields) => void;
	info: (event: string, fields?: DiagnosticFields) => void;
	warn: (event: string, fields?: DiagnosticFields) => void;
	error: (event: string, fields?: DiagnosticFields) => void;
};

export type DiagnosticLoggerOptions = {
	level?: string;
	write?: (line: string) => void;
	now?: () => number;
};

const LEVEL_ORDER: Record<DiagnosticLogLevel, number> = {
	error: 0,
	warn: 1,
	info: 2,
	debug: 3,
};

const REDACTED = "[redacted]";
const MAX_FIELD_TEXT = 4_000;
const MAX_FIELD_DEPTH = 3;
const SENSITIVE_KEY =
	/^(?:authorization|credential|password|secret|token|.*token|api[-_]?key|prompt|content|output|arguments|headers|body|input|details|partialResult)$/iu;

/** Parse an environment value without allowing a bad value to enable noisy logs. */
export function parseDiagnosticLogLevel(value: string | undefined): DiagnosticLogLevel {
	switch (value?.trim().toLowerCase()) {
		case "error":
			return "error";
		case "warn":
			return "warn";
		case "debug":
			return "debug";
		default:
			return "info";
	}
}

/** Remove common secret forms from bounded diagnostic text. */
export function redactDiagnosticText(text: string, maxLength = MAX_FIELD_TEXT): string {
	const safe = text
		.replace(/\bBearer\s+[^\s,;]+/giu, `Bearer ${REDACTED}`)
		.replace(
			/(\b(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret)\s*[:=]\s*)[^\s,;]+/giu,
			`$1${REDACTED}`,
		)
		.replace(
			/\b(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,})\b/gu,
			REDACTED,
		);
	if (safe.length <= maxLength) return safe;
	const marker = "[truncated] ";
	return marker + safe.slice(-(maxLength - marker.length));
}

function safeValue(key: string, value: unknown, depth: number): unknown {
	if (SENSITIVE_KEY.test(key)) return REDACTED;
	if (depth > MAX_FIELD_DEPTH) return "[omitted]";
	if (typeof value === "string") return redactDiagnosticText(value);
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (Array.isArray(value))
		return value.slice(0, 32).map((item) => safeValue(key, item, depth + 1));
	if (typeof value === "object") {
		const object: Record<string, unknown> = {};
		for (const [childKey, childValue] of Object.entries(value)) {
			object[childKey] = safeValue(childKey, childValue, depth + 1);
		}
		return object;
	}
	return String(value);
}

function safeFields(fields: DiagnosticFields): DiagnosticFields {
	const safe: DiagnosticFields = {};
	for (const [key, value] of Object.entries(fields)) safe[key] = safeValue(key, value, 0);
	return safe;
}

/** Create a logger that never lets diagnostics interrupt server work. */
export function createDiagnosticLogger(options: DiagnosticLoggerOptions = {}): DiagnosticLogger {
	const level = parseDiagnosticLogLevel(options.level);
	const write = options.write ?? ((line: string) => console.error(line));
	const now = options.now ?? (() => Date.now());
	const enabled = (candidate: DiagnosticLogLevel): boolean =>
		LEVEL_ORDER[candidate] <= LEVEL_ORDER[level];
	const log = (
		candidate: DiagnosticLogLevel,
		event: string,
		fields: DiagnosticFields = {},
	): void => {
		if (!enabled(candidate)) return;
		try {
			write(
				JSON.stringify({
					...safeFields(fields),
					timestamp: new Date(now()).toISOString(),
					level: candidate,
					event,
				}),
			);
		} catch {
			// Logging must never take down the server or a child session.
		}
	};
	return {
		level,
		enabled,
		log,
		debug: (event, fields) => log("debug", event, fields),
		info: (event, fields) => log("info", event, fields),
		warn: (event, fields) => log("warn", event, fields),
		error: (event, fields) => log("error", event, fields),
	};
}

/** Bytes a log file may reach before it is rolled aside. */
const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;

/**
 * A sink that writes each line to a file, and keeps one generation behind it.
 *
 * Container logs live and die with the container, and a deploy replaces it. Every
 * failure worth reading here has been read out of those logs — a host death, an
 * acquire that took a minute — and the deploy that carried the fix is what
 * destroyed the evidence for the next one. A turn was cut off mid-thought and
 * there was simply no record of why left anywhere.
 *
 * So this appends to a path that can be put on a mounted volume. The tail is the part
 * that matters, so `appendInOrder` writes what is still waiting when the process exits
 * or fails. It used to be one synchronous write per record, and with the disk busy each
 * of those could stop the server for seconds.
 *
 * Two files bound the space, and the older one is there so a roll in the middle of an
 * incident does not take the start of it with it.
 *
 * A write that fails is dropped rather than raised. Logging must never be the
 * thing that takes the server down.
 */
export function createFileSink(
	path: string,
	options: { maxBytes?: number } = {},
): (line: string) => void {
	const maxFileBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
	return (line) => appendInOrder(path, `${line}\n`, { maxFileBytes });
}

/** Write to every sink given, so a record can reach the console and a file. */
export function fanOut(...sinks: Array<(line: string) => void>): (line: string) => void {
	return (line: string): void => {
		for (const sink of sinks) sink(line);
	};
}

export type TrackedCommand = {
	command: string;
	sessionId?: string;
	startedAt: number;
	endedAt?: number;
};

export function selectOverlappingCommands(
	commands: readonly TrackedCommand[],
	blockStart: number,
	blockEnd: number,
): Array<{ command: string; sessionId?: string; ms: number }> {
	return commands
		.flatMap(({ command, sessionId, startedAt, endedAt }) => {
			const start = Math.max(blockStart, startedAt);
			const end = Math.min(blockEnd, endedAt ?? blockEnd);
			return end > start
				? [{ command, ...(sessionId ? { sessionId } : {}), ms: Math.round(end - start) }]
				: [];
		})
		.sort((a, b) => b.ms - a.ms)
		.slice(0, 8);
}

export class CommandTracker {
	#active = new Map<number, TrackedCommand>();
	#finished: TrackedCommand[] = [];
	#nextId = 0;

	start(command: string, sessionId?: string, startedAt = performance.now()): number {
		const id = ++this.#nextId;
		this.#active.set(id, { command, ...(sessionId ? { sessionId } : {}), startedAt });
		return id;
	}

	finish(id: number, endedAt = performance.now()): void {
		const command = this.#active.get(id);
		if (!command) return;
		this.#active.delete(id);
		this.#finished.push({ ...command, endedAt });
		if (this.#finished.length > 64) this.#finished.shift();
	}

	overlapping(blockStart: number, blockEnd: number) {
		return selectOverlappingCommands(
			[...this.#finished, ...this.#active.values()],
			blockStart,
			blockEnd,
		);
	}
}

/** How often the loop is checked, and how late it must be to be worth a record. */
const LOOP_TICK_MS = 250;
const LOOP_LATE_MS = 1_000;

/** CPU time and time spent waiting for a CPU, or nothing where the kernel does not say. */
function readSchedstat(path: string): { cpuMs: number; cpuWaitMs: number } | undefined {
	try {
		const [cpu, wait] = readFileSync(path, "utf8").split(" ").map(Number);
		// All zeros is a kernel that has the file but does not keep the numbers.
		return cpu ? { cpuMs: cpu / 1e6, cpuWaitMs: (wait ?? 0) / 1e6 } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Watch for the moments when the server stops running.
 *
 * Twice in one day a stall was diagnosed as "the event loop must have been
 * blocked" from the absence of evidence — a gap in the log, a timer that should
 * have fired and had not, an acquire that reported sixty-one seconds across two
 * attempts that could not each have taken that long. Absence is not evidence, and
 * an await and a block look identical from outside: both are a server that says
 * nothing.
 *
 * A timer that knows when it should have run can tell them apart. If it is late,
 * nothing else ran either, and by how much. If it is on time through a stall, the
 * stall was something waiting, and the loop was free the whole way.
 *
 * Each late tick is its own record. Joining a row of them into one counted the time
 * in between, when the loop did run.
 *
 * `cpuMs` and `cpuWaitMs` say what the main thread did since the tick before: a high
 * `cpuMs` is our own work, a high `cpuWaitMs` is a machine with no CPU to spare, and
 * when both are low it was stuck in a call, usually on the disk. They cover up to
 * one tick more than `blockedMs`.
 */
export function watchEventLoop(
	diagnostics: DiagnosticLogger,
	commands = new CommandTracker(),
	schedstatPath = `/proc/self/task/${process.pid}/schedstat`,
): () => void {
	let expected = performance.now() + LOOP_TICK_MS;
	let before = readSchedstat(schedstatPath);
	const timer = setInterval(() => {
		const now = performance.now();
		const late = now - expected;
		expected = now + LOOP_TICK_MS;
		const after = readSchedstat(schedstatPath);
		if (late >= LOOP_LATE_MS)
			diagnostics.warn("loop.blocked", {
				blockedMs: Math.round(late),
				...(before && after
					? {
							cpuMs: Math.round(after.cpuMs - before.cpuMs),
							cpuWaitMs: Math.round(after.cpuWaitMs - before.cpuWaitMs),
						}
					: {}),
				overlapping: commands.overlapping(now - late, now),
			});
		before = after;
	}, LOOP_TICK_MS);
	// Never hold the process open for a watcher.
	timer.unref?.();
	return () => clearInterval(timer);
}
