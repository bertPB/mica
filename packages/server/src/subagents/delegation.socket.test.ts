import { grantAdmission } from "../../../agent-host/src/admission-fixture.ts";
/**
 * A real helper, over a real socket, read from the file the extension really wrote.
 *
 * Every part of this has its own unit test against a fixture, and a fixture is
 * exactly what cannot catch the fault that matters here. Two independent pieces
 * of code have to agree on one path: the subagents extension chooses where a
 * helper's transcript goes, and this server rebuilds that path from the session
 * alone, because a path from a client would be an arbitrary file read. Nothing
 * makes them agree. They match because both follow the same rule, and a fixture
 * written by us proves only that we copied our own rule correctly.
 *
 * So this drives the extension for real and compares the path it reports with
 * the path we computed. If the extension ever moves that file, this fails and
 * the transcript panel does not go quietly blank.
 *
 * Backgrounded on purpose. That is the extension's default, so it is what most
 * sessions do, and it is the case with no progress events at all: the tool call
 * returns at once and the only trace is what the extension writes into the
 * parent's own transcript.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "@mica/agent-host";
import {
	type ChatMessage,
	SUBAGENT_NOTICE_TYPE,
	SubagentDetailsSchema,
	SubagentNoticeSchema,
} from "@mica/protocol";
import { type HelperSpend, helperSpendFrom } from "../usage/delegated.ts";
import { readSubagentTranscript, subagentOutputPath } from "./transcript.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };
/** What the supervisor really opens a session with. */
const TOOLS = ["read", "bash", "edit", "write"];

