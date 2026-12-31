/**
 * Work on this PC: a Code session whose shell and file tools run on a paired Windows
 * desktop instead of the server.
 *
 * The agent still runs on the server. Each tool call becomes a `pc-run-request` sent to
 * the desktop's authenticated socket, and the desktop's native side runs it only while
 * a grant the user approved on that PC is active for the session.
 *
 * `mica-runner` speaks these frames too and does not check `PROTOCOL_VERSION`, because it is
 * rarely rebuilt. Change them only in ways an older runner survives.
 */
import { z } from "zod";

/** A drive-letter path such as `C:\Users\you`. UNC and relative paths are refused. */
export const WindowsPathSchema = z
	.string()
	.min(3)
	.max(1024)
	.regex(/^[A-Za-z]:\\/u, "expected an absolute Windows path");

export const ExecutionTargetSchema = z.strictObject({
	kind: z.literal("pc"),
	deviceId: z.string().min(1),
	deviceName: z.string().min(1),
	/** The working folder on the PC. */
	cwd: WindowsPathSchema,
});
export type ExecutionTarget = z.infer<typeof ExecutionTargetSchema>;

/** What a desktop reports about itself when it offers to run sessions. */
export const PcHostSettingsSchema = z.strictObject({
	/** "Allow agent sessions on this PC". */
	allowed: z.boolean(),
	home: WindowsPathSchema,
	/** Folders where checkouts live. Context for picking a folder, not a sandbox. */
	roots: z.array(WindowsPathSchema).max(32),
	defaultCloneFolder: WindowsPathSchema.optional(),
});
export type PcHostSettings = z.infer<typeof PcHostSettingsSchema>;

export const PcHostSchema = z.strictObject({
	deviceId: z.string().min(1),
	name: z.string().min(1),
	/** Windows account the agent would run as, e.g. `MY-PC\you`. */
	account: z.string().min(1).max(256),
	...PcHostSettingsSchema.shape,
});
export type PcHost = z.infer<typeof PcHostSchema>;

/**
 * Where a PC session's access stands. `none` means nothing was asked yet, `ended` that a
 * grant existed and was revoked from either side. Whether the PC is connected is not
 * part of this: a grant survives a dropped connection, and the hosts list says who is online.
 */
export const PcAccessSchema = z.enum(["none", "waiting", "granted", "denied", "ended"]);
export type PcAccess = z.infer<typeof PcAccessSchema>;

/** What a project's access to a PC is kept under, in place of a session's id. */
export const projectPcKey = (projectId: string, deviceId: string): string =>
	`project:${projectId}:${deviceId}`;

export const PcGrantRefSchema = z.strictObject({
	/** A session, or a project's `projectPcKey`. */
	sessionId: z.string().min(1),
	grantId: z.uuid(),
});
export type PcGrantRef = z.infer<typeof PcGrantRefSchema>;

const MAX_COMMAND = 64 * 1024;
const MAX_FILE_TEXT = 1024 * 1024;
/** What one frame of a copy carries, so that a command's frames never wait long behind it. */
export const PC_COPY_CHUNK_BYTES = 256 * 1024;
const copyData = z.string().max(Math.ceil(PC_COPY_CHUNK_BYTES / 3) * 4);
const fileSize = z.int().nonnegative();

