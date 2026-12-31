import { beforeEach, expect, spyOn, test } from "bun:test";
import type { ArtifactDetails, ChatMessage } from "@mica/protocol";
import { useStore } from "../store.ts";
import { asArtifactDetails, turnArtifacts } from "./artifact-output.ts";
import {
	artifactShareUrl,
	deleteArtifact,
	EMPTY_ARTIFACTS,
	loadThumbnail,
	useArtifactsStore,
} from "./artifacts-store.ts";
import { CommandError, MicaClient } from "./client.ts";
import { useFilesStore } from "./files-store.ts";

const details: ArtifactDetails = {
	artifactId: "mockup",
	title: "Mockup",
	type: "html",
	version: 1,
	variations: [{ name: "A" }, { name: "B" }],
	created: true,
};
const userMessage = (id: string) => ({
	id,
	role: "user" as const,
	index: 0,
	timestamp: 0,
	content: [],
});
beforeEach(() => {
	useArtifactsStore.getState().forgetConnection();
	useArtifactsStore.setState({ openToken: 0 });
	useStore.setState({ selectedSessionId: "root", client: null });
});
test("parses only valid artifact results", () => {
	expect(asArtifactDetails("artifact", details)).toEqual(details);
	expect(asArtifactDetails("read", details)).toBeNull();
	expect(asArtifactDetails("artifact", { ...details, version: 0 })).toBeNull();
});

test("only finished turns surface the latest artifact version under the final reply", () => {
	const messages: ChatMessage[] = [
		userMessage("user"),
		{
			id: "first",
			role: "toolResult",
			index: 1,
			timestamp: 0,
			content: [],
			toolName: "artifact",
			toolCallId: "a",
			isError: false,
			details,
		},
		{
			id: "interim",
			role: "assistant",
			index: 2,
			timestamp: 0,
			content: [{ type: "text", text: "Working" }],
		},
		{ ...userMessage("interjection"), index: 3, steering: true },
		{
			id: "next",
			role: "toolResult",
			index: 4,
			timestamp: 0,
			content: [],
			toolName: "artifact",
			toolCallId: "b",
			isError: false,
			details: { ...details, version: 2 },
		},
		{
			id: "reply",
			role: "assistant",
			index: 5,
			timestamp: 0,
			content: [{ type: "text", text: "Finished" }],
		},
	];
	expect(turnArtifacts(messages, {}, true).size).toBe(0);
	expect(turnArtifacts(messages, {}, false).get("reply")).toEqual([{ ...details, version: 2 }]);
	expect(turnArtifacts(messages, {}, false).has("interim")).toBe(false);
});

