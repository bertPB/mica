import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
	CompactOptions,
	ExtensionAPI,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	AdmissionClient,
	admissionGate,
	setAdmissionClient,
	setRootAdmissionGate,
} from "./admission.ts";
import {
	compactionExtension,
	compactionMethod,
	type MicaCompactionDetails,
	markOwnTrigger,
	relabelCompactionEvent,
} from "./compaction.ts";
import { withCompactionDetails } from "./messages.ts";
import type { AdmissionPush } from "./wire.ts";

type Handler = (...args: unknown[]) => Promise<unknown>;

function load(settings?: SettingsManager) {
	const commands: Record<string, Handler> = {};
	const handlers: Record<string, Handler> = {};
	const tools: Record<string, { execute: Handler }> = {};
	const appended: { customType: string; data: unknown }[] = [];
	const pi = {
		registerCommand: (name: string, options: { handler: Handler }) => {
			commands[name] = options.handler;
		},
		registerTool: (tool: { name: string; execute: Handler }) => {
			tools[tool.name] = tool;
		},
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		on: (name: string, handler: Handler) => {
			handlers[name] = handler;
		},
	} as unknown as ExtensionAPI;
	void compactionExtension(settings)(pi);
	return { commands, handlers, tools, appended };
}

function settingsWith(method: unknown, scope: "global" | "project" = "global"): SettingsManager {
	const value = { mica: { compaction: { method } } };
	return {
		getGlobalSettings: () => (scope === "global" ? value : {}),
		getProjectSettings: () => (scope === "project" ? value : {}),
	} as unknown as SettingsManager;
}

const vision = {
	api: "anthropic-messages",
	id: "claude-sonnet-4-5",
	provider: "anthropic",
	input: ["text", "image"],
};
const textOnly = { ...vision, id: "some-text-model", input: ["text"] };

function history(turns: number, tag: string): unknown[] {
	const messages: unknown[] = [];
	for (let turn = 0; turn < turns; turn++) {
		messages.push({ role: "user", content: `${tag} question ${turn}`, timestamp: turn });
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: `${tag} answer ${turn} `.repeat(200) }],
			timestamp: turn,
		});
	}
	return messages;
}

function compactEvent(
	messages: unknown[],
	branchEntries: unknown[] = [],
	signal = new AbortController().signal,
) {
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "kept",
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 90_000,
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries,
		reason: "threshold",
		willRetry: false,
		signal,
	};
}

type CompactionReturn = {
	compaction?: { summary: string; details?: { mica?: MicaCompactionDetails } };
};

describe("choosing a method", () => {
	test("the default, legacy values and unknown values select checkpoint", () => {
		expect(compactionMethod(undefined)).toBe("checkpoint");
		for (const value of ["auto", "handoff", "snapcompact", "sideways"]) {
			expect(compactionMethod(settingsWith(value))).toBe("checkpoint");
		}
		expect(compactionMethod(settingsWith("summary"))).toBe("summary");
		expect(compactionMethod(settingsWith("summary", "project"))).toBe("summary");
	});

	test("the summary method leaves the compaction to Pi", async () => {
		const { handlers } = load(settingsWith("summary"));
		expect(
			await handlers.session_before_compact?.(compactEvent(history(3, "x")), { model: vision }),
		).toBeUndefined();
	});

	test("an aborted compaction falls back rather than committing", async () => {
		const { handlers } = load();
		const controller = new AbortController();
		controller.abort();
		const result = await handlers.session_before_compact?.(
			compactEvent(history(3, "x"), [], controller.signal),
			{ model: vision },
		);
		expect(result).toBeUndefined();
	});

	test("a fault falls back to Pi's summary instead of failing the turn", async () => {
		const { handlers } = load();
		const broken = compactEvent(history(3, "x"));
		broken.preparation.firstKeptEntryId = "";
		expect(await handlers.session_before_compact?.(broken, { model: vision })).toBeUndefined();
	});
});

