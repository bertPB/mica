import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	calculateCost,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	normalizeContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { SessionStore } from "../../server/src/sessions/store.ts";
import { cacheHealth } from "./cache-health.ts";

const vendorRoot = new URL(
	".",
	import.meta.resolve("@earendil-works/pi-coding-agent/package.json"),
);
const { CacheWarmer } = await import(new URL("dist/core/cache-warmer.js", vendorRoot).href);

test("prepared retention, handoff and tier pricing are attached to responses without extra entries", async () => {
	const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({
		provider: "cache-faux",
		api: "cache-faux",
		models: [
			{
				id: "one",
				name: "One",
				contextWindow: 200000,
				maxTokens: 8192,
				cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 },
			},
		],
	});
	faux.setResponses([fauxAssistantMessage([fauxText("ok")], { stopReason: "stop" })]);
	runtime.registerNativeProvider(faux.provider);
	const model = runtime.getModel("cache-faux", "one");
	if (!model) throw new Error("Missing faux model");
	Object.assign(model, {
		promptCache: { short: 300, long: 3600 },
		cost: {
			...model.cost,
			tiers: [{ inputTokensAbove: 1, input: 3, output: 3, cacheRead: 0.3, cacheWrite: 3.75 }],
		},
	});
	const auth = spyOn(runtime, "getAuth").mockResolvedValue({
		auth: { apiKey: "test" },
		env: { PI_CACHE_RETENTION: "long" },
	} as never);
	const directory = await mkdtemp(join(tmpdir(), "cache-vendor-"));
	const manager = SessionManager.create(process.cwd(), directory);
	const { session } = await createAgentSession({
		modelRuntime: runtime,
		model,
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
		noTools: "all",
	});
	try {
		const user = manager.appendMessage({ role: "user", content: "before", timestamp: 0 });
		manager.appendCompaction(
			"Inherited handoff summary",
			user,
			100,
			{ mica: { method: "handoff" } },
			true,
		);
		const context = normalizeContext({
			messages: [{ role: "user" as const, content: "Inherited handoff summary", timestamp: 0 }],
		});
		const before = manager.getEntries().length;
		const stream = await session.agent.streamFunction(model, context, {
			sessionId: manager.getSessionId(),
		});
		const response = await stream.result();
		expect(manager.getEntries()).toHaveLength(before);
		manager.appendMessage(response);
		const health = cacheHealth(manager.getBranch(), Date.now());
		expect(health.ttlMs).toBe(3600000);
		expect(health.context?.inheritedHandoff).toBe(7);
		if (!health.context) throw new Error("Missing cache context");
		const size =
			health.context.instructions +
			health.context.tools +
			health.context.conversation +
			(health.context.inheritedHandoff ?? 0);
		const expected = calculateCost(model, {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: size,
			cacheWrite1h: size,
			totalTokens: size,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(health.estimatedRebuildCost).toBe(expected.total);
		expect(expected.total).toBe((size * 6) / 1_000_000);
		expect(manager.getEntries().some((entry) => entry.type === "model_change")).toBe(true);
		for (const cacheRead of [100, 0]) {
			manager.appendMessage({
				...response,
				timestamp: Date.now(),
				usage: { ...response.usage, cacheRead },
			});
		}
		expect(cacheHealth(manager.getBranch(), Date.now()).reason).toEqual({
			evidence: "inferred",
			name: "cache-read drop without an observed cause",
		});
		expect(
			manager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === "mica.cache-request"),
		).toBe(false);
		const original = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		manager.appendMessage(response);
		await session.navigateTree(original);
		expect(manager.getLeafId()).toBe(manager.getEntry(original)?.parentId ?? null);
		expect(
			manager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === "mica.cache-navigation"),
		).toBe(false);
		const edited = manager.appendMessage({ role: "user", content: "edited", timestamp: 2 });
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const reopened = SessionManager.open(file);
		expect(reopened.getEntry(edited)?.parentId).toBe(manager.getEntry(original)?.parentId);
		const resumed = await createAgentSession({
			modelRuntime: runtime,
			model,
			sessionManager: reopened,
			settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
			noTools: "all",
		});
		try {
			faux.setResponses([
				fauxAssistantMessage([fauxText("edited response")], { stopReason: "stop" }),
			]);
			const next = await resumed.session.agent.streamFunction(
				model,
				normalizeContext({ messages: [{ role: "user", content: "edited", timestamp: 2 }] }),
				{ sessionId: reopened.getSessionId() },
			);
			reopened.appendMessage(await next.result());
			expect(cacheHealth(reopened.getBranch(), Date.now()).reason).toEqual({
				evidence: "observed",
				name: "branch",
			});
			expect(cacheHealth(SessionManager.open(file).getBranch(), Date.now()).reason).toEqual({
				evidence: "observed",
				name: "branch",
			});
			const store = new SessionStore({ sessionsRoot: directory, readInWorker: false });
			try {
				const points = await store.readBranchPoints(file);
				expect(points.find((point) => point.entryId === edited)?.branch).toMatchObject({
					position: 2,
					total: 2,
					previousEntryId: manager
						.getEntries()
						.findLast((entry) => entry.type === "message" && entry.message.role === "assistant")
						?.id,
				});
			} finally {
				store.close();
			}
		} finally {
			resumed.session.dispose();
		}
	} finally {
		auth.mockRestore();
		session.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});

test("late warming after prefix replacement preserves usage without freshness", async () => {
	const manager = SessionManager.inMemory(process.cwd());
	let finish!: (value: unknown) => void;
	const result = new Promise((resolve) => {
		finish = resolve;
	});
	const warmer = new CacheWarmer(
		{ streamSimple: () => ({ result: () => result }) },
		manager,
		() => "streaming",
		async () => "warm",
	);
	const model = {
		provider: "test",
		id: "one",
		promptCache: { short: 300 },
		cost: { input: 3, output: 1, cacheRead: 0.3, cacheWrite: 3.75 },
	};
	const request = { model, context: { messages: [] }, options: {} };
	warmer.start(request, () => true);
	const run = warmer.run;
	const pending = warmer.refresh(run);
	await Promise.resolve();
	warmer.start(request, () => true);
	finish({
		stopReason: "stop",
		provider: "test",
		model: "one",
		usage: {
			input: 0,
			output: 1,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 101,
			cost: { input: 0, output: 0.001, cacheRead: 0.003, cacheWrite: 0, total: 0.004 },
		},
	});
	await pending;
	warmer.stop("test complete");
	const usage = manager.getEntries().find((entry) => entry.type === "usage");
	expect(usage).toMatchObject({ kind: "cache_warm", note: "stale prefix" });
	expect(cacheHealth(manager.getBranch(), Date.now()).lastRefreshAt).toBeNull();
});
