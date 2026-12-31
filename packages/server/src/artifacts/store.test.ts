import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../sessions/store.ts";
import { ArtifactStore } from "./store.ts";
import { artifactToolFor } from "./tool.ts";

let root: string;
let store: ArtifactStore;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "artifacts-"));
	store = new ArtifactStore(async () => root);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
const create = () =>
	store.create("s", {
		title: "Example",
		type: "html",
		variations: [{ name: "One", source: "hello world" }],
	});
const unexpected = (error: unknown) => {
	throw error;
};
for (const type of ["html", "react", "markdown", "svg", "mermaid"] as const) {
	test(`${type} source round trip`, async () => {
		const source = type === "react" ? "export default () => <div/>" : "<h1>Original source</h1>";
		const created = await store.create("s", {
			title: type,
			type,
			variations: [{ name: "One", source }],
		});
		const loaded = await store.read("s", created.manifest.id);
		expect(loaded.variations[0]?.source).toBe(source);
		expect(loaded.variations[0]?.document).toContain("Content-Security-Policy");
	});
}
test("immutable versions and serialized concurrent writes", async () => {
	const first = await create();
	expect(first.variations[0]?.source).toBe("hello world");
	expect(first.variations[0]?.document).toContain("Content-Security-Policy");
	expect(first.variations[0]?.document).not.toBe(first.variations[0]?.source);
	const writes = await Promise.all(
		Array.from({ length: 10 }, (_, i) =>
			store.rewrite("s", first.manifest.id, [{ name: "One", source: String(i) }]),
		),
	);
	expect(writes.map((item) => item.version)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
	expect((await store.read("s", first.manifest.id, 1)).variations[0]?.source).toBe("hello world");
	expect((await store.list("s"))[0]?.versions).toHaveLength(11);
});
test("failed multi-edit and compile are atomic", async () => {
	const first = await create();
	await expect(
		store.update("s", first.manifest.id, [
			{ old: "hello", new: "changed" },
			{ old: "absent", new: "bad" },
		]),
	).rejects.toThrow("0 times");
	expect((await store.read("s", first.manifest.id)).version).toBe(1);
	expect(
		(await store.update("s", first.manifest.id, [{ old: "hello", new: "$&" }])).variations[0]
			?.source,
	).toBe("$& world");
	const react = await store.create("s", {
		title: "React",
		type: "react",
		variations: [{ name: "One", source: "export default () => <div/>" }],
	});
	await expect(
		store.rewrite("s", react.manifest.id, [{ name: "One", source: "export default () => <" }]),
	).rejects.toThrow();
	for (const source of [
		'import App from "./App"; export default App;',
		'export default () => import /* comment */ ("react")',
	]) {
		await expect(
			store.rewrite("s", react.manifest.id, [{ name: "One", source }]),
		).rejects.toThrow();
	}
	expect((await store.read("s", react.manifest.id)).version).toBe(1);
});
test("variation ambiguity and match counts", async () => {
	const doc = await store.create("s", {
		title: "x",
		type: "html",
		variations: [
			{ name: "A", source: "xx" },
			{ name: "B", source: "y" },
		],
	});
	await expect(store.update("s", doc.manifest.id, [{ old: "x", new: "z" }])).rejects.toThrow(
		"Specify variation",
	);
	await expect(
		store.update("s", doc.manifest.id, [{ variation: "A", old: "x", new: "z" }]),
	).rejects.toThrow("2 times");
	await expect(
		store.update("s", doc.manifest.id, [{ variation: "C", old: "x", new: "z" }]),
	).rejects.toThrow("Unknown variation");
});
test("overlapping edits are rejected atomically, unique full match succeeds", async () => {
	const doc = await store.create("s", {
		title: "Overlap",
		type: "html",
		variations: [{ name: "One", source: "prefix aaa" }],
	});
	await expect(
		store.update("s", doc.manifest.id, [
			{ old: "prefix", new: "changed" },
			{ old: "aa", new: "x" },
		]),
	).rejects.toThrow("2 times");
	const unchanged = await store.read("s", doc.manifest.id);
	expect(unchanged.version).toBe(1);
	expect(unchanged.variations[0]?.source).toBe("prefix aaa");
	const updated = await store.update("s", doc.manifest.id, [{ old: "aaa", new: "x" }]);
	expect(updated.version).toBe(2);
	expect(updated.variations[0]?.source).toBe("prefix x");
});
test("local image references are embedded in the document and kept in the source", async () => {
	const image = join(root, "shot one.png");
	const bytes = Buffer.from("89504e470d0a1a0a", "hex");
	await writeFile(image, bytes);
	const reference = `file://${encodeURI(image)}`;
	const source = `<img src="${reference}"><p>caption</p>`;
	const created = await store.create("s", {
		title: "Shots",
		type: "html",
		variations: [{ name: "One", source }],
	});
	const loaded = await store.read("s", created.manifest.id);
	expect(loaded.variations[0]?.source).toBe(source);
	expect(loaded.variations[0]?.document).toContain(
		`data:image/png;base64,${bytes.toString("base64")}`,
	);
	expect(loaded.variations[0]?.document).not.toContain("file://");
	for (const bad of [
		`<img src="file://${join(root, "missing.png")}">`,
		`<img src="file://${join(root, "notes.txt")}">`,
		`<img src="file://${root}/../x.png">`,
	])
		await expect(
			store.rewrite("s", created.manifest.id, [{ name: "One", source: bad }]),
		).rejects.toThrow("Image file://");
	expect((await store.read("s", created.manifest.id)).version).toBe(1);
});
test("bounds, traversal and malformed manifests", async () => {
	for (const variations of [
		[],
		Array.from({ length: 9 }, (_, i) => ({ name: String(i), source: "x" })),
		[{ name: "x".repeat(41), source: "x" }],
		[{ name: "x", source: "é".repeat(524289) }],
		[
			{ name: "x", source: "x" },
			{ name: "x", source: "y" },
		],
	])
		await expect(store.create("s", { title: "x", type: "html", variations })).rejects.toThrow();
	await expect(
		store.create("s", {
			title: "x".repeat(201),
			type: "html",
			variations: [{ name: "x", source: "x" }],
		}),
	).rejects.toThrow();
	for (const id of ["../x", "/tmp/x", "x/../../y", "x\\y", "%2e%2e"])
		await expect(store.read("s", id)).rejects.toThrow();
	const first = await create();
	const path = join(root, "artifacts", first.manifest.id, "manifest.json");
	const original = await readFile(path, "utf8");
	for (const bad of [
		"{",
		"{}",
		JSON.stringify({ ...JSON.parse(original), id: "../x" }),
		JSON.stringify({
			...JSON.parse(original),
			versions: [{ version: 99, createdAt: 0, variations: [{ name: "x" }] }],
		}),
	]) {
		await writeFile(path, bad);
		await expect(store.read("s", first.manifest.id)).rejects.toThrow("unavailable");
	}
});
test("a listing leaves out an artifact that is still being created", async () => {
	const { manifest } = await create();
	await mkdir(join(root, "artifacts", "half-made", "v1"), { recursive: true });
	expect(await store.list("s")).toEqual([manifest]);
});
test("a delete removes every version of one artifact, also twice at once", async () => {
	const { manifest } = await create();
	const { manifest: kept } = await create();
	const { id } = manifest;
	await store.rewrite("s", id, [{ name: "One", source: "two" }]);
	const [, , listed] = await Promise.all([
		store.delete("s", id, unexpected),
		store.delete("s", id, unexpected),
		store.list("s"),
	]);
	expect(listed).toContainEqual(kept);
	await store.delete("s", id, unexpected);
	expect(await readdir(join(root, "artifacts"))).toEqual([kept.id]);
	expect((await store.read("s", kept.id)).variations[0]?.source).toBe("hello world");
	for (const other of ["", ".", "..", `../artifacts/${kept.id}`])
		await expect(store.delete("s", other, unexpected)).rejects.toThrow();
	expect(await store.list("s")).toEqual([kept]);
});
test("an agent cannot bring a deleted artifact back, nor delete one itself", async () => {
	const { manifest } = await create();
	const { id } = manifest;
	const tool = artifactToolFor(store, { sessionId: "s", owner: () => "s" });
	const { signal } = new AbortController();
	expect(await tool.execute({ action: "delete", id }, signal)).toHaveProperty("isError", true);
	expect(await store.list("s")).toEqual([manifest]);

	const rewrite = { action: "rewrite", id, variations: [{ name: "One", content: "again" }] };
	const [, racing] = await Promise.all([
		store.delete("s", id, unexpected),
		tool.execute(rewrite, signal),
	]);
	for (const result of [
		racing,
		await tool.execute(rewrite, signal),
		await tool.execute({ action: "update", id, edits: [{ old: "hello", new: "hi" }] }, signal),
	]) {
		expect(result).toHaveProperty("isError", true);
		expect(result).toHaveProperty("output", expect.stringContaining("is unavailable"));
	}
	expect(await readdir(join(root, "artifacts"))).toEqual([]);
});
test("tool details and source read, actionable errors", async () => {
	const tool = artifactToolFor(store, { sessionId: "s", owner: () => "s" });
	const signal = new AbortController().signal;
	const result = await tool.execute(
		{ action: "create", title: "x", type: "html", variations: [{ name: "x", content: "hello" }] },
		signal,
	);
	expect(result).toHaveProperty("details.created", true);
	expect(result).toHaveProperty("output", expect.stringContaining("No preview was captured."));
	const id = (result as { details: { artifactId: string } }).details.artifactId;
	const url = (result as { output: string }).output.match(/x: (file:\S+)/)?.[1];
	expect(await readFile(new URL(url ?? "file:///missing"), "utf8")).toContain("hello");
	expect(
		await tool.execute({ action: "update", id, edits: [{ old: "hello", new: "hi" }] }, signal),
	).toHaveProperty("details.created", false);
	expect(await tool.execute({ action: "read", id }, signal)).toHaveProperty(
		"output",
		expect.stringContaining('"source":"hi"'),
	);
	expect(
		await tool.execute(
			{ action: "rewrite", id, variations: [{ name: "x", content: "rewritten" }] },
			signal,
		),
	).toHaveProperty("details.created", false);
	expect(await tool.execute({ action: "read", id }, signal)).toHaveProperty(
		"output",
		expect.stringContaining('"source":"rewritten"'),
	);
	expect((await store.read("s", id)).version).toBe(3);
	expect(await tool.execute({ action: "list" }, signal)).toBe(
		JSON.stringify([{ id, title: "x", type: "html", version: 3 }]),
	);
	expect(await tool.execute({ action: "read", id: "../x" }, signal)).toHaveProperty(
		"isError",
		true,
	);
	expect(await tool.execute({ action: "read", artifactId: id }, signal)).toHaveProperty(
		"isError",
		true,
	);
	expect(
		await tool.execute(
			{ action: "create", title: "x", type: "html", variations: [{ name: "x", source: "legacy" }] },
			signal,
		),
	).toHaveProperty("isError", true);
});

test("artifact previews include JPEG images and page errors without failing the write", async () => {
	const page = {
		on(event: string, handler: (error: Error) => void) {
			if (event === "pageerror") handler(new Error("Preview crashed"));
		},
		goto: async () => undefined,
		screenshot: async () => Buffer.from("jpeg"),
	};
	const tool = artifactToolFor(store, {
		sessionId: "s",
		owner: () => "s",
		browser: {
			withPreviewPage: (run) => run(async () => page as unknown as import("playwright-core").Page),
		},
	});
	const result = await tool.execute(
		{
			action: "create",
			title: "Preview",
			type: "html",
			variations: [{ name: "A", content: "hello" }],
		},
		new AbortController().signal,
	);
	expect(result).not.toHaveProperty("isError", true);
	expect(result).toHaveProperty(
		"output",
		expect.stringContaining("Preview error (A): Preview crashed"),
	);
	expect(result).toHaveProperty("images", [
		{ type: "image", mimeType: "image/jpeg", data: "anBlZw==" },
	]);
});

test("catalog spans canonical sessions across roots, reads manifests only and fails on corruption", async () => {
	const primary = join(root, "primary");
	const extra = join(root, "extra");
	const roots = [primary, extra];
	for (const directory of roots) await mkdir(join(directory, "project"), { recursive: true });
	const transcript = (id: string, cwd: string) =>
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd });
	for (const [index, id] of ["one", "two", "empty"].entries())
		await writeFile(
			join(index === 1 ? extra : primary, "project", `${id}.jsonl`),
			transcript(id, join(root, id)),
		);
	await writeFile(join(extra, "project", "duplicate.jsonl"), transcript("one", join(root, "one")));
	const sessions = new SessionStore({ sessionsRoot: primary, extraRoots: [extra] });
	const catalog = new ArtifactStore((id, path) => sessions.sessionLocalDir(id, path));
	try {
		const first = await catalog.create("one", {
			title: "First",
			type: "html",
			variations: [{ name: "A", source: "old" }],
		});
		const second = await catalog.create("two", {
			title: "Second",
			type: "html",
			variations: [{ name: "B", source: "second" }],
		});
		const latest = await catalog.rewrite("one", first.manifest.id, [
			{ name: "New", source: "new" },
		]);
		const listed = await sessions.list();
		expect(listed.sessions).toHaveLength(3);
		const owner = listed.sessions.find((session) => session.id === "one");
		if (!owner) throw new Error("Missing test session");
		const directory = await sessions.sessionLocalDir(owner.id, owner.path);
		await rm(join(directory, "artifacts", first.manifest.id, "v2"), { recursive: true });
		const entries = await catalog.listAll(listed.sessions, []);
		expect(entries).toHaveLength(2);
		expect(entries.find((entry) => entry.sessionId === "one")).toEqual({
			sessionId: "one",
			cwd: join(root, "one"),
			artifact: latest.manifest,
		});
		expect(entries.find((entry) => entry.sessionId === "two")?.artifact).toEqual(second.manifest);
		expect(latest.manifest.versions[0]).toEqual(first.manifest.versions[0]);
		expect(JSON.stringify(entries)).not.toContain('"source"');
		const latestVersion = latest.manifest.versions.at(-1);
		if (!latestVersion) throw new Error("Missing test version");
		latestVersion.createdAt = second.manifest.versions[0]?.createdAt ?? 0;
		const manifestPath = join(directory, "artifacts", first.manifest.id, "manifest.json");
		await writeFile(manifestPath, JSON.stringify(latest.manifest));
		expect(
			(await catalog.listAll([...listed.sessions].reverse(), [])).map((entry) => entry.sessionId),
		).toEqual(["one", "two"]);
		latestVersion.createdAt = 0;
		await writeFile(manifestPath, JSON.stringify(latest.manifest));
		expect((await catalog.listAll(listed.sessions, [])).map((entry) => entry.sessionId)).toEqual([
			"two",
			"one",
		]);
		await writeFile(join(directory, "artifacts", first.manifest.id, "manifest.json"), "{");
		await expect(catalog.listAll(listed.sessions, [])).rejects.toThrow("invalid manifest");
	} finally {
		sessions.close();
	}
});