test("opens the requested artifact version and variation", () => {
	useArtifactsStore.getState().requestOpen("root", "mockup", 2, 1);
	expect(useArtifactsStore.getState().bySession.root?.selected).toEqual({
		artifactId: "mockup",
		version: 2,
		variationIndex: 1,
	});
});
test("opens once per agent turn and does not reopen after close", () => {
	const store = useArtifactsStore.getState();
	store.receive("root", { type: "message.start", message: userMessage("first") });
	store.receive("root", {
		type: "tool.end",
		toolCallId: "a",
		toolName: "artifact",
		isError: false,
		details,
	});
	expect(useArtifactsStore.getState().openToken).toBe(1);
	store.setVisible(null);
	store.receive("root", {
		type: "tool.end",
		toolCallId: "b",
		toolName: "artifact",
		isError: false,
		details,
	});
	expect(useArtifactsStore.getState().openToken).toBe(1);
	store.receive("root", { type: "agent.start" });
	store.receive("root", { type: "artifact.updated", details });
	expect(useArtifactsStore.getState().openToken).toBe(1);
	store.receive("root", { type: "message.end", message: userMessage("queued") });
	store.receive("root", { type: "artifact.updated", details });
	expect(useArtifactsStore.getState().openToken).toBe(2);
});
test("background results do not steal the pane on session switching", () => {
	const store = useArtifactsStore.getState();
	store.noteArtifactResult("background", "first", details);
	expect(useArtifactsStore.getState().openToken).toBe(0);
	useStore.setState({ selectedSessionId: "background" });
	store.noteArtifactResult("background", "first", details);
	expect(useArtifactsStore.getState().openToken).toBe(0);
});
test("variation choice and historic version survive result updates", () => {
	useArtifactsStore.setState({
		bySession: {
			root: {
				...EMPTY_ARTIFACTS,
				selected: { artifactId: "mockup", version: 1, variationIndex: 0 },
			},
		},
	});
	const store = useArtifactsStore.getState();
	store.variation("root", 1);
	store.noteArtifactResult("root", "first", details);
	store.setVisible("root");
	store.noteArtifactResult("root", "first", { ...details, version: 2 });
	expect(useArtifactsStore.getState().bySession.root?.selected?.variationIndex).toBe(1);
});
test("feedback uses the composer reference channel without path conversion", () => {
	const text = "artifact:mockup@v1#B (Use this variation)";
	useFilesStore.getState().insertReference(text);
	expect(useFilesStore.getState().consumePendingReference()).toBe(text);
	expect(useFilesStore.getState().pendingReference).toBeNull();
});
test("connection reset and session deletion clear selections", () => {
	const store = useArtifactsStore.getState();
	store.requestOpen("root", "mockup", 1);
	store.removeSession("root");
	expect(useArtifactsStore.getState().bySession.root).toBeUndefined();
	store.requestOpen("root", "mockup", 1);
	store.forgetConnection();
	expect(useArtifactsStore.getState().bySession).toEqual({});
	expect(useArtifactsStore.getState().openToken).toBe(0);
});
test("helper root notification opens without a transcript tool mount", () => {
	useArtifactsStore.getState().receive("root", { type: "artifact.updated", details });
	expect(useArtifactsStore.getState().openToken).toBe(1);
	expect(useArtifactsStore.getState().bySession.root?.selected?.artifactId).toBe("mockup");
});
test("reading an artifact does not auto-open", () => {
	const store = useArtifactsStore.getState();
	store.receive("root", {
		type: "tool.start",
		toolName: "artifact",
		toolCallId: "read",
		arguments: { action: "read" },
	});
	store.receive("root", {
		type: "tool.end",
		toolName: "artifact",
		toolCallId: "read",
		isError: false,
		output: "Artifact source: <p>mockup</p>",
	});
	expect(useArtifactsStore.getState().openToken).toBe(0);
});
test("stale connection handshake cannot send or populate another session", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const send = spyOn(client, "send").mockImplementation(async () => {
		throw new Error("Must not send");
	});
	let finish = () => {};
	const handshake = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const originalEnsure = useStore.getState().ensureSessionLive;
	useStore.setState({
		client,
		selectedSessionId: "root",
		connectionRevision: 1,
		ensureSessionLive: async () => handshake,
	});
	// Sharing still waits for the session to be live, so it is the request a stale handshake can strand.
	const pending = useArtifactsStore.getState().listShares("root");
	useStore.setState({ selectedSessionId: "other", connectionRevision: 2 });
	finish();
	await pending;
	expect(send).not.toHaveBeenCalled();
	expect(useArtifactsStore.getState().bySession.root?.document).toBeNull();
	useStore.setState({ client: null, ensureSessionLive: originalEnsure });
	send.mockRestore();
});
test("public link uses the selected server rather than the UI origin", () => {
	const saved = useStore.getState().activeConnection;
	useStore.setState({
		activeConnection: {
			id: "remote",
			name: "Remote",
			serverUrl: "https://server.example",
			device: { id: "device", name: "Device", createdAt: 0 },
			credential: "test",
			serverFilesAreLocal: false,
			lastConnectedAt: 0,
		},
	});
	expect(artifactShareUrl("snapshot")).toBe("https://server.example/s/snapshot");
	useStore.setState({ activeConnection: saved });
});

