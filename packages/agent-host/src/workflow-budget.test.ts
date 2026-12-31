import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AdmissionClient, readRootBudget, setAdmissionClient } from "./admission.ts";

test("workflow script reads root budget and refreshes around every agent", async () => {
	const root = dirname(fileURLToPath(import.meta.resolve("@tintinweb/pi-subagents/package.json")));
	const { runWorkflow } = await import(pathToFileURL(join(root, "src/workflow/runtime.ts")).href);
	let spent = 25;
	let reads = 0;
	const client = new AdmissionClient((frame) => {
		if (frame.type !== "admission.budget") throw new Error("Unexpected frame");
		expect(frame.rootSessionId).toBe("root");
		reads++;
		client.receive({ type: "admission.budget", requestId: frame.requestId, total: 100, spent });
	});
	setAdmissionClient(client);
	try {
		const result = await runWorkflow({
			script:
				'export const meta = { name: "budget", description: "root budget" }; const before = [budget.total, budget.spent(), budget.remaining()]; await agent("work"); return { before, after: [budget.total, budget.spent(), budget.remaining()] };',
			host: {
				readBudget: () => readRootBudget("root"),
				spawnAgent: async () => {
					spent = 65;
					return { ok: true, text: "done", outputTokens: 1 };
				},
				abortAgent: () => {},
			},
		});
		expect(result.status).toBe("completed");
		expect(result.value).toEqual({ before: [100, 25, 75], after: [100, 65, 35] });
		expect(reads).toBe(3);
	} finally {
		client.disconnect();
	}
});

test("workflow without a root limit reports infinite remaining tokens", async () => {
	const root = dirname(fileURLToPath(import.meta.resolve("@tintinweb/pi-subagents/package.json")));
	const { runWorkflow } = await import(pathToFileURL(join(root, "src/workflow/runtime.ts")).href);
	const result = await runWorkflow({
		script:
			'export const meta = { name: "unlimited", description: "root budget" }; return { total: budget.total, spent: budget.spent(), unlimited: budget.remaining() === Infinity };',
		host: {
			readBudget: async () => ({ total: null, spent: 42 }),
			spawnAgent: async () => ({ ok: true, text: "unused" }),
			abortAgent: () => {},
		},
	});
	expect(result.status).toBe("completed");
	expect(result.value).toEqual({ total: null, spent: 42, unlimited: true });
});
