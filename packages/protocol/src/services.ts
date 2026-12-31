/** Persistent project service definitions and their session-owned running instances. */
import { z } from "zod";
import { ExecutionTargetSchema } from "./pc.ts";

const ServiceCommandSchema = z
	.string()
	.min(1)
	.max(128 * 1024)
	.refine((value) => value.trim().length > 0, "command must not be blank");

/** A command saved for a project. `cwd`, when present, is relative to the project root. */
export const ServiceDefinitionSchema = z.object({
	id: z.uuid(),
	name: z.string().min(1).max(200),
	command: ServiceCommandSchema,
	cwd: z.string().min(1).optional(),
});
export type ServiceDefinition = z.infer<typeof ServiceDefinitionSchema>;

/** Payload accepted when creating or updating a saved service definition. */
export const ServiceDefinitionInputSchema = z.object({
	id: z.uuid().optional(),
	name: z.string().trim().min(1).max(200),
	/** Preserve shell text exactly as entered. */
	command: ServiceCommandSchema,
	/** Relative to the session's canonical project directory. */
	cwd: z.string().trim().min(1).optional(),
});
export type ServiceDefinitionInput = z.infer<typeof ServiceDefinitionInputSchema>;

export const ServiceDefinitionsResultSchema = z.object({
	definitions: z.array(ServiceDefinitionSchema),
});
export type ServiceDefinitionsResult = z.infer<typeof ServiceDefinitionsResultSchema>;

export const ServiceLogQuerySchema = z
	.object({ tail: z.number().int().min(1).max(2000).optional(), pattern: z.string().optional() })
	.refine(({ tail, pattern }) => tail === undefined || pattern === undefined, {
		message: "specify either tail (1 to 2000) or pattern",
	});

export const ServiceLogsResultSchema = z.object({ output: z.string() });
export type ServiceLogsResult = z.infer<typeof ServiceLogsResultSchema>;

export const ServiceStatusSchema = z.enum([
	"starting",
	"running",
	"exited",
	"failed",
	"stopped",
	"interrupted",
]);
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

/** The bounded snapshot shown to clients and service cards. */
export const ServiceInfoSchema = z.object({
	id: z.string().min(1),
	kind: z.enum(["service", "job"]).default("service"),
	projectId: z.string().optional(),
	logPath: z.string().optional(),
	stoppedBy: z
		.object({ sessionId: z.string().optional(), by: z.enum(["session", "user"]) })
		.optional(),
	sessionId: z.string().min(1),
	agentId: z.string().min(1).optional(),
	definitionId: z.uuid().optional(),
	/** The terminal record carrying this service's actual PTY. */
	terminalId: z.string().min(1).optional(),
	name: z.string().min(1).max(200),
	command: ServiceCommandSchema,
	cwd: z.string().min(1),
	/** The paired PC a job runs on. Absent for what runs on the server. */
	pc: ExecutionTargetSchema.pick({ deviceId: true, deviceName: true }).optional(),
	status: ServiceStatusSchema,
	ports: z.array(z.number().int().min(1).max(65535)),
	output: z.string(),
	truncated: z.boolean(),
	startedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().optional(),
	exitCode: z.number().int().optional(),
	error: z.string().optional(),
});
export type ServiceInfo = z.infer<typeof ServiceInfoSchema>;

export const ServiceListResultSchema = z.object({
	services: z.array(ServiceInfoSchema),
	/** With a session scope, the project whose services that session sees. */
	projectId: z.string().optional(),
});
export type ServiceListResult = z.infer<typeof ServiceListResultSchema>;
