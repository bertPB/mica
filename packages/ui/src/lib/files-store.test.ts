import { describe, expect, test } from "bun:test";
import { useStore } from "../store.ts";
import { CommandError } from "./client.ts";
import {
	addAdhocRoot,
	collapseIn,
	expandIn,
	hasSavedPlanFile,
	MAX_ADHOC_ROOTS,
	MAX_EXPANDED,
	MAX_PATH_LENGTH,
	MAX_ROOTS,
	type RootState,
	selectIn,
	useFilesStore,
} from "./files-store.ts";

describe("saved plan file detection", () => {
	test("finds the saved execution plan among artifact entries", () => {
		expect(
			hasSavedPlanFile([
				{ name: "PLAN.md", path: "/artifacts/PLAN.md", kind: "file", size: 1, modifiedAt: 1 },
			]),
		).toBe(true);
	});

	test("ignores directories and other files", () => {
		expect(
			hasSavedPlanFile([
				{ name: "PLAN.md", path: "/artifacts/PLAN.md", kind: "directory", size: 0, modifiedAt: 1 },
				{ name: "notes.md", path: "/artifacts/notes.md", kind: "file", size: 1, modifiedAt: 1 },
			]),
		).toBe(false);
	});
});

const empty = (): Record<string, RootState> => ({});

describe("unfolding a folder", () => {
	test("an unfolded folder is remembered", () => {
		const next = expandIn(empty(), "/w/repo", "/w/repo/src", 1);
		expect(next["/w/repo"]?.expandedPaths).toEqual(["/w/repo/src"]);
	});

	test("unfolding the same folder twice remembers it once", () => {
		let state = expandIn(empty(), "/w/repo", "/w/repo/src", 1);
		state = expandIn(state, "/w/repo", "/w/repo/src", 2);
		expect(state["/w/repo"]?.expandedPaths).toEqual(["/w/repo/src"]);
	});

	test("folding removes it", () => {
		const state = expandIn(empty(), "/w/repo", "/w/repo/src", 1);
		expect(collapseIn(state, "/w/repo", "/w/repo/src")["/w/repo"]?.expandedPaths).toEqual([]);
	});

	test("folding a folder nobody unfolded changes nothing", () => {
		expect(collapseIn(empty(), "/w/repo", "/w/repo/src")).toEqual({});
	});

	/*
	 * Capped because this is written to disk. Unbounded growth in localStorage is a
	 * real problem, and the oldest entry is the one nobody will miss.
	 */
	test("unfolding past the cap drops the oldest", () => {
		let state = empty();
		for (let index = 0; index < MAX_EXPANDED + 10; index += 1) {
			state = expandIn(state, "/w/repo", `/w/repo/dir-${index}`, index);
		}
		const held = state["/w/repo"]?.expandedPaths ?? [];
		expect(held).toHaveLength(MAX_EXPANDED);
		expect(held).not.toContain("/w/repo/dir-0");
		expect(held).toContain(`/w/repo/dir-${MAX_EXPANDED + 9}`);
	});

	test("an absurd path is refused rather than stored", () => {
		const long = `/w/repo/${"x".repeat(MAX_PATH_LENGTH)}`;
		expect(expandIn(empty(), "/w/repo", long, 1)["/w/repo"]).toBeUndefined();
	});
});

describe("choosing a file", () => {
	test("the chosen file is remembered per root", () => {
		let state = selectIn(empty(), "/w/repo", "/w/repo/a.ts", 1);
		state = selectIn(state, "/w/other", "/w/other/b.ts", 2);
		expect(state["/w/repo"]?.selectedPath).toBe("/w/repo/a.ts");
		expect(state["/w/other"]?.selectedPath).toBe("/w/other/b.ts");
	});

	test("choosing nothing clears it", () => {
		const state = selectIn(selectIn(empty(), "/w/repo", "/w/repo/a.ts", 1), "/w/repo", null, 2);
		expect(state["/w/repo"]?.selectedPath).toBeNull();
	});

	test("choosing does not disturb what was unfolded", () => {
		const state = selectIn(
			expandIn(empty(), "/w/repo", "/w/repo/src", 1),
			"/w/repo",
			"/w/repo/a.ts",
			2,
		);
		expect(state["/w/repo"]?.expandedPaths).toEqual(["/w/repo/src"]);
	});
});

