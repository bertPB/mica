import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PC_COPY_CHUNK_BYTES, type PcOperation, PcOperationSchema } from "@mica/protocol";
import type { HostToolResult } from "../agent/runner.ts";
import { PcAccessService, type PcRunOutcome } from "./access.ts";
import { copyToolFor } from "./copy.ts";
import type { PcPlace } from "./tools.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** A PC with its files in memory, which `before` can make misbehave. */
class FakePc {
	readonly files = new Map<string, Buffer>();
	readonly open = new Map<string, { path: string; data: Buffer }>();
	before: (operation: PcOperation) => PcRunOutcome | undefined = () => undefined;
	busiest = 0;
	#busy = 0;

	readonly place: PcPlace = {
		target: { kind: "pc", deviceId: "vm", deviceName: "VM", cwd: "C:\\app" },
		prepare: async () => "C:\\app",
		access: () => "granted",
		run: async (operation) => {
			PcOperationSchema.parse(operation);
			this.busiest = Math.max(this.busiest, ++this.#busy);
			await Bun.sleep(0);
			this.#busy--;
			return this.before(operation) ?? this.#answer(operation);
		},
		dropCopy: (copyId) => void this.open.delete(copyId),
	};

	#answer(operation: PcOperation): PcRunOutcome {
		switch (operation.op) {
			case "copy-read": {
				const file = this.files.get(operation.path);
				if (!file) return { status: "error", message: "Cannot read" };
				const data = file.subarray(operation.offset, operation.offset + operation.length);
				const { op } = operation;
				return {
					status: "ok",
					op,
					data: data.toString("base64"),
					size: file.length,
					modified: "1",
				};
			}
			case "copy-open":
				this.open.set(operation.copyId, {
					path: operation.path,
					data: Buffer.alloc(operation.size),
				});
				break;
			case "copy-write":
				Buffer.from(operation.data, "base64").copy(
					this.open.get(operation.copyId)?.data as Buffer,
					operation.offset,
				);
				break;
			case "copy-finish": {
				const copy = this.open.get(operation.copyId);
				this.open.delete(operation.copyId);
				if (
					!copy ||
					new Bun.CryptoHasher("sha256").update(copy.data).digest("hex") !== operation.sha256
				)
					return { status: "error", message: "not the same" };
				this.files.set(copy.path, copy.data);
				break;
			}
			default:
				throw new Error(operation.op);
		}
		return { status: "ok", op: operation.op };
	}
}

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "mica-copy-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const [repo, files] = [join(root, "repo"), join(root, "files")];
	await Promise.all([mkdir(repo), mkdir(files)]);
	const pc = new FakePc();
	const tool = copyToolFor({ machineOf: () => pc.place, cwd: repo, files: [files] });
	const copy = async (
		fromMachine: string,
		from: string,
		toMachine: string,
		to: string,
		signal = new AbortController().signal,
	) => {
		const result: HostToolResult = await tool.execute({ fromMachine, from, toMachine, to }, signal);
		return typeof result === "string" ? { output: result, isError: false } : result;
	};
	return { root, repo, files, pc, copy };
}

const build = Buffer.alloc(PC_COPY_CHUNK_BYTES * 9 + 5, "build ");

test("a file is the same on both sides, a few chunks at a time", async () => {
	const { repo, files, pc, copy } = await setup();
	await writeFile(join(repo, "app.exe"), build);
	expect((await copy("server", "app.exe", "VM", "out\\app.exe")).isError).toBe(false);
	expect(pc.files.get("C:\\app\\out\\app.exe")?.equals(build)).toBe(true);
	await writeFile(join(files, "back.exe"), "an older one");
	expect((await copy("VM", "out/app.exe", "server", join(files, "back.exe"))).isError).toBe(false);
	expect((await readFile(join(files, "back.exe"))).equals(build)).toBe(true);
	expect(await readdir(files)).toEqual(["back.exe"]);
	expect(pc.busiest).toBeLessThanOrEqual(8);
});

