import { describe, expect, test } from "bun:test";
import type { HostSessionClient, HostToolSpec } from "@mica/agent-host";
import type {
	ChatMessage,
	ModelInfo,
	SessionEvent,
	SessionState,
	SessionStats,
	SlashCommand,
} from "@mica/protocol";
import { DeltaBatch } from "../../../agent-host/src/delta-batch.ts";
import { AgentRunner, type HostToolRegistration } from "./runner.ts";

const state = (overrides: Partial<SessionState> = {}): SessionState => ({
	sessionId: "s1",
	sessionPath: "/tmp/s1.jsonl",
	model: { provider: "faux", id: "faux-1" },
	isStreaming: false,
	isCompacting: false,
	steeringMode: "all",
	followUpMode: "all",
	interruptMode: "immediate",
	autoCompactionEnabled: true,
	fastModeEnabled: false,
	fastModeActive: false,
	tokensPerSecond: null,
	messageCount: 0,
	queuedMessageCount: 0,
	...overrides,
});

const stats: SessionStats = {
	sessionId: "s1",
	sessionPath: "/tmp/s1.jsonl",
	userMessages: 1,
	assistantMessages: 1,
	toolCalls: 0,
	toolResults: 0,
	totalMessages: 2,
	tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
	premiumRequests: 0,
	cost: 0,
};

class FakeHost {
	/** Where a branch lands, which is the parent of the entry asked for. */
	branchLandsOn: string | null = null;
	/** Where the fake child is reading. Every answer carries it, as the real host does. */
	leafId: string | null = null;
	/** Entries this fake refuses to move to, as a rewritten file would. */
	missingEntries: string[] = [];
	state = state();
	messages: ChatMessage[] = [];
	/** What the host says about messages before the window it sent, when it says anything. */
	hasOlder: boolean | undefined;
	models: ModelInfo[] = [];
	commands: SlashCommand[] = [];
	stats = stats;
	opened: Array<Record<string, unknown>> = [];
	sent: Array<Record<string, unknown>> = [];
	toolResults: Array<{ callId: string; output: string; isError?: boolean }> = [];
	approvalResults: Array<{ requestId: string; allow: boolean; reason?: string }> = [];
	toolSpecs: HostToolSpec[] = [];
	#eventListeners: Array<(event: SessionEvent, seq: number) => void> = [];
	#toolListeners: Array<
		(call: {
			callId: string;
			name: string;
			arguments: unknown;
			agentId?: string;
			cwd?: string;
		}) => void
	> = [];
	#approvalListeners: Array<
		(request: { requestId: string; toolName: string; input: unknown }) => void
	> = [];
	#goneListeners: Array<(reason: string) => void> = [];
	#promptRelease: (() => void) | undefined;

	async open(
		options: Record<string, unknown>,
	): Promise<{ state: SessionState; sessionPath?: string }> {
		this.opened.push(options);
		if (typeof options.sessionPath === "string")
			this.state = { ...this.state, sessionPath: options.sessionPath };
		if (options.parentSessionPath || options.sessionPath === undefined) {
			this.state = state({
				sessionId: `s${this.opened.length}`,
				sessionPath: "/tmp/new.jsonl",
				messageCount: 0,
			});
		}
		return { state: this.state, sessionPath: this.state.sessionPath };
	}

