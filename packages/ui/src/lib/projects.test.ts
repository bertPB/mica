import { expect, test } from "bun:test";
import type {
	ChatProject,
	CodeProject,
	GitHubDetails,
	PcHost,
	ProjectThread,
	SessionSummary,
} from "@mica/protocol";
import { byLastUse, folderPlaces, projectHome, projectOf, threadEntries } from "./projects.ts";

const thread = (id: string, over: Partial<ProjectThread> = {}): ProjectThread => ({
	id,
	title: id,
	repoRoot: "/repo",
	sessionId: `s-${id}`,
	state: "idle",
	createdAt: 1,
	...over,
});

const project = (threads: ProjectThread[]): CodeProject => ({
	id: "p",
	name: "Billing",
	instructions: "",
	repositories: ["/repo"],
	coordinatorSessionId: "coordinator",
	createdAt: 1,
	threads,
	artifacts: [],
});

const session = (id: string, pulls: number[]): SessionSummary => ({
	id,
	path: `/${id}.jsonl`,
	cwd: "/repo",
	createdAt: 1,
	modifiedAt: 1,
	messageCount: 1,
	sizeBytes: 1,
	githubLinks: pulls.map((number) => ({ owner: "o", repo: "r", kind: "pull", number })),
});

const pull = (number: number, state: GitHubDetails["state"]) =>
	[`https://github.com/o/r/pull/${number}`, { state } as GitHubDetails] as const;

test("orders chat projects by their newest conversation, or by when they were made", () => {
	const chat = (id: string, createdAt: number, sessionIds: string[]): ChatProject => ({
		id,
		name: id,
		instructions: "",
		experience: "chat",
		createdAt,
		sessionIds,
		artifacts: [],
	});
	const ordered = byLastUse(
		[chat("old", 1, ["gone"]), chat("empty", 5, []), chat("busy", 2, ["new"])],
		[{ ...session("new", []), modifiedAt: 9 }],
	);
	expect(ordered.map(({ id }) => id)).toEqual(["busy", "empty", "old"]);
});

test("finds the project of a coordinator and of a thread, and of nothing else", () => {
	const held = project([thread("a"), thread("queued", { sessionId: undefined })]);
	expect(projectOf([held], "coordinator")).toEqual({ project: held });
	expect(projectOf([held], "s-a")?.thread?.id).toBe("a");
	expect(projectOf([held], "elsewhere")).toBeUndefined();
	expect(projectOf([held], undefined)).toBeUndefined();
});

test("a Chat project is found by its chats and by its own id, and opens on its own page", () => {
	const held: ChatProject = {
		id: "p",
		experience: "chat",
		name: "Trip",
		instructions: "",
		createdAt: 1,
		artifacts: [],
		sessionIds: ["chat"],
	};
	expect(projectOf([held], "chat")).toEqual({ project: held });
	expect(projectOf([held], "p")).toEqual({ project: held });
	expect(projectOf([held], "elsewhere")).toBeUndefined();
	expect(projectHome(held)).toBe("p");
	expect(projectHome(project([]))).toBe("coordinator");
});

test("offers the folders not in a project yet, the server's and those of each PC that takes work", () => {
	const host = (deviceId: string, allowed: boolean): PcHost => ({
		deviceId,
		name: deviceId,
		account: "user",
		allowed,
		home: "C:\\Users\\user",
		roots: ["C:\\roots"],
	});
	const onPc = (deviceId: string, cwd: string) =>
		({ kind: "pc", deviceId, deviceName: deviceId, cwd }) as const;
	const sessions: SessionSummary[] = [
		{ ...session("old", []), repoRoot: "/old" },
		{ ...session("new", []), repoRoot: "/new", modifiedAt: 2 },
		{ ...session("added", []), repoRoot: "/added" },
		{ ...session("app", []), repoRoot: "/chats", target: onPc("desk", "C:\\app") },
		{ ...session("thread", []), target: onPc("desk", "C:\\app\\.worktrees\\fix") },
		{ ...session("notes", []), target: onPc("desk", "C:\\Notes") },
	];
	const offered = (typed: string) =>
		folderPlaces(
			sessions,
			[host("desk", true), host("off", false)],
			["/added", onPc("desk", "c:\\notes")],
			typed,
		).map(({ folders }) => folders);

	expect(offered("")).toEqual([
		["/new", "/old"],
		[onPc("desk", "C:\\app"), onPc("desk", "C:\\roots")],
	]);
	expect(offered("C:\\else")).toEqual([[], [onPc("desk", "C:\\else")]]);
	expect(offered("/ol")).toEqual([["/ol", "/old"], []]);
});

test("a thread at rest is ready for review only while one of its pull requests is open", () => {
	const entries = threadEntries(
		project([
			thread("merged"),
			thread("open", { createdAt: 2 }),
			thread("busy", { state: "working" }),
			thread("asks", { state: "waiting" }),
		]),
		[session("s-merged", [1]), session("s-open", [2, 3]), session("s-busy", [3])],
		Object.fromEntries([pull(1, "merged"), pull(2, "merged"), pull(3, "open")]),
	);
	expect(entries.map(({ thread: { id }, group }) => [id, group])).toEqual([
		["asks", "waiting"],
		["open", "review"],
		["busy", "working"],
		["merged", "done"],
	]);
	expect(entries[1]?.pull?.number).toBe(3);
});
