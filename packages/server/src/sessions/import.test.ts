import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { importedPathFor, importForContinuation } from "./import.ts";
import { SessionStore } from "./store.ts";

/*
 * The host runs base Pi, which refuses a transcript whose first line is omp's
 * title slot. Continuing one of those conversations copies it into the writable
 * root, and the original must come out of it unchanged.
 */

const line = (object: Record<string, unknown>) => JSON.stringify(object);

const titleLine = (title: string) =>
	line({ type: "title", v: 1, title, updatedAt: "2026-07-01T12:00:00.000Z", pad: " ".repeat(32) });

const header = line({
	type: "session",
	version: 3,
	id: "01a04000-0000-4000-8000-00000000000a",
	timestamp: "2026-07-01T12:00:00.000Z",
	cwd: "/work/a",
});

const userMessage = line({
	type: "message",
	id: "m0",
	parentId: null,
	timestamp: "2026-07-01T12:00:00.001Z",
	message: { role: "user", content: "carry on" },
});

async function scratch(): Promise<{ omp: string; writable: string; blobs: string }> {
	const base = mkdtempSync(join(tmpdir(), "mica-import-"));
	const omp = join(base, "omp-sessions", "-project");
	const writable = join(base, "pi-sessions");
	const blobs = join(base, "blobs");
	await mkdir(omp, { recursive: true });
	await mkdir(blobs, { recursive: true });
	return { omp, writable, blobs };
}