test.skipIf(process.getuid?.() === 0)(
	"catalog rejects an unreadable uncached transcript",
	async () => {
		const { chmod, mkdir } = await import("node:fs/promises");
		const { dispatch } = await import("../dispatch.ts");
		const sessionsRoot = join(root, "sessions");
		const project = join(sessionsRoot, "project");
		await mkdir(project, { recursive: true });
		const transcriptPath = join(project, "owner.jsonl");
		await writeFile(
			transcriptPath,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "owner",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: root,
			}),
		);
		const setup = new SessionStore({ sessionsRoot });
		const artifacts = new ArtifactStore((id, path) => setup.sessionLocalDir(id, path));
		await artifacts.create("owner", {
			title: "Readable artifact",
			type: "html",
			variations: [{ name: "One", source: "hello" }],
		});
		setup.close();
		const sessions = new SessionStore({ sessionsRoot });
		try {
			await chmod(transcriptPath, 0);
			expect(await sessions.list()).toEqual({ sessions: [], skippedProjects: 0 });
			expect(await sessions.list({ requireComplete: true })).toEqual({
				sessions: [],
				skippedProjects: 1,
			});
			const context = {
				store: sessions,
				artifacts,
			} as unknown as import("../dispatch.ts").DispatchContext;
			await expect(dispatch({ command: "listAllArtifacts" }, context)).rejects.toThrow(
				"Could not list artifacts from 1 session directories",
			);
			await chmod(transcriptPath, 0o600);
			const result = await dispatch({ command: "listAllArtifacts" }, context);
			expect(result).toMatchObject({ kind: "allArtifacts", artifacts: [{ sessionId: "owner" }] });
		} finally {
			await chmod(transcriptPath, 0o600);
			sessions.close();
		}
	},
);