describe("expanding an archive into the request", () => {
	async function contextFor(model: unknown) {
		const compaction = {
			summary: "Previous conversation",
			details: {
				mica: {
					method: "snapcompact",
					archive: {
						version: 1,
						text: `¶user: first\n\n¶think: HIDDEN\nREASONING\n\n¶ai: ${"a".repeat(9_000)}MIDDLE${"b".repeat(9_000)} last`,
						truncatedChars: 0,
					},
				},
			},
		};
		const { handlers } = load();
		const entry = {
			type: "compaction",
			id: "c1",
			summary: compaction?.summary,
			details: compaction?.details,
		};
		const messages = [
			{
				role: "compactionSummary",
				summary: compaction?.summary,
				tokensBefore: 90_000,
				timestamp: 5,
			},
			{ role: "user", content: "and now?", timestamp: 6 },
		];
		const result = (await handlers.context?.(
			{ type: "context", messages },
			{ model, sessionManager: { getBranch: () => [entry] } },
		)) as { messages: { role: string; content: { type: string; text?: string }[] }[] } | undefined;
		return result?.messages;
	}

	test("both readers get text edges, without archived Anthropic thinking", async () => {
		for (const model of [vision, textOnly]) {
			const messages = await contextFor(model);
			expect(messages?.[0]?.role).toBe("user");
			const content = messages?.[0]?.content ?? [];
			expect(content.every((part) => part.type === "text")).toBe(true);
			const text = content.map((part) => part.text).join("\n");
			for (const visible of ["¶user: first", "last", "search_history"])
				expect(text).toContain(visible);
			for (const hidden of ["MIDDLE", "HIDDEN", "REASONING"]) expect(text).not.toContain(hidden);
			expect(messages?.[1]).toMatchObject({ content: "and now?" });
		}
	});

	test("a summary Pi wrote itself is left alone", async () => {
		const { handlers } = load();
		const result = await handlers.context?.(
			{
				type: "context",
				messages: [{ role: "compactionSummary", summary: "text", tokensBefore: 1 }],
			},
			{
				model: vision,
				sessionManager: { getBranch: () => [{ type: "compaction", id: "c", summary: "text" }] },
			},
		);
		expect(result).toBeUndefined();
	});
});

describe("the divider's details", () => {
	test("a summary picks up the method and frame count from its own entry", () => {
		const enriched = withCompactionDetails(
			[{ role: "compactionSummary", summary: "B", tokensBefore: 1 }, { role: "user" }],
			[
				{ type: "compaction", summary: "A", details: { mica: { method: "other" } } },
				{
					type: "compaction",
					summary: "B",
					details: { mica: { method: "snapcompact", frames: 3 } },
				},
			],
		);
		expect(enriched[0]).toMatchObject({
			details: { mica: { method: "snapcompact", frames: 3 } },
		});
		expect(enriched[1]).toEqual({ role: "user" });
	});
});

type CommandContext = { compacted: CompactOptions[]; notices: string[]; ctx: unknown };

function commandContext(idle: boolean): CommandContext {
	const compacted: CompactOptions[] = [];
	const notices: string[] = [];
	return {
		compacted,
		notices,
		ctx: {
			isIdle: () => idle,
			compact: (options: CompactOptions) => compacted.push(options),
			ui: { notify: (message: string) => notices.push(message) },
		},
	};
}

describe("/compact", () => {
	test("passes what follows the command as the summary's instructions", async () => {
		const { ctx, compacted } = commandContext(true);
		await load().commands.compact?.("  keep the migration plan ", ctx);
		expect(compacted).toHaveLength(1);
		expect(compacted[0]?.customInstructions).toBe("keep the migration plan");
	});

	test("bare, it is a plain compaction", async () => {
		const { ctx, compacted } = commandContext(true);
		await load().commands.compact?.("", ctx);
		expect(compacted[0]?.customInstructions).toBeUndefined();
	});

	test("waits for a running turn rather than cutting it off", async () => {
		const { ctx, compacted, notices } = commandContext(false);
		await load().commands.compact?.("", ctx);
		expect(compacted).toHaveLength(0);
		expect(notices).toHaveLength(1);
	});
});

/** A branch of real session entries, so Pi's own context builder can read it. */
function branchOf(messages: unknown[]): unknown[] {
	return messages.map((message, index) => ({
		type: "message",
		id: `e${index}`,
		parentId: index === 0 ? null : `e${index - 1}`,
		timestamp: "2026-09-01T00:00:00.000Z",
		message,
	}));
}

function toolRun(id: string, tokens: number): unknown[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
			timestamp: 1,
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: `${id}:${"x".repeat(tokens * 4)}` }],
			timestamp: 1,
		},
	];
}

const bigHistory = [
	...toolRun("old-1", 30_000),
	...toolRun("old-2", 30_000),
	...toolRun("new", 45_000),
];