describe("copying a conversation so it can be continued", () => {
	test("the title line is dropped and the original is untouched", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		const original = [titleLine("an older conversation"), header, userMessage, ""].join("\n");
		await writeFile(source, original);

		const copy = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		expect(copy).toBe(importedPathFor(source, writable));
		const copied = await readFile(copy, "utf8");
		expect(copied.split("\n")[0]).toBe(header);
		expect(copied).not.toContain('"type":"title"');
		expect(await readFile(source, "utf8")).toBe(original);
	});

	test("the title survives as the name base Pi reads", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [titleLine("what we decided"), header, userMessage, ""].join("\n"));

		const copy = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		const store = new SessionStore({ sessionsRoot: writable });
		expect((await store.findByPath(copy))?.title).toBe("what we decided");
	});

	test("an image in the blob directory is written into the copy", async () => {
		const { omp, writable, blobs } = await scratch();
		const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64");
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		await writeFile(join(blobs, hash), bytes);
		const source = join(omp, "older.jsonl");
		await writeFile(
			source,
			[
				titleLine("with a picture"),
				header,
				line({
					type: "message",
					id: "m0",
					parentId: null,
					timestamp: "2026-07-01T12:00:00.001Z",
					message: {
						role: "user",
						content: [
							{ type: "text", text: "look" },
							{ type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` },
						],
					},
				}),
				"",
			].join("\n"),
		);

		const copy = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		const copied = await readFile(copy, "utf8");
		expect(copied).not.toContain("blob:sha256:");
		expect(copied).toContain(bytes.toString("base64"));
	});

	test("a reference with no blob behind it keeps the reference", async () => {
		const { omp, writable, blobs } = await scratch();
		const missing = "f".repeat(64);
		const source = join(omp, "older.jsonl");
		await writeFile(
			source,
			[
				header,
				line({
					type: "message",
					id: "m0",
					parentId: null,
					timestamp: "2026-07-01T12:00:00.001Z",
					message: {
						role: "user",
						content: [{ type: "image", mimeType: "image/png", data: `blob:sha256:${missing}` }],
					},
				}),
				"",
			].join("\n"),
		);

		const copy = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		// One unresolved image, rather than a message that quietly lost content.
		expect(await readFile(copy, "utf8")).toContain(`blob:sha256:${missing}`);
	});

	test("copying twice does not rewrite the copy", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [header, userMessage, ""].join("\n"));

		const first = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});
		await writeFile(first, "edited by the host since\n");
		const second = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		expect(second).toBe(first);
		expect(await readFile(first, "utf8")).toBe("edited by the host since\n");
	});

	test("a path already writable is returned as it is", async () => {
		const { omp, writable, blobs } = await scratch();
		await mkdir(join(writable, "-project"), { recursive: true });
		const inside = join(writable, "-project", "live.jsonl");
		await writeFile(inside, [header, userMessage, ""].join("\n"));

		const store = new SessionStore({ sessionsRoot: writable, extraRoots: [omp], blobsDir: blobs });
		expect(await store.importForContinuation(inside)).toBe(inside);
	});

	/*
	 * Two servers can share one session store, and both can be told to continue
	 * the same conversation at the same moment.
	 *
	 * This checks the outcome: both calls answer with the same path, that path
	 * holds one whole transformed copy, and nothing is left lying beside it.
	 *
	 * It does not prove that the staging name has to be unique per call, and it
	 * would pass with one shared name, because `link` refuses a destination that
	 * exists and both writers here produce identical bytes. The unique name
	 * guards a case a test cannot reach honestly from out here: two writers
	 * sharing one staging file, where the second truncates what the first is
	 * still writing and either may then publish a half-written inode. Each call
	 * writing its own inode is what rules that out, so it stays.
	 */
	test("two imports at once answer with one whole copy and leave nothing behind", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [titleLine("raced"), header, userMessage, ""].join("\n"));

		const [first, second] = await Promise.all([
			importForContinuation({ sessionPath: source, sessionsRoot: writable, blobsDir: blobs }),
			importForContinuation({ sessionPath: source, sessionsRoot: writable, blobsDir: blobs }),
		]);

		expect(second).toBe(first);
		const copied = await readFile(first, "utf8");
		expect(copied.startsWith(header)).toBe(true);
		expect(copied).toContain('"name":"raced"');
		expect(copied.trimEnd().split("\n")).toHaveLength(3);
		const beside = (await readdir(dirname(first))).filter((name) => name !== basename(first));
		expect(beside).toEqual([]);
	});

	/*
	 * The half-written case, reached from the inside rather than by racing.
	 *
	 * A staging file left behind by a call that died part way must never be
	 * mistaken for a finished copy. Publishing is a `link` of this call's own
	 * file, so somebody else's leftovers cannot be published by us.
	 */
	test("a staging file left behind by an earlier attempt is never published", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [titleLine("kept"), header, userMessage, ""].join("\n"));

		const destination = importedPathFor(source, writable);
		await mkdir(dirname(destination), { recursive: true });
		await writeFile(`${destination}.importing`, "half a file, from a call that died\n");
		await writeFile(`${destination}.importing.999.deadbeef`, "and another\n");

		const copy = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		expect(copy).toBe(destination);
		const copied = await readFile(copy, "utf8");
		expect(copied).not.toContain("half a file");
		expect(copied).not.toContain("and another");
		expect(copied.startsWith(header)).toBe(true);
	});

	/*
	 * A copy that already exists may be open and being appended to by a host. It
	 * must never be replaced, because the host would go on writing to a file no
	 * longer reachable by name and its work would vanish.
	 */
	test("an existing copy is never replaced", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [header, userMessage, ""].join("\n"));

		const first = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});
		const inode = statSync(first).ino;
		await writeFile(first, "the host has been appending here\n");

		const again = await importForContinuation({
			sessionPath: source,
			sessionsRoot: writable,
			blobsDir: blobs,
		});

		expect(again).toBe(first);
		expect(statSync(first).ino).toBe(inode);
		expect(await readFile(first, "utf8")).toBe("the host has been appending here\n");
	});
});

describe("one conversation is listed once", () => {
	test("the writable copy hides the original it came from", async () => {
		const { omp, writable, blobs } = await scratch();
		const source = join(omp, "older.jsonl");
		await writeFile(source, [titleLine("continued"), header, userMessage, ""].join("\n"));

		const store = new SessionStore({
			sessionsRoot: writable,
			extraRoots: [join(omp, "..")],
			blobsDir: blobs,
		});
		expect((await store.list()).sessions).toHaveLength(1);

		const copy = await store.importForContinuation(source);
		const { sessions } = await store.list();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.path).toBe(copy);
	});

	/*
	 * A helper's transcript is told from a conversation by a parent plus a name given
	 * before any message. A fork already carries a parent, so writing the imported name
	 * straight after the header matched both halves and the copy left the listing: the
	 * conversation was on disk, continuable by id, and absent from the sidebar.
	 */
	test("a fork keeps its place in the listing once copied", async () => {
		const { omp, writable, blobs } = await scratch();
		const forked = line({
			type: "session",
			version: 3,
			id: "01a04000-0000-4000-8000-00000000000b",
			timestamp: "2026-07-01T12:00:00.000Z",
			cwd: "/work/a",
			parentSession: "01a04000-0000-4000-8000-00000000000a",
		});
		const source = join(omp, "forked.jsonl");
		await writeFile(
			source,
			[titleLine("a branch worth keeping"), forked, userMessage, ""].join("\n"),
		);

		const store = new SessionStore({
			sessionsRoot: writable,
			extraRoots: [join(omp, "..")],
			blobsDir: blobs,
		});
		const copy = await store.importForContinuation(source);
		const { sessions } = await store.list();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.path).toBe(copy);
		expect(sessions[0]?.title).toBe("a branch worth keeping");
	});
});