export const PcOperationSchema = z.discriminatedUnion("op", [
	z.strictObject({
		op: z.literal("shell"),
		command: z.string().min(1).max(MAX_COMMAND),
		cwd: WindowsPathSchema,
		timeoutMs: z
			.int()
			.min(1_000)
			.max(4 * 60 * 60_000),
	}),
	z.strictObject({
		op: z.literal("read"),
		path: WindowsPathSchema,
		/** 1-based first line. */
		offset: z.int().min(1).optional(),
		limit: z.int().min(1).max(10_000).optional(),
	}),
	z.strictObject({
		op: z.literal("write"),
		path: WindowsPathSchema,
		content: z.string().max(MAX_FILE_TEXT),
	}),
	z.strictObject({
		op: z.literal("edit"),
		path: WindowsPathSchema,
		oldText: z.string().min(1).max(MAX_FILE_TEXT),
		newText: z.string().max(MAX_FILE_TEXT),
		replaceAll: z.boolean().optional(),
	}),
	/*
	 * A copy is many short operations. Only a PC that sent `registerPcCopy` is asked for them. It
	 * writes to a temporary file next to `path`, which takes that name once its content matches.
	 * The PC deletes that file when the connection or the grant ends, or when a `pc-run-cancel`
	 * names the `copyId`.
	 */
	z.strictObject({
		op: z.literal("copy-read"),
		path: WindowsPathSchema,
		offset: fileSize,
		length: z.int().min(1).max(PC_COPY_CHUNK_BYTES),
	}),
	z.strictObject({
		op: z.literal("copy-open"),
		copyId: z.uuid(),
		path: WindowsPathSchema,
		size: fileSize,
	}),
	z.strictObject({
		op: z.literal("copy-write"),
		copyId: z.uuid(),
		offset: fileSize,
		/** Base64. */
		data: copyData,
	}),
	z.strictObject({ op: z.literal("copy-finish"), copyId: z.uuid(), sha256: z.string().length(64) }),
	/*
	 * The screen of a machine meant for agents. Only a program that sent `registerPcScreen` is asked
	 * for these. `thread` names the folder where the driver keeps what its refs point to.
	 */
	z.strictObject({
		op: z.literal("screen-driver"),
		thread: z.string().min(1).max(128),
		/** One call of the pinned driver, `agent-desktop`. */
		args: z.array(z.string().max(16_000)).min(1).max(32),
	}),
	z.strictObject({
		op: z.literal("screen-picture"),
		thread: z.string().min(1).max(128),
		/** Left out for the whole screen. */
		windowId: z.string().min(1).max(64).optional(),
		/** The part to keep, in the pixels of the window or the screen. */
		region: z
			.strictObject({ x: z.int(), y: z.int(), width: z.int().min(1), height: z.int().min(1) })
			.optional(),
		maxEdge: z.int().min(1).max(4_000),
	}),
	/** Starts something as the signed-in user, without the rights of an administrator. */
	z.strictObject({
		op: z.literal("screen-start"),
		path: z.string().min(1).max(2_048),
		args: z.array(z.string().max(4_096)).max(64),
		env: z.record(z.string().regex(/^[^=\0]+$/u), z.string().max(8_192)),
		cwd: WindowsPathSchema.optional(),
	}),
]);
export type PcOperation = z.infer<typeof PcOperationSchema>;

export const PcRunResultSchema = z.union([
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("shell"),
		/** Null when the process was killed or its code could not be read. */
		exitCode: z.int().nullable(),
		/** The output's tail, stdout and stderr interleaved as they arrived. */
		output: z.string().max(64 * 1024),
		truncated: z.boolean(),
		durationMs: z.int().nonnegative(),
	}),
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("read"),
		/** File lines, or one entry per line for a directory (directories end in `\`). */
		content: z.string().max(256 * 1024),
		totalLines: z.int().nonnegative(),
		truncated: z.boolean(),
	}),
	z.strictObject({ status: z.literal("ok"), op: z.literal("write"), bytes: z.int().nonnegative() }),
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("edit"),
		replacements: z.int().positive(),
	}),
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("copy-read"),
		/** Base64. Shorter than asked only at the end of the file. */
		data: copyData,
		size: fileSize,
		/** Differs once the file was written to. */
		modified: z.string().max(64),
	}),
	z.strictObject({
		status: z.literal("ok"),
		op: z.enum(["copy-open", "copy-write", "copy-finish", "screen-start"]),
	}),
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("screen-driver"),
		/** What the driver printed: one JSON envelope, also when it failed. */
		output: z.string().max(2 * 1024 * 1024),
	}),
	z.strictObject({
		status: z.literal("ok"),
		op: z.literal("screen-picture"),
		/** Base64. */
		data: z.string().max(6 * 1024 * 1024),
		mimeType: z.enum(["image/png", "image/jpeg"]),
		width: z.int().positive(),
		height: z.int().positive(),
	}),
	/** The operation ran and failed: a missing file, an ambiguous edit. Safe to show the agent. */
	z.strictObject({ status: z.literal("error"), message: z.string().min(1).max(2_000) }),
	/**
	 * `no-grant`: the PC holds no active grant for this session. `timeout`: the shell
	 * command outlived `timeoutMs` and was killed. `busy`: too many runs at once.
	 */
	z.strictObject({ status: z.enum(["no-grant", "cancelled", "timeout", "busy", "failed"]) }),
]);
export type PcRunResult = z.infer<typeof PcRunResultSchema>;

