export { requestAdmission } from "./admission.ts";
export {
	type ApprovalDecision,
	type ApprovalRequest,
	type ApprovalTarget,
	type ApprovalTargetLookup,
	createApprovalExtension,
} from "./approval.ts";
/*
 * The client side, re-exported from the package root.
 *
 * The server imports `HostSessionClient` to type the seam it holds per session,
 * and `connectHost` to reach a host. Both are also reachable at
 * `@mica/agent-host/client`, which is what the host pool uses. Naming them
 * here as well means a caller does not have to know which file they live in.
 */
export {
	connectHost,
	createHostClient,
	type HostClient,
	HostClientImpl,
	type HostClientOptions,
	HostCommandError,
	HostDisconnectedError,
	type HostSessionClient,
	type SequenceGap,
	type SessionCommandInput,
} from "./client.ts";
export {
	fileStatusChangesFromTool,
	mapAgentMessages,
	SessionEventAssembler,
	type SessionEventSink,
} from "./events.ts";
export {
	createHostRuntime,
	type HostRuntime,
	HostRuntimeImpl,
	type HostRuntimeOptions,
} from "./host.ts";
export {
	HostToolBridge,
	type HostToolCall,
	type HostToolCallSink,
	type HostToolContext,
	scopedHostToolCallId,
} from "./host-tools.ts";
export { memoryOffCommit, memoryOffSearch, readMemoryArchive } from "./memory.ts";
export {
	recordedEntryMessages,
	recordedMessages,
	toChatMessage,
	toChatMessages,
	toContentParts,
	withCompactionDetails,
} from "./messages.ts";
export {
	offeredModels,
	SESSION_THINKING_LEVELS,
	thinkingLevelsFor,
	toModelInfo,
} from "./models.ts";
/*
 * The socket side, for a caller that hosts a runtime in its own process.
 *
 * `main.ts` is the one production caller, because the server starts a host as a
 * child. A test that composes the real host, the real socket and the real client
 * is the other, and that composition is where faults hide.
 */
export { type HostSocketServer, serveHost } from "./socket-server.ts";
export * from "./wire.ts";
export { type HostErrorCode, HostSessionError } from "./wire.ts";
