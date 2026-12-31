/**
 * What the MCP adapter knows about the servers a session can reach.
 *
 * Mirrors the snapshot `pi-mcp-adapter` publishes on its own `/v1` channel rather
 * than inventing a shape. Validated on the way through because it arrives off an
 * event bus any extension can write to, and because a version we do not know should
 * be dropped rather than half-read.
 *
 * Session-scoped, like the adapter. `createMcpAdapter` installs against one `pi` and
 * its registrations are "session/runtime scoped", so two conversations in the same
 * directory each connect their own instance and can genuinely disagree — one
 * connected, one still starting, one needing a sign-in the other already has.
 */
import { z } from "zod";
import { SessionExperienceSchema } from "./sessions.ts";

/**
 * Where a server stands.
 *
 * `needs-auth` is the one worth acting on: it is a server that is configured and
 * reachable and waiting for a sign-in, which is a button rather than an error.
 * `cached` means its tools are known from a previous run while the connection is not
 * up, so the agent can still describe them.
 */
export const McpServerRuntimeStatusSchema = z.enum([
	"connected",
	"cached",
	"failed",
	"needs-auth",
	"not-connected",
	"disabled",
]);
export type McpServerRuntimeStatus = z.infer<typeof McpServerRuntimeStatusSchema>;

/** Whether the server is still sending, for transports that stay open. */
export const McpListenStateSchema = z.enum([
	"active",
	"dropped",
	"re-establishing",
	"legacy",
	"not-listening",
	"disconnected",
]);
export type McpListenState = z.infer<typeof McpListenStateSchema>;

export const McpServerStatusSchema = z.object({
	name: z.string(),
	status: McpServerRuntimeStatusSchema,
	toolCount: z.number().int().nonnegative(),
	resourceCount: z.number().int().nonnegative().optional(),
	/** How long ago it failed, when it did. */
	failedAgoSeconds: z.number().nonnegative().optional(),
	disabled: z.boolean(),
	listenState: McpListenStateSchema,
	/** Its tool list is from a previous run and may no longer be right. */
	catalogStale: z.boolean().optional(),
});
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpStatusSchema = z.object({
	servers: z.array(McpServerStatusSchema),
	totalTools: z.number().int().nonnegative(),
	totalResources: z.number().int().nonnegative(),
	connectedCount: z.number().int().nonnegative(),
	disabledCount: z.number().int().nonnegative(),
	configRevision: z.string().max(128).optional(),
});
export type McpStatus = z.infer<typeof McpStatusSchema>;

/**
 * One line the adapter wrote about its servers, kept by the server so a late
 * subscriber still learns why a server failed at startup.
 */
export const McpLogEntrySchema = z.object({
	level: z.enum(["info", "warning", "error"]),
	message: z.string(),
	at: z.number(),
});
export type McpLogEntry = z.infer<typeof McpLogEntrySchema>;

export const ConfiguredMcpServerSchema = z.object({
	name: z.string(),
	source: z.enum(["global", "project", "plugin"]),
	command: z.string().optional(),
	url: z.string().optional(),
});
export type ConfiguredMcpServer = z.infer<typeof ConfiguredMcpServerSchema>;

export const McpServerListResultSchema = z.object({
	servers: z.array(ConfiguredMcpServerSchema),
});
export type McpServerListResult = z.infer<typeof McpServerListResultSchema>;

const McpTextSchema = z
	.string()
	.max(256 * 1024)
	.refine(
		(value) => new TextEncoder().encode(value).length <= 256 * 1024,
		"MCP text exceeds 256 KiB",
	);
const McpNameSchema = z.string().min(1).max(512);
const McpToolSelectorsSchema = z.array(McpNameSchema).max(4096);
const ChatMcpToolsSchema = z.record(McpNameSchema, McpToolSelectorsSchema);
const McpPathSchema = z.string().min(1).max(4096);
export const McpRevisionSchema = z.string().min(1).max(128);
export const McpScopeSchema = z.enum(["global", "project"]);
const McpValueSchema = z
	.json()
	.refine(
		(value) => new TextEncoder().encode(JSON.stringify(value)).length <= 256 * 1024,
		"MCP value exceeds 256 KiB",
	);