/* Server -> desktop frames. */

export const PcGrantRequestFrameSchema = z.strictObject({
	kind: z.literal("pc-grant-request"),
	...PcGrantRefSchema.shape,
	sessionTitle: z.string().max(200),
	/** The approval covers every conversation of a project. */
	project: z.boolean().optional(),
	expiresAt: z.int().positive(),
});

export const PcGrantRevokeFrameSchema = z.strictObject({
	kind: z.literal("pc-grant-revoke"),
	...PcGrantRefSchema.shape,
});

export const PcRunRequestFrameSchema = z.strictObject({
	kind: z.literal("pc-run-request"),
	requestId: z.uuid(),
	...PcGrantRefSchema.shape,
	operation: PcOperationSchema,
});

export const PcRunCancelFrameSchema = z.strictObject({
	kind: z.literal("pc-run-cancel"),
	/** A run's, or the `copyId` of a copy that will not be finished. */
	requestId: z.uuid(),
});

/* Desktop -> server commands. Accepted only from a Windows desktop socket. */

/** Sent after authentication and whenever the settings or the local grants change. */
export const RegisterPcHostSchema = z.strictObject({
	command: z.literal("registerPcHost"),
	account: z.string().min(1).max(256),
	settings: PcHostSettingsSchema,
	/** Grants the native side still holds, so a reconnect keeps them. */
	grants: z.array(PcGrantRefSchema).max(256),
});

/**
 * Sent after each `registerPcHost` by a PC that can copy files. A command of its own, because a
 * server from before it refuses a registration with a field it does not know.
 */
export const RegisterPcCopySchema = z.strictObject({ command: z.literal("registerPcCopy") });

/**
 * Sent after `registerPcHost` by `mica-runner` on a machine whose screen agents may operate. The
 * desktop app never sends it, and nothing here can ask for it.
 */
export const RegisterPcScreenSchema = z.strictObject({ command: z.literal("registerPcScreen") });

/**
 * Sent by `mica-runner` before anything else, on every connection. From then on its device can only
 * offer its machine, until a person pairs it again. The desktop app never sends it: the server
 * refuses it on a connection that did anything else. A server from before it refuses it too.
 */
export const LimitToPcSchema = z.strictObject({ command: z.literal("limitToPc") });

export const ResolvePcGrantSchema = z.strictObject({
	command: z.literal("resolvePcGrant"),
	...PcGrantRefSchema.shape,
	allowed: z.boolean(),
});

/** The user ended a grant on the PC: Stop, or turning agent sessions off. */
export const EndPcGrantSchema = z.strictObject({
	command: z.literal("endPcGrant"),
	...PcGrantRefSchema.shape,
});

export const PcRunOutputSchema = z.strictObject({
	command: z.literal("pcRunOutput"),
	requestId: z.uuid(),
	/** Starts at 0 and increases by one per chunk. */
	seq: z.int().nonnegative(),
	chunk: z
		.string()
		.min(1)
		.max(16 * 1024),
});

export const ResolvePcRunSchema = z.strictObject({
	command: z.literal("resolvePcRun"),
	requestId: z.uuid(),
	result: PcRunResultSchema,
});

/* Browser -> server commands. */

export const ListPcHostsSchema = z.strictObject({ command: z.literal("listPcHosts") });

export const PcHostsResultSchema = z.strictObject({
	hosts: z.array(PcHostSchema),
	/** Access per PC session or `projectPcKey` the server has seen since it started. */
	access: z.record(z.string(), PcAccessSchema),
});
export type PcHostsResult = z.infer<typeof PcHostsResultSchema>;

export const RevokePcAccessSchema = z.strictObject({
	command: z.literal("revokePcAccess"),
	sessionId: z.string().min(1),
});

/* Global events. */

export const PcHostsChangedEventSchema = z.strictObject({
	type: z.literal("pc.hosts.changed"),
	hosts: z.array(PcHostSchema),
});

export const PcAccessChangedEventSchema = z.strictObject({
	type: z.literal("pc.access.changed"),
	sessionId: z.string().min(1),
	access: PcAccessSchema,
});
