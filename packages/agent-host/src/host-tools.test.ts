import { describe, expect, test } from "bun:test";
import { HostToolBridge } from "./host-tools.ts";

test("host authorization rejects a call before emitting it", async () => {
	let emitted = false;
	const bridge = new HostToolBridge(
		[{ name: "write", description: "d", parameters: { type: "object", properties: {} } }],
		() => {
			emitted = true;
		},
		(name, context) => {
			expect(name).toBe("write");
			expect(context).toEqual({ agentId: "child", cwd: "/project" });
			throw new Error("denied");
		},
	);
	await expect(
		bridge.execute("write", "call", {}, undefined, {
			agentId: "child",
			cwd: "/project",
		}),
	).rejects.toThrow("denied");
	expect(emitted).toBe(false);
});

describe("what a host tool tells base Pi about itself", () => {
	/*
	 * The snippet is the tool's line in the system prompt, which is where a model
	 * decides which tool to reach for. Dropping it here is invisible: the tool still
	 * works, and the model still never picks it.
	 */
	test("carries the prompt snippet into the definition", () => {
		const bridge = new HostToolBridge(
			[
				{
					name: "read",
					description: "read a file or list a directory",
					promptSnippet: "use this rather than ls",
					parameters: { type: "object", properties: {} },
				},
			],
			() => undefined,
		);
		const [definition] = bridge.definitions();
		expect(definition?.promptSnippet).toBe("use this rather than ls");
	});

	test("a tool without one does not invent an empty snippet", () => {
		const bridge = new HostToolBridge(
			[{ name: "plain", description: "d", parameters: { type: "object", properties: {} } }],
			() => undefined,
		);
		const [definition] = bridge.definitions();
		expect(definition && "promptSnippet" in definition).toBe(false);
	});

	/* Pi runs a message's calls in parallel, and a screenshot beside a navigation showed the old page. */
	test("a sequential tool asks Pi to run its batch in order", () => {
		const bridge = new HostToolBridge(
			[
				{
					name: "browser_run",
					description: "d",
					sequential: true,
					parameters: { type: "object", properties: {} },
				},
				{ name: "plain", description: "d", parameters: { type: "object", properties: {} } },
			],
			() => undefined,
		);
		const [browser, plain] = bridge.definitions();
		expect(browser?.executionMode).toBe("sequential");
		expect(plain && "executionMode" in plain).toBe(false);
	});
});

/*
 * The bridge used to build `content` as exactly one text part, which silently
 * capped every server tool at words. A tool that captures a page could describe
 * its screenshot and never show it.
 */
describe("what a host tool hands back", () => {
	function bridgeFor(): { bridge: HostToolBridge; calls: string[] } {
		const calls: string[] = [];
		const bridge = new HostToolBridge(
			[{ name: "shot", description: "d", parameters: { type: "object", properties: {} } }],
			(call) => calls.push(call.callId),
		);
		return { bridge, calls };
	}

	test("text alone is still one text part", async () => {
		const { bridge } = bridgeFor();
		const running = bridge.execute("shot", "c1", {}, undefined);
		bridge.resolve("c1", "captured 900x563");

		expect((await running).content).toEqual([{ type: "text", text: "captured 900x563" }]);
	});

	/* Text first, because an image with no caption leaves the model guessing what it is. */
	test("an image arrives after the text that describes it", async () => {
		const { bridge } = bridgeFor();
		const running = bridge.execute("shot", "c2", {}, undefined);
		bridge.resolve("c2", "captured 900x563", false, { steps: [] }, [
			{ type: "image", mimeType: "image/jpeg", data: "AAAA" },
		]);

		const result = await running;
		expect(result.content).toEqual([
			{ type: "text", text: "captured 900x563" },
			{ type: "image", mimeType: "image/jpeg", data: "AAAA" },
		]);
		expect(result.details).toEqual({ steps: [] });
	});

	test("details still reach the client without an image", async () => {
		const { bridge } = bridgeFor();
		const running = bridge.execute("shot", "c3", {}, undefined);
		bridge.resolve("c3", "done", false, { diff: "one line" });

		const result = await running;
		expect(result.details).toEqual({ diff: "one line" });
		expect(result.content).toHaveLength(1);
	});

	test("a failure keeps its picture and details, which show what went wrong", async () => {
		const { bridge } = bridgeFor();
		const running = bridge.execute("shot", "c4", {}, undefined);
		const image = { type: "image" as const, mimeType: "image/png", data: "cGlj" };
		bridge.resolve("c4", "no page", true, { step: 2 }, [image]);

		expect(await running).toEqual({
			content: [{ type: "text", text: "no page" }, image],
			details: { step: 2 },
			isError: true,
		});
	});

	/* A PowerShell command on a PC can run for minutes; its output shows while it does. */
	test("progress reaches the running call and nothing after it settles", async () => {
		const { bridge } = bridgeFor();
		const updates: unknown[] = [];
		const running = bridge.execute("shot", "c5", {}, undefined, undefined, (partial) =>
			updates.push(partial.content),
		);
		bridge.update("c5", "line 1");
		bridge.resolve("c5", "done");
		await running;
		bridge.update("c5", "late");
		expect(updates).toEqual([[{ type: "text", text: "line 1" }]]);
	});

	test("routes child identity and cwd outside the model arguments", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const bridge = new HostToolBridge(
			[{ name: "shot", description: "d", parameters: { type: "object", properties: {} } }],
			(call) => calls.push(call),
		);
		const [definition] = bridge.definitions({ agentId: "agent-child", cwd: "/worktree" });
		if (!definition) throw new Error("host tool did not register");

		const running = definition.execute(
			"original-call",
			{},
			undefined,
			undefined,
			undefined as never,
		);
		const call = calls[0];
		expect(call).toEqual({
			callId: "child:agent-child:original-call",
			name: "shot",
			arguments: {},
			agentId: "agent-child",
			cwd: "/worktree",
		});
		bridge.resolve("child:agent-child:original-call", "done");
		expect((await running).content).toEqual([{ type: "text", text: "done" }]);
	});
});

/* Pi folds oldText and newText into `edits`, which the tool of a PC refused as an unknown field. */
test("only an edit tool that has edits gets a single replacement folded into them", () => {
	const given = { path: "a.txt", oldText: "one", newText: "two" };
	const prepared = (properties: object) =>
		new HostToolBridge(
			[{ name: "edit", description: "d", parameters: { type: "object", properties } }],
			() => undefined,
		)
			.definitions()[0]
			?.prepareArguments?.({ ...given }) ?? given;
	expect(prepared({ path: {}, oldText: {}, newText: {} })).toEqual(given);
	expect(prepared({ path: {}, edits: {} })).toEqual({
		path: "a.txt",
		edits: [{ oldText: "one", newText: "two" }],
	} as never);
});