const McpDocumentSchema = z
	.record(z.string().max(512), McpValueSchema)
	.refine(
		(value) => new TextEncoder().encode(JSON.stringify(value)).length <= 256 * 1024,
		"MCP document exceeds 256 KiB",
	);
export const McpSourceIdentitySchema = z.object({
	path: McpPathSchema,
	projectSelector: McpPathSchema.optional(),
});
const McpOccurrenceSchema = McpSourceIdentitySchema.extend({
	name: McpNameSchema,
	raw: McpValueSchema,
	definition: McpDocumentSchema.optional(),
	layer: z.string().max(512),
	disabledMcpServers: McpValueSchema.optional(),
	enabled: McpValueSchema.optional(),
});
export const McpInventoryResultSchema = z.object({
	config: McpDocumentSchema,
	entries: z
		.array(
			z.object({
				name: McpNameSchema,
				effective: McpDocumentSchema.optional(),
				status: z.enum(["ok", "invalid", "disabled"]),
				occurrences: z
					.array(
						McpOccurrenceSchema.extend({
							scope: McpScopeSchema,
							winner: z.boolean(),
							reason: z.string().max(8192),
						}),
					)
					.max(4096),
			}),
		)
		.max(4096),
	problems: z
		.array(
			z.object({
				kind: z.enum(["read", "parse", "validation", "size-limit"]),
				path: McpPathSchema,
				message: McpTextSchema,
			}),
		)
		.max(4096),
	candidates: z
		.array(
			z.object({
				id: z.string().max(8192),
				label: z.string().max(8192),
				path: McpPathSchema,
				scope: McpScopeSchema,
				occurrences: z.array(McpOccurrenceSchema).max(4096),
			}),
		)
		.max(4096),
	revision: McpRevisionSchema,
	chatMcpTools: ChatMcpToolsSchema.optional(),
});
export type McpInventoryResult = z.infer<typeof McpInventoryResultSchema>;
export const McpImportSourceSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("discovered"),
		source: McpSourceIdentitySchema,
		names: z.array(McpNameSchema).min(1).max(4096),
	}),
	z.object({
		kind: z.literal("paste"),
		text: McpTextSchema,
		label: z.string().max(200).optional(),
	}),
	z.object({
		kind: z.literal("upload"),
		text: McpTextSchema,
		label: z.string().max(200).optional(),
	}),
]);
export const McpImportPreviewResultSchema = z.object({
	id: z.string().uuid(),
	previewRevision: McpRevisionSchema,
	entries: McpDocumentSchema,
	collisions: z.array(McpNameSchema).max(4096),
	destinationPath: McpPathSchema,
	resultingPrecedence: z
		.array(
			z.object({
				name: McpNameSchema,
				wins: z.boolean(),
				shadowedBy: z
					.object({
						path: McpPathSchema,
						layer: z.string().max(512),
						scope: McpScopeSchema,
					})
					.optional(),
			}),
		)
		.max(4096),
});
export type McpImportPreviewResult = z.infer<typeof McpImportPreviewResultSchema>;
export const ApplyMcpConfigResultSchema = z.object({
	sessionId: McpNameSchema,
	applied: z.literal(true),
});
export const McpCheckResultSchema = z.object({
	checkId: z.string().uuid(),
	revision: McpRevisionSchema,
	checkedRevision: McpRevisionSchema.optional(),
	scope: z.literal("directory").optional(),
	toolCount: z.number().int().nonnegative().optional(),
	status: z.enum(["connected", "failed", "needs-auth", "cancelled"]),
	diagnostics: z
		.array(
			z.object({
				code: McpNameSchema,
				message: McpTextSchema,
				action: z.enum(["edit", "edit-config", "sign-in", "retry"]).optional(),
				field: McpNameSchema.optional(),
			}),
		)
		.max(100),
});
export const McpAuthResultSchema = z.object({
	flowId: z.string().uuid(),
	revision: McpRevisionSchema,
	status: z.enum(["pending", "complete", "cancelled"]),
	authorizationUrl: z.string().max(16384).optional(),
	instructions: z.string().max(4096).optional(),
});
export const CancelMcpCheckResultSchema = z.object({ cancelled: z.boolean() });
export const CancelMcpAuthResultSchema = CancelMcpCheckResultSchema;
export const StartMcpAuthResultSchema = McpAuthResultSchema;
export const SubmitMcpAuthResultSchema = McpAuthResultSchema;
export const CheckMcpServerResultSchema = McpCheckResultSchema;
export const CommitMcpImportResultSchema = McpInventoryResultSchema;
export const UnlinkMcpSourceResultSchema = McpInventoryResultSchema;
export const SaveMcpOverrideResultSchema = McpInventoryResultSchema;
export const ResetMcpOverrideResultSchema = McpInventoryResultSchema;

