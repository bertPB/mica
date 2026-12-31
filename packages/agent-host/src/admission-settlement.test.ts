import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, fauxAssistantMessage, fauxText, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AdmissionCoordinator } from "../../server/src/usage/admission.ts";
import { admissionConnection } from "../../server/src/usage/admission-connection.ts";
import { RequestUsageStore } from "../../server/src/usage/requests.ts";
import { AdmissionClient, admissionGate, setAdmissionClient } from "./admission.ts";
import { requestUsageFromEntry } from "./request-usage.ts";

const model = {
	id: "priced",
	provider: "test",
	api: "openai-completions",
	name: "Priced",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 10,
	baseUrl: "https://example.test",
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
} satisfies Model<Api>;

async function setup(limits: { rootTokenLimit?: number; rootCostLimit?: number }) {
	const directory = await mkdtemp(join(tmpdir(), "admission-settlement-"));
	const usage = new RequestUsageStore({ agentDir: directory });
	const settings = { maxConcurrentRequests: 1, ...limits };
	const coordinator = new AdmissionCoordinator(usage, settings);
	const connection = admissionConnection(coordinator, usage, async () => settings);
	const client = new AdmissionClient((frame) =>
		connection.onAdmission(frame, (reply) => client.receive(reply)),
	);
	setAdmissionClient(client);
	return {
		usage,
		coordinator,
		cleanup: async () => {
			client.disconnect();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

test("successful gated responses settle against canonical Stage 1 usage without double counting", async () => {
	const { usage, coordinator, cleanup } = await setup({ rootTokenLimit: 100 });
	const manager = SessionManager.inMemory("/tmp");
	const rootSessionId = manager.getSessionId();
	try {
		for (let index = 0; index < 5; index++) {
			const permit = await admissionGate(rootSessionId)({
				provider: model.provider,
				modelId: model.id,
				model,
				kind: "turn",
				sessionId: rootSessionId,
				maxOutputTokens: 10,
				estimatedInputTokens: 2,
			});
			const response = fauxAssistantMessage([fauxText("done")]);
			response.usage = {
				input: 2,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5,
				cost: { input: 0.000002, output: 0.000006, cacheRead: 0, cacheWrite: 0, total: 0.000008 },
			};
			permit.release(response);
			const id = manager.appendMessage(response);
			const record = requestUsageFromEntry(rootSessionId, manager.getEntry(id));
			if (!record) throw new Error("Missing Stage 1 usage");
			await usage.append(record);
		}
		const extra = await coordinator.acquire({
			requestId: "next",
			hostId: "test",
			rootSessionId,
			provider: model.provider,
			modelId: model.id,
			maxOutputTokens: 10,
		});
		const aggregate = await usage.readRootAggregate(rootSessionId);
		expect(aggregate.tokens.total).toBe(25);
		expect(aggregate.unknownUsageRequests).toBe(0);
		expect(await usage.read(rootSessionId)).toHaveLength(5);
		await extra.release({
			requestId: "next",
			rootSessionId,
			kind: "assistant",
			at: Date.now(),
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
		});
	} finally {
		await cleanup();
	}
});

test("known model pricing admits cost-limited requests, unknown pricing gives an explicit denial", async () => {
	const { cleanup } = await setup({ rootCostLimit: 0.01 });
	try {
		const info = {
			provider: model.provider,
			modelId: model.id,
			kind: "turn" as const,
			sessionId: "priced-root",
			maxOutputTokens: 10,
			estimatedInputTokens: 100,
		};
		const permit = await admissionGate("priced-root")({ ...info, model });
		expect(permit).toBeDefined();
		await expect(
			admissionGate("unknown-root")({
				...info,
				sessionId: "unknown-root",
				model: { ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			}),
		).rejects.toThrow("cost unknown under a cost limit");
		await expect(
			admissionGate("expensive-root")({
				...info,
				sessionId: "expensive-root",
				model,
				estimatedInputTokens: 10000,
			}),
		).rejects.toThrow("root cost limit");
		setAdmissionClient(undefined);
		permit.release();
	} finally {
		await cleanup();
	}
});
