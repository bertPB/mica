/**
 * What the MCP adapter knows about its servers, carried out to a client.
 *
 * The adapter publishes a snapshot on base Pi's shared event bus every time a
 * server's situation changes — connected, failed, needing authentication — under a
 * versioned channel name. That is a better source than the `/mcp` command, which
 * renders the same state as text a terminal was supposed to draw.
 *
 * Read off the bus rather than by calling into the adapter, because the bus is the
 * part it means as an interface: the channel carries its own version, and the
 * snapshot is the shape the adapter keeps for its own panel.
 *
 * Scoped per session, because the adapter is. `createMcpAdapter` installs against
 * one `pi`, its registrations are "session/runtime scoped", and every session in a
 * directory gets an instance of its own. The bus a factory sees is therefore already
 * the right one — the only thing missing is which session it belongs to, and the
 * factory is handed no session. `session_start` is: it carries the session manager,
 * the same way the approval gate finds its target.
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { type McpStatus, McpStatusSchema } from "@mica/protocol";
import { MCP_STATUS_EVENT } from "pi-mcp-adapter/types";
import { MCP_CONFIG_REVISION_EVENT } from "./mcp.ts";

/** Where to deliver a snapshot, once the session it belongs to is known. */
export type McpStatusListenerLookup = (
	sessionId: string,
) => ((snapshot: McpStatus) => void) | undefined;

/**
 * Whether this is a snapshot we understand.
 *
 * Parsed rather than cast. The channel name carries `/v1`, so a version we do not
 * know arrives under a name we do not listen to — but the bus is shared and any
 * extension can write to it, and a payload that is not the shape we expect is better
 * dropped here than forwarded half-read to a client.
 */
function asSnapshot(data: unknown): McpStatus | undefined {
	const parsed = McpStatusSchema.safeParse(data);
	return parsed.success ? parsed.data : undefined;
}

export function createMcpStatusExtension(lookup: McpStatusListenerLookup): InlineExtension {
	return {
		name: "mica-mcp-status",
		hidden: true,
		factory: (pi) => {
			let sessionId: string | undefined;
			let latest: McpStatus | undefined;
			let configRevision: string | undefined;
			pi.events.emit(MCP_CONFIG_REVISION_EVENT, {
				provide(revision: string | undefined) {
					configRevision = revision;
				},
			});
			if (configRevision)
				latest = {
					servers: [],
					totalTools: 0,
					totalResources: 0,
					connectedCount: 0,
					disabledCount: 0,
					configRevision,
				};

			/*
			 * Either half may arrive first. The adapter connects its servers while the
			 * session is still starting, so a snapshot can land before anything says
			 * whose it is; and a session with no servers configured publishes nothing
			 * for a while after it starts. Holding the last one and delivering from
			 * both sides costs one field and removes the ordering question.
			 */
			const deliver = (): void => {
				if (sessionId === undefined || latest === undefined) return;
				lookup(sessionId)?.(latest);
			};

			pi.events.on(MCP_STATUS_EVENT, (data) => {
				const snapshot = asSnapshot(data);
				if (!snapshot) return;
				latest = { ...snapshot, ...(configRevision ? { configRevision } : {}) };
				deliver();
			});

			pi.on("session_start", (_event, context) => {
				sessionId = context.sessionManager.getSessionId();
				deliver();
			});
		},
	};
}