const directory = z
	.object({
		cwd: McpPathSchema.optional(),
		experience: SessionExperienceSchema.optional(),
	})
	.refine((command) => command.experience === "chat" || command.cwd !== undefined, {
		message: "Code MCP configuration requires cwd",
		path: ["cwd"],
	});
export type McpConfigContext = z.infer<typeof directory>;
const scoped = directory
	.safeExtend({ scope: McpScopeSchema })
	.refine((command) => command.experience !== "chat" || command.scope === "global", {
		message: "Chat MCP configuration uses global scope",
		path: ["scope"],
	});
const mutation = scoped.safeExtend({ expectedRevision: McpRevisionSchema });
const target = directory.safeExtend({ name: McpNameSchema, revision: McpRevisionSchema });
export const McpCommandSchemas = [
	directory.safeExtend({ command: z.literal("getMcpInventory") }),
	z.object({
		command: z.literal("setChatMcpTools"),
		name: McpNameSchema,
		tools: McpToolSelectorsSchema,
		expectedRevision: McpRevisionSchema,
	}),
	scoped.safeExtend({
		command: z.literal("previewMcpImport"),
		source: McpImportSourceSchema,
	}),
	z.object({
		command: z.literal("commitMcpImport"),
		id: z.string().uuid(),
		previewRevision: McpRevisionSchema,
	}),
	mutation.safeExtend({
		command: z.literal("unlinkMcpSource"),
		source: z.union([McpSourceIdentitySchema, z.object({ id: z.string().uuid() })]),
	}),
	mutation.safeExtend({
		command: z.literal("saveMcpOverride"),
		name: McpNameSchema,
		patch: McpDocumentSchema,
	}),
	mutation.safeExtend({ command: z.literal("resetMcpOverride"), name: McpNameSchema }),
	directory.safeExtend({ command: z.literal("applyMcpConfig"), sessionId: McpNameSchema }),
	target.safeExtend({
		command: z.literal("checkMcpServer"),
		checkId: z.string().uuid().optional(),
	}),
	z.object({ command: z.literal("cancelMcpCheck"), checkId: z.string().uuid() }),
	target.safeExtend({ command: z.literal("startMcpAuth") }),
	z.object({
		command: z.literal("submitMcpAuth"),
		flowId: z.string().uuid(),
		callbackUrl: z.string().max(16384),
	}),
	z.object({ command: z.literal("cancelMcpAuth"), flowId: z.string().uuid() }),
] as const;

export const [
	GetMcpInventorySchema,
	SetChatMcpToolsSchema,
	PreviewMcpImportSchema,
	CommitMcpImportSchema,
	UnlinkMcpSourceSchema,
	SaveMcpOverrideSchema,
	ResetMcpOverrideSchema,
	ApplyMcpConfigSchema,
	CheckMcpServerSchema,
	CancelMcpCheckSchema,
	StartMcpAuthSchema,
	SubmitMcpAuthSchema,
	CancelMcpAuthSchema,
] = McpCommandSchemas;