test("share completion survives preview refresh but not a new connection", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const originalEnsure = useStore.getState().ensureSessionLive;
	const originalConnection = useStore.getState().activeConnection;
	useStore.setState({
		client,
		selectedSessionId: "root",
		connectionRevision: 1,
		ensureSessionLive: async () => {},
		activeConnection: {
			id: "remote",
			name: "Remote",
			serverUrl: "https://server.example",
			device: { id: "device", name: "Device", createdAt: 0 },
			credential: "test",
			serverFilesAreLocal: false,
			lastConnectedAt: 0,
		},
	});
	const manifest = {
		id: "mockup",
		title: "Mockup",
		type: "html" as const,
		versions: [{ version: 1, createdAt: 0, variations: [{ name: "A" }] }],
	};
	const doc = {
		manifest,
		version: 1,
		variations: [{ name: "A", source: "source", document: "built" }],
	};
	const share = { token: "snapshot", artifactId: "mockup", version: 1, createdAt: 0 };
	useArtifactsStore.setState({
		bySession: {
			root: {
				...EMPTY_ARTIFACTS,
				document: doc,
				selected: { artifactId: "mockup", variationIndex: 0 },
			},
		},
	});
	let complete = (_: unknown) => {};
	const delayed = new Promise((resolve) => {
		complete = resolve;
	});
	const send = spyOn(client, "send")
		.mockResolvedValueOnce(delayed)
		.mockResolvedValue({ kind: "artifact", artifact: doc });
	const pending = useArtifactsStore.getState().share("root");
	await Promise.resolve();
	useArtifactsStore.getState().receive("root", { type: "artifact.updated", details });
	await Promise.resolve();
	complete({ kind: "artifactShare", share });
	expect(await pending).toBe("https://server.example/s/snapshot");
	expect(useArtifactsStore.getState().bySession.root?.shares).toEqual([share]);
	let staleComplete = (_: unknown) => {};
	send.mockResolvedValueOnce(
		new Promise((resolve) => {
			staleComplete = resolve;
		}),
	);
	const stale = useArtifactsStore.getState().share("root");
	await Promise.resolve();
	useStore.setState({ connectionRevision: 2 });
	staleComplete({ kind: "artifactShare", share: { ...share, token: "stale" } });
	expect(await stale).toBeNull();
	expect(useArtifactsStore.getState().bySession.root?.shares).toEqual([share]);
	send.mockRestore();
	useStore.setState({
		client: null,
		ensureSessionLive: originalEnsure,
		activeConnection: originalConnection,
	});
});

test("later artifacts join the collection without opening the pane again", async () => {
	const store = useArtifactsStore.getState();
	store.noteArtifactResult("root", "first", details);
	useArtifactsStore.setState({ bySession: { root: { ...EMPTY_ARTIFACTS } } });
	const originalLoad = useArtifactsStore.getState().load;
	const load = spyOn(useArtifactsStore.getState(), "load").mockResolvedValue();
	store.setVisible("root");
	store.noteArtifactResult("root", "first", { ...details, artifactId: "second" });
	expect(load).toHaveBeenCalledTimes(1);
	store.setVisible(null);
	store.noteArtifactResult("root", "first", { ...details, artifactId: "third" });
	expect(load).toHaveBeenCalledTimes(2);
	expect(useArtifactsStore.getState().openToken).toBe(1);
	load.mockRestore();
	useArtifactsStore.setState({ load: originalLoad });
});