describe("holding many roots", () => {
	test("the least recently touched root is dropped past the cap", () => {
		let state = empty();
		for (let index = 0; index < MAX_ROOTS + 3; index += 1) {
			state = selectIn(state, `/w/repo-${index}`, `/w/repo-${index}/a.ts`, index);
		}
		expect(Object.keys(state)).toHaveLength(MAX_ROOTS);
		expect(state["/w/repo-0"]).toBeUndefined();
		expect(state[`/w/repo-${MAX_ROOTS + 2}`]).toBeDefined();
	});

	test("touching a root keeps it alive", () => {
		let state = selectIn(empty(), "/w/old", "/w/old/a.ts", 0);
		for (let index = 1; index <= MAX_ROOTS; index += 1) {
			state = selectIn(state, `/w/repo-${index}`, `/w/repo-${index}/a.ts`, index);
		}
		// Touched most recently of all, so it survives even though it was first.
		state = selectIn(state, "/w/old", "/w/old/b.ts", 999);
		expect(state["/w/old"]).toBeDefined();
	});
});

describe("ad-hoc roots", () => {
	const serverRoot = (path: string) => ({ label: path, path });
	const adhocRoot = (path: string) => ({ label: path, path, adhoc: true as const });

	test("does not duplicate an existing row", () => {
		const roots = [serverRoot("/tmp")];
		expect(addAdhocRoot(roots, "/tmp/plan.md", null, null)).toBe(roots);
	});

	test("drops nested ad-hoc rows but keeps server rows", () => {
		const roots = [serverRoot("/tmp/a"), adhocRoot("/tmp/a/deep")];
		const next = addAdhocRoot(roots, "/tmp/file.txt", null, null);

		expect(next).toEqual([serverRoot("/tmp/a"), adhocRoot("/tmp")]);
	});

	test("caps ad-hoc rows at eight", () => {
		const roots = Array.from({ length: MAX_ADHOC_ROOTS }, (_, index) =>
			adhocRoot(`/tmp/root-${index}`),
		);
		const next = addAdhocRoot(roots, "/tmp/new/file.txt", null, null);

		expect(next.filter((root) => root.adhoc)).toHaveLength(MAX_ADHOC_ROOTS);
		expect(next.some((root) => root.path === "/tmp/root-0")).toBe(false);
		expect(next.some((root) => root.path === "/tmp/new")).toBe(true);
	});

	test("does not drop the active ad-hoc row", () => {
		const roots = Array.from({ length: MAX_ADHOC_ROOTS }, (_, index) =>
			adhocRoot(`/tmp/root-${index}`),
		);
		const next = addAdhocRoot(roots, "/tmp/new/file.txt", null, "/tmp/root-0");

		expect(next.some((root) => root.path === "/tmp/root-0")).toBe(true);
		expect(next.some((root) => root.path === "/tmp/root-1")).toBe(false);
	});
});

/**
 * The actions, against a fake client.
 *
 * The plan tested the three pure reducers and left these seven untested — and every
 * defect a review found afterwards lived in here rather than in the reducers. Each one
 * is reachable with a handful of lines, which is the argument for having written them
 * the first time.
 */