describe("eliding old tool output on each request", () => {
	test("elides once, records it, and the next request reads the record instead", async () => {
		const { handlers, appended } = load();
		const branch = branchOf(bigHistory);
		branch.unshift({
			type: "message",
			message: { micaCache: { retention: "none", ttlMs: null } },
		});
		const ctx = { model: vision, sessionManager: { getBranch: () => branch } };
		const first = (await handlers.context?.({ type: "context", messages: bigHistory }, ctx)) as {
			messages: { role: string; toolCallId?: string; content: { text: string }[] }[];
		};
		expect(appended).toEqual([{ customType: "mica.elided", data: { ids: ["old-2", "old-1"] } }]);
		const elided = first.messages.filter((message) =>
			message.content[0]?.text?.startsWith("[Output of"),
		);
		expect(elided.map((message) => message.toolCallId)).toEqual(["old-1", "old-2"]);

		branch.push({
			type: "custom",
			id: "c",
			parentId: "e5",
			customType: "mica.elided",
			data: appended[0]?.data,
		});
		const second = await handlers.context?.({ type: "context", messages: bigHistory }, ctx);
		expect(appended).toHaveLength(1);
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
	});

	test("on a warm cache it adds nothing, but still applies what was already recorded", async () => {
		const { handlers, appended } = load();
		const history = [
			...bigHistory.slice(0, 4),
			{ ...(bigHistory[4] as object), timestamp: Date.now() },
			bigHistory[5],
		];
		const branch = [
			{ type: "custom", id: "c", customType: "mica.elided", data: { ids: ["old-1"] } },
			...branchOf(history),
		];
		const ctx = { model: vision, sessionManager: { getBranch: () => branch } };
		const result = (await handlers.context?.({ type: "context", messages: history }, ctx)) as {
			messages: { toolCallId?: string; content: { text: string }[] }[];
		};
		expect(appended).toHaveLength(0);
		const elided = result.messages.filter((message) =>
			message.content[0]?.text?.startsWith("[Output of"),
		);
		expect(elided.map((message) => message.toolCallId)).toEqual(["old-1"]);
	});

	test("turned off, it leaves every result whole", async () => {
		const settings = {
			getGlobalSettings: () => ({ mica: { compaction: { pruneToolOutputs: false } } }),
			getProjectSettings: () => ({}),
		} as unknown as SettingsManager;
		const { handlers, appended } = load(settings);
		const result = await handlers.context?.(
			{ type: "context", messages: bigHistory },
			{ model: vision, sessionManager: { getBranch: () => branchOf(bigHistory) } },
		);
		expect(result).toBeUndefined();
		expect(appended).toHaveLength(0);
	});

	test("search_history finds old tool results and reads them by call id", async () => {
		const { tools } = load();
		const run = async (params: { pattern?: string; id?: string }) => {
			const result = (await tools.search_history?.execute("call", params, undefined, undefined, {
				sessionManager: { getBranch: () => branchOf(bigHistory) },
			})) as { content: { text: string }[] };
			return result.content[0]?.text;
		};
		expect(await run({ pattern: "OLD-1:" })).toContain("toolCallId=old-1");
		expect(await run({ id: "old-1" })).toContain("Call search_history again with offset");
	});

	test("search_history does not find its own earlier searches", async () => {
		const { tools } = load();
		const branch = branchOf([
			...bigHistory,
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "s1", name: "search_history", arguments: { pattern: "OLD-1:" } },
				],
				timestamp: 90,
			},
			{
				role: "toolResult",
				toolCallId: "s1",
				toolName: "search_history",
				content: [{ type: "text", text: "OLD-1: earlier hit" }],
				timestamp: 91,
			},
		] as never);
		const result = (await tools.search_history?.execute(
			"call",
			{ pattern: "OLD-1:" },
			undefined,
			undefined,
			{ sessionManager: { getBranch: () => branch } },
		)) as { content: { text: string }[] };
		const text = result.content[0]?.text ?? "";
		expect(text).toContain("toolCallId=old-1");
		expect(text).not.toContain("s1");
	});

	test("recall_output returns what was elided", async () => {
		const { tools } = load();
		const result = (await tools.recall_output?.execute(
			"call",
			{ id: "old-1" },
			undefined,
			undefined,
			{
				sessionManager: { getBranch: () => branchOf(bigHistory) },
			},
		)) as { content: { text: string }[] };
		const first = result.content[0]?.text ?? "";
		expect(first).toContain("old-1:");
		const next = Number(first.match(/offset (\d+)/)?.[1]);
		const rest = (await tools.recall_output?.execute(
			"call",
			{ id: "old-1", offset: next },
			undefined,
			undefined,
			{
				sessionManager: { getBranch: () => branchOf(bigHistory) },
			},
		)) as { content: { text: string }[] };
		expect(rest.content[0]?.text).toContain(`Characters ${next.toLocaleString()} to`);
		const missing = (await tools.recall_output?.execute(
			"call",
			{ id: "nope" },
			undefined,
			undefined,
			{
				sessionManager: { getBranch: () => [] },
			},
		)) as { content: { text: string }[] };
		expect(missing.content[0]?.text).toContain("No tool output");
	});
});

