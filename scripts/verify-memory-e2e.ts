/**
 * Memory through a real agent host: off means no tools and no database, and by default
 * the model's own commit_memory and search_memory calls save and find a fact.
 * Runs under a scratch agent directory, leaving the real database untouched.
 * Run: bun run scripts/verify-memory-e2e.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type Context,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "../packages/agent-host/node_modules/@earendil-works/pi-ai";
import {
	ModelRuntime,
	SettingsManager,
} from "../packages/agent-host/node_modules/@earendil-works/pi-coding-agent";
import { standaloneAdmission } from "../packages/agent-host/src/admission-fixture.ts";
import { createHostRuntime } from "../packages/agent-host/src/host.ts";
import { memoryDatabasePath, readMemoryArchive } from "../packages/agent-host/src/memory.ts";

const SCRATCH = join(dirname(import.meta.dir), ".spike-scratch", "memory-e2e");
const agentDir = join(SCRATCH, "agent");
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(agentDir, { recursive: true });
/* No server here to grant provider requests, so every one is granted locally. */
standaloneAdmission();

const modelRuntime = await ModelRuntime.create({
	authPath: join(agentDir, "auth.json"),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
const faux = fauxProvider({
	provider: "faux",
	api: "faux",
	models: [
		{
			id: "faux-1",
			name: "Faux 1",
			contextWindow: 200_000,
			maxTokens: 8_192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
});
modelRuntime.registerNativeProvider(faux.provider);

const absentAgentDir = join(SCRATCH, "absent-agent");
assert.equal(readMemoryArchive(absentAgentDir).summary, "No memories have been saved");
assert.equal(existsSync(absentAgentDir), false);
process.env.MICA_MEMORY = "off";
try {
	const offHost = await createHostRuntime({
		cwd: SCRATCH,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory({ defaultProvider: "faux", defaultModel: "faux-1" }),
		extensions: { subagents: false, mcp: false, web: false, marketplace: false },
	});
	try {
		await offHost.handle({
			type: "session.open",
			sessionKey: "off",
			cwd: SCRATCH,
			model: { provider: "faux", modelId: "faux-1" },
			tools: ["read"],
		});
		const tools = await offHost.handle({
			type: "session.setReadOnly",
			sessionKey: "off",
			readOnly: false,
		});
		assert.equal(tools.kind, "toolNames");
		if (tools.kind === "toolNames") {
			assert.ok(!tools.names.includes("search_memory"));
			assert.ok(!tools.names.includes("commit_memory"));
		}
		assert.equal(existsSync(memoryDatabasePath(agentDir)), false);
	} finally {
		await offHost.shutdown();
	}
} finally {
	/* The second host tests the default, whatever the caller had set. */
	delete process.env.MICA_MEMORY;
}

const FACT = "The deploy target for this project is the NAS called kappa.";
const toolResults = (context: Context): string[] =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
			: [],
	);
let found: unknown;

const host = await createHostRuntime({
	cwd: SCRATCH,
	agentDir,
	modelRuntime,
	settingsManager: SettingsManager.inMemory({
		defaultProvider: "faux",
		defaultModel: "faux-1",
		defaultThinkingLevel: "off",
	}),
	extensions: { subagents: false, mcp: false, web: false, marketplace: false },
});

try {
	await host.handle({
		type: "session.open",
		sessionKey: "s",
		cwd: SCRATCH,
		model: { provider: "faux", modelId: "faux-1" },
		tools: ["read"],
	});
	await host.handle({ type: "session.setReadOnly", sessionKey: "s", readOnly: false });
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("commit_memory", { content: FACT }, { id: "commit" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(
			[fauxToolCall("search_memory", { query: "where do we deploy?" }, { id: "search" })],
			{ stopReason: "toolUse" },
		),
		(context) => {
			found = JSON.parse(toolResults(context).at(-1) ?? "null");
			return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
		},
	]);
	await host.handle({ type: "session.prompt", sessionKey: "s", text: "Remember the target." });
	console.log("search:", JSON.stringify(found));
	assert.ok(
		(found as { hits?: Array<{ content: string }> }).hits?.some((hit) => hit.content === FACT),
	);

	const databasePath = memoryDatabasePath(agentDir);
	const archivePaths = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`].filter(
		existsSync,
	);
	const before = archivePaths.map((path) => ({
		bytes: readFileSync(path),
		mtime: statSync(path).mtimeMs,
	}));
	const saved = readMemoryArchive(agentDir).hits.find((hit) => hit.content === FACT);
	assert.ok(saved);
	assert.equal(readMemoryArchive(agentDir, saved.id).hits[0]?.content, FACT);
	for (const [index, path] of archivePaths.entries()) {
		assert.deepEqual(readFileSync(path), before[index]?.bytes);
		assert.equal(statSync(path).mtimeMs, before[index]?.mtime);
	}
	console.log("memory e2e OK");
} finally {
	await host.shutdown();
	rmSync(SCRATCH, { recursive: true, force: true });
}
