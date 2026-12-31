/** Session-bound interactive shells on the server. */
import { z } from "zod";

/** One paste, bounded. Typing is far below this; a paste is what gets large. */
export const TERMINAL_MAX_INPUT_BYTES = 64 * 1024;

/**
 * Geometry bounds.
 *
 * The floor is not 0: a PTY sized 0x0 makes curses programs divide by zero. The
 * ceiling is generous enough for a 5K display and small enough that a client cannot
 * ask the kernel for something absurd.
 */
export const TerminalColsSchema = z.int().min(2).max(500);
export const TerminalRowsSchema = z.int().min(1).max(200);

/** What a client knows about one terminal. */
export const TerminalInfoSchema = z.object({
	id: z.uuid(),
	/** The session this terminal belongs to. It never moves to another one. */
	sessionId: z.string(),
	/**
	 * Position in this session's strip, from 1.
	 *
	 * Server-assigned, monotonic per session and never reused, so closing terminal 2
	 * of three does not renumber the others under the user's cursor.
	 */
	index: z.number().int().positive(),
	cwd: z.string().min(1),
	/** The resolved shell binary, so the UI can name what it is talking to. */
	shell: z.string().min(1),
	cols: TerminalColsSchema,
	rows: TerminalRowsSchema,
	createdAt: z.number().int().nonnegative(),
	pid: z.number().int().positive().optional(),
	/** Whether this is the PTY owned by a long-lived service, not a user terminal tab. */
	serviceOwned: z.boolean().optional(),
	/** Whether a socket is receiving this terminal's output right now. */
	attached: z.boolean(),
	exited: z.boolean(),
	/** Present once exited, and absent when the shell was killed by a signal. */
	exitCode: z.number().int().optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>;

const TerminalOutputSchema = z.object({
	type: z.literal("terminal.output"),
	data: z.string(),
});

/**
 * Output was thrown away to keep up.
 *
 * A flood (`yes`, a large `cat`) can outrun a slow link. The alternative to dropping
 * is unbounded server memory, so the terminal drops and says so rather than growing.
 */
const TerminalDroppedSchema = z.object({
	type: z.literal("terminal.dropped"),
	bytes: z.number().int().positive(),
});

const TerminalExitSchema = z.object({
	type: z.literal("terminal.exit"),
	exitCode: z.number().int().optional(),
	cancelled: z.boolean(),
});

/** This socket lost the terminal. Only `replaced` leaves it alive. */
const TerminalDetachedSchema = z.object({
	type: z.literal("terminal.detached"),
	reason: z.enum(["replaced", "server_shutdown", "session_deleted"]),
});

export const TerminalEventSchema = z.discriminatedUnion("type", [
	TerminalOutputSchema,
	TerminalDroppedSchema,
	TerminalExitSchema,
	TerminalDetachedSchema,
]);
export type TerminalEvent = z.infer<typeof TerminalEventSchema>;