test("returning to a session retries an interrupted selection and keeps historic versions pinned", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const originalEnsure = useStore.getState().ensureSessionLive;
	useStore.setState({
		client,
		selectedSessionId: "root",
		connectionRevision: 1,
		ensureSessionLive: async () => {},
	});
	const manifest = {
		id: "mockup",
		title: "Mockup",
		type: "html" as const,
		versions: [
			{ version: 1, createdAt: 0, variations: [{ name: "A" }] },
			{ version: 2, createdAt: 1, variations: [{ name: "A" }] },
		],
	};
	const doc = {
		manifest,
		version: 2,
		variations: [{ name: "A", source: "source", document: "v2" }],
	};
	let finish = (_: unknown) => {};
	const send = spyOn(client, "send")
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		)
		.mockResolvedValue({ kind: "artifact", artifact: doc });
	const interrupted = useArtifactsStore.getState().select("root", "mockup");
	await Promise.resolve();
	useStore.setState({ selectedSessionId: "other" });
	finish({ kind: "artifact", artifact: doc });
	await interrupted;
	expect(useArtifactsStore.getState().bySession.root?.document).toBeNull();
	useStore.setState({ selectedSessionId: "root" });
	await useArtifactsStore.getState().select("root", "mockup");
	expect(useArtifactsStore.getState().bySession.root?.document?.version).toBe(2);
	expect(useArtifactsStore.getState().bySession.root?.loading).toBe(false);
	await useArtifactsStore.getState().select("root", "mockup", 1);
	expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ command: "getArtifact", version: 1 });
	expect(useArtifactsStore.getState().bySession.root?.selected?.version).toBe(1);
	send.mockRestore();
	useStore.setState({ client: null, ensureSessionLive: originalEnsure });
});

test("branch replacement can reuse a message ID while compact preserves the fence", () => {
	const store = useArtifactsStore.getState();
	store.receive("root", { type: "message.start", message: userMessage("msg:4") });
	store.receive("root", { type: "artifact.updated", details });
	store.setVisible(null);
	store.receive("root", { type: "transcript.reset", reason: "compact" });
	store.receive("root", { type: "message.end", message: userMessage("msg:4") });
	store.receive("root", { type: "artifact.updated", details });
	expect(useArtifactsStore.getState().openToken).toBe(1);
	store.receive("root", { type: "transcript.reset", reason: "branch" });
	store.receive("root", { type: "message.start", message: userMessage("msg:4") });
	store.receive("root", { type: "artifact.updated", details });
	expect(useArtifactsStore.getState().openToken).toBe(2);
});

test("All artifacts supersedes a delayed preview and mutations supersede old share lists", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const originalEnsure = useStore.getState().ensureSessionLive;
	const originalConnection = useStore.getState().activeConnection;
	useStore.setState({
		client,
		selectedSessionId: "root",
		connectionRevision: 1,
		ensureSessionLive: async () => {},
		activeConnection: {
			id: "remote",
			name: "Remote",
			serverUrl: "https://server.example",
			device: { id: "device", name: "Device", createdAt: 0 },
			credential: "test",
			serverFilesAreLocal: false,
			lastConnectedAt: 0,
		},
	});
	const manifest = {
		id: "mockup",
		title: "Mockup",
		type: "html" as const,
		versions: [{ version: 1, createdAt: 0, variations: [{ name: "A" }] }],
	};
	const doc = {
		manifest,
		version: 1,
		variations: [{ name: "A", source: "source", document: "built" }],
	};
	const share = { token: "snapshot", artifactId: "mockup", version: 1, createdAt: 0 };
	let finishPreview = (_: unknown) => {};
	const send = spyOn(client, "send")
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finishPreview = resolve;
			}),
		)
		.mockResolvedValueOnce({ kind: "allArtifacts", artifacts: [] })
		.mockResolvedValueOnce({ kind: "artifacts", artifacts: [manifest] });
	const preview = useArtifactsStore.getState().select("root", "mockup");
	await Promise.resolve();
	useArtifactsStore.getState().openCatalog();
	await useArtifactsStore.getState().load("root");
	finishPreview({ kind: "artifact", artifact: doc });
	await preview;
	expect(useArtifactsStore.getState().bySession.root?.document).toBeNull();
	expect(useArtifactsStore.getState().bySession.root?.artifacts).toEqual([manifest]);
	useArtifactsStore.setState({
		bySession: { root: { ...EMPTY_ARTIFACTS, document: doc, shares: [share] } },
	});
	let finishList = (_: unknown) => {};
	send
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finishList = resolve;
			}),
		)
		.mockResolvedValueOnce({ kind: "ok" });
	const oldList = useArtifactsStore.getState().listShares("root");
	await Promise.resolve();
	await useArtifactsStore.getState().revoke("root", share.token);
	finishList({ kind: "artifactShares", shares: [share] });
	await oldList;
	expect(useArtifactsStore.getState().bySession.root?.shares).toEqual([]);
	let finishEmptyList = (_: unknown) => {};
	send
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finishEmptyList = resolve;
			}),
		)
		.mockResolvedValueOnce({ kind: "artifactShare", share });
	const emptyList = useArtifactsStore.getState().listShares("root");
	await Promise.resolve();
	await useArtifactsStore.getState().share("root");
	finishEmptyList({ kind: "artifactShares", shares: [] });
	await emptyList;
	expect(useArtifactsStore.getState().bySession.root?.shares).toEqual([share]);
	send.mockRestore();
	useStore.setState({
		client: null,
		ensureSessionLive: originalEnsure,
		activeConnection: originalConnection,
	});
});

