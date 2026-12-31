/**
 * The adapter installs once per session and publishes on that session's bus, so the
 * subscription is already scoped — what is missing is *which* session it belongs to,
 * and a factory is handed no session. `session_start` carries one.
 *
 * Both halves can arrive first. The adapter connects its servers while the session is
 * still starting, so a snapshot can land before anything says whose it is; and a
 * session with no servers publishes nothing for a while after it starts.
 */
import { describe, expect, test } from "bun:test";
import type { McpStatus } from "@mica/protocol";
import { MCP_STATUS_EVENT } from "pi-mcp-adapter/types";
import { MCP_CONFIG_REVISION_EVENT } from "./mcp.ts";
import { createMcpStatusExtension } from "./mcp-status.ts";

type BusHandler = (data: unknown) => void;
type StartHandler = (
	event: unknown,
	ctx: { sessionManager: { getSessionId: () => string } },
) => void;

function install(
	lookup: (sessionId: string) => ((status: McpStatus) => void) | undefined,
	revision?: string,
) {
	let onBus: BusHandler | undefined;
	let onStart: StartHandler | undefined;
	const pi = {
		events: {
			emit: (channel: string, data: unknown) => {
				if (channel === MCP_CONFIG_REVISION_EVENT)
					(data as { provide(revision?: string): void }).provide(revision);
			},
			on: (channel: string, handler: BusHandler) => {
				if (channel === MCP_STATUS_EVENT) onBus = handler;
				return () => undefined;
			},
		},
		on: (event: string, handler: StartHandler) => {
			if (event === "session_start") onStart = handler;
		},
	};
	// `InlineExtension` is a bare factory or an object carrying one.
	const extension = createMcpStatusExtension(lookup);
	const factory = typeof extension === "function" ? extension : extension.factory;
	factory(pi as never);
	return {
		publish: (data: unknown) => onBus?.(data),
		start: (sessionId: string) =>
			onStart?.({}, { sessionManager: { getSessionId: () => sessionId } }),
	};
}

const snapshot = (servers: McpStatus["servers"] = []): McpStatus => ({
	servers,
	totalTools: 0,
	totalResources: 0,
	connectedCount: 0,
	disabledCount: 0,
});

describe("MCP status, on its way to one session", () => {
	test("an empty resolved configuration reports its loaded revision", () => {
		const seen: McpStatus[] = [];
		const host = install(() => (status) => seen.push(status), "revision-empty");
		host.start("s1");
		expect(seen).toEqual([{ ...snapshot(), configRevision: "revision-empty" }]);
		host.publish(snapshot());
		expect(seen.at(-1)?.configRevision).toBe("revision-empty");
	});
	test("a snapshot after the session starts reaches it", () => {
		const seen: McpStatus[] = [];
		const host = install((id) => (id === "s1" ? (status) => seen.push(status) : undefined));

		host.start("s1");
		host.publish(snapshot());

		expect(seen).toHaveLength(1);
	});

	test("a snapshot before the session starts is held, not lost", () => {
		const seen: McpStatus[] = [];
		const host = install((id) => (id === "s1" ? (status) => seen.push(status) : undefined));

		// The adapter connects while the session is still starting.
		host.publish(snapshot());
		expect(seen).toHaveLength(0);

		host.start("s1");
		expect(seen).toHaveLength(1);
	});

	test("it goes to the session it belongs to and no other", () => {
		const seen: string[] = [];
		const host = install((id) => (status) => seen.push(`${id}:${status.servers.length}`));

		host.start("s2");
		host.publish(snapshot([]));

		expect(seen).toEqual(["s2:0"]);
	});

	/*
	 * The bus is shared and any extension can write to it. A payload that is not the
	 * shape we expect is dropped here rather than forwarded half-read to a client.
	 */
	test("something that is not a snapshot is dropped", () => {
		const seen: McpStatus[] = [];
		const host = install(() => (status) => seen.push(status));

		host.start("s1");
		host.publish("hello");
		host.publish({ servers: "not an array" });
		host.publish(null);

		expect(seen).toEqual([]);
	});

	test("a session nobody is listening for is no trouble", () => {
		const host = install(() => undefined);

		host.start("gone");
		expect(() => host.publish(snapshot())).not.toThrow();
	});
});