describe("shaking before summarising", () => {
	const shaker = () =>
		load({
			getGlobalSettings: () => ({
				mica: { compaction: { shakeFirst: true, method: "summary" } },
			}),
			getProjectSettings: () => ({}),
		} as unknown as SettingsManager);

	function shakeEvent(reason: string, tokensBefore = 180_000) {
		const event = compactEvent([], branchOf(bigHistory));
		event.reason = reason;
		event.preparation.tokensBefore = tokensBefore;
		return event;
	}

	const ctx = () => ({
		model: { ...vision, contextWindow: 200_000 },
		ui: { notify: () => undefined },
	});

	test("cancels the compaction when eliding frees enough, and says so", async () => {
		const { handlers, appended } = shaker();
		const notices: string[] = [];
		const result = await handlers.session_before_compact?.(shakeEvent("threshold"), {
			...ctx(),
			ui: { notify: (message: string) => notices.push(message) },
		});
		expect(result).toEqual({ cancel: true });
		expect(appended).toHaveLength(1);
		expect(notices[0]).toContain("nothing was summarised");
	});

	test("the check straight after, with no new reply, is not fooled into compacting", async () => {
		const { handlers, appended } = shaker();
		await handlers.session_before_compact?.(shakeEvent("threshold"), ctx());
		const again = await handlers.session_before_compact?.(shakeEvent("threshold"), ctx());
		expect(again).toEqual({ cancel: true });
		expect(appended).toHaveLength(1);
	});

	test("falls through when eliding cannot free enough", async () => {
		const { handlers, appended } = shaker();
		expect(
			await handlers.session_before_compact?.(shakeEvent("threshold", 400_000), ctx()),
		).toBeUndefined();
		expect(appended).toHaveLength(0);
	});

	test("must get under the token limit, not only under a larger window", async () => {
		const { handlers, appended } = shaker();
		const event = shakeEvent("threshold", 400_000);
		Object.assign(event.preparation.settings, { thresholdTokens: 250_000 });
		const wide = { ...ctx(), model: { ...vision, contextWindow: 1_000_000 } };
		expect(await handlers.session_before_compact?.(event, wide)).toBeUndefined();
		expect(appended).toHaveLength(0);
	});

	test("never cancels an overflow, which Pi would then not retry, or a manual compaction", async () => {
		for (const reason of ["overflow", "manual"]) {
			const { handlers, appended } = shaker();
			expect(await handlers.session_before_compact?.(shakeEvent(reason), ctx())).toBeUndefined();
			expect(appended).toHaveLength(0);
		}
	});
});

function settingsOf(compaction: Record<string, unknown>): SettingsManager {
	return {
		getGlobalSettings: () => ({ mica: { compaction } }),
		getProjectSettings: () => ({}),
	} as unknown as SettingsManager;
}

