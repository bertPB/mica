import { beforeEach, describe, expect, test } from "bun:test";
import { useStore } from "../store.ts";
import { EMPTY_SESSION_MEMORY, useMemoryStore } from "./memory-store.ts";

const SESSION = "s1";

beforeEach(() => {
	useMemoryStore.setState({ bySession: {} });
	useStore.setState({
		client: null,
		selectedSessionId: SESSION,
		connectionRevision: 1,
		ensureSessionLive: async () => {
			throw new Error("archive must not attach a session");
		},
	} as never);
});

function connect(send: (command: Record<string, unknown>) => Promise<unknown>): void {
	useStore.setState({ client: { send } as never } as never);
}

describe("memory list", () => {
	test("loads stored memories without a search term", async () => {
		const sent: Array<Record<string, unknown>> = [];
		connect(async (command) => {
			sent.push(command);
			return {
				found: true,
				resourceType: "memory",
				anchored: false,
				lookupMode: "list",
				hits: [
					{
						id: "memory-1",
						content: "Use concise answers.",
						kind: "user",
						status: "current",
						match: "view",
						resourceType: "memory",
						sanitized: false,
					},
				],
			};
		});

		await useMemoryStore.getState().list(SESSION);

		expect(sent).toEqual([{ command: "listMemory", sessionId: SESSION }]);
		expect(useMemoryStore.getState().bySession[SESSION]?.result).toMatchObject({
			lookupMode: "list",
			hits: [{ content: "Use concise answers." }],
		});
	});

	test("uses the stored memory list for an empty search", async () => {
		const sent: Array<Record<string, unknown>> = [];
		connect(async (command) => {
			sent.push(command);
			return {
				found: false,
				resourceType: "memory",
				anchored: false,
				lookupMode: "list",
				hits: [],
			};
		});

		await useMemoryStore.getState().search(SESSION);

		expect(sent).toEqual([{ command: "listMemory", sessionId: SESSION }]);
	});
});

test("connection reset clears in-flight memory state", async () => {
	let finish: ((value: unknown) => void) | undefined;
	connect(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	useMemoryStore.setState({
		bySession: {
			[SESSION]: {
				...EMPTY_SESSION_MEMORY,
			},
		},
	});

	const request = useMemoryStore.getState().list(SESSION);
	await Promise.resolve();
	expect(useMemoryStore.getState().bySession[SESSION]?.loading).toBe(true);

	useStore.setState({ connectionRevision: 2 } as never);
	useMemoryStore.getState().forgetConnection();
	finish?.({
		found: true,
		resourceType: "memory",
		anchored: false,
		lookupMode: "list",
		hits: [],
	});
	await request;

	expect(useMemoryStore.getState().bySession[SESSION]).toMatchObject({
		result: null,
		loading: false,
		error: null,
	});
});
describe("memory search", () => {
	test("searches by keywords and stores the returned hits", async () => {
		const sent: Array<Record<string, unknown>> = [];
		connect(async (command) => {
			sent.push(command);
			return {
				found: true,
				resourceType: "memory",
				anchored: false,
				hits: [
					{
						id: "memory-1",
						content: "Use concise answers.",
						kind: "user",
						status: "current",
						match: "semantic",
						resourceType: "memory",
						sanitized: false,
					},
				],
			};
		});
		useMemoryStore.setState({
			bySession: { [SESSION]: { ...EMPTY_SESSION_MEMORY, query: "answer style" } },
		});

		await useMemoryStore.getState().search(SESSION);

		expect(sent).toEqual([{ command: "searchMemory", sessionId: SESSION, query: "answer style" }]);
		expect(useMemoryStore.getState().bySession[SESSION]).toMatchObject({
			loading: false,
			error: null,
			result: { found: true, hits: [{ content: "Use concise answers." }] },
		});
	});

	test("keeps a failed search as an error state", async () => {
		connect(async () => {
			throw new Error("memory is off");
		});
		useMemoryStore.setState({
			bySession: { [SESSION]: { ...EMPTY_SESSION_MEMORY, query: "anything" } },
		});

		await useMemoryStore.getState().search(SESSION);

		expect(useMemoryStore.getState().bySession[SESSION]).toMatchObject({
			loading: false,
			error: "memory is off",
			result: null,
		});
	});

	test("treats a returned memory id as an exact lookup", async () => {
		const sent: Array<Record<string, unknown>> = [];
		connect(async (command) => {
			sent.push(command);
			return { found: false, resourceType: "unknown", anchored: true, hits: [] };
		});
		const id = "a".repeat(64);
		useMemoryStore.setState({
			bySession: { [SESSION]: { ...EMPTY_SESSION_MEMORY, query: id } },
		});

		await useMemoryStore.getState().search(SESSION);

		expect(sent).toEqual([{ command: "searchMemory", sessionId: SESSION, id }]);
	});
});