test("on the server only the checkout and the project's files are read and written", async () => {
	const { root, repo, pc, copy } = await setup();
	pc.files.set("C:\\app\\a", Buffer.from("new"));
	await writeFile(join(root, "secret"), "secret");
	await mkdir(join(root, "repo-2"));
	await symlink(join(root, "secret"), join(repo, "link"));
	await symlink(root, join(repo, "up"));
	await symlink(join(root, "missing"), join(repo, "dangling"));
	const paths = [
		"../secret",
		"../repo-2/a",
		"a/../../secret",
		join(root, "secret"),
		"link",
		"up/secret",
		"up/new",
		"up/new/deeper",
		"dangling",
		".",
	];
	for (const path of paths) {
		expect([path, (await copy("VM", "a", "server", path)).isError]).toEqual([path, true]);
		expect([path, (await copy("server", path, "VM", "b")).isError]).toEqual([path, true]);
	}
	expect(await readFile(join(root, "secret"), "utf8")).toBe("secret");
	expect((await readdir(root)).sort()).toEqual(["files", "repo", "repo-2", "secret"]);
	expect([...pc.files.keys()]).toEqual(["C:\\app\\a"]);
});

test("what fails halfway leaves the file that was there, and nothing beside it", async () => {
	const { repo, pc, copy } = await setup();
	pc.files.set("C:\\app\\a", build);
	await writeFile(join(repo, "a"), "old");
	const failing = async (before: FakePc["before"], reason: string) => {
		pc.before = before;
		for (const [from, to] of [
			["VM", "server"],
			["server", "VM"],
		] as const) {
			if (from === "server") await writeFile(join(repo, "source"), build);
			const result = await copy(from, from === "VM" ? "a" : "source", to, "a");
			if (result.isError) expect(result.output).toContain(reason);
			await rm(join(repo, "source"), { force: true });
			expect(await readdir(repo)).toEqual(["a"]);
			expect(await readFile(join(repo, "a"), "utf8")).toBe("old");
			expect(pc.files.get("C:\\app\\a")).toHaveLength(build.length);
			expect(pc.open.size).toBe(0);
		}
	};
	const late = (operation: PcOperation) =>
		"offset" in operation && Number(operation.offset) > 500_000;
	await failing(
		(operation) =>
			late(operation) ? { status: "error", unknown: true, message: "VM disconnected" } : undefined,
		"The connection to VM was lost",
	);
	await failing(
		(operation) => (late(operation) ? { status: "no-grant" } : undefined),
		"no access to the PC",
	);
	await failing(
		(operation) =>
			operation.op === "copy-read" && late(operation)
				? { status: "ok", op: "copy-read", data: "", size: build.length, modified: "2" }
				: operation.op === "copy-write" && late(operation)
					? { status: "ok", op: "copy-write" }
					: undefined,
		"",
	);

	const stop = new AbortController();
	pc.before = (operation) => {
		if (late(operation)) stop.abort();
		return undefined;
	};
	expect((await copy("VM", "a", "server", "a", stop.signal)).isError).toBe(true);
	expect(await readdir(repo)).toEqual(["a"]);
});

test("a PC with an older program is told to update for a copy, and still runs commands", async () => {
	const access = new PcAccessService(() => {});
	const target = { kind: "pc", deviceId: "vm", deviceName: "VM", cwd: "C:\\app" } as const;
	const subject = { id: "project", title: "App", project: true };
	const host = {
		deviceId: "vm",
		name: "VM",
		account: "u",
		allowed: true,
		home: "C:\\u",
		roots: [],
	};
	const asked: string[] = [];
	const socket = {
		send: (data: string) =>
			queueMicrotask(() => {
				const frame = JSON.parse(data);
				if (frame.kind === "pc-grant-request")
					access.resolveGrant(socket, { sessionId: frame.sessionId, grantId: frame.grantId }, true);
				if (frame.kind !== "pc-run-request") return;
				asked.push(frame.operation.op);
				access.resolveRun(socket, frame.requestId, { status: "cancelled" });
			}),
	};
	access.register(socket, host, [], () => target);
	await access.ensureGrant(subject, target, new AbortController().signal);
	const run = (operation: PcOperation) => access.run(subject, target, operation);
	const read = { op: "copy-read", path: "C:\\a", offset: 0, length: 1 } as const;
	expect(await run(read)).toMatchObject({
		status: "error",
		message: expect.stringContaining("too old to copy files"),
	});
	await run({ op: "shell", command: "x", cwd: "C:\\", timeoutMs: 1_000 });
	expect(asked).toEqual(["shell"]);
	access.offerCopy(socket);
	await run(read);
	expect(asked).toEqual(["shell", "copy-read"]);
});
