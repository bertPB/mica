import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HostRuntime, serveHost } from "@mica/agent-host";
import type { SessionState } from "@mica/protocol";
import { HOST_PROTOCOL_VERSION } from "../../../agent-host/src/wire.ts";
import { HostPool, socketPathFor } from "./host-pool.ts";

test("adopts a compatible host without recovery capability and keeps ordinary commands usable", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "old-host-"));
	const agentDir = join(cwd, "agent");
	const runDir = join(cwd, "run");
	let spawns = 0;
	let recoveryCommands = 0;
	const runtime: HostRuntime = {
		hello: () => ({
			protocolVersion: HOST_PROTOCOL_VERSION,
			pid: process.pid,
			cwd,
			sessions: ["root"],
		}),
		sessions: () => [{ sessionKey: "root", streaming: false }],
		handle: async (command) => {
			if (command.type === "session.state")
				return { kind: "state", state: { sessionId: "root" } as SessionState };
			if (
				command.type === "session.previewWorkflowRecovery" ||
				command.type === "session.resumeWorkflow"
			)
				recoveryCommands++;
			return { kind: "ok" };
		},
		resolveToolCall: () => {},
		resolveApproval: () => {},
		onPush: () => () => {},
		shutdown: async () => {},
	};
	const startup = { processStartMs: 0, importsDoneMs: 1, importsCpuMs: 0.5, runtimeCreatedMs: 2 };
	const server = await serveHost({
		runtime,
		socketPath: socketPathFor(cwd, agentDir, runDir),
		startup,
	});
	let acquiredStartup: unknown;
	const pool = new HostPool({
		agentDir,
		runDir,
		onHostAcquired: (report) => {
			acquiredStartup = report.startup;
		},
		hostCommand: ["unused"],
		spawn: () => {
			spawns++;
			throw new Error("Must adopt the existing host");
		},
	});
	try {
		const adopted = await pool.acquire(cwd, "root");
		const hello = await adopted.client.connect();
		expect(hello.protocolVersion).toBe(HOST_PROTOCOL_VERSION);
		expect(hello.startup).toEqual({ ...startup, socketListeningMs: expect.any(Number) });
		expect(hello.startup?.socketListeningMs).toBeGreaterThan(startup.runtimeCreatedMs);
		expect(acquiredStartup).toEqual(hello.startup);
		expect(hello.capabilities).toBeUndefined();
		const session = adopted.client.session("root");
		expect((await session.send<"state">({ type: "session.state" })).state.sessionId).toBe("root");
		await expect(
			session.send({ type: "session.previewWorkflowRecovery", runId: "wf_saved" }),
		).rejects.toThrow("Restart host to enable recovery");
		await expect(
			session.send({ type: "session.resumeWorkflow", runId: "wf_saved", mode: "continue" }),
		).rejects.toThrow("Restart host to enable recovery");
		expect(recoveryCommands).toBe(0);
		expect(spawns).toBe(0);
	} finally {
		await pool.close();
		await server.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});
