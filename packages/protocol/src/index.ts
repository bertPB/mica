/**
 * The mica wire contract.
 *
 * This package is the boundary that keeps omp's internal model from leaking to
 * clients. The server may import omp's types freely; nothing else should.
 */

export * from "./actions.ts";
export * from "./agent-runs.ts";
export * from "./agents.ts";
export * from "./artifacts.ts";
export * from "./ask.ts";
export * from "./auth.ts";
export * from "./browser.ts";
export * from "./commands.ts";
export * from "./content.ts";
export * from "./diff.ts";
export * from "./errors.ts";
export * from "./events.ts";
export * from "./files.ts";
export * from "./git.ts";
export * from "./github.ts";
export * from "./history.ts";
export * from "./marketplace.ts";
export * from "./mcp.ts";
export * from "./memory.ts";
export * from "./messages.ts";
export * from "./pc.ts";
export * from "./plan.ts";
export * from "./projects.ts";
export * from "./provider-auth.ts";
export * from "./request-usage.ts";
export * from "./screen.ts";
export * from "./search.ts";
export * from "./services.ts";
export * from "./sessions.ts";
export * from "./settings.ts";
export * from "./skills.ts";
export * from "./slash.ts";
export * from "./subagents.ts";
export * from "./terminal.ts";
export * from "./thinking.ts";
export * from "./turn-usage.ts";
export * from "./usage.ts";
export * from "./usage-history.ts";
export * from "./workflows.ts";

/**
 * Bumped whenever a change would break an older client. The server rejects
 * mismatched clients rather than serving them a shape they cannot read.
 *
 * 10 adds `part.toolcall`. Version 11 adds shared session archive state. Version 12
 * adds read-only compacted transcript pages and their display-only message ids. A
 * client validates every frame it is sent, so an event it has never heard of is a
 * parse failure rather than something it can skip.
 *
 * Version 13 removed provider quota, on the grounds that base Pi had no readout to
 * back it. Version 14 brings it back, because it does: `ModelRuntime.getAuth` hands
 * out a provider bearer and refreshes it when it has expired, which is all the two
 * quota endpoints need. `getUsage` returns and carries no argument this time. The
 * credentials live in one store for the whole agent directory, so the old pair that
 * asked per session and per directory were two ways to ask the same question.
 *
 * Version 15 adds  and , and a checkpoint on a turn usage
 * record. A turn now records the working directory as it stood before it ran, so it
 * can be put back.
 *
 * Version 19 adds browser tabs. Version 20 adds direct memory search and commit
 * commands, with the memory result types that clients display. Version 21
 * adds a command that lists all stored memories available to the session. Version 22
 * adds custom subagent definition management. Version 23 adds directory skill listing.
 * Version 24 reports background agent activity and runtime lifetime boundaries.
 * Version 25 adds server-managed services and child runtime attribution.
 * Version 26 adds shared session result markers and viewed events. Version 27 adds a
 * command that restarts a finished service under its own id. Version 28 replaces saved
 * actions with persistent service definitions and removes their execution commands.
 * Version 29 adds workflow state and authenticated workflow control commands.
 * Version 30 adds durable request usage records and their live events.
 * Version 33 adds MCP inventory, managed edits, diagnostics contracts and explicit application.
 * Version 34 adds session GitHub links and CI watch updates.
 * Version 35 adds marketplace synchronization.
 * Version 36 adds switching a conversation’s active worktree.
 * Version 37 adds sessions that run on a paired Windows PC and removes the Device Use diagnostics.
 * Version 38 adds creating or reusing a branch checkout while switching a Code session.
 * Version 39 adds managing the browser sign-ins agents start with.
 * Version 40 adds projects: a coordinator conversation with parallel threads.
 * Version 41 adds a project's artifacts, which all of its conversations share.
 * Version 42 adds projects in Chat, which group chats the user starts.
 * Version 43 adds deleting an artifact.
 */
export const PROTOCOL_VERSION = 44;