describe("the store's actions", () => {
	type Sent = { command: string; sessionId: string; path?: string };

	/** Stands in for the app store's client and selected session. */
	function connect(options: {
		sessionId?: string;
		roots?: { label: string; path: string }[];
		artifactsRoot?: string;
		entries?: Record<
			string,
			{ name: string; path: string; kind: string; size: number; modifiedAt: number }[]
		>;
		content?: Record<string, unknown>;
		stats?: Record<string, unknown>;
		fail?: (command: string, path?: string) => string | Error | undefined;
	}) {
		const sent: Sent[] = [];
		/*
		 * Every response is a fresh object, because a real one arrives as parsed JSON
		 * off a socket. Returning the same array twice made an identity assertion pass
		 * that a real client would have failed — the fake has to be wrong in the same
		 * ways the wire is, or it tests itself.
		 */
		const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

		const client = {
			send: async (payload: Sent) => {
				sent.push(payload);
				const failure = options.fail?.(payload.command, payload.path);
				if (failure) throw typeof failure === "string" ? new Error(failure) : failure;

				if (payload.command === "listFiles" && payload.path === undefined) {
					return fresh({
						roots: options.roots ?? [],
						artifactsRoot: options.artifactsRoot ?? "/s/x/local",
					});
				}
				if (payload.command === "listFiles") {
					return fresh({ listing: { entries: options.entries?.[payload.path ?? ""] ?? [] } });
				}
				if (payload.command === "readFile") {
					return fresh(
						options.content?.[payload.path ?? ""] ?? {
							kind: "text",
							path: payload.path,
							content: "",
							size: 0,
							modifiedAt: 1,
						},
					);
				}
				return fresh(
					options.stats?.[payload.path ?? ""] ?? { path: payload.path, size: 0, modifiedAt: 1 },
				);
			},
		};
		useStore.setState({ client: client as never, selectedSessionId: options.sessionId ?? "s1" });
		return { sent };
	}

	function reset() {
		useFilesStore.setState({
			panelOpen: false,
			byRoot: {},
			roots: [],
			artifactsRoot: null,
			children: {},
			content: {},
			stats: {},
			updatedAt: {},
			errors: {},
			activeRoot: null,
			loadedFor: null,
			rootsError: null,
		});
	}

	const REPO = { label: "repo", path: "/w/repo" };
	const file = (name: string) => ({
		name,
		path: `/w/repo/${name}`,
		kind: "file" as const,
		size: 1,
		modifiedAt: 1,
	});

	test("probes an artifacts root that the server did not list yet", async () => {
		reset();
		const { sent } = connect({
			roots: [REPO],
			entries: {
				"/w/repo": [file("a.ts")],
				"/s/x/local": [
					{ name: "PLAN.md", path: "/s/x/local/PLAN.md", kind: "file", size: 1, modifiedAt: 1 },
				],
			},
		});

		await useFilesStore.getState().loadRoots();

		expect(sent).toContainEqual({ command: "listFiles", sessionId: "s1", path: "/s/x/local" });
		expect(useFilesStore.getState().roots).toContainEqual({
			label: "artifacts",
			path: "/s/x/local",
		});
		expect(useFilesStore.getState().children["/s/x/local"]).toEqual([
			{ name: "PLAN.md", path: "/s/x/local/PLAN.md", kind: "file", size: 1, modifiedAt: 1 },
		]);
	});
	test("the roots are loaded and their top level listed", async () => {
		reset();
		connect({ roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		expect(useFilesStore.getState().roots).toEqual([REPO]);
		expect(useFilesStore.getState().children["/w/repo"]?.[0]?.name).toBe("a.ts");
	});

	/*
	 * The one that turned a security refusal into ordinary UI noise: without it the
	 * viewer kept rendering the previous session's file, and the poll then asked the new
	 * session about a path it cannot reach, every two seconds.
	 */
	test("switching sessions drops what belonged to the old one", async () => {
		reset();
		connect({ sessionId: "s1", roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");
		expect(useFilesStore.getState().activeRoot).toBe("/w/repo");

		connect({ sessionId: "s2", roots: [{ label: "repo", path: "/w/other" }] });
		await useFilesStore.getState().loadRoots();

		expect(useFilesStore.getState().activeRoot).toBeNull();
		expect(useFilesStore.getState().content).toEqual({});
		expect(useFilesStore.getState().stats).toEqual({});
	});

	test("reopening the same session keeps what was cached", async () => {
		reset();
		connect({ sessionId: "s1", roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");
		await useFilesStore.getState().loadRoots();
		expect(useFilesStore.getState().activeRoot).toBe("/w/repo");
	});
	test("a click before roots load still says it is finding files", async () => {
		reset();
		connect({ roots: [REPO] });

		await useFilesStore.getState().openFile("/w/repo/a.ts");

		expect(useFilesStore.getState().rootsError).toBe(
			"Still finding this session's files — try again in a moment.",
		);
	});

	test("a path outside the roots opens in an ad-hoc root", async () => {
		reset();
		connect({ roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");

		await useFilesStore.getState().openFile("/etc/hosts");

		expect(useFilesStore.getState().roots).toContainEqual({
			label: "/etc",
			path: "/etc",
			adhoc: true,
		});
		expect(useFilesStore.getState().activeRoot).toBe("/etc");
		expect(useFilesStore.getState().rootsError).toBeNull();
	});
	test("a local reference uses artifactsRoot without an artifacts row", async () => {
		reset();
		connect({ roots: [REPO] });
		await useFilesStore.getState().loadRoots();

		await useFilesStore.getState().openFile("local://plan.md");

		expect(useFilesStore.getState().roots).toContainEqual({
			label: "artifacts",
			path: "/s/x/local",
			adhoc: true,
		});
		expect(useFilesStore.getState().activeRoot).toBe("/s/x/local");
		expect(useFilesStore.getState().content["/s/x/local/plan.md"]).toBeDefined();
	});

	test("a second file in one outside folder keeps one row", async () => {
		reset();
		connect({ roots: [REPO] });
		await useFilesStore.getState().loadRoots();

		await useFilesStore.getState().openFile("/tmp/a.txt");
		await useFilesStore.getState().openFile("/tmp/b.txt");

		expect(useFilesStore.getState().roots.filter((root) => root.path === "/tmp")).toHaveLength(1);
		expect(useFilesStore.getState().activeRoot).toBe("/tmp");
		expect(useFilesStore.getState().byRoot["/tmp"]?.selectedPath).toBe("/tmp/b.txt");
	});

	test("a failure to read the roots is recorded where it can be seen", async () => {
		reset();
		connect({ fail: (command) => (command === "listFiles" ? "socket closed" : undefined) });
		await useFilesStore.getState().loadRoots();
		// Not in `errors`, which is keyed by path and would never be rendered for this.
		expect(useFilesStore.getState().rootsError).toBe("socket closed");
	});

	test("a folder that will not list errors against itself, not the tree", async () => {
		reset();
		connect({
			roots: [REPO],
			entries: { "/w/repo": [file("a.ts")] },
			fail: (command, path) =>
				command === "listFiles" && path === "/w/repo/deep" ? "permission denied" : undefined,
		});
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().toggleDirectory("/w/repo", "/w/repo/deep");

		expect(useFilesStore.getState().errors["/w/repo/deep"]).toBe("permission denied");
		// The root's own listing is untouched.
		expect(useFilesStore.getState().children["/w/repo"]).toHaveLength(1);
	});

	/*
	 * `byRoot` is persisted and every session contributes its own artifacts key, so
	 * iterating all of it meant re-listing directories from every session ever opened —
	 * each a command the server refuses, every eight seconds, swallowed.
	 */
	test("the refresh asks only about this session's roots", async () => {
		reset();
		useFilesStore.setState({
			byRoot: {
				"/w/repo": { selectedPath: null, expandedPaths: ["/w/repo/src"], touchedAt: 1 },
				"/w/long-gone": { selectedPath: null, expandedPaths: ["/w/long-gone/src"], touchedAt: 1 },
			},
			roots: [REPO],
		});
		const { sent } = connect({ roots: [REPO] });

		await useFilesStore.getState().refreshExpanded();

		const asked = sent
			.filter((payload) => payload.command === "listFiles")
			.map((payload) => payload.path);
		expect(asked).toContain("/w/repo");
		expect(asked).toContain("/w/repo/src");
		expect(asked.some((path) => path?.includes("long-gone"))).toBe(false);
	});

	test("a refresh that finds nothing new leaves the listing alone", async () => {
		reset();
		connect({ roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		const before = useFilesStore.getState().children["/w/repo"];

		await useFilesStore.getState().refreshExpanded();

		// The same reference, or the whole tree re-renders on an eight-second heartbeat.
		expect(useFilesStore.getState().children["/w/repo"]).toBe(before);
	});

	test("a refresh that finds a new file replaces the listing", async () => {
		reset();
		connect({ roots: [REPO], entries: { "/w/repo": [file("a.ts")] } });
		await useFilesStore.getState().loadRoots();
		const before = useFilesStore.getState().children["/w/repo"];

		connect({ roots: [REPO], entries: { "/w/repo": [file("a.ts"), file("b.ts")] } });
		await useFilesStore.getState().refreshExpanded();

		expect(useFilesStore.getState().children["/w/repo"]).not.toBe(before);
		expect(useFilesStore.getState().children["/w/repo"]).toHaveLength(2);
	});

	for (const missing of [true, false]) {
		test(`${missing ? "missing" : "transient"} file failures ${missing ? "stop" : "keep"} freshness requests`, async () => {
			reset();
			let failing = true;
			const { sent } = connect({
				roots: [REPO],
				entries: { "/w/repo": [file("a.ts")] },
				fail: (command) =>
					command === "statFile" && failing
						? missing
							? new CommandError({
									code: "session_not_found",
									message: "no file at /w/repo/a.ts",
									retryable: false,
								})
							: new Error("socket closed")
						: undefined,
			});
			await useFilesStore.getState().loadRoots();
			await useFilesStore.getState().openFile("/w/repo/a.ts");
			await useFilesStore.getState().checkOpenFile();
			await useFilesStore.getState().checkOpenFile();
			expect(sent.filter((request) => request.command === "statFile")).toHaveLength(
				missing ? 1 : 2,
			);
			if (missing) {
				expect(useFilesStore.getState().errors["/w/repo/a.ts"]).toBe("This file was deleted.");
				failing = false;
				await useFilesStore.getState().refreshExpanded();
				await useFilesStore.getState().checkOpenFile();
				expect(sent.filter((request) => request.command === "statFile")).toHaveLength(2);
			}
		});

		for (const path of ["/w/repo", "/w/repo/deep"]) {
			test(`${missing ? "missing" : "transient"} directory ${path} ${missing ? "stops" : "keeps"} refreshing`, async () => {
				reset();
				const { sent } = connect({
					fail: (command, requested) =>
						command === "listFiles" && requested === path
							? missing
								? new CommandError({
										code: "session_not_found",
										message: `no file at ${path}`,
										retryable: false,
									})
								: new Error("socket closed")
							: undefined,
				});
				useFilesStore.setState({
					roots: [REPO],
					byRoot: { [REPO.path]: { selectedPath: null, expandedPaths: [path], touchedAt: 1 } },
				});
				await useFilesStore.getState().refreshExpanded();
				await useFilesStore.getState().refreshExpanded();
				expect(sent.filter((request) => request.path === path)).toHaveLength(missing ? 1 : 2);
				if (missing)
					expect(useFilesStore.getState().byRoot[REPO.path]?.expandedPaths).not.toContain(path);
			});
		}
	}
	test("a file that was missing when opened is read once it is back", async () => {
		reset();
		let gone = true;
		connect({
			roots: [REPO],
			entries: { "/w/repo": [file("a.ts")] },
			fail: (command) =>
				gone && command === "readFile"
					? new CommandError({
							code: "session_not_found",
							message: "no file at /w/repo/a.ts",
							retryable: false,
						})
					: undefined,
		});
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");
		expect(useFilesStore.getState().errors["/w/repo/a.ts"]).toBe("This file was deleted.");
		gone = false;
		await useFilesStore.getState().refreshExpanded();
		await useFilesStore.getState().checkOpenFile();
		expect(useFilesStore.getState().content["/w/repo/a.ts"]).toBeDefined();
		expect(useFilesStore.getState().errors["/w/repo/a.ts"]).toBeUndefined();
	});

	test("an unchanged file is not reported as updated", async () => {
		reset();
		connect({
			roots: [REPO],
			entries: { "/w/repo": [file("a.ts")] },
			content: {
				"/w/repo/a.ts": {
					kind: "text",
					path: "/w/repo/a.ts",
					content: "x",
					size: 1,
					modifiedAt: 5,
				},
			},
			stats: { "/w/repo/a.ts": { path: "/w/repo/a.ts", size: 1, modifiedAt: 5 } },
		});
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");

		await useFilesStore.getState().checkOpenFile();

		expect(useFilesStore.getState().updatedAt["/w/repo/a.ts"]).toBeUndefined();
	});

	test("a file whose size changed is reloaded and marked", async () => {
		reset();
		connect({
			roots: [REPO],
			entries: { "/w/repo": [file("a.ts")] },
			content: {
				"/w/repo/a.ts": {
					kind: "text",
					path: "/w/repo/a.ts",
					content: "x",
					size: 1,
					modifiedAt: 5,
				},
			},
			stats: { "/w/repo/a.ts": { path: "/w/repo/a.ts", size: 1, modifiedAt: 5 } },
		});
		await useFilesStore.getState().loadRoots();
		await useFilesStore.getState().openFile("/w/repo/a.ts");

		// Same mtime, different length — an ordinary rewrite on a coarse clock.
		connect({
			roots: [REPO],
			content: {
				"/w/repo/a.ts": {
					kind: "text",
					path: "/w/repo/a.ts",
					content: "xy",
					size: 2,
					modifiedAt: 5,
				},
			},
			stats: { "/w/repo/a.ts": { path: "/w/repo/a.ts", size: 2, modifiedAt: 5 } },
		});
		await useFilesStore.getState().checkOpenFile();

		expect(useFilesStore.getState().updatedAt["/w/repo/a.ts"]).toBeGreaterThan(0);
	});

	test("an artifact is offered to the composer by its local:// name", () => {
		reset();
		useFilesStore.setState({
			roots: [REPO],
			artifactsRoot: "/s/x/local",
		});
		useFilesStore.getState().sendToComposer("/s/x/local/plan.md");
		expect(useFilesStore.getState().pendingReference).toBe("local://plan.md");
	});

	test("a repo file is offered by its absolute path", () => {
		reset();
		useFilesStore.setState({ roots: [REPO], artifactsRoot: "/s/x/local" });
		useFilesStore.getState().sendToComposer("/w/repo/src/a.ts");
		expect(useFilesStore.getState().pendingReference).toBe("/w/repo/src/a.ts");
	});

	test("a reference is handed over once", () => {
		reset();
		useFilesStore.setState({ roots: [REPO] });
		useFilesStore.getState().sendToComposer("/w/repo/a.ts");
		expect(useFilesStore.getState().consumePendingReference()).toBe("/w/repo/a.ts");
		expect(useFilesStore.getState().consumePendingReference()).toBeNull();
	});
});

describe("connection revisions", () => {
	test("a file listing from an old connection cannot repopulate cleared state", async () => {
		let resolveListing!: (value: {
			roots: { label: string; path: string }[];
			artifactsRoot: string;
		}) => void;
		const oldClient = {
			send: async <T>(): Promise<T> =>
				new Promise<T>((resolve) => {
					resolveListing = resolve as typeof resolveListing;
				}),
		};
		useStore.setState({
			client: oldClient as never,
			selectedSessionId: "old",
			connectionRevision: 1,
		});
		useFilesStore.setState({
			roots: [{ label: "old", path: "/old" }],
			artifactsRoot: "/old/local",
		});
		const pending = useFilesStore.getState().loadRoots();
		useStore.setState({
			client: { send: async <T>(): Promise<T> => ({}) as T } as never,
			selectedSessionId: "new",
			connectionRevision: 2,
		});
		useFilesStore.getState().forgetConnection(2);
		resolveListing({ roots: [{ label: "old", path: "/old" }], artifactsRoot: "/old/local" });
		await pending;
		expect(useFilesStore.getState().roots).toEqual([]);
		expect(useFilesStore.getState().artifactsRoot).toBeNull();
	});
	test("an artifacts probe from an old session cannot repopulate the new session", async () => {
		let resolveOldProbe!: (value: { listing: { entries: [] } }) => void;
		let oldProbeStarted!: () => void;
		const oldProbeReady = new Promise<void>((resolve) => {
			oldProbeStarted = resolve;
		});
		const oldClient = {
			send: async <T>(request: { command: string; path?: string }): Promise<T> => {
				if (request.path === undefined) {
					return { roots: [], artifactsRoot: "/old/local" } as T;
				}
				oldProbeStarted();
				return new Promise<T>((resolve) => {
					resolveOldProbe = resolve as typeof resolveOldProbe;
				});
			},
		};
		const newClient = {
			send: async <T>(request: { command: string; path?: string }): Promise<T> => {
				if (request.path === undefined) {
					return { roots: [], artifactsRoot: "/new/local" } as T;
				}
				return { listing: { entries: [] } } as T;
			},
		};
		useFilesStore.setState({
			roots: [],
			artifactsRoot: null,
			children: {},
			content: {},
			stats: {},
			updatedAt: {},
			errors: {},
			activeRoot: null,
			loadedFor: null,
			rootsError: null,
		});
		useStore.setState({
			client: oldClient as never,
			selectedSessionId: "old",
			connectionRevision: 1,
		});
		const oldLoad = useFilesStore.getState().loadRoots();
		await oldProbeReady;

		useStore.setState({
			client: newClient as never,
			selectedSessionId: "new",
			connectionRevision: 2,
		});
		await useFilesStore.getState().loadRoots();
		resolveOldProbe({ listing: { entries: [] } });
		await oldLoad;

		expect(useFilesStore.getState().roots).toEqual([]);
		expect(useFilesStore.getState().artifactsRoot).toBe("/new/local");
		expect(useFilesStore.getState().children).toEqual({});
	});
	test("an older same-session load cannot overwrite a newer artifact probe", async () => {
		type Entry = {
			name: string;
			path: string;
			kind: "file";
			size: number;
			modifiedAt: number;
		};
		const newerEntry: Entry = {
			name: "PLAN.md",
			path: "/same/local/PLAN.md",
			kind: "file",
			size: 1,
			modifiedAt: 2,
		};
		const olderEntry: Entry = {
			name: "old.md",
			path: "/same/local/old.md",
			kind: "file",
			size: 1,
			modifiedAt: 1,
		};
		let resolveFirstRoots!: (value: {
			roots: { label: string; path: string }[];
			artifactsRoot: string;
		}) => void;
		let resolveFirstProbe!: (value: { listing: { entries: Entry[] } }) => void;
		let resolveSecondProbe!: (value: { listing: { entries: Entry[] } }) => void;
		let firstProbeStarted!: () => void;
		let secondProbeStarted!: () => void;
		const firstProbeReady = new Promise<void>((resolve) => {
			firstProbeStarted = resolve;
		});
		const secondProbeReady = new Promise<void>((resolve) => {
			secondProbeStarted = resolve;
		});
		let rootRequests = 0;
		let probeRequests = 0;
		const client = {
			send: async <T>(request: { command: string; path?: string }): Promise<T> => {
				if (request.path === undefined) {
					rootRequests += 1;
					if (rootRequests === 1) {
						return new Promise<T>((resolve) => {
							resolveFirstRoots = resolve as typeof resolveFirstRoots;
						});
					}
					return { roots: [], artifactsRoot: "/same/local" } as T;
				}
				probeRequests += 1;
				if (probeRequests === 1) {
					firstProbeStarted();
					return new Promise<T>((resolve) => {
						resolveFirstProbe = resolve as typeof resolveFirstProbe;
					});
				}
				secondProbeStarted();
				return new Promise<T>((resolve) => {
					resolveSecondProbe = resolve as typeof resolveSecondProbe;
				});
			},
		};
		useFilesStore.setState({
			roots: [],
			artifactsRoot: null,
			children: {},
			content: {},
			stats: {},
			updatedAt: {},
			errors: {},
			activeRoot: null,
			loadedFor: null,
			rootsError: null,
		});
		useStore.setState({
			client: client as never,
			selectedSessionId: "same",
			connectionRevision: 1,
		});

		const older = useFilesStore.getState().loadRoots();
		resolveFirstRoots({ roots: [], artifactsRoot: "/same/local" });
		await firstProbeReady;
		const newer = useFilesStore.getState().loadRoots();
		await secondProbeReady;

		resolveSecondProbe({ listing: { entries: [newerEntry] } });
		await newer;
		resolveFirstProbe({ listing: { entries: [olderEntry] } });
		await older;

		expect(useFilesStore.getState().children["/same/local"]).toEqual([newerEntry]);
	});
	test("an older same-session root listing cannot overwrite a newer one", async () => {
		type Entry = {
			name: string;
			path: string;
			kind: "file";
			size: number;
			modifiedAt: number;
		};
		const newerEntry: Entry = {
			name: "PLAN.md",
			path: "/same/local/PLAN.md",
			kind: "file",
			size: 1,
			modifiedAt: 2,
		};
		const olderEntry: Entry = {
			name: "old.md",
			path: "/same/local/old.md",
			kind: "file",
			size: 1,
			modifiedAt: 1,
		};
		let resolveFirstRoots!: (value: {
			roots: { label: string; path: string }[];
			artifactsRoot: string;
		}) => void;
		let resolveFirstDirectory!: (value: { listing: { entries: Entry[] } }) => void;
		let resolveSecondDirectory!: (value: { listing: { entries: Entry[] } }) => void;
		let firstDirectoryStarted!: () => void;
		let secondDirectoryStarted!: () => void;
		const firstDirectoryReady = new Promise<void>((resolve) => {
			firstDirectoryStarted = resolve;
		});
		const secondDirectoryReady = new Promise<void>((resolve) => {
			secondDirectoryStarted = resolve;
		});
		let rootRequests = 0;
		let directoryRequests = 0;
		const client = {
			send: async <T>(request: { command: string; path?: string }): Promise<T> => {
				if (request.path === undefined) {
					rootRequests += 1;
					if (rootRequests === 1) {
						return new Promise<T>((resolve) => {
							resolveFirstRoots = resolve as typeof resolveFirstRoots;
						});
					}
					return {
						roots: [{ label: "artifacts", path: "/same/local" }],
						artifactsRoot: "/same/local",
					} as T;
				}
				directoryRequests += 1;
				if (directoryRequests === 1) {
					firstDirectoryStarted();
					return new Promise<T>((resolve) => {
						resolveFirstDirectory = resolve as typeof resolveFirstDirectory;
					});
				}
				secondDirectoryStarted();
				return new Promise<T>((resolve) => {
					resolveSecondDirectory = resolve as typeof resolveSecondDirectory;
				});
			},
		};
		useFilesStore.setState({
			roots: [],
			artifactsRoot: null,
			children: {},
			content: {},
			stats: {},
			updatedAt: {},
			errors: {},
			activeRoot: null,
			loadedFor: null,
			rootsError: null,
		});
		useStore.setState({
			client: client as never,
			selectedSessionId: "same",
			connectionRevision: 1,
		});

		const older = useFilesStore.getState().loadRoots();
		resolveFirstRoots({
			roots: [{ label: "artifacts", path: "/same/local" }],
			artifactsRoot: "/same/local",
		});
		await firstDirectoryReady;
		const newer = useFilesStore.getState().loadRoots();
		await secondDirectoryReady;

		resolveSecondDirectory({ listing: { entries: [newerEntry] } });
		await newer;
		resolveFirstDirectory({ listing: { entries: [olderEntry] } });
		await older;

		expect(useFilesStore.getState().children["/same/local"]).toEqual([newerEntry]);
	});

	test("an empty artifacts probe clears cached file state", async () => {
		const client = {
			send: async <T>(request: { command: string; path?: string }): Promise<T> => {
				if (request.path === undefined) {
					return { roots: [], artifactsRoot: "/same/local" } as T;
				}
				return { listing: { entries: [] } } as T;
			},
		};
		useFilesStore.setState({
			roots: [
				{ label: "artifacts", path: "/same/local" },
				{ label: "nested", path: "/same/local/nested", adhoc: true },
			],
			artifactsRoot: "/same/local",
			children: {
				"/same/local": [
					{ name: "PLAN.md", path: "/same/local/PLAN.md", kind: "file", size: 1, modifiedAt: 1 },
				],
				"/same/local/nested": [
					{
						name: "old.md",
						path: "/same/local/nested/old.md",
						kind: "file",
						size: 1,
						modifiedAt: 1,
					},
				],
			},
			content: { "/same/local/PLAN.md": {} as never },
			stats: { "/same/local/PLAN.md": {} as never },
			updatedAt: { "/same/local/PLAN.md": 1 },
			errors: { "/same/local/PLAN.md": "old error" },
			activeRoot: "/same/local/nested",
			loadedFor: "same",
			rootsError: null,
		});
		useStore.setState({
			client: client as never,
			selectedSessionId: "same",
			connectionRevision: 1,
		});

		await useFilesStore.getState().loadRoots();

		expect(useFilesStore.getState().roots).toEqual([]);
		expect(useFilesStore.getState().artifactsRoot).toBe("/same/local");
		expect(useFilesStore.getState().children).toEqual({});
		expect(useFilesStore.getState().content).toEqual({});
		expect(useFilesStore.getState().stats).toEqual({});
		expect(useFilesStore.getState().updatedAt).toEqual({});
		expect(useFilesStore.getState().errors).toEqual({});
		expect(useFilesStore.getState().activeRoot).toBeNull();
	});
});
