import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_UPLOAD_BYTES } from "@mica/protocol";
import { writeUploadedFile } from "./upload.ts";

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-upload-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("writeUploadedFile", () => {
	test("writes an empty and a binary file in the project directory", async () => {
		const empty = await writeUploadedFile({
			projectDir: root,
			name: "empty.txt",
			data: new Uint8Array(),
			overwrite: false,
		});
		const binary = new Uint8Array([0, 255, 1, 2]);
		const saved = await writeUploadedFile({
			projectDir: root,
			name: "payload.bin",
			data: binary,
			overwrite: false,
		});

		expect(empty).toMatchObject({ name: "empty.txt", kind: "file", size: 0 });
		expect(saved).toMatchObject({ name: "payload.bin", kind: "file", size: binary.byteLength });
		expect(await readFile(join(root, "payload.bin"))).toEqual(Buffer.from(binary));
	});

	test("requires confirmation before replacing a regular file", async () => {
		await writeFile(join(root, "notes.txt"), "old\n");
		await expect(
			writeUploadedFile({
				projectDir: root,
				name: "notes.txt",
				data: new TextEncoder().encode("new\n"),
				overwrite: false,
			}),
		).rejects.toMatchObject({ code: "confirmation_required" });

		await writeUploadedFile({
			projectDir: root,
			name: "notes.txt",
			data: new TextEncoder().encode("new\n"),
			overwrite: true,
		});
		expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("new\n");
	});

	test("preserves permission bits when replacing a file", async () => {
		const path = join(root, "script.sh");
		await writeFile(path, "old\n");
		await chmod(path, 0o750);

		await writeUploadedFile({
			projectDir: root,
			name: "script.sh",
			data: new TextEncoder().encode("new\n"),
			overwrite: true,
		});

		expect((await stat(path)).mode & 0o7777).toBe(0o750);
	});

	test("rejects path names and symlink targets", async () => {
		await expect(
			writeUploadedFile({
				projectDir: root,
				name: "../escape.txt",
				data: new Uint8Array([1]),
				overwrite: false,
			}),
		).rejects.toMatchObject({ code: "invalid_request" });

		const outside = join(root, "outside.txt");
		const linked = join(root, "linked.txt");
		await writeFile(outside, "keep\n");
		await symlink(outside, linked);
		await expect(
			writeUploadedFile({
				projectDir: root,
				name: "linked.txt",
				data: new TextEncoder().encode("replace\n"),
				overwrite: true,
			}),
		).rejects.toMatchObject({ code: "invalid_request" });
		expect(await readFile(outside, "utf8")).toBe("keep\n");
	});

	test("rejects data above the per-file limit", async () => {
		await expect(
			writeUploadedFile({
				projectDir: root,
				name: "large.bin",
				data: new Uint8Array(MAX_UPLOAD_BYTES + 1),
				overwrite: false,
			}),
		).rejects.toMatchObject({ code: "invalid_request" });
	});
});
