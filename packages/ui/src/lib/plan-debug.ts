/**
 * Narrow diagnostics for plan approval and execution handoff.
 *
 * Keep fields to identifiers and model metadata. Never pass prompts, plan text,
 * feedback, edited content, or raw RPC frames here.
 */
export function planDebug(event: string, fields: Record<string, unknown> = {}): void {
	console.info("[mica:plan]", event, fields);
}
