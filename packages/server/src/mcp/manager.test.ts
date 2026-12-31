import { expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpCheckResultSchema } from "@mica/protocol";
import { type createOAuthRuntime, McpServerManager } from "pi-mcp-adapter/management";
import { McpConfigStore } from "./config.ts";
import { fixturePid, mcpFixture, pidGone, waitUntil } from "./fixture.ts";
import { McpManagement } from "./manager.ts";

test("directory checks report tools and structured configuration failures", async () => {
	const fixture = mcpFixture();
	const manager = new McpManagement(fixture.agentDir);
	const owner = {};
	try {
		const connected = McpCheckResultSchema.parse(
			await manager.check(fixture.root, "demo", undefined, owner),
		);
		expect(connected.status).toBe("connected");
		expect(connected.toolCount).toBe(1);
		expect(pidGone(await fixturePid(fixture.pidPath))).toBe(true);
		for (const [definition, code, field] of [
			[{ command: 42 }, "invalid-config", "command"],
			[{ command: process.execPath, args: 42 }, "invalid-config", "args"],
			[{ url: "not-a-url" }, "invalid-config", "url"],
			[{}, "invalid-config", "command/url/socket"],
			[{ command: "mica-test-no-such-executable" }, "executable-not-found", undefined],
			[
				{ command: process.execPath, args: ["$env:MICA_TEST_MISSING_MCP_VARIABLE_65EC"] },
				"missing-env",
				undefined,
			],
		] as const) {
			fixture.write(definition);
			const checked = McpCheckResultSchema.parse(
				await manager.check(fixture.root, "demo", undefined, owner),
			);
			expect(checked.diagnostics[0]).toMatchObject({
				code,
				action: "edit-config",
				...(field ? { field } : {}),
			});
		}
		const missing = await manager.check(fixture.root, "missing", undefined, owner);
		expect(missing.diagnostics[0]?.code).toBe("invalid-config");
	} finally {
		await manager.stop();
		fixture.cleanup();
	}
});

test("Chat directory checks accept the shared inventory revision before any session exists", async () => {
	const fixture = mcpFixture();
	const cwd = join(fixture.agentDir, ".mica", "chat");
	mkdirSync(cwd, { recursive: true });
	const store = new McpConfigStore({ agentDir: fixture.agentDir });
	const manager = new McpManagement(fixture.agentDir);
	try {
		const inventory = store.inventory(cwd);
		const checked = await manager.check(cwd, "demo", inventory.revision, {});
		expect(checked).toMatchObject({ status: "connected", toolCount: 1 });
	} finally {
		await manager.stop();
		fixture.cleanup();
	}
});

for (const mode of ["timeout", "cancel", "disconnect", "stop"] as const) {
	test(`in-flight ${mode} waits for child cleanup`, async () => {
		const fixture = mcpFixture();
		fixture.write(fixture.definition("hang"));
		const manager = new McpManagement(fixture.agentDir, mode === "timeout" ? 500 : 10_000);
		const owner = {};
		const id = crypto.randomUUID();
		try {
			const pending = manager.check(fixture.root, "demo", undefined, owner, id);
			const pid = await fixturePid(fixture.pidPath);
			if (mode === "cancel") {
				expect(await manager.cancel(id, {})).toEqual({ cancelled: false });
				await expect(manager.check(fixture.root, "demo", undefined, {}, id)).rejects.toThrow(
					"already active",
				);
				expect(await manager.cancel(id, owner)).toEqual({ cancelled: true });
			} else if (mode === "disconnect") await manager.cancelForOwner(owner);
			else if (mode === "stop") await manager.stop();
			const result = await pending;
			expect(result.checkId).toBe(id);
			expect(result.diagnostics[0]?.code).toBe(mode === "timeout" ? "timeout" : "cancelled");
			expect(result.status).toBe(mode === "timeout" ? "failed" : "cancelled");
			expect(pidGone(pid)).toBe(true);
		} finally {
			await manager.stop();
			fixture.cleanup();
		}
	});
}

function authFixture() {
	type Runtime = ReturnType<typeof createOAuthRuntime>;
	const states = new Map<Runtime, string>();
	const released: Runtime[] = [];
	let cleanupGate: Promise<void> | undefined;
	const auth = {
		createOAuthRuntime(signal = new AbortController().signal): Runtime {
			return { signal };
		},
		async startAuth(
			_name: string,
			_url: string,
			_definition?: unknown,
			options?: { runtime?: Runtime },
		) {
			const runtime = options?.runtime;
			if (!runtime) throw new Error("missing runtime");
			const state = crypto.randomUUID();
			states.set(runtime, state);
			return { authorizationUrl: `http://127.0.0.1/authorize?state=${state}` };
		},
		async completeAuthFromInput(_name: string, input: string, options?: { runtime?: Runtime }) {
			if (
				!options?.runtime ||
				new URL(input).searchParams.get("state") !== states.get(options.runtime)
			)
				throw new Error("wrong state");
			return "authenticated" as const;
		},
		async shutdownOAuth(runtime?: Runtime) {
			await cleanupGate;
			if (runtime) {
				states.delete(runtime);
				released.push(runtime);
			}
		},
	};
	return {
		auth,
		states,
		released,
		gate: (promise: Promise<void>) => {
			cleanupGate = promise;
		},
	};
}

