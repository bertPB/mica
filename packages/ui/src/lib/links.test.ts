import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Project, SessionSummary } from "@mica/protocol";
import { useStore } from "../store.ts";
import { CommandError } from "./client.ts";
import { useFilesStore } from "./files-store.ts";
import { type LinkTarget, openLink, parseLink, useLinkRequests } from "./links.ts";

const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const initial = useStore.getState();

const session = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
	id,
	path: `/${id}.jsonl`,
	cwd: "/repo",
	repoRoot: "/repo",
	createdAt: 1,
	modifiedAt: 1,
	messageCount: 1,
	sizeBytes: 1,
	...over,
});
const project: Project = {
	id: "p1",
	name: "Billing",
	instructions: "",
	repositories: ["/repo"],
	coordinatorSessionId: "coordinator",
	createdAt: 1,
	artifacts: [],
	threads: [
		{ id: "t1", title: "a", repoRoot: "/repo", sessionId: "s1", state: "idle", createdAt: 1 },
		{ id: "queued", title: "b", repoRoot: "/repo", state: "queued", createdAt: 1 },
	],
	archivedThreads: { old: "s-old", deleted: "s-deleted" },
};
const RESULTS = "/state/projects/p1/results";

let read: string[];
beforeEach(() => {
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			location: { origin: "http://tauri.localhost", hash: "", pathname: "/", search: "" },
		},
	});
	read = [];
	useStore.setState({
		client: {
			send: async ({ command, path }: { command: string; path?: string }) => {
				if (command === "listProjectFiles")
					return { uploads: [], results: [{ name: "notes.md", path: `${RESULTS}/notes.md` }] };
				if (command === "listFiles")
					return path
						? { listing: { entries: [] } }
						: { roots: [{ label: "repo", path: "/repo" }], artifactsRoot: "/s/local" };
				read.push(path ?? "");
				if (path === "/repo/gone.ts")
					throw new CommandError({ code: "session_not_found", message: "no file" } as never);
				if (path?.includes(".."))
					throw new CommandError({ code: "invalid_request", message: "refused" } as never);
				return { kind: "text", path, content: "", size: 0, modifiedAt: 1 };
			},
		} as never,
		activeConnection: { serverUrl: "https://server.example" } as never,
		selectedSessionId: "coordinator",
		projects: [project],
		archivedSessionIds: ["s-old"],
		extensionNotices: {},
		sessions: [
			session("coordinator"),
			session("other"),
			session("s1", { cwd: "/repo/.worktrees/a" }),
			session("s-old", { cwd: "/repo/.worktrees/old" }),
			session("chat", { cwd: "/chats/1", repoRoot: undefined, experience: "chat" }),
		],
	});
	useLinkRequests.setState({ session: null, projectFile: null });
	useFilesStore.getState().forgetSession();
	useFilesStore.getState().closePanel();
});
afterEach(() => {
	useStore.setState(initial, true);
	if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
	else Reflect.deleteProperty(globalThis, "window");
});

const notices = () =>
	Object.values(useStore.getState().extensionNotices).flatMap((held) =>
		held.map(({ message }) => message),
	);
async function open(href: string, folder?: string): Promise<void> {
	await useFilesStore.getState().loadRoots();
	openLink(parseLink(href) as Parameters<typeof openLink>[0], folder);
	await Bun.sleep(5);
}
const opened = () => {
	const { activeRoot, byRoot, errors, panelOpen } = useFilesStore.getState();
	const path = activeRoot ? byRoot[activeRoot]?.selectedPath : null;
	return { panelOpen, path, error: path ? errors[path] : undefined };
};

test("each address means one thing", () => {
	const path = (path: string, start?: number, end = start): LinkTarget => ({
		kind: "path",
		path,
		...(start && end ? { lines: { start, end } } : {}),
	});
	const cases: [string, LinkTarget][] = [
		["/w/file.yml#L68-L72", path("/w/file.yml", 68, 72)],
		["/w/file.yml#L68", path("/w/file.yml", 68)],
		["/w/file.yml#L68C2-L72C9", path("/w/file.yml", 68, 72)],
		["/w/x.ts:12", path("/w/x.ts", 12)],
		["/w/x.ts:12-20", path("/w/x.ts", 12, 20)],
		["/w/x.ts:12:5", path("/w/x.ts", 12)],
		["x.ts:12", path("x.ts", 12)],
		["Dockerfile:3-9", path("Dockerfile", 3, 9)],
		["common/jobs/x.py#L52", path("common/jobs/x.py", 52)],
		["/w/my%20notes%20%231.md", path("/w/my notes #1.md")],
		["/w/100%.md", path("/w/100%.md")],
		["/w/README.md#install", path("/w/README.md")],
		["file:///w/a.md", path("/w/a.md")],
		["C:%5CUsers%5Ca.md", path("C:\\Users\\a.md")],
		["http://tauri.localhost/home/me/repo", path("/home/me/repo")],
		["#/s/abc", { kind: "session", sessionId: "abc" }],
		["http://tauri.localhost/#/s/abc", { kind: "session", sessionId: "abc" }],
		["https://server.example/#/s/abc", { kind: "session", sessionId: "abc" }],
		["threads/t1", { kind: "thread", threadId: "t1" }],
		["local://my%20plan.md", { kind: "local", reference: "local://my plan.md" }],
		["artifacts/mock/v2/1.html", { kind: "artifact", id: "mock", version: 2, index: 1 }],
		["https://example.com/a#L3", { kind: "web" }],
		["mailto:me@example.com", { kind: "web" }],
		["//example.com/a", { kind: "web" }],
		["http://localhost:3000/", { kind: "web" }],
		[`https://server.example/s/${"a".repeat(43)}`, { kind: "web" }],
	];
	for (const [href, target] of cases) expect([href, parseLink(href)]).toEqual([href, target]);
	for (const href of [
		"javascript:alert(1)",
		"JaVaScRiPt:alert(1)",
		"data:text/html,x",
		"vscode://file/a",
		"javascript:a.b:12",
		"#heading",
		"",
		"/",
		"http://tauri.localhost",
	])
		expect([href, parseLink(href)]).toEqual([href, { kind: "unsupported" }]);
});