describe("a helper spawned through the socket", () => {
	let runtime: HostRuntime | undefined;
	let server: { socketPath: string; stop(): Promise<void> } | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await server?.stop();
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		server = undefined;
		runtime = undefined;
		directory = undefined;
	});

	async function serve(): Promise<{ cwd: string; faux: FauxProviderHandle }> {
		directory = mkdtempSync(join(tmpdir(), "mica-delegation-"));
		const cwd = directory;
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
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
		runtime = await createHostRuntime({
			cwd,
			agentDir: join(cwd, "agent"),
			sessionsRoot: join(cwd, "sessions"),
			modelRuntime,
			settingsManager: SettingsManager.inMemory({
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "off",
			}),
		});
		server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
		return { cwd, faux };
	}

	const HELPER_ANSWER = "hello from the helper";

	/**
	 * The scripted turns, in the order the two sessions actually ask for them.
	 *
	 * One queue serves the parent and the helper, and who asks next depends on the
	 * mode. A backgrounded spawn returns at once, so the parent takes the next
	 * response before the helper has asked for anything. A foreground spawn does
	 * not return until the helper is done, so the helper asks first. Getting this
	 * wrong puts the parent's words in the helper's transcript.
	 */
	function delegationResponses(background: boolean) {
		const spawn = fauxAssistantMessage(
			[
				fauxToolCall(
					"Agent",
					{
						prompt: "Say hello and stop.",
						description: "socket probe",
						subagent_type: "general-purpose",
						...(background ? {} : { run_in_background: false }),
					},
					{ id: "agent-1" },
				),
			],
			{ stopReason: "toolUse" },
		);
		const helper = fauxAssistantMessage([fauxText(HELPER_ANSWER)], { stopReason: "stop" });
		const carriesOn = fauxAssistantMessage([fauxText("the parent carries on")], {
			stopReason: "stop",
		});
		const readsNotice = fauxAssistantMessage([fauxText("the parent read the notice")], {
			stopReason: "stop",
		});
		return background ? [spawn, carriesOn, helper, readsNotice] : [spawn, helper, carriesOn];
	}

	function customOfType(messages: readonly ChatMessage[], customType: string) {
		return messages.find(
			(message) => message.role === "custom" && message.customType === customType,
		);
	}

	// Real sockets, a real extension and two real turns. The default 5 seconds
	// would report the setup cost as a lost helper.
	test("reports its own transcript at the path the server computes", async () => {
		const { cwd, faux } = await serve();
		if (!server) throw new Error("no server");
		faux.setResponses(delegationResponses(true));

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		/*
		 * The gate is on, as the supervisor opens every session, so every tool call
		 * takes a mid-turn round trip. The broker answers it in the product, and
		 * this stands in for the broker. Without it the spawn waits forever.
		 */
		session.onApproval((request) => {
			void session.resolveApproval(request.requestId, true);
		});
		/*
		 * Wait for the notice, not for turns.
		 *
		 * One prompt already ends two turns here, because the turn that calls the
		 * tool is followed by the turn that answers, so counting turns says the
		 * helper settled while it is still running. The notice is the real signal,
		 * and waiting for it also keeps the session open until the helper is done:
		 * closing first leaves the extension writing into a session that has gone.
		 */
		const settled = Promise.withResolvers<void>();
		session.onEvent((event) => {
			if (event.type !== "message.end") return;
			const message = event.message;
			if (message.role === "custom" && message.customType === SUBAGENT_NOTICE_TYPE) {
				settled.resolve();
			}
		});

		const opened = await session.open({ cwd, model: MODEL, tools: TOOLS, approvalGate: true });
		const sessionId = opened.state.sessionId;

		await session.send<"ok">({ type: "session.prompt", text: "delegate this" });
		await settled.promise;

		const history = await session.send<"messages">({ type: "session.messages" });
		if (history.kind !== "messages") throw new Error("no history");

		/*
		 * The notice is the whole delivery.
		 *
		 * The extension writes two things when a helper settles. Only this one is a
		 * message, so only this one can reach a client: the other is a plain `custom`
		 * entry, which base Pi keeps as extension state on disk. A reader built on
		 * that entry would show nothing at all for a backgrounded helper.
		 */
		const noticeMessage = customOfType(history.messages, SUBAGENT_NOTICE_TYPE);
		if (noticeMessage?.role !== "custom") throw new Error("no subagent notice reached the client");
		expect(noticeMessage.display).toBe(true);
		const notice = SubagentNoticeSchema.parse(noticeMessage.details);
		expect(notice.status).toBe("completed");
		expect(notice.resultPreview).toContain(HELPER_ANSWER);

		// The join. Two pieces of code agreed on one path, or they did not.
		expect(notice.outputFile).toBe(subagentOutputPath(cwd, sessionId, notice.id));

		const transcript = await readSubagentTranscript(cwd, sessionId, notice.id);
		expect(transcript.nextByte).toBeGreaterThan(0);
		expect(transcript.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		const assignment = transcript.messages[0];
		const answer = transcript.messages[1];
		expect(
			assignment?.content.some(
				(part) => part.type === "text" && part.text.includes("Say hello and stop."),
			),
		).toBe(true);
		expect(
			answer?.content.some((part) => part.type === "text" && part.text.includes(HELPER_ANSWER)),
		).toBe(true);

		/*
		 * What the panel does next. A settled helper never writes again, so reading
		 * on from the cursor has to come back empty rather than repeat the answer.
		 */
		const polled = await readSubagentTranscript(
			cwd,
			sessionId,
			notice.id,
			transcript.nextByte,
			transcript.messages.length,
		);
		expect(polled.messages).toEqual([]);
		expect(polled.nextByte).toBe(transcript.nextByte);

		await client.close();
	}, 60_000);

	/**
	 * A foreground helper is the only one that streams, and the card's counters
	 * come from that stream. The payload belongs to the extension, so this asserts
	 * it still parses and still carries the fields a card actually reads.
	 */
	test("streams progress the card can read while it runs in the foreground", async () => {
		const { cwd, faux } = await serve();
		if (!server) throw new Error("no server");
		faux.setResponses(delegationResponses(false));

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		session.onApproval((request) => {
			void session.resolveApproval(request.requestId, true);
		});
		const updates: unknown[] = [];
		const ended = Promise.withResolvers<{ details: unknown }>();
		session.onEvent((event) => {
			if (event.type === "tool.update" && event.toolName === "Agent") {
				updates.push(event.partialResult);
				return;
			}
			if (event.type === "tool.end" && event.toolName === "Agent") {
				ended.resolve({ details: event.details });
			}
		});

		await session.open({ cwd, model: MODEL, tools: TOOLS, approvalGate: true });
		await session.send<"ok">({ type: "session.prompt", text: "delegate this" });
		const finished = await ended.promise;

		expect(updates.length).toBeGreaterThan(0);
		const streamed = updates
			.map((update) =>
				update !== null && typeof update === "object" && "details" in update
					? SubagentDetailsSchema.safeParse((update as { details: unknown }).details)
					: SubagentDetailsSchema.safeParse(update),
			)
			.filter((parsed) => parsed.success);
		expect(streamed.length).toBe(updates.length);

		const final = SubagentDetailsSchema.parse(finished.details);
		expect(final.subagentType).toBe("general-purpose");
		expect(final.status).toBe("completed");
		expect(final.toolUses).toBeGreaterThanOrEqual(0);

		await client.close();
	}, 60_000);

	/**
	 * The reason any of this matters: what a delegated turn cost.
	 *
	 * A helper spends in a session of its own, so the running totals the agent keeps
	 * for this conversation cannot see a penny of it. The events it does send are the
	 * only source, and this drives the real ones through the real reader rather than
	 * a fixture of the payload.
	 */
	test("a real helper's spend is readable from the events it sends", async () => {
		const { cwd, faux } = await serve();
		if (!server) throw new Error("no server");
		faux.setResponses(delegationResponses(false));

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		session.onApproval((request) => {
			void session.resolveApproval(request.requestId, true);
		});
		const spends: HelperSpend[] = [];
		const ended = Promise.withResolvers<void>();
		session.onEvent((event) => {
			spends.push(...helperSpendFrom(event));
			if (event.type === "tool.end" && event.toolName === "Agent") ended.resolve();
		});

		await session.open({ cwd, model: MODEL, tools: TOOLS, approvalGate: true });
		await session.send<"ok">({ type: "session.prompt", text: "delegate this" });
		await ended.promise;

		expect(spends).toHaveLength(1);
		const [spend] = spends;
		expect(spend?.agentId).toBeTruthy();
		/*
		 * The faux model prices everything at zero, so the figure itself is zero here.
		 * What this proves is the path: an id to count it once by, and a cost that is a
		 * number rather than the wording in the result text.
		 */
		expect(typeof spend?.cost).toBe("number");
		expect(spend?.tokens).toBeUndefined();

		await client.close();
	}, 60_000);
});