describe("the checkpoint method", () => {
	let frames: AdmissionPush[];
	beforeEach(() => {
		frames = [];
		const client = new AdmissionClient((frame) => {
			frames.push(frame);
			if (frame.type === "admission.acquire")
				client.receive({ type: "admission.granted", requestId: frame.requestId });
		});
		setAdmissionClient(client);
	});
	afterEach(() => setAdmissionClient(undefined));
	const complete = (text: string, stopReason = "stop") => {
		const requests: { content: string }[] = [];
		return {
			requests,
			modelRegistry: {
				prepare: async (tail: (typeof requests)[number]) => async () => {
					requests.push(tail);
					return {
						content: [{ type: "text", text }],
						stopReason,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { total: 0.001 },
						},
					};
				},
			},
		};
	};
	const context = (registry: ReturnType<typeof complete>["modelRegistry"]) => ({
		model: vision,
		sessionManager: {
			getSessionId: () => "s-checkpoint",
			[Symbol.for("mica.checkpointRequest")]: registry.prepare,
		},
	});

	test("a ledger of many short messages leaves out the oldest past its budget", async () => {
		const { handlers } = load();
		const { modelRegistry } = complete("## Goal\nship it");
		const messages = Array.from({ length: 100 }, (_, index) => ({
			role: "user" as const,
			content: `message ${index} ${"x".repeat(1_000)}`,
			timestamp: index,
		}));
		const event = compactEvent([], branchOf(messages));
		event.preparation.firstKeptEntryId = "none";
		const result = (await handlers.session_before_compact?.(
			event,
			context(modelRegistry),
		)) as CompactionReturn;
		const summary = result.compaction?.summary ?? "";
		expect(summary).toMatch(
			/\[\d+ earlier messages left out\. Call search_history to find them\.\]/,
		);
		expect(summary).not.toContain("message 0 ");
		expect(summary).toContain("message 99 ");
		expect(summary.length).toBeLessThan(70_000);
	});

	test("the checkpoint appends the raw user ledger and file operations", async () => {
		const { handlers, appended } = load();
		const { requests, modelRegistry } = complete("## Goal\nship it");
		const event = {
			...compactEvent(
				[],
				branchOf([
					{ role: "user", content: 'the task<skill name="x">hidden</skill>', timestamp: 1 },
					{ role: "user", content: "<task-notification>hidden</task-notification>", timestamp: 2 },
					{ role: "user", content: "kept verbatim", timestamp: 3 },
				]),
			),
			customInstructions: "Keep the migration plan",
		};
		event.preparation.firstKeptEntryId = "e2";
		event.preparation.fileOps.read.add("read.ts");
		event.preparation.fileOps.edited.add("changed.ts");
		const result = (await handlers.session_before_compact?.(
			event,
			context(modelRegistry),
		)) as CompactionReturn;
		expect(result.compaction?.summary).toBe(
			"## Goal\nship it\n\n## Your messages\n\n### 2026-09-01T00:00:00.000Z\nthe task[skill x]\n\n## Files\n\n<read-files>\nread.ts\n</read-files>\n\n<modified-files>\nchanged.ts\n</modified-files>",
		);
		expect(result.compaction?.details?.mica?.method).toBe("checkpoint");
		expect(requests[0]?.content).toContain("Keep the migration plan");
		expect(frames[0]).toMatchObject({
			type: "admission.acquire",
			rootSessionId: "s-checkpoint",
			kind: "compaction",
		});
		expect(frames[1]).toMatchObject({
			type: "admission.release",
			requestId: (frames[0] as { requestId: string }).requestId,
			usageRequestId: (frames[0] as { requestId: string }).requestId,
		});
		expect(appended[0]).toMatchObject({
			customType: "mica:requestUsage",
			data: {
				requestId: (frames[0] as { requestId: string }).requestId,
				kind: "compaction",
				tokens: { total: 2 },
			},
		});
	});

	test("checkpoint reuses the ordinary root gate and credential fingerprint", async () => {
		const { handlers } = load();
		const { modelRegistry } = complete("checkpoint");
		const ctx = context(modelRegistry);
		let authChecks = 0;
		const gate = admissionGate("s-checkpoint", undefined, {
			checkAuth: async () => {
				authChecks++;
				return { source: "environment API key", type: "api_key" };
			},
		} as Parameters<typeof admissionGate>[2]);
		setRootAdmissionGate(ctx.sessionManager, gate);
		const permit = await gate({
			provider: vision.provider,
			modelId: vision.id,
			kind: "turn",
			sessionId: "s-checkpoint",
			maxOutputTokens: 100,
		});
		permit.release();
		await handlers.session_before_compact?.(compactEvent([], []), ctx);
		const acquired = frames.filter((frame) => frame.type === "admission.acquire");
		expect(acquired).toHaveLength(2);
		expect(acquired[1]?.credentialFingerprint).toBe(acquired[0]?.credentialFingerprint);
		expect(authChecks).toBe(2);
	});

	test("a failed or truncated checkpoint leaves the compaction to Pi", async () => {
		const { handlers, appended } = load();
		const { modelRegistry } = complete("half a docu", "length");
		expect(
			await handlers.session_before_compact?.(compactEvent([]), context(modelRegistry)),
		).toBeUndefined();
		expect(frames.map((frame) => frame.type)).toEqual(["admission.acquire", "admission.release"]);
		expect(appended[0]).toMatchObject({
			customType: "mica:requestUsage",
			data: { kind: "failed", tokens: { total: 2 } },
		});
	});

	test("an overflow skips the checkpoint, because the same context just failed", async () => {
		const { handlers } = load();
		const { requests, modelRegistry } = complete("doc");
		const event = compactEvent([]);
		event.reason = "overflow";
		await handlers.session_before_compact?.(event, context(modelRegistry));
		expect(requests).toHaveLength(0);
	});
});

