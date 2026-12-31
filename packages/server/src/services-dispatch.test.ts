import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientCommand } from "@mica/protocol";
import { type DispatchContext, dispatch } from "./dispatch.ts";
import { ServiceManager } from "./services/manager.ts";
import { ServiceDefinitionStore } from "./services/store.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "services-dispatch-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const first = join(root, "repo");
	const second = join(root, "worktree");
	const outside = join(root, "outside");
	function git(...args: string[]) {
		const result = Bun.spawnSync(["git", ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}
	git("init", first);
	git(
		"-C",
		first,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	);
	git("-C", first, "worktree", "add", "--detach", second);
	const nested = join(first, "packages", "web");
	await Promise.all(
		[outside, nested, join(second, "packages", "web")].map((cwd) =>
			mkdir(cwd, { recursive: true }),
		),
	);
	const cwds: Record<string, string> = { first, second, outside, nested };
	const notices: Array<[string, string]> = [];
	const services = new ServiceManager({
		stateDir: root,
		definitions: new ServiceDefinitionStore(root, async () => Object.values(cwds)),
		getSessionCwd: async (id) => cwds[id] ?? outside,
		noticeOwner: (id, text) => {
			notices.push([id, text]);
		},
	});
	cleanup.push(() => services.stopAll());
	const ctx = {
		services,
		socket: {},
		hub: { isSubscribed: () => true, broadcastSessionEvent: () => undefined },
	} as unknown as DispatchContext;
	const rpc = (command: ClientCommand) => dispatch(command, ctx);
	const start = (sessionId: string, jobTimeoutMs?: number) =>
		services.start({
			sessionId,
			name: sessionId,
			command: "sleep 30",
			boundCwd: cwds[sessionId] ?? outside,
			cwd: cwds[sessionId] ?? outside,
			jobTimeoutMs,
		});
	return { root, first, second, rpc, start, notices };
}

test("lists only visible records, including finished records across worktrees", async () => {
	const { rpc, start } = await fixture();
	const one = await start("first");
	const two = await start("second");
	await start("outside");
	await rpc({ command: "stopService", sessionId: "first", serviceId: one.id });
	for (const sessionId of ["first", "second"]) {
		const result = (await rpc({ command: "listServices", sessionId })) as {
			services: Array<{ id: string; projectId?: string }>;
			projectId?: string;
		};
		expect(result.services.map(({ id }) => id).sort()).toEqual([one.id, two.id].sort());
		expect(result.projectId).toBe(one.projectId);
	}
});

test("reads and searches a visible service log from another worktree", async () => {
	const { rpc, start } = await fixture();
	const service = await start("first");
	const request = { command: "serviceLogs", sessionId: "second", serviceId: service.id } as const;
	if (!service.logPath) throw new Error("expected a service log");
	await Bun.write(service.logPath, "alpha\nbeta\nalphabet\n");
	expect(await rpc({ ...request, tail: 1 })).toEqual({ output: "alphabet" });
	expect(await rpc({ ...request, pattern: "^alpha" })).toEqual({ output: "1: alpha\n3: alphabet" });
	await expect(rpc({ ...request, sessionId: "outside" })).rejects.toThrow("no visible service");
});

test("a non-owner can stop a visible service as the user and notify its owner", async () => {
	const { rpc, start, notices } = await fixture();
	const service = await start("first");
	expect(
		await rpc({ command: "stopService", sessionId: "second", serviceId: service.id }),
	).toMatchObject({ service: { stoppedBy: { by: "user" } } });
	expect(notices).toEqual([["first", expect.stringContaining("stopped by the user")]]);
});

test("rejects restarting another worktree's finished job", async () => {
	const { rpc, start } = await fixture();
	const job = await start("first", 60_000);
	await rpc({ command: "stopService", sessionId: "first", serviceId: job.id });
	await expect(
		rpc({ command: "restartService", sessionId: "second", serviceId: job.id }),
	).rejects.toThrow("only services can restart");
});

test("shares saved definitions and starts them in the requesting worktree", async () => {
	const { rpc, second } = await fixture();
	const definition = { id: randomUUID(), name: "Web", command: "sleep 30" };
	await rpc({ command: "saveServiceDefinition", sessionId: "first", definition });
	expect(await rpc({ command: "listServiceDefinitions", sessionId: "second" })).toEqual({
		definitions: [definition],
	});
	expect(
		await rpc({ command: "startService", sessionId: "second", definitionId: definition.id }),
	).toMatchObject({ service: { cwd: second } });
});

test("starts a definition saved from a subdirectory in the matching worktree subdirectory", async () => {
	const { rpc, second } = await fixture();
	const definition = { id: randomUUID(), name: "Web", command: "sleep 30" };
	await rpc({ command: "saveServiceDefinition", sessionId: "nested", definition });
	expect(
		await rpc({ command: "startService", sessionId: "second", definitionId: definition.id }),
	).toMatchObject({ service: { cwd: join(second, "packages", "web") } });
});

test("migrates cwd-keyed definitions from another worktree without discarding unknown cwd keys", async () => {
	const { root, first, rpc } = await fixture();
	const definition = { id: randomUUID(), name: "Web", command: "sleep 30" };
	const legacyPath = (cwd: string) =>
		join(root, "mica", "services", `${createHash("sha256").update(cwd).digest("hex")}.json`);
	await Bun.write(legacyPath(join(first, "packages", "web")), JSON.stringify([definition]));
	const missing = legacyPath(join(root, "removed"));
	await Bun.write(missing, JSON.stringify([definition]));
	expect(await rpc({ command: "listServiceDefinitions", sessionId: "second" })).toEqual({
		definitions: [{ ...definition, cwd: join("packages", "web") }],
	});
	await rpc({
		command: "deleteServiceDefinition",
		sessionId: "second",
		definitionId: definition.id,
	});
	expect(await rpc({ command: "listServiceDefinitions", sessionId: "first" })).toEqual({
		definitions: [],
	});
	expect(await Bun.file(missing).json()).toEqual([definition]);
});
