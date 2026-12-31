/**
 * Structured errors.
 *
 * Every failure carries a machine-readable `code`. Clients must branch on the
 * code, never on the message text — omp itself learned this and exposes paging
 * failures as codes for the same reason.
 */
import { z } from "zod";

export const ErrorCodeSchema = z.enum([
	/** No session with that id or path. */
	"session_not_found",
	/** The session exists but no child is attached and one could not be started. */
	"session_not_attached",
	/** omp refused a paging request because the session was mid-change. Retry. */
	"session_busy",
	/** The paging cursor no longer matches the session; restart paging from the top. */
	"stale_cursor",
	/** The omp child exited or never became ready. */
	"agent_unavailable",
	/** The negotiated RPC protocol version is not one this server supports. */
	"protocol_mismatch",
	/** Concurrency cap reached; no new child could be started. */
	"capacity_exhausted",
	/** No terminal with that id. */
	"terminal_not_found",
	/** No browser tab with that id. */
	"browser_tab_not_found",
	/** Its owner has no artifact with that id, for example because the user deleted it. */
	"artifact_not_found",
	/** Long-term memory is disabled or its extension did not load. */
	"memory_unavailable",
	/** Command was well-formed but not valid in the current state. */
	"invalid_state",
	/** Command failed schema validation. */
	"invalid_request",
	/** The caller lacks a valid device credential for a protected route. */
	"unauthorized",
	/** A destructive command needs a second request with explicit confirmation. */
	"confirmation_required",
	/** An approval decision was required and none arrived in time. Fails closed. */
	"approval_timeout",
	/** Anything unclassified. Never used to paper over a code above. */
	"internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ProtocolErrorSchema = z.object({
	code: ErrorCodeSchema,
	message: z.string(),
	/** True when retrying the identical request could plausibly succeed. */
	retryable: z.boolean().default(false),
});
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;

export class MicaError extends Error {
	readonly code: ErrorCode;
	readonly retryable: boolean;

	constructor(
		code: ErrorCode,
		message: string,
		options?: { retryable?: boolean; cause?: unknown },
	) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "MicaError";
		this.code = code;
		this.retryable = options?.retryable ?? false;
	}

	toProtocol(): ProtocolError {
		return { code: this.code, message: this.message, retryable: this.retryable };
	}
}

/**
 * Convert an unknown thrown value into a wire error.
 *
 * Deliberately conservative: anything unrecognized becomes `internal` rather than
 * being guessed into a more specific code, because a wrong code is worse than a
 * vague one — it sends clients down a recovery path that cannot work.
 */
export function toProtocolError(error: unknown): ProtocolError {
	if (error instanceof MicaError) return error.toProtocol();
	if (error instanceof Error) {
		return { code: "internal", message: error.message, retryable: false };
	}
	return { code: "internal", message: String(error), retryable: false };
}