describe("our own triggers", () => {
	function settledContext(percent: number, sessionId = "s-own") {
		const compacted: CompactOptions[] = [];
		return {
			compacted,
			ctx: {
				getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }),
				isIdle: () => true,
				compact: (options: CompactOptions) => compacted.push(options),
				sessionManager: { getSessionId: () => sessionId },
			},
		};
	}

	test("a size threshold is not ours to act on: Pi's own check applies it", async () => {
		const { handlers } = load(settingsOf({ thresholdPercent: 70 }));
		const { ctx, compacted } = settledContext(99);
		await handlers.agent_settled?.({ type: "agent_settled" }, ctx);
		expect(compacted).toHaveLength(0);
	});

	test("the idle timer compacts a quiet session, and a new turn cancels it", async () => {
		const minutes = 20 / 60_000;
		const quiet = load(settingsOf({ idleMinutes: minutes }));
		const idle = settledContext(60);
		await quiet.handlers.agent_settled?.({ type: "agent_settled" }, idle.ctx);
		await Bun.sleep(60);
		expect(idle.compacted).toHaveLength(1);

		const busy = load(settingsOf({ idleMinutes: minutes }));
		const interrupted = settledContext(60);
		await busy.handlers.agent_settled?.({ type: "agent_settled" }, interrupted.ctx);
		await busy.handlers.agent_start?.({ type: "agent_start" }, interrupted.ctx);
		await Bun.sleep(60);
		expect(interrupted.compacted).toHaveLength(0);
	});

	test("an idle session with little context is left alone", async () => {
		const { handlers } = load(settingsOf({ idleMinutes: 20 / 60_000 }));
		const { ctx, compacted } = settledContext(10);
		await handlers.agent_settled?.({ type: "agent_settled" }, ctx);
		await Bun.sleep(60);
		expect(compacted).toHaveLength(0);
	});

	test("a compaction we started carries its real reason, not manual", () => {
		markOwnTrigger("s-relabel", "idle");
		expect(
			relabelCompactionEvent("s-relabel", { type: "compaction_start", reason: "manual" }),
		).toEqual({
			type: "compaction_start",
			reason: "idle",
		});
		// Pi's own threshold compaction is not ours to relabel, and neither is another session.
		expect(
			relabelCompactionEvent("s-relabel", { type: "compaction_start", reason: "threshold" }),
		).toMatchObject({
			reason: "threshold",
		});
		expect(
			relabelCompactionEvent("other", { type: "compaction_start", reason: "manual" }),
		).toMatchObject({
			reason: "manual",
		});
		markOwnTrigger("s-relabel", undefined);
		expect(
			relabelCompactionEvent("s-relabel", { type: "compaction_start", reason: "manual" }),
		).toMatchObject({
			reason: "manual",
		});
	});
});

test("handoff admission denial prevents provider completion", async () => {
	let completed = false;
	const client = new AdmissionClient((frame) => {
		if (frame.type === "admission.acquire")
			client.receive({
				type: "admission.denied",
				requestId: frame.requestId,
				reason: "budget exhausted",
			});
	});
	setAdmissionClient(client);
	try {
		const { handlers } = load(settingsOf({ method: "handoff" }));
		const result = await handlers.session_before_compact?.(compactEvent([]), {
			model: vision,
			modelRegistry: {
				complete: async () => {
					completed = true;
				},
			},
			getSystemPrompt: () => "SYSTEM",
			sessionManager: { getSessionId: () => "s-handoff" },
		});
		expect(result).toBeUndefined();
		expect(completed).toBe(false);
	} finally {
		client.disconnect();
	}
});