	send<
		_T extends
			| "ok"
			| "state"
			| "stats"
			| "messages"
			| "models"
			| "commands"
			| "toolNames"
			| "branchPoints"
			| "branch"
			| "rename",
	>(command: Record<string, unknown>): Promise<unknown> {
		// Every session answer carries the branch being read, as the real host does.
		return this.#answer(command).then((data) =>
			data !== null && typeof data === "object"
				? {
						...data,
						leafId: this.leafId,
						...(this.leafId === "appended" ? { leafIsNewest: true } : {}),
					}
				: data,
		);
	}

	#answer(command: Record<string, unknown>): Promise<unknown> {
		this.sent.push(command);
		switch (command.type) {
			case "session.state":
				return Promise.resolve({ kind: "state", state: this.state });
			case "session.stats":
				return Promise.resolve({ kind: "stats", stats: this.stats });
			case "session.messages":
				return Promise.resolve({
					kind: "messages",
					messages: this.messages,
					totalMessages: this.messages.length,
					...(this.hasOlder === undefined ? {} : { hasOlder: this.hasOlder }),
				});
			case "session.models":
				return Promise.resolve({ kind: "models", models: this.models });
			case "session.commands":
				return Promise.resolve({ kind: "commands", commands: this.commands });
			case "session.setHostTools":
				this.toolSpecs = (command.hostTools as HostToolSpec[]) ?? [];
				return Promise.resolve({
					kind: "toolNames",
					names: this.toolSpecs.map((tool) => tool.name),
				});
			case "session.prompt":
				// Appending moves the reading position to the entry just written.
				this.leafId = "appended";
				// The prompt is on disk before the turn runs, as it is in the real host.
				this.state = state({ isStreaming: true, messageCount: this.messages.length });
				this.emit({ type: "agent.start" });
				return new Promise<void>((resolve) => {
					this.#promptRelease = () => {
						this.state = state({ messageCount: this.messages.length });
						this.emit({ type: "agent.end" });
						resolve();
					};
				});
			case "session.rename":
				this.state = state({ sessionName: String(command.title) });
				return Promise.resolve({ kind: "rename", applied: true, title: this.state.sessionName });
			case "session.branch":
				// Navigating to a prompt lands on that prompt's parent, never on the
				// prompt itself, so the answer names an entry the request did not.
				this.leafId = this.branchLandsOn;
				return Promise.resolve({ kind: "branch", cancelled: false, text: "" });
			case "session.setLeaf": {
				const target = (command as { leafId: string | null }).leafId;
				if (target !== null && this.missingEntries.includes(target))
					return Promise.reject(new Error(`Entry ${target} not found`));
				this.leafId = target;
				return Promise.resolve({ kind: "ok" });
			}
			case "session.open":
				return Promise.resolve({ kind: "ok" });
			default:
				return Promise.resolve({ kind: "ok" });
		}
	}

	onEvent(listener: (event: SessionEvent, seq: number) => void): () => void {
		this.#eventListeners.push(listener);
		return () => {
			this.#eventListeners = this.#eventListeners.filter((entry) => entry !== listener);
		};
	}

	onToolCall(
		listener: (call: {
			callId: string;
			name: string;
			arguments: unknown;
			agentId?: string;
			cwd?: string;
		}) => void,
	): () => void {
		this.#toolListeners.push(listener);
		return () => {
			this.#toolListeners = this.#toolListeners.filter((entry) => entry !== listener);
		};
	}

	onApproval(
		listener: (request: { requestId: string; toolName: string; input: unknown }) => void,
	): () => void {
		this.#approvalListeners.push(listener);
		return () => {
			this.#approvalListeners = this.#approvalListeners.filter((entry) => entry !== listener);
		};
	}

	onGone(listener: (reason: string) => void): () => void {
		this.#goneListeners.push(listener);
		return () => {
			this.#goneListeners = this.#goneListeners.filter((entry) => entry !== listener);
		};
	}

	async resolveToolCall(callId: string, output: string, isError?: boolean): Promise<void> {
		this.toolResults.push({ callId, output, ...(isError !== undefined ? { isError } : {}) });
	}

	async resolveApproval(requestId: string, allow: boolean, reason?: string): Promise<void> {
		this.approvalResults.push({ requestId, allow, ...(reason !== undefined ? { reason } : {}) });
	}

	async close(): Promise<void> {}

	emit(event: SessionEvent): void {
		for (const listener of this.#eventListeners) listener(event, this.#eventListeners.length);
	}

	emitTool(call: {
		callId: string;
		name: string;
		arguments: unknown;
		agentId?: string;
		rootSessionId?: string;
		cwd?: string;
	}): void {
		for (const listener of this.#toolListeners) listener(call);
	}

	emitApproval(request: { requestId: string; toolName: string; input: unknown }): void {
		for (const listener of this.#approvalListeners) listener(request);
	}

	emitGone(reason: string): void {
		for (const listener of this.#goneListeners) listener(reason);
	}

	finishPrompt(): void {
		this.#promptRelease?.();
		this.#promptRelease = undefined;
	}
}

function hostOf(fake: FakeHost): HostSessionClient {
	return fake as unknown as HostSessionClient;
}

function makeRunner(
	fake: FakeHost,
	overrides: Partial<ConstructorParameters<typeof AgentRunner>[0]> = {},
): { runner: AgentRunner; events: SessionEvent[] } {
	const events: SessionEvent[] = [];
	const runner = new AgentRunner({
		cwd: "/work",
		host: hostOf(fake),
		onEvent: (event) => events.push(event),
		...overrides,
	});
	return { runner, events };
}

const hostTool = (
	name: string,
	execute: HostToolRegistration["execute"],
): HostToolRegistration => ({
	name,
	label: name,
	description: `${name} tool`,
	parameters: { type: "object", properties: {} },
	execute,
});

describe("AgentRunner host integration", () => {
	test("planning is explicit, survives replacement and does not imply read-only", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake, {
			planning: true,
			customTools: [hostTool("propose_plan", () => "plan")],
		});
		await runner.start();
		expect(fake.opened[0]).toMatchObject({ planning: true });
		expect(fake.opened[0]?.readOnly).toBeUndefined();
		await runner.setCustomTools([hostTool("propose_plan", () => "plan")]);
		expect(fake.sent.some((command) => command.type === "session.setReadOnly")).toBe(false);
		await runner.setPlanning(false);
		expect(fake.sent.at(-1)).toMatchObject({ type: "session.setPlanning", planning: false });
		await runner.newSession();
		expect(fake.opened.at(-1)).toMatchObject({ planning: false });
		await runner.setPlanning(true);
		await runner.switchSession("/tmp/other.jsonl");
		expect(fake.opened.at(-1)).toMatchObject({ planning: true });
	});

	test("a fresh session keeps the model and thinking level picked in this one", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake);
		await runner.start();
		expect(fake.opened[0]).not.toHaveProperty("model");
		await runner.setModel("openai-codex", "gpt-6-luna", { thinkingLevel: "high" });
		await runner.newSession();
		expect(fake.opened.at(-1)).toMatchObject({
			model: { provider: "openai-codex", modelId: "gpt-6-luna" },
			thinkingLevel: "high",
		});
	});

	test("normal hosted child policies deny injected mutations and preserve unrestricted worktree tools", async () => {
		const fake = new FakeHost();
		const executed: string[] = [];
		const tools = ["start_service", "stop_service", "new_mutator", "bash", "write"].map((name) =>
			hostTool(name, (_input, _signal, context) => {
				executed.push(`${name}:${context?.cwd}`);
				return "ok";
			}),
		);
		const { runner } = makeRunner(fake, { customTools: tools });
		await runner.start();
		fake.emit({
			type: "execution.child",
			agentId: "restricted",
			rootSessionId: "s1",
			cwd: "/work",
			active: true,
			allowedTools: ["read", "Agent"],
			deniedTools: [],
		});
		for (const name of ["start_service", "stop_service", "new_mutator"])
			fake.emitTool({
				callId: name,
				name,
				arguments: {},
				agentId: "restricted",
				rootSessionId: "s1",
				cwd: "/work",
			});
		await Promise.resolve();
		expect(executed).toEqual([]);
		expect(fake.toolResults.map((result) => result.isError)).toEqual([true, true, true]);
		fake.emit({
			type: "execution.child",
			agentId: "unrestricted",
			rootSessionId: "s1",
			cwd: "/tmp/registered-worktree",
			active: true,
			allowedTools: null,
			deniedTools: [],
		});
		for (const name of ["bash", "write"])
			fake.emitTool({
				callId: name,
				name,
				arguments: {},
				agentId: "unrestricted",
				rootSessionId: "s1",
				cwd: "/tmp/registered-worktree",
			});
		await Promise.resolve();
		expect(executed).toEqual(["bash:/tmp/registered-worktree", "write:/tmp/registered-worktree"]);
		expect(fake.toolResults.slice(3).map((result) => result.isError)).toEqual([false, false]);
	});

	/*
	 * A session file is append-only, so anything reading it back without a leaf walks
	 * from the last entry written, which after a branch is the branch just left. The
	 * runner used to forget the leaf here, and the abandoned turns came back on screen.
	 */
	test("remembers where the child landed, not where it was sent", async () => {
		const fake = new FakeHost();
		// Navigating to a user message moves to that message's parent, because the
		// message is the one being replaced. Recording the request left this one entry
		// ahead of the truth, and the file read that follows put the prompt back.
		fake.branchLandsOn = "parent-6";
		const { runner } = makeRunner(fake, { sessionPath: "/tmp/existing.jsonl" });
		await runner.start();
		expect(runner.activeTreeLeafId).toBeUndefined();

		await runner.branch("entry-7");
		expect(runner.activeTreeLeafId).toBe("parent-6");
	});

	/*
	 * A prompt writes an entry, which puts the newest one back on this branch. Left
	 * pinned, the next file read would stop short of the turn just sent and hide it.
	 */
	test("keeps no name for the newest entry, which a session grows past", async () => {
		const fake = new FakeHost();
		fake.branchLandsOn = "parent-6";
		const { runner } = makeRunner(fake, { sessionPath: "/tmp/existing.jsonl" });
		await runner.start();
		await runner.branch("entry-7");
		expect(runner.activeTreeLeafId).toBe("parent-6");

		await runner.prompt("ask again");
		// A prompt returns as soon as the turn starts, so the answer that carries the
		// new position can still be in flight. Any later command waits behind it.
		await runner.getState();
		expect(runner.activeTreeLeafId).toBeUndefined();
	});

	test("reports every leaf change to whoever is keeping it", async () => {
		const fake = new FakeHost();
		fake.branchLandsOn = "parent-6";
		const seen: Array<string | null | undefined> = [];
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/existing.jsonl",
			onLeafChange: (leafId) => seen.push(leafId),
		});
		await runner.start();

		await runner.branch("entry-7");
		await runner.prompt("ask again");
		await runner.getState();

		// The `undefined` is the turn starting: a turn appends, and an append puts the
		// child back on the newest entry, so the rewind is released then rather than when
		// the answer carrying the new position arrives.
		expect(seen).toEqual(["parent-6", undefined]);
	});

	/*
	 * The turn is what releases it, and that matters because a turn answers nothing.
	 *
	 * Every command but a reply or an abort queues behind `session.prompt` for as long
	 * as the turn runs, so the position the runner last heard stays latched for the
	 * whole run. On a new session that is the model entry written before the first
	 * message. It was then written down, and every later read asked for the branch
	 * ending there: thirty-five messages came back as none, and stayed that way across
	 * restarts because the file had it.
	 */
	test("a turn releases the remembered branch without any command answering", async () => {
		const fake = new FakeHost();
		fake.branchLandsOn = "parent-6";
		const seen: Array<string | null | undefined> = [];
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/existing.jsonl",
			onLeafChange: (leafId) => seen.push(leafId),
		});
		await runner.start();
		await runner.branch("entry-7");
		expect(runner.activeTreeLeafId).toBe("parent-6");

		// The turn beginning, and nothing else. No command answers behind it.
		fake.emit({ type: "turn.start" } as SessionEvent);

		expect(runner.activeTreeLeafId).toBeUndefined();
		expect(seen).toEqual(["parent-6", undefined]);
	});

	test("opens with the host and forwards protocol events unchanged", async () => {
		const fake = new FakeHost();
		const { runner, events } = makeRunner(fake, {
			sessionPath: "/tmp/existing.jsonl",
			model: "faux/faux-1",
		});
		await runner.start();
		expect(fake.opened[0]).toMatchObject({ cwd: "/work", sessionPath: "/tmp/existing.jsonl" });
		const event: SessionEvent = { type: "turn.start" };
		fake.emit(event);
		expect(events.at(-1)).toBe(event);
		expect(runner.started).toBe(true);
	});

	test("tracks an in-flight assistant snapshot and clears it at agent end", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake);
		await runner.start();
		const message: ChatMessage = {
			id: "msg:0",
			index: 0,
			role: "assistant",
			timestamp: 1,
			content: [{ type: "text", text: "partial" }],
		};
		fake.emit({ type: "message.snapshot", message });
		expect(runner.inFlightMessage).toEqual(message);
		fake.emit({ type: "agent.end" });
		expect(runner.inFlightMessage).toBeNull();
	});

	// A server that failed at startup said why before any browser was watching.
	test("keeps the MCP adapter's notices for a late subscriber", async () => {
		const fake = new FakeHost();
		const { runner, events } = makeRunner(fake);
		await runner.start();
		fake.emit({ type: "extension.notice", level: "info", message: "Ponytail loaded" });
		fake.emit({
			type: "extension.notice",
			level: "error",
			message: "MCP: Failed to connect to github: spawn ENOENT",
		});

		expect(runner.mcpLog.map((entry) => entry.message)).toEqual([
			"MCP: Failed to connect to github: spawn ENOENT",
		]);
		expect(events.at(-2)).toMatchObject({ type: "extension.notice" });
		expect(events.at(-1)).toMatchObject({ type: "mcp.log", entries: [{ level: "error" }] });
	});

	/*
	 * A client commits a history page and replays the events around it. Without a
	 * position on a delta that replay appends the same characters again, which garbled
	 * the transcript for as long as a turn ran when a device joined mid-turn.
	 */
	test("stamps a text delta with where it belongs", async () => {
		const fake = new FakeHost();
		const { runner, events } = makeRunner(fake);
		await runner.start();
		fake.emit({
			type: "message.start",
			message: { id: "msg:0", index: 0, role: "assistant", timestamp: 1, content: [] },
		});
		fake.emit({ type: "part.start", messageId: "msg:0", contentIndex: 0, channel: "text" });
		fake.emit({
			type: "part.delta",
			messageId: "msg:0",
			contentIndex: 0,
			channel: "text",
			delta: "Hel",
		});
		fake.emit({
			type: "part.delta",
			messageId: "msg:0",
			contentIndex: 0,
			channel: "text",
			delta: "lo",
		});
		const deltas = events.filter((event) => event.type === "part.delta");
		expect(deltas.map((event) => (event as { offset?: number }).offset)).toEqual([0, 3]);
		expect(runner.inFlightMessage?.content).toEqual([{ type: "text", text: "Hello" }]);
	});

	test("somebody who joins while the host still holds text gets all of it once", async () => {
		const fake = new FakeHost();
		const { runner, events } = makeRunner(fake);
		await runner.start();
		const host = new DeltaBatch((event) => fake.emit(event));
		const say = (delta: string) =>
			host.push({
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta,
			});
		host.push({
			type: "message.start",
			message: { id: "msg:0", index: 0, role: "assistant", timestamp: 1, content: [] },
		});
		host.push({ type: "part.start", messageId: "msg:0", contentIndex: 0, channel: "text" });
		for (const word of ["one ", "two ", "three "]) say(word);

		const seen = runner.inFlightMessage?.content;
		const joinedAt = events.length;
		expect(seen).toEqual([{ type: "text", text: "one " }]);
		say("four");
		host.flush();

		expect(events.slice(joinedAt)).toEqual([
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta: "two three four",
				offset: 4,
			},
		]);
		expect(runner.inFlightMessage?.content).toEqual([{ type: "text", text: "one two three four" }]);
	});

	test("routes host tools, strips execute before registration, and preserves errors", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake, {
			customTools: [hostTool("echo", (input) => `echo:${JSON.stringify(input)}`)],
		});
		await runner.start();
		await runner.setCustomTools([hostTool("echo", (input) => `echo:${JSON.stringify(input)}`)]);
		expect(fake.toolSpecs).toEqual([
			{
				name: "echo",
				label: "echo",
				description: "echo tool",
				parameters: { type: "object", properties: {} },
			},
		]);
		fake.emitTool({ callId: "call-1", name: "echo", arguments: { value: 1 } });
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.toolResults).toEqual([
			{ callId: "call-1", output: 'echo:{"value":1}', isError: false },
		]);
	});

	test("routes child context out of band and gates it once", async () => {
		const fake = new FakeHost();
		let executionContext: unknown;
		let approvals = 0;
		const { runner } = makeRunner(fake, {
			approvalGate: true,
			onApprovalRequest: ({ toolName }) => {
				approvals += 1;
				return { allow: toolName === "start_service" };
			},
			customTools: [
				hostTool("start_service", (_input, _signal, context) => {
					executionContext = context;
					return "started";
				}),
			],
		});
		await runner.start();
		fake.emit({
			type: "execution.child",
			agentId: "agent-child",
			rootSessionId: "s1",
			cwd: "/worktree",
			active: true,
			allowedTools: null,
			deniedTools: [],
		});
		fake.emitTool({
			callId: "child:agent-child:call-1",
			name: "start_service",
			arguments: { name: "web" },
			agentId: "agent-child",
			rootSessionId: "s1",
			cwd: "/worktree",
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(approvals).toBe(1);
		expect(executionContext).toEqual({ agentId: "agent-child", cwd: "/worktree" });
		expect(fake.toolResults).toEqual([
			{ callId: "child:agent-child:call-1", output: "started", isError: false },
		]);
		fake.emitTool({
			callId: "outside-normal",
			name: "start_service",
			arguments: {},
			agentId: "agent-child",
			rootSessionId: "s1",
			cwd: "/worktree-other",
		});
		fake.emitTool({
			callId: "unknown-normal",
			name: "start_service",
			arguments: {},
			agentId: "unknown-child",
			rootSessionId: "s1",
			cwd: "/work",
		});
		await Promise.resolve();
		expect(approvals).toBe(1);
		expect(fake.toolResults.slice(1).map((result) => result.isError)).toEqual([true, true]);
	});

	test("rejects bridged calls with foreign root identities before execution", async () => {
		const fake = new FakeHost();
		let executions = 0;
		const { runner } = makeRunner(fake, {
			customTools: [
				hostTool("read", () => {
					executions++;
					return "read";
				}),
			],
		});
		await runner.start();
		fake.emitTool({
			callId: "foreign",
			name: "read",
			arguments: {},
			agentId: "child",
			rootSessionId: "other-root",
			cwd: "/tmp",
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(executions).toBe(0);
		expect(fake.toolResults[0]?.isError).toBe(true);
	});
	test("rejects read-only child mutations and out-of-scope execution cwd", async () => {
		const fake = new FakeHost();
		let executions = 0;
		const { runner } = makeRunner(fake, {
			readOnly: true,
			customTools: [
				hostTool("write", () => {
					executions++;
					return "written";
				}),
				hostTool("read", () => {
					executions++;
					return "read";
				}),
			],
		});
		await runner.start();
		fake.emit({
			type: "execution.child",
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/work",
			active: true,
			allowedTools: null,
			deniedTools: [],
		});
		fake.emitTool({
			callId: "mutation",
			name: "write",
			arguments: {},
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/work",
		});
		fake.emitTool({
			callId: "outside",
			name: "read",
			arguments: {},
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/elsewhere",
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(executions).toBe(0);
		expect(fake.toolResults.map((result) => result.isError)).toEqual([true, true]);
	});

	test("planning child artifacts preserve declared restrictions and execution identity", async () => {
		const fake = new FakeHost();
		let executions = 0;
		const { runner } = makeRunner(fake, {
			customTools: [
				hostTool("propose_plan", () => "plan"),
				hostTool("artifact", () => {
					executions++;
					return "saved";
				}),
				hostTool("write", () => "written"),
			],
		});
		await runner.start();
		const child = {
			type: "execution.child" as const,
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/work",
			active: true,
			allowedTools: ["artifact"],
			deniedTools: [] as string[],
		};
		fake.emit(child);
		const call = {
			callId: "artifact",
			name: "artifact",
			arguments: { action: "create" },
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/work",
		};
		fake.emitTool(call);
		await Promise.resolve();
		await Promise.resolve();
		expect(executions).toBe(1);
		for (const denied of [
			{ ...call, rootSessionId: "other" },
			{ ...call, cwd: "/elsewhere" },
			{ ...call, name: "write" },
		])
			fake.emitTool(denied);
		fake.emit({ ...child, deniedTools: ["artifact"] });
		fake.emitTool(call);
		fake.emit({ ...child, allowedTools: ["read"] });
		fake.emitTool(call);
		await Promise.resolve();
		await Promise.resolve();
		expect(executions).toBe(1);
		expect(fake.toolResults.map((result) => result.isError)).toEqual([
			false,
			true,
			true,
			true,
			true,
			true,
		]);
	});
	test("approval wait rechecks planning and child registrations", async () => {
		const fake = new FakeHost();
		let executions = 0;
		let release: (value: { allow: boolean }) => void = () => {};
		const { runner } = makeRunner(fake, {
			approvalGate: true,
			onApprovalRequest: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
			customTools: [
				hostTool("write", () => {
					executions++;
					return "written";
				}),
			],
		});
		await runner.start();
		fake.emit({
			type: "execution.child",
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/tmp/worktree",
			active: true,
			allowedTools: null,
			deniedTools: [],
		});
		fake.emitTool({
			callId: "waiting",
			name: "write",
			arguments: {},
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/tmp/worktree",
		});
		await runner.setCustomTools([hostTool("propose_plan", () => "plan")]);
		release({ allow: true });
		await Promise.resolve();
		await Promise.resolve();
		expect(executions).toBe(0);
		expect(fake.toolResults[0]?.isError).toBe(true);
		fake.emit({
			type: "execution.child",
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/tmp/worktree",
			active: false,
			allowedTools: null,
			deniedTools: [],
		});
		fake.emitTool({
			callId: "unknown",
			name: "write",
			arguments: {},
			agentId: "child",
			rootSessionId: "s1",
			cwd: "/work",
		});
		await Promise.resolve();
		expect(fake.toolResults[1]?.output).toContain("Unknown child");
	});

	test("routes approval pushes and allows by default without a callback", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake, {
			onApprovalRequest: async ({ toolName }) => ({ allow: false, reason: `no ${toolName}` }),
		});
		await runner.start();
		fake.emitApproval({ requestId: "approval-1", toolName: "write", input: { path: "x" } });
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.approvalResults).toEqual([
			{ requestId: "approval-1", allow: false, reason: "no write" },
		]);
	});

	test("abort propagates to a blocked host tool", async () => {
		const fake = new FakeHost();
		let aborted = false;
		const { runner } = makeRunner(fake, {
			customTools: [
				hostTool(
					"wait",
					(_input, signal) =>
						new Promise<string>((resolve) => {
							signal.addEventListener("abort", () => {
								aborted = true;
								resolve("cancelled");
							});
						}),
				),
			],
		});
		await runner.start();
		fake.emitTool({ callId: "call-2", name: "wait", arguments: {} });
		await runner.abort();
		await Promise.resolve();
		await Promise.resolve();
		expect(aborted).toBe(true);
		expect(fake.sent.some((command) => command.type === "session.abort")).toBe(true);
	});

	test("abort reaches a host tool call that was already on its way", async () => {
		const fake = new FakeHost();
		let signal: AbortSignal | undefined;
		const { runner } = makeRunner(fake, {
			customTools: [
				hostTool("wait", (_input, given) => {
					signal = given;
					return new Promise<string>(() => {});
				}),
			],
		});
		await runner.start();
		const aborting = runner.abort();
		fake.emitTool({ callId: "call-3", name: "wait", arguments: {} });
		await aborting;
		expect(signal?.aborted).toBe(true);
	});

	test("uses host paging and keeps selected model visible across an active fallback", async () => {
		const fake = new FakeHost();
		fake.state = state({
			model: { provider: "faux", id: "selected" },
			activeModel: { provider: "faux", id: "fallback" },
			messageCount: 2,
		});
		fake.messages = [
			{
				id: "msg:0",
				index: 0,
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "hello" }],
			},
			{
				id: "msg:1",
				index: 1,
				role: "assistant",
				timestamp: 2,
				content: [{ type: "text", text: "world" }],
			},
		];
		const { runner } = makeRunner(fake, { sessionPath: "/tmp/s1.jsonl" });
		await runner.start();
		const current = await runner.getState();
		expect(current.model).toEqual({ provider: "faux", id: "selected" });
		expect(current.activeModel).toEqual({ provider: "faux", id: "fallback" });
		expect((await runner.getMessages()).messages).toEqual(fake.messages);
	});

	test("uses the injected local title generator for an unnamed session", async () => {
		const fake = new FakeHost();
		fake.state = state({ messageCount: 2 });
		fake.messages = [
			{
				id: "msg:0",
				index: 0,
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "Fix upload retry handling" }],
			},
			{
				id: "msg:1",
				index: 1,
				role: "assistant",
				timestamp: 2,
				content: [{ type: "text", text: "I will inspect it" }],
			},
		];
		const seen: string[] = [];
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/s1.jsonl",
			generateTitle: async (message) => {
				seen.push(message);
				return "Fix upload retries";
			},
		});

		await runner.start();
		const prompt = runner.prompt("continue");
		fake.finishPrompt();
		await prompt;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(seen).toEqual(["Fix upload retry handling"]);
		expect(fake.sent.find((command) => command.type === "session.rename")).toMatchObject({
			title: "Fix upload retries",
		});
	});

	test("falls back to the deterministic title when local generation returns no title", async () => {
		const fake = new FakeHost();
		fake.state = state({ messageCount: 2 });
		fake.messages = [
			{
				id: "msg:0",
				index: 0,
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "Fix upload retry handling" }],
			},
			{
				id: "msg:1",
				index: 1,
				role: "assistant",
				timestamp: 2,
				content: [{ type: "text", text: "I will inspect it" }],
			},
		];
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/s1.jsonl",
			generateTitle: async () => null,
		});

		await runner.start();
		const prompt = runner.prompt("continue");
		fake.finishPrompt();
		await prompt;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(fake.sent.find((command) => command.type === "session.rename")).toMatchObject({
			title: "Fix upload retry handling",
		});
	});

	test("names a session while its first turn is still running", async () => {
		const fake = new FakeHost();
		fake.messages = [
			{
				id: "msg:0",
				index: 0,
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "Fix upload retry handling" }],
			},
		];
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/s1.jsonl",
			generateTitle: async () => "Fix upload retries",
		});

		await runner.start();
		const prompt = runner.prompt("Fix upload retry handling");
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Named before the turn ends: a long turn left the sidebar unnamed for its
		// whole run when the title waited for `agent.end`.
		expect(fake.sent.find((command) => command.type === "session.rename")).toMatchObject({
			title: "Fix upload retries",
		});
		fake.finishPrompt();
		await prompt;
	});

	test("retries a title when a second turn starts during local generation", async () => {
		const fake = new FakeHost();
		fake.state = state({ messageCount: 2 });
		fake.messages = [
			{
				id: "msg:0",
				index: 0,
				role: "user",
				timestamp: 1,
				content: [{ type: "text", text: "Fix upload retry handling" }],
			},
			{
				id: "msg:1",
				index: 1,
				role: "assistant",
				timestamp: 2,
				content: [{ type: "text", text: "I will inspect it" }],
			},
		];
		let markGeneratorStarted: (() => void) | undefined;
		const generatorStarted = new Promise<void>((resolve) => {
			markGeneratorStarted = resolve;
		});
		let releaseGenerator: (() => void) | undefined;
		const generated = new Promise<string>((resolve) => {
			releaseGenerator = () => resolve("Fix upload retries");
		});
		const { runner } = makeRunner(fake, {
			sessionPath: "/tmp/s1.jsonl",
			generateTitle: async () => {
				markGeneratorStarted?.();
				return generated;
			},
		});

		await runner.start();
		const firstPrompt = runner.prompt("continue");
		fake.finishPrompt();
		await firstPrompt;
		await generatorStarted;

		const secondPrompt = runner.prompt("continue again");
		releaseGenerator?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		fake.finishPrompt();
		await secondPrompt;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(fake.sent.find((command) => command.type === "session.rename")).toMatchObject({
			title: "Fix upload retries",
		});
	});

	test("asks the host for one page even when the caller sets no limit", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake);
		await runner.start();
		await runner.getMessages();
		await runner.getMessages({ before: 40 });
		await runner.getMessages({ limit: 7 });
		const asked = fake.sent
			.filter((command) => command.type === "session.messages")
			.map(({ before, limit }) => ({ before, limit }));
		expect(asked).toEqual([
			{ before: undefined, limit: 100 },
			{ before: 40, limit: 100 },
			{ before: undefined, limit: 7 },
		]);
	});

	test("keeps the host's word that older messages exist beyond the window it sent", async () => {
		const fake = new FakeHost();
		// The host sent only the last turn of a longer conversation.
		fake.messages = [
			{ id: "m-8", index: 8, role: "user", timestamp: 8, content: [{ type: "text", text: "q" }] },
			{
				id: "m-9",
				index: 9,
				role: "assistant",
				timestamp: 9,
				content: [{ type: "text", text: "a" }],
			},
		];
		fake.hasOlder = true;
		const { runner } = makeRunner(fake);
		await runner.start();
		const page = await runner.getMessages();
		expect(page.messages.map((message) => message.id)).toEqual(["m-8", "m-9"]);
		expect(page.hasOlder).toBe(true);
		expect(page.totalMessages).toBe(2);
	});

	test("new and switched sessions reset the transcript and return host state", async () => {
		const fake = new FakeHost();
		const { runner, events } = makeRunner(fake);
		await runner.start();
		await expect(runner.newSession()).resolves.toMatchObject({
			cancelled: false,
			state: { sessionPath: "/tmp/new.jsonl" },
		});
		await expect(runner.switchSession("/tmp/other.jsonl")).resolves.toEqual({ cancelled: false });
		expect(events.filter((event) => event.type === "transcript.reset")).toHaveLength(2);
	});

	test("a new session registers every host tool, not only the narrowed selection", async () => {
		const fake = new FakeHost();
		const { runner } = makeRunner(fake, {
			customTools: [hostTool("propose_plan", () => ""), hostTool("edit", () => "")],
		});
		await runner.start();
		await runner.setCustomTools([hostTool("propose_plan", () => "")]);
		await runner.newSession();
		const reopened = fake.opened.at(-1) as { hostTools: HostToolSpec[] };
		expect(reopened.hostTools.map((tool) => tool.name)).toEqual(["propose_plan", "edit"]);
		expect(fake.toolSpecs.map((tool) => tool.name)).toEqual(["propose_plan"]);
	});
});

