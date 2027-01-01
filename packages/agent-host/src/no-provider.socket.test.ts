import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost } from "./client.ts";
import { createHostRuntime } from "./host.ts";
import { serveHost } from "./socket-server.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/* Pi's own wording, so a new version of Pi that words it differently fails here. */
test("a session without a provider has no model, and its error leaves out Pi's /login", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-no-provider-"));
	cleanups.push(() => rm(cwd, { recursive: true, force: true }));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	// Whoever runs this can have a key or a cloud login in the environment, which is a provider.
	modelRuntime.getAvailableSnapshot = () => [];
	modelRuntime.hasConfiguredAuth = () => false;
	modelRuntime.checkAuth = async () => undefined;
	const runtime = await createHostRuntime({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime,
		settingsManager: SettingsManager.inMemory({}),
		extensions: { memory: false, marketplace: false, subagents: false, mcp: false, web: false },
	});
	cleanups.push(() => runtime.shutdown());
	const server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
	cleanups.push(() => server.stop());
	const client = await connectHost({ socketPath: server.socketPath, onAdmission: grantAdmission });
	cleanups.push(async () => client.close());
	const session = client.session("s");
	const notices: string[] = [];
	session.onEvent((event) => {
		if (event.type === "extension.notice") notices.push(event.message);
	});
	await session.open({ cwd, tools: [] });

	const state = await session.send<"state">({ type: "session.state" });
	expect(state.kind === "state" && state.state.model).toBeUndefined();
	const refusal = () =>
		session.send({ type: "session.prompt", text: "hello" }).then(
			() => "",
			(cause: Error) => cause.message,
		);
	const error = await refusal();
	expect(error).toContain("No API key found");
	modelRuntime.isUsingOAuth = () => true;
	const expired = await refusal();
	expect(expired).toContain("Authentication failed");
	expect(notices.join()).toContain("No models available");
	for (const text of [error, expired, ...notices]) expect(text).not.toMatch(/\/login|\.md/);
}, 30_000);