test("a thread link opens its conversation, also when it is archived", async () => {
	for (const [href, id] of [
		["threads/t1", "s1"],
		["threads/old", "s-old"],
		["threads/s1", "s1"],
		["#/s/other", "other"],
	] as const) {
		await open(href);
		expect(useLinkRequests.getState().session).toEqual({ id });
	}
	expect(notices()).toEqual([]);
});

test("a conversation that cannot be opened says why", async () => {
	for (const href of ["threads/queued", "threads/deleted", "threads/nope", "#/s/nope"])
		await open(href);
	expect(notices()).toEqual([
		"This thread has not started yet.",
		"This thread no longer exists.",
		"This thread no longer exists.",
		"This conversation no longer exists.",
	]);
	expect(useLinkRequests.getState().session).toBeNull();
});

test("a checkout opens its conversation, the newest one that is not archived", async () => {
	await open("/repo/.worktrees/a/");
	expect(useLinkRequests.getState().session).toEqual({ id: "s1" });
	await open("/repo/.worktrees/old");
	expect(useLinkRequests.getState().session).toEqual({ id: "s-old" });
	useStore.setState(({ sessions }) => ({
		sessions: [
			...sessions,
			session("newer", { cwd: "/repo/.worktrees/old", modifiedAt: 2 }),
			session("newest", { cwd: "/repo/.worktrees/old", modifiedAt: 3 }),
		],
		archivedSessionIds: ["s-old", "newest"],
	}));
	await open("/repo/.worktrees/old");
	expect(useLinkRequests.getState().session).toEqual({ id: "newer" });
});

test("a folder that belongs to no one conversation goes to the viewer", async () => {
	for (const folder of ["/repo", "/somewhere/else"]) {
		await open(folder);
		expect(useLinkRequests.getState().session).toBeNull();
		expect(opened()).toMatchObject({ panelOpen: true, path: folder });
	}
});

test("a file opens in the viewer at its line, a relative one from the checkout", async () => {
	await open("/repo/src/a.ts#L3-L5");
	expect(opened().path).toBe("/repo/src/a.ts");
	expect(useFilesStore.getState().jump).toEqual({ path: "/repo/src/a.ts", start: 3, end: 5 });
	await open("src/b.ts");
	expect(opened().path).toBe("/repo/src/b.ts");
	expect(useFilesStore.getState().jump).toBeNull();
	await open("../c.ts", "/repo/docs/deep");
	expect(opened().path).toBe("/repo/docs/c.ts");
	expect(notices()).toEqual([]);
});

test("a missing file and a refused path show the viewer's own error", async () => {
	await open("/repo/gone.ts");
	expect(opened().error).toBe("This file was deleted.");
	await open("/repo/../etc/passwd");
	expect(read).toContain("/repo/../etc/passwd");
	expect(opened().error).toBe("refused");
});

test("a file of the open project goes to its panel, one of another project does not", async () => {
	const notes = { path: `${RESULTS}/notes.md`, name: "notes.md" };
	for (const href of [`${RESULTS}/notes.md`, "results/notes.md"]) {
		useLinkRequests.setState({ projectFile: null });
		await open(href);
		expect(useLinkRequests.getState().projectFile).toEqual(notes);
	}
	expect(opened().panelOpen).toBe(false);
	useLinkRequests.setState({ projectFile: null });
	await open("results/in-the-repo.md");
	expect(opened().path).toBe("/repo/results/in-the-repo.md");
	await open("/state/projects/p2/results/notes.md");
	expect(opened().path).toBe("/state/projects/p2/results/notes.md");
	expect(useLinkRequests.getState().projectFile).toBeNull();
});

test("a conversation without a Files pane says that it cannot open the file", async () => {
	useStore.setState({ selectedSessionId: "chat" });
	await open("/repo/a.ts");
	useStore.setState(({ sessions }) => ({
		selectedSessionId: "pc",
		sessions: [
			...sessions,
			session("pc", { target: { deviceName: "Desk", cwd: "C:\\w" } as never }),
		],
	}));
	await open("C:%5Cw%5Ca.ts");
	await open("javascript:alert(1)");
	expect(notices()).toEqual([
		"This file can only be opened from a Code conversation.",
		"This file is on Desk, so it cannot be opened here.",
		"Mica cannot open this link.",
	]);
	expect(read).toEqual([]);
});