test("prepared parent and child operations each get one decision at execution", async () => {
	const fake = new FakeHost();
	const requests: unknown[] = [];
	let commits = 0;
	const tool: HostToolRegistration = {
		...hostTool("write", () => {
			throw new Error("unprepared execute");
		}),
		prepare: async (_input, context) => ({
			preview: { status: "available", diff: "+actual" },
			version: { cwd: context?.cwd, source: "absent" },
			commit: async () => {
				commits++;
				return "written";
			},
		}),
	};
	const { runner } = makeRunner(fake, {
		approvalGate: true,
		customTools: [tool],
		onApprovalRequest: (request) => {
			requests.push(request);
			return { allow: true };
		},
	});
	await runner.start();
	fake.emitApproval({ requestId: "parent-hook", toolName: "write", input: { path: "a.ts" } });
	fake.emitTool({ callId: "parent-call", name: "write", arguments: { path: "a.ts" } });
	fake.emit({
		type: "execution.child",
		agentId: "child",
		rootSessionId: "s1",
		cwd: "/work/child",
		active: true,
		allowedTools: null,
		deniedTools: [],
	});
	fake.emitTool({
		callId: "child-call",
		name: "write",
		arguments: { path: "a.ts" },
		agentId: "child",
		rootSessionId: "s1",
		cwd: "/work/child",
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(requests).toHaveLength(2);
	expect(requests).toMatchObject([
		{ scope: "/work", preview: { diff: "+actual" } },
		{ scope: "/work/child", preview: { diff: "+actual" } },
	]);
	expect(commits).toBe(2);
	expect(fake.toolResults).toHaveLength(2);
	await runner.stop();
});

test("prepared root approval rechecks planning policy before commit", async () => {
	const fake = new FakeHost();
	let commits = 0;
	const decision = Promise.withResolvers<{ allow: boolean }>();
	const requested = Promise.withResolvers<void>();
	const { runner } = makeRunner(fake, {
		approvalGate: true,
		customTools: [
			{
				...hostTool("write", () => "unprepared"),
				prepare: async () => ({
					preview: { status: "available", diff: "+new" },
					version: "absent",
					commit: async () => {
						commits++;
						return "written";
					},
				}),
			},
		],
		onApprovalRequest: () => {
			requested.resolve();
			return decision.promise;
		},
	});
	await runner.start();
	fake.emitTool({ callId: "waiting-root", name: "write", arguments: {} });
	await requested.promise;
	await runner.setCustomTools([hostTool("propose_plan", () => "plan")]);
	decision.resolve({ allow: true });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(commits).toBe(0);
	expect(fake.toolResults[0]?.isError).toBe(true);
	await runner.stop();
});

test("trusted routing requests read current server roles without another parent prompt", async () => {
	const fake = new FakeHost();
	let roles = [{ role: "economy", model: "test/first", scope: "project" as const }];
	const { runner } = makeRunner(fake, { getModelRoles: async () => roles });
	await runner.start();
	fake.emitTool({ callId: "roles-first", name: "mica:model-roles", arguments: {} });
	await Promise.resolve();
	await Promise.resolve();
	expect(fake.toolResults.at(-1)?.output).toBe(JSON.stringify(roles));
	roles = [{ role: "economy", model: "test/current", scope: "project" }];
	fake.emitTool({ callId: "roles-current", name: "mica:model-roles", arguments: {} });
	await Promise.resolve();
	await Promise.resolve();
	expect(fake.toolResults.at(-1)?.output).toBe(JSON.stringify(roles));
	expect(fake.toolSpecs.some((spec) => spec.name === "mica:model-roles")).toBe(false);
});