test("global catalog needs no selected session or attachment and discards reconnection responses", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const ensure = spyOn(useStore.getState(), "ensureSessionLive").mockRejectedValue(
		new Error("Must not attach"),
	);
	useStore.setState({ client, selectedSessionId: null, connectionRevision: 1 });
	let finish = (_: unknown) => {};
	const send = spyOn(client, "send")
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		)
		.mockResolvedValue({ kind: "allArtifacts", artifacts: [] });
	const pending = useArtifactsStore.getState().loadAll();
	expect(send.mock.calls[0]?.[0]).toEqual({ command: "listAllArtifacts" });
	useStore.setState({ connectionRevision: 2 });
	await useArtifactsStore.getState().loadAll();
	finish({ kind: "allArtifacts", artifacts: [{ sessionId: "stale" }] });
	await pending;
	expect(useArtifactsStore.getState().catalog).toEqual([]);
	expect(ensure).not.toHaveBeenCalled();
	send.mockRestore();
	ensure.mockRestore();
});

test("global collection fences a delayed preview and later results in the same turn", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	const originalEnsure = useStore.getState().ensureSessionLive;
	useStore.setState({ client, selectedSessionId: "root", ensureSessionLive: async () => {} });
	let finish = (_: unknown) => {};
	const send = spyOn(client, "send")
		.mockResolvedValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		)
		.mockResolvedValue({ kind: "allArtifacts", artifacts: [] });
	const pending = useArtifactsStore.getState().select("root", "mockup");
	await Promise.resolve();
	useArtifactsStore.getState().openCatalog();
	finish({ kind: "artifact", artifact: {} });
	await pending;
	useArtifactsStore.getState().noteArtifactResult("root", "", details);
	expect(useArtifactsStore.getState().view).toBe("catalog");
	expect(useArtifactsStore.getState().bySession.root?.document).toBeNull();
	expect(useArtifactsStore.getState().openToken).toBe(0);
	send.mockRestore();
	useStore.setState({ ensureSessionLive: originalEnsure });
});