test("auth ownership, callback state, completion, cancel, expiry and revision invalidation", async () => {
	const fixture = mcpFixture();
	fixture.write({ url: "http://127.0.0.1/mcp" });
	const fake = authFixture();
	const manager = new McpManagement(fixture.agentDir, 1000, 1000, fake.auth);
	const owner = {};
	try {
		const flow = await manager.start(fixture.root, "demo", undefined, owner);
		expect(await manager.cancel(flow.flowId, {})).toEqual({ cancelled: false });
		await expect(
			manager.submit(flow.flowId, "http://127.0.0.1/callback?state=wrong&code=code", {}),
		).rejects.toThrow("no longer active");
		expect(fake.released).toHaveLength(0);
		await expect(
			manager.submit(flow.flowId, "http://127.0.0.1/callback?state=wrong&code=code", owner),
		).rejects.toThrow("different sign-in attempt");
		expect(fake.released).toHaveLength(0);
		if (flow.status !== "pending") throw new Error("Expected pending flow");
		const state = new URL(flow.authorizationUrl).searchParams.get("state");
		const complete = await manager.submit(
			flow.flowId,
			`http://127.0.0.1/callback?state=${state}&code=code`,
			owner,
		);
		expect(complete.status).toBe("complete");
		const cancelled = await manager.start(fixture.root, "demo", undefined, owner);
		expect(await manager.cancel(cancelled.flowId, owner)).toEqual({ cancelled: true });
		await manager.start(fixture.root, "demo", undefined, owner);
		await manager.cancelForOwner(owner);
		expect(fake.states.size).toBe(0);
		const invalidated = await manager.start(fixture.root, "demo", undefined, owner);
		fixture.write({ url: "http://127.0.0.1/changed" });
		await waitUntil(() => fake.states.size === 0);
		expect(await manager.cancel(invalidated.flowId, owner)).toEqual({ cancelled: false });
		await manager.start(fixture.root, "demo", undefined, owner);
		await waitUntil(() => fake.states.size === 0);
		expect(fake.released.every((runtime) => runtime.signal.aborted)).toBe(true);
	} finally {
		await manager.stop();
		fixture.cleanup();
	}
});

test("stop awaits auth storage and callback release already in progress", async () => {
	const fixture = mcpFixture();
	fixture.write({ url: "http://127.0.0.1/mcp" });
	const fake = authFixture();
	const manager = new McpManagement(fixture.agentDir, 1000, 10_000, fake.auth);
	const gate = Promise.withResolvers<void>();
	try {
		const owner = {};
		const flow = await manager.start(fixture.root, "demo", undefined, owner);
		fake.gate(gate.promise);
		const cancelling = manager.cancel(flow.flowId, owner);
		let stopped = false;
		const pending = manager.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(10);
		expect(stopped).toBe(false);
		gate.resolve();
		await pending;
		expect(await cancelling).toEqual({ cancelled: true });
		expect(fake.states.size).toBe(0);
		await manager.stop();
	} finally {
		gate.resolve();
		await manager.stop();
		fixture.cleanup();
	}
});

test("already authenticated and client credentials flows complete without retaining resources", async () => {
	const fixture = mcpFixture();
	fixture.write({ url: "https://example.com/mcp" });
	const fake = authFixture();
	fake.auth.startAuth = async () => ({ authorizationUrl: "" });
	const manager = new McpManagement(fixture.agentDir, 1000, 1000, fake.auth);
	try {
		const flow = await manager.start(fixture.root, "demo", undefined, {});
		expect(flow.status).toBe("complete");
		expect(fake.released).toHaveLength(1);
		expect(await manager.cancel(flow.flowId, {})).toEqual({ cancelled: false });
	} finally {
		await manager.stop();
		fixture.cleanup();
	}
});

test("unsupported OAuth registration explains configuration options and releases the flow", async () => {
	const fixture = mcpFixture();
	fixture.write({ url: "https://example.com/mcp" });
	const fake = authFixture();
	const start = fake.auth.startAuth;
	fake.auth.startAuth = async () => {
		throw new Error("Incompatible auth server: does not support dynamic client registration");
	};
	const manager = new McpManagement(fixture.agentDir, 1000, 1000, fake.auth);
	const owner = {};
	try {
		await expect(manager.start(fixture.root, "demo", undefined, owner)).rejects.toThrow(
			"Configure an OAuth client ID or a bearer token in Edit configuration",
		);
		expect(fake.released).toHaveLength(1);
		fake.auth.startAuth = async () => {
			throw new Error("access_token=must-not-be-shown");
		};
		await expect(manager.start(fixture.root, "demo", undefined, owner)).rejects.toThrow(
			/^MCP sign in could not start$/,
		);
		fake.auth.startAuth = start;
		expect((await manager.start(fixture.root, "demo", undefined, owner)).status).toBe("pending");
	} finally {
		await manager.stop();
		fixture.cleanup();
	}
});

test("management checks force debug off and accept adapter-interpolated working directories", async () => {
	const fixture = mcpFixture();
	const manager = new McpManagement(fixture.agentDir);
	const original = McpServerManager.prototype.connect;
	const connect = spyOn(McpServerManager.prototype, "connect").mockImplementation(function (
		this: McpServerManager,
		name,
		definition,
		signal,
	) {
		expect(definition.debug).toBe(false);
		return original.call(this, name, definition, signal);
	});
	const key = "MICA_MCP_CHECK_CWD";
	const previous = process.env[key];
	process.env[key] = fixture.root;
	try {
		for (const cwd of [`$env:${key}`, "~"]) {
			fixture.write({ ...fixture.definition(), debug: true, cwd });
			const result = await manager.check(fixture.root, "demo", undefined, {});
			expect(result.status).toBe("connected");
		}
		expect(connect).toHaveBeenCalledTimes(2);
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
		await manager.stop();
		fixture.cleanup();
		connect.mockRestore();
	}
});