test("an artifact of the project opens without leaving the current thread", async () => {
	const original = useStore.getState().selectSession;
	const select = spyOn(useStore.getState(), "selectSession").mockImplementation(async (id) => {
		useStore.setState({ selectedSessionId: id });
	});
	const artifact = { id: "mockup", title: "Mockup", type: "html" as const, versions: [] };
	useStore.setState({
		selectedSessionId: "thread",
		projects: [
			{
				id: "p",
				name: "Billing",
				instructions: "",
				repositories: ["/repo"],
				coordinatorSessionId: "coordinator",
				createdAt: 1,
				threads: [
					{
						id: "t",
						title: "Thread",
						repoRoot: "/repo",
						sessionId: "thread",
						state: "idle",
						createdAt: 1,
					},
				],
				artifacts: [],
			},
		],
	});
	const { selectCatalog } = useArtifactsStore.getState();
	await selectCatalog({ sessionId: "coordinator", cwd: "/repo", artifact });
	expect(useStore.getState().selectedSessionId).toBe("thread");
	expect(useArtifactsStore.getState().bySession.thread?.selected?.artifactId).toBe("mockup");
	await selectCatalog({ sessionId: "elsewhere", cwd: "/repo", artifact });
	expect(useStore.getState().selectedSessionId).toBe("elsewhere");
	select.mockRestore();
	useStore.setState({ selectSession: original, projects: [] });
});
test("an artifact of a Chat project opens on the project's page, with no session behind it", async () => {
	const artifact = { id: "mockup", title: "Mockup", type: "html" as const, versions: [] };
	useStore.setState({
		selectedSessionId: null,
		projects: [
			{
				id: "p",
				experience: "chat",
				name: "Trip",
				instructions: "",
				createdAt: 1,
				artifacts: [],
				sessionIds: ["chat"],
			},
		],
	});
	const { selectCatalog } = useArtifactsStore.getState();
	await selectCatalog({ sessionId: "p", cwd: "", artifact });
	expect(useStore.getState().selectedSessionId).toBeNull();
	expect(useArtifactsStore.getState().bySession.p?.selected?.artifactId).toBe("mockup");
	useStore.setState({ selectedSessionId: "chat" });
	await selectCatalog({ sessionId: "p", cwd: "", artifact });
	expect(useArtifactsStore.getState().bySession.chat?.selected?.artifactId).toBe("mockup");
	useStore.setState({ projects: [] });
});
test("latest global choice wins within one owner and a failed open stays inline", async () => {
	const original = useStore.getState().selectSession;
	let finish = () => {};
	const select = spyOn(useStore.getState(), "selectSession")
		.mockImplementationOnce(
			async () =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		)
		.mockImplementation(async (id) => {
			useStore.setState({ selectedSessionId: id, subscribedSessionId: null });
		});
	const entry = {
		sessionId: "root",
		cwd: "/project",
		artifact: { id: "first", title: "First", type: "html" as const, versions: [] },
	};
	useArtifactsStore.setState({ view: "catalog" });
	const old = useArtifactsStore.getState().selectCatalog(entry);
	// The agent is not started for a read; a long conversation took over a minute.
	expect(select.mock.calls[0]?.[1]).toEqual({ skipConnectionRecovery: true });
	await useArtifactsStore
		.getState()
		.selectCatalog({ ...entry, artifact: { ...entry.artifact, id: "second" } });
	finish();
	await old;
	expect(useArtifactsStore.getState().bySession.root?.selected?.artifactId).toBe("second");
	expect(useArtifactsStore.getState().openToken).toBe(1);
	select.mockImplementation(async (id) => {
		useStore.setState({ sessionLoadStates: { [id]: "error" } });
	});
	useArtifactsStore.setState({ view: "catalog" });
	await useArtifactsStore.getState().selectCatalog(entry);
	expect(useArtifactsStore.getState().view).toBe("catalog");
	expect(useArtifactsStore.getState().catalogError).toContain("Could not open");
	select.mockRestore();
	useStore.setState({ selectSession: original, sessionLoadStates: {} });
});

for (const intent of ["close", "preview"] as const) {
	test(`${intent} cancels pending catalog attachment`, async () => {
		let finish = () => {};
		const select = spyOn(useStore.getState(), "selectSession").mockImplementation(
			async () =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		useStore.setState({ subscribedSessionId: "root" });
		useArtifactsStore.getState().setVisible("root");
		const pending = useArtifactsStore.getState().selectCatalog({
			sessionId: "root",
			cwd: "/project",
			artifact: { id: "old", title: "Old", type: "html", versions: [] },
		});
		if (intent === "close") useArtifactsStore.getState().setVisible(null);
		else useArtifactsStore.getState().requestOpen("root", "new");
		finish();
		await pending;
		expect(useArtifactsStore.getState().openToken).toBe(intent === "close" ? 0 : 1);
		if (intent === "preview")
			expect(useArtifactsStore.getState().bySession.root?.selected?.artifactId).toBe("new");
		select.mockRestore();
	});
}

test("same-turn notifications refresh visible global catalog without stealing owner selection", async () => {
	const originalLoad = useArtifactsStore.getState().loadAll;
	const load = spyOn(useArtifactsStore.getState(), "loadAll").mockResolvedValue();
	useArtifactsStore.getState().noteArtifactResult("root", "turn", details);
	useArtifactsStore.setState({ view: "catalog" });
	useArtifactsStore.getState().setVisible("root");
	useArtifactsStore.getState().noteArtifactResult("root", "turn", details);
	expect(load).toHaveBeenCalledTimes(1);
	expect(useArtifactsStore.getState().view).toBe("catalog");
	useArtifactsStore.setState({
		catalogSelection: {
			sessionId: "root",
			cwd: "/project",
			artifact: { id: "old", title: "Old", type: "html", versions: [] },
		},
		catalogLoading: true,
	});
	useArtifactsStore.getState().noteArtifactResult("root", "turn", details);
	expect(load).toHaveBeenCalledTimes(1);
	load.mockRestore();
	useArtifactsStore.setState({ loadAll: originalLoad });
});

test("failed listing after owner selection retries catalog instead of previous owner", async () => {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	useStore.setState({ client, subscribedSessionId: "root" });
	const select = spyOn(useStore.getState(), "selectSession").mockResolvedValue();
	const ensure = spyOn(useStore.getState(), "ensureSessionLive").mockResolvedValue();
	const send = spyOn(client, "send").mockRejectedValue(new Error("Listing failed"));
	await useArtifactsStore.getState().selectCatalog({
		sessionId: "root",
		cwd: "/project",
		artifact: { id: "old", title: "Old", type: "html", versions: [] },
	});
	await Promise.resolve();
	await Promise.resolve();
	expect(useArtifactsStore.getState().catalogSelection).toBeNull();
	useStore.setState({ selectedSessionId: "empty" });
	useArtifactsStore.setState({ view: "catalog" });
	await useArtifactsStore.getState().loadAll();
	useArtifactsStore.getState().retryCatalog();
	expect(select).toHaveBeenCalledTimes(1);
	expect(
		send.mock.calls.filter(([command]) => command.command === "listAllArtifacts"),
	).toHaveLength(2);
	await Promise.resolve();
	send.mockRestore();
	ensure.mockRestore();
	select.mockRestore();
});

test("sessionless visible catalog refreshes followed-session results but closed catalog does not", () => {
	const originalLoad = useArtifactsStore.getState().loadAll;
	const load = spyOn(useArtifactsStore.getState(), "loadAll").mockResolvedValue();
	useStore.setState({ selectedSessionId: null });
	useArtifactsStore.getState().noteArtifactResult("followed", "turn", details);
	useArtifactsStore.setState({ view: "catalog" });
	useArtifactsStore.getState().setVisible(null, true);
	useArtifactsStore.getState().noteArtifactResult("followed", "turn", { ...details, version: 2 });
	expect(load).toHaveBeenCalledTimes(1);
	expect(useArtifactsStore.getState().view).toBe("catalog");
	useArtifactsStore.getState().setVisible(null, false);
	useArtifactsStore.getState().noteArtifactResult("followed", "turn", { ...details, version: 3 });
	expect(load).toHaveBeenCalledTimes(1);
	expect(useArtifactsStore.getState().openToken).toBe(0);
	load.mockRestore();
	useArtifactsStore.setState({ loadAll: originalLoad });
	useArtifactsStore.getState().setVisible(null, true);
	useArtifactsStore.getState().forgetConnection();
	expect(useArtifactsStore.getState().paneVisible).toBe(false);
});

function connectedClient() {
	const client = new MicaClient(
		{
			onSessionEvent: () => {},
			onGlobalEvent: () => {},
			onTerminalEvent: () => {},
			onStatusChange: () => {},
			onConnectionFailure: () => {},
		},
		{ url: "ws://localhost/ws", credential: "test" },
	);
	useStore.setState({ client });
	return client;
}
const gone = new CommandError({
	code: "artifact_not_found",
	message: "Artifact mockup is unavailable",
	retryable: false,
});
const manifest = (id: string) => ({
	id,
	title: id,
	type: "html" as const,
	versions: [{ version: 1, createdAt: 1, variations: [{ name: "A" }] }],
});
const shown = (id: string) => ({
	...EMPTY_ARTIFACTS,
	artifacts: [manifest(id)],
	selected: { artifactId: id, variationIndex: 0 },
	document: {
		manifest: manifest(id),
		version: 1,
		variations: [{ name: "A", source: "a", document: "a" }],
	},
});

test("a removed artifact leaves the catalog and the open preview, and only that one", () => {
	const entry = (sessionId: string, id: string) => ({
		sessionId,
		cwd: "/",
		artifact: manifest(id),
	});
	useArtifactsStore.setState({
		catalog: [entry("root", "mockup"), entry("root", "kept"), entry("other", "mockup")],
		bySession: { root: shown("mockup"), other: shown("mockup"), third: shown("kept") },
	});
	const { removeArtifact, setVisible } = useArtifactsStore.getState();
	setVisible("root");
	removeArtifact("root", "mockup");
	const state = useArtifactsStore.getState();
	expect(state.view).toBe("catalog");
	expect(state.catalog).toEqual([entry("root", "kept"), entry("other", "mockup")]);
	expect(state.bySession.root).toEqual(EMPTY_ARTIFACTS);
	expect(state.bySession.other).toEqual(shown("mockup"));
	expect([...state.missing]).toEqual(["root:mockup"]);
	useArtifactsStore.setState({ view: "preview" });
	removeArtifact("other", "kept");
	expect(useArtifactsStore.getState().view).toBe("preview");
});

test("a preview whose artifact was deleted while offline goes back to the grid", async () => {
	const send = spyOn(connectedClient(), "send").mockRejectedValue(gone);
	useArtifactsStore.setState({ bySession: { root: shown("mockup") } });
	const { setVisible, select } = useArtifactsStore.getState();
	setVisible("root");
	await select("root", "mockup");
	expect(useArtifactsStore.getState().view).toBe("catalog");
	expect(useArtifactsStore.getState().bySession.root?.error).toBeNull();
	send.mockRestore();
});

test("an old link or card of a deleted artifact is marked missing without an error", async () => {
	const send = spyOn(connectedClient(), "send").mockRejectedValue(gone);
	const { setVisible, select } = useArtifactsStore.getState();
	setVisible("root");
	await select("root", "mockup", 1);
	const state = useArtifactsStore.getState();
	expect(state.view).toBe("preview");
	expect(state.bySession.root).toMatchObject({ error: null, loading: false, document: null });
	expect(await loadThumbnail("root", "card", 1)).toBeNull();
	expect([...useArtifactsStore.getState().missing]).toEqual(["root:mockup", "root:card"]);
	send.mockRejectedValue(new Error("offline"));
	expect(await loadThumbnail("root", "unreachable", 1)).toBeNull();
	expect(useArtifactsStore.getState().missing.has("root:unreachable")).toBe(false);
	send.mockRestore();
});

test("a list read before a removal cannot bring the artifact back", async () => {
	const answers: ((value: unknown) => void)[] = [];
	const send = spyOn(connectedClient(), "send").mockImplementation(
		() => new Promise((resolve) => answers.push(resolve)) as never,
	);
	const first = useArtifactsStore.getState().loadAll();
	useArtifactsStore.getState().removeArtifact("root", "mockup");
	answers[1]?.({ artifacts: [] });
	answers[0]?.({ artifacts: [{ sessionId: "root", cwd: "/", artifact: manifest("mockup") }] });
	await first;
	await Bun.sleep(0);
	expect(answers).toHaveLength(2);
	expect(useArtifactsStore.getState().catalog).toEqual([]);
	send.mockRestore();
});

test("a failed delete reports the error and changes nothing", async () => {
	const send = spyOn(connectedClient(), "send").mockRejectedValue(new Error("disk full"));
	const catalog = [{ sessionId: "root", cwd: "/", artifact: manifest("mockup") }];
	useArtifactsStore.setState({ catalog });
	await expect(deleteArtifact("root", "mockup")).rejects.toThrow("disk full");
	expect(useArtifactsStore.getState().catalog).toEqual(catalog);
	send.mockRestore();
});
